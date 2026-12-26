import crypto from 'crypto';
import { AiStateService } from './ai-state.service';
import fs from 'fs';
import path from 'path';
import { PersonModel } from '../../person/model';
import { CustomerModel } from '../../customer/model';
import { OpenAIService } from '../openai.service';
import { PaymentLinkService } from '../payment-link.service';
import { CustomerService } from '../../customer/service';
import { CityService } from '../../city/service';
import { QuoteService } from '../../quote/service';
import { DocsService } from '../../docs/service';
import { WhatsAppService } from '../../whatsapp/service';
import { QuoteStatus } from '../../quote/types';
import { calculateTotals, formatCurrency } from '../../docs/utils';
import { ENV } from '../../../config/env';
import {
	formatPrice,
	normalizeText,
	pickVariant,
	receiptReminder,
} from '../utils';
import { ProductSearchService } from './product-search.service';
import { stripCallingCode, isFarewellOnly } from '../helpers/intent-detection';
import { mapCartToQuoteItems } from '../helpers/cart-helpers';
import {
	CartItem,
	CollectionFlow,
	PendingPurchaseFlow,
	UserSession,
} from '../types';
import { WhatsAppLogService } from '../logging/log.service';

type CityCandidate = { id: number; name: string; regionName: string };

const PAYMENT_QR_CO_IMAGE = fs.readFileSync(
	path.resolve(__dirname, '../../../../src/assets/QR-Bancolombia-Manuarte.jpg'),
);

export class FlowsService {
	constructor(
		private openai: OpenAIService,
		private customerService: CustomerService,
		private cityService: CityService,
		private quoteService: QuoteService,
		private docsService: DocsService,
		private whatsAppService: WhatsAppService,
		private paymentLinkService: PaymentLinkService,
		private productSearchService: ProductSearchService,
		private aiStateService: AiStateService,
		private logService: WhatsAppLogService,
	) {}

	/**
	 * Envía en un solo mensaje la imagen del QR de transferencia Bancolombia
	 * (Colombia) junto con el texto indicado como caption. Devuelve true si
	 * el envío fue exitoso. Para Ecuador aún no hay imagen real, se sigue
	 * usando el texto placeholder.
	 */
	private sendBancolombiaQrImage = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		caption: string,
	): Promise<boolean> => {
		try {
			const mediaId = await this.whatsAppService.uploadMedia(
				PAYMENT_QR_CO_IMAGE,
				'QR-Bancolombia-Manuarte.jpg',
				botPhoneNumberId,
				'image/jpeg',
			);
			const sentId = await this.whatsAppService.sendImage(
				phoneNumber,
				mediaId,
				botPhoneNumberId,
				caption,
			);
			await this.aiStateService.registerSelfSend(sentId);
			return true;
		} catch (err) {
			console.error(
				'[WhatsApp Agent] Error sending Bancolombia QR image:',
				err,
			);
			return false;
		}
	};

	/**
	 * Presenta el pago por transferencia (QR para Colombia, texto para Ecuador) de una
	 * compra a partir de una cotización y deja el flujo en `awaiting_receipt`.
	 * Es el método ÚNICO y por defecto para mostrar el pago de una compra desde cotización:
	 * el QR es el medio por defecto; el link de Bold/PayPhone solo se ofrece si el cliente
	 * pide pagar con tarjeta (se maneja en el paso awaiting_receipt).
	 * Carga los datos de la cotización (incluido personId) si el flujo aún no los tiene.
	 * NO repite el resumen del pedido (el cliente ya lo vio y recibió la cotización): solo total.
	 * Devuelve '' si el QR se envió como imagen (no hace falta texto adicional).
	 */
	presentQuotePurchasePayment = async (
		session: UserSession,
		phoneNumber: string,
		botPhoneNumberId: string,
		countryInfo: {
			currency: string;
			stockIds: string[];
			shopId: string;
			isoCode: string;
		} | null,
	): Promise<string> => {
		const flow = session.pendingPurchaseFlow!;
		const isoCode =
			session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO';
		const currency =
			session.lastCountryInfo?.currency ??
			countryInfo?.currency ??
			flow.currency ??
			'COP';

		// Cargar items/datos de la cotización si el flujo aún no los tiene.
		if ((!flow.items || flow.items.length === 0) && flow.quoteSerial) {
			const quoteResult = await this.quoteService.getOne(flow.quoteSerial);
			if (quoteResult.status === 200 && quoteResult.quote) {
				const quote = quoteResult.quote;
				const quoteItemsArr = (quote.items ?? quote.quoteItems ?? []) as Array<{
					name: string;
					quantity: number;
					price: number;
					productVariantId?: string;
					stockItemId?: string;
				}>;
				flow.items = quoteItemsArr.map(qi => ({
					productId: '',
					productVariantId: qi.productVariantId ?? '',
					stockItemId: qi.stockItemId ?? undefined,
					productName: qi.name,
					quantity: qi.quantity,
					unitPrice: String(qi.price),
					currency,
				}));
				flow.total = calculateTotals(quote).total;
				flow.currency = currency;
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				flow.quoteStockId = (quote as any).stockId ?? flow.quoteStockId;
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				flow.quoteShopId = (quote as any).shopId ?? flow.quoteShopId;
				flow.purchaseFromQuote = true;
				if (!flow.collectedData) {
					let resolvedPersonId: string | undefined;
					if (quote.customerId) {
						const customerRecord = await CustomerModel.findByPk(
							quote.customerId,
							{ attributes: ['personId'] },
						);
						if (customerRecord) {
							resolvedPersonId = customerRecord.get('personId') as string;
						}
					}
					flow.collectedData = {
						fullName: quote.fullName,
						dni: quote.dni,
						phoneNumber: quote.phoneNumber,
						location: quote.location,
						cityId: quote.cityId,
						cityName: quote.cityName
							? `${quote.cityName}${quote.regionName ? `, ${quote.regionName}` : ''}`
							: undefined,
						customerId: quote.customerId ?? undefined,
						personId: resolvedPersonId,
					};
				}
			}
		}

		const paymentRef = crypto.randomUUID();
		flow.paymentRef = paymentRef;
		flow.paymentMethod = 'BANK_TRANSFER_RT';
		flow.step = 'awaiting_receipt';

		// Si al decidir pagar pidió tarjeta o Nequi, se le envía ese medio de una
		// vez: mostrarle el QR y esperar a que lo pida otra vez sobra.
		const preferred = flow.preferredPaymentMethod;
		if (preferred === 'card' || preferred === 'nequi') {
			const preferredReply = await this.paymentMethodReply(
				flow,
				preferred,
				isoCode,
				currency,
			);
			if (preferredReply) return preferredReply;
		}

		const totalStr =
			flow.total != null
				? formatPrice(String(flow.total), flow.currency ?? currency)
				: '';

		if (isoCode === 'CO') {
			const caption =
				`Le dejo el QR para que haga la transferencia.\n\n` +
				(totalStr ? `Total: ${totalStr}\n\n` : '') +
				`Ref: ${paymentRef}\n\n` +
				receiptReminder();
			const sent = await this.sendBancolombiaQrImage(
				phoneNumber,
				botPhoneNumberId,
				caption,
			);
			if (sent) {
				session.lastBotMessage = caption;
				return '';
			}
			return caption;
		}

		return (
			`Estos son los datos para la transferencia:\n\n${ENV.PAYMENT_QR_EC_INFO}\n\n` +
			(totalStr ? `Total: ${totalStr}\n\n` : '') +
			`Ref: ${paymentRef}\n\n` +
			receiptReminder()
		);
	};

	/**
	 * Maneja los pasos comunes de recopilación de datos del cliente
	 * (awaiting_customer_data → awaiting_address → awaiting_city_selection → awaiting_confirmation).
	 * Compartido entre handleQuoteFlowStep y handlePurchaseFlowStep.
	 */
	handleCommonCollectionSteps = async (
		flow: CollectionFlow,
		text: string,
		normalizedText: string,
		cart: CartItem[],
		currency: string,
		confirmationIntent: string,
		confirmationContextKey: 'quoteFlowData' | 'purchaseFlowData',
		isoCode: string,
	): Promise<string | null> => {
		const getConfirmCtx = () =>
			confirmationContextKey === 'quoteFlowData'
				? { quoteFlowData: flow.collectedData }
				: { purchaseFlowData: flow.collectedData };

		if (flow.step === 'awaiting_customer_data') {
			const extracted = await this.openai.extractCustomerData(
				text,
				'customer_data',
			);
			const fullName = extracted.fullName ?? flow.collectedData?.fullName;
			const dni = extracted.dni ?? flow.collectedData?.dni;

			if (!fullName || !dni) {
				flow.collectedData = { ...flow.collectedData, fullName, dni };
				const missing =
					!fullName && !dni
						? 'su nombre completo y su número de cédula'
						: !fullName
							? 'su nombre completo'
							: 'su número de cédula';
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: 'awaiting_customer_data',
					})
					.catch(() => `¿Me regala ${missing}, por favor?`);
			}

			flow.collectedData = { ...flow.collectedData, fullName, dni };
			flow.step = 'awaiting_address';

			return await this.openai
				.generateReply({ userMessage: text, intent: 'awaiting_address' })
				.catch(
					() =>
						'Perfecto. ¿Me regala por favor la dirección y la ciudad de entrega?',
				);
		}

		if (flow.step === 'awaiting_address') {
			const extracted = await this.openai.extractCustomerData(text, 'address');
			const location = extracted.location ?? flow.collectedData?.location;
			const cityText = extracted.city;

			if (!location) {
				return await this.openai
					.generateReply({ userMessage: text, intent: 'awaiting_address' })
					.catch(
						() =>
							'¿Me regala la dirección de entrega, por favor?',
					);
			}

			flow.collectedData = { ...flow.collectedData, location };

			if (!cityText) return '¿Y en qué ciudad le hacemos la entrega, por favor?';

			const resolved = await this.resolveCity(cityText, isoCode, true);

			if (!resolved.city && resolved.candidates.length === 0) {
				return `No me aparece la ciudad "${cityText}". ¿Me la escribe de nuevo, por favor?`;
			}

			if (resolved.city) {
				const city = resolved.city;
				flow.collectedData.cityId = city.id;
				flow.collectedData.cityName = `${city.name}, ${city.regionName}`;
				flow.step = 'awaiting_confirmation';
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: confirmationIntent,
						cart,
						currency,
						...getConfirmCtx(),
					})
					.catch(() => '¿Confirmo con estos datos?');
			}

			flow.cityCandidates = resolved.candidates;
			flow.step = 'awaiting_city_selection';
			return this.cityQuestion(resolved.candidates);
		}

		if (flow.step === 'awaiting_city_selection') {
			const candidates = flow.cityCandidates ?? [];
			const selected = this.pickCityCandidate(candidates, normalizedText);

			if (selected) {
				flow.collectedData = {
					...flow.collectedData,
					cityId: selected.id,
					cityName: `${selected.name}, ${selected.regionName}`,
				};
				flow.cityCandidates = undefined;
				flow.step = 'awaiting_confirmation';
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: confirmationIntent,
						cart,
						currency,
						...getConfirmCtx(),
					})
					.catch(() => '¿Confirmo con estos datos?');
			}

			return `Disculpe, no me quedó claro. ${this.cityQuestion(candidates)}`;
		}

		return null;
	};

	/**
	 * Resuelve la ciudad que escribió el cliente. Solo considera ciudades del país
	 * de la línea, y si una sola se llama exactamente como lo escrito, la toma sin
	 * preguntar: "Cartagena" es Cartagena (Bolívar); quien se refiere a Cartagena
	 * del Chairá lo escribe así. Solo pregunta cuando el nombre exacto se repite
	 * (Barbosa en Antioquia y en Santander) o cuando lo escrito no coincide
	 * exactamente con ninguna.
	 */
	private resolveCity = async (
		cityText: string,
		isoCode: string,
		perWordFallback = false,
	): Promise<{ city?: CityCandidate; candidates: CityCandidate[] }> => {
		const toCandidates = (
			cities: Awaited<ReturnType<CityService['search']>>['cities'],
		) =>
			(cities ?? []).map(c => {
				const d = c.dataValues as unknown as CityCandidate & {
					countryIsoCode?: string;
				};
				return {
					id: d.id,
					name: d.name,
					regionName: d.regionName,
					countryIsoCode: d.countryIsoCode,
				};
			});

		let found = toCandidates((await this.cityService.search(cityText))?.cities);

		// Fallback: "Fundacion Magdalena" won't match city "Fundacion" directly.
		// Try each word individually and deduplicate by id.
		if (
			found.length === 0 &&
			perWordFallback &&
			cityText.trim().includes(' ')
		) {
			const words = cityText.trim().split(/\s+/);
			const perWord = await Promise.all(
				words.map(w => this.cityService.search(w).then(r => r?.cities)),
			);
			const seen = new Set<number>();
			found = perWord.flatMap(toCandidates).filter(c => {
				if (seen.has(c.id)) return false;
				seen.add(c.id);
				return true;
			});
		}

		const inCountry = found.filter(c => c.countryIsoCode === isoCode);
		const pool = (inCountry.length > 0 ? inCountry : found).map(
			({ id, name, regionName }) => ({ id, name, regionName }),
		);

		const target = normalizeText(cityText);

		// Ciudad y departamento juntos ("Fundacion Magdalena", "Cartagena Bolivar"):
		// la que tiene las dos palabras en lo escrito.
		const withRegion = pool.filter(
			c =>
				target.includes(normalizeText(c.name)) &&
				target.includes(normalizeText(c.regionName)),
		);
		if (withRegion.length === 1) return { city: withRegion[0], candidates: [] };

		const exact = pool.filter(c => normalizeText(c.name) === target);
		if (exact.length === 1) return { city: exact[0], candidates: [] };
		if (exact.length > 1) return { candidates: exact.slice(0, 5) };
		if (pool.length === 1) return { city: pool[0], candidates: [] };
		return { candidates: pool.slice(0, 5) };
	};

	/** Pregunta fija con las opciones: no la redacta la IA, que a veces las omite. */
	private cityQuestion = (candidates: CityCandidate[]): string => {
		const [a, b] = candidates;
		if (candidates.length === 2) {
			return normalizeText(a.name) === normalizeText(b.name)
				? `¿${a.name} de ${a.regionName} o de ${b.regionName}?`
				: `¿${a.name} (${a.regionName}) o ${b.name} (${b.regionName})?`;
		}
		const list = candidates
			.map((c, i) => `${i + 1}. ${c.name}, ${c.regionName}`)
			.join('\n');
		return `¿Me dice por favor cuál es su ciudad?\n${list}`;
	};

	/**
	 * Interpreta la respuesta a cityQuestion: número, ordinal ("la primera"),
	 * departamento ("la de Antioquia") o nombre de la ciudad.
	 */
	private pickCityCandidate = (
		candidates: CityCandidate[],
		normalizedText: string,
	): CityCandidate | undefined => {
		const t = normalizedText.trim();
		if (!t || candidates.length === 0) return undefined;

		const num = t.match(/^(\d+)$/);
		if (num) return candidates[parseInt(num[1], 10) - 1];

		const ordinals = ['primer', 'segund', 'tercer', 'cuart', 'quint'];
		const ordinalIdx = ordinals.findIndex(o => new RegExp(`\\b${o}`).test(t));
		if (ordinalIdx >= 0 && ordinalIdx < candidates.length) {
			return candidates[ordinalIdx];
		}

		const byRegion = candidates.filter(c =>
			t.includes(normalizeText(c.regionName)),
		);
		if (byRegion.length === 1) return byRegion[0];

		const exactName = candidates.filter(c => normalizeText(c.name) === t);
		if (exactName.length === 1) return exactName[0];

		// El nombre más largo contenido en la respuesta: "cartagena del chaira"
		// contiene "cartagena" y "cartagena del chaira"; gana el segundo.
		const contained = candidates
			.filter(c => t.includes(normalizeText(c.name)))
			.sort((x, y) => y.name.length - x.name.length);
		if (
			contained.length === 1 ||
			(contained.length > 1 &&
				normalizeText(contained[0].name) !== normalizeText(contained[1].name))
		) {
			return contained[0];
		}

		const partial = candidates.filter(c => normalizeText(c.name).includes(t));
		return partial.length === 1 ? partial[0] : undefined;
	};

	/**
	 * Maneja cada paso del flujo de cotización. Retorna el texto de respuesta
	 * si el paso fue procesado, o null si se debe continuar con el flujo normal.
	 */
	handleQuoteFlowStep = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		text: string,
		normalizedText: string,
		session: UserSession,
		countryInfo: {
			currency: string;
			stockIds: string[];
			shopId: string;
			isoCode: string;
		} | null,
	): Promise<string | null> => {
		const flow = session.pendingQuoteFlow!;
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

		// Permitir cancelar el flujo
		if (/\b(cancelar|cancelalo|dejalo|olvidalo)\b/i.test(normalizedText)) {
			session.pendingQuoteFlow = null;
			return pickVariant([
				'Listo, dejamos la cotización ahí. Si más adelante la necesita, me escribe.',
				'Entendido, no hay problema. Cuando quiera retomarla, aquí estoy.',
			]);
		}

		// Si el cliente agradece en medio del flujo, reconocer y retomar el paso actual
		if (isFarewellOnly(normalizedText)) {
			const stepPrompts: Record<string, string> = {
				awaiting_cart_confirmation:
					'Con gusto. ¿Le armo la cotización con esos productos?',
				awaiting_customer_data:
					'Con gusto. Para la cotización me regala por favor su nombre completo y su cédula.',
				awaiting_address:
					'Con gusto. ¿Por favor me regala la dirección y la ciudad de entrega?',
				awaiting_city_selection:
					'Con gusto. ¿Me dice por favor en qué ciudad le hacemos la entrega?',
				awaiting_confirmation:
					'Con gusto. ¿Me confirma por favor si los datos están bien para armarle la cotización?',
			};
			return stepPrompts[flow.step] ?? 'Con gusto. Sigamos con su cotización.';
		}

		// Manejar el paso de confirmación del carrito antes de iniciar el flujo de datos
		if (flow.step === 'awaiting_cart_confirmation') {
			const isConfirm =
				/^(si|sí|vale|ok|dale|claro|listo|perfecto|bueno|confirmo|de acuerdo|va|venga|correcto|todo bien|esta bien|procede|procedemos|sigamos|continua|generar|genera|cotizar|cotizacion|cotización|cotizame|cotizalo|cotizalos|quiero\s+cotizar|quiero\s+la\s+cotizacion|quiero\s+la\s+cotización|genera\s+la\s+cotizacion|genera\s+la\s+cotización)\b/i.test(
					normalizedText.trim(),
				);
			if (!isConfirm) {
				// No es confirmación → dejar que el flujo normal maneje edit_cart, search_product, etc.
				return null;
			}
			// Confirmado → buscar cliente existente y transicionar
			const isoCode =
				session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO';
			const localPhone = stripCallingCode(phoneNumber);
			const existingCustomer = await this.customerService.findByPhone(
				localPhone,
				isoCode,
			);
			if (existingCustomer) {
				flow.step = 'awaiting_confirmation';
				flow.collectedData = {
					fullName: existingCustomer.fullName,
					dni: existingCustomer.dni,
					phoneNumber: localPhone,
					location: existingCustomer.location,
					cityId: existingCustomer.cityId,
					cityName: existingCustomer.cityName
						? `${existingCustomer.cityName}${existingCustomer.regionName ? `, ${existingCustomer.regionName}` : ''}`
						: undefined,
					customerId: existingCustomer.id,
					personId: existingCustomer.personId,
				};
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: 'existing_customer_confirmation',
						cart: session.cart,
						currency,
						quoteFlowData: flow.collectedData,
					})
					.catch(
						() =>
							'Ya tengo sus datos de la vez pasada. ¿Le armo la cotización con esos?',
					);
			} else {
				flow.step = 'awaiting_customer_data';
				flow.collectedData = { phoneNumber: localPhone };
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: 'request_quote',
					})
					.catch(
						() =>
							'Claro. Para armarle la cotización me regala su nombre completo y su cédula, por favor.',
					);
			}
		}

		const commonReply = await this.handleCommonCollectionSteps(
			flow,
			text,
			normalizedText,
			session.cart ?? [],
			currency,
			'awaiting_confirmation',
			'quoteFlowData',
			session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO',
		);
		if (commonReply !== null) return commonReply;

		if (flow.step === 'awaiting_confirmation') {
			// Detectar confirmación: comienza con palabra afirmativa Y no contiene intención de corrección
			const startsAffirmative =
				/^(si|sí|vale|ok|dale|claro|listo|perfecto|bueno|confirmo|de acuerdo|va|venga|correcto|todo bien|esta bien|nada)\b/i.test(
					normalizedText.trim(),
				);
			const hasCorrection =
				/\b(cambiar|cambio|cambia|corregir|corrige|modificar|modifica|pero|mal|error|falta|no es|en vez de|en lugar de|la cedula|el nombre|la direccion|el telefono|el numero)\b/i.test(
					normalizedText,
				);
			// Also detect when message contains a raw number that looks like a DNI correction
			const looksLikeDniCorrection =
				!startsAffirmative && /\b\d{6,12}\b/.test(normalizedText);
			const isConfirm =
				startsAffirmative && !hasCorrection && !looksLikeDniCorrection;

			if (!isConfirm) {
				// Use AI to detect what the customer wants to correct
				const correctionResult = await this.openai.extractQuoteCorrection(
					text,
					flow.collectedData ?? {},
				);

				let dataChanged = false;

				// Apply corrections detected by AI
				if (correctionResult.fullName) {
					flow.collectedData = {
						...flow.collectedData,
						fullName: correctionResult.fullName,
					};
					dataChanged = true;
				}
				if (correctionResult.dni) {
					flow.collectedData = {
						...flow.collectedData,
						dni: correctionResult.dni,
					};
					dataChanged = true;
				}
				if (correctionResult.phoneNumber) {
					flow.collectedData = {
						...flow.collectedData,
						phoneNumber: correctionResult.phoneNumber,
					};
					dataChanged = true;
				}
				if (correctionResult.location) {
					flow.collectedData = {
						...flow.collectedData,
						location: correctionResult.location,
					};
					dataChanged = true;
				}
				if (correctionResult.city) {
					const resolved = await this.resolveCity(
						correctionResult.city,
						session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO',
					);
					if (resolved.city) {
						const city = resolved.city;
						flow.collectedData = {
							...flow.collectedData,
							cityId: city.id,
							cityName: `${city.name}, ${city.regionName}`,
						};
						dataChanged = true;
					} else if (resolved.candidates.length > 0) {
						flow.cityCandidates = resolved.candidates;
						flow.step = 'awaiting_city_selection';
						return this.cityQuestion(resolved.candidates);
					}
				}

				if (dataChanged) {
					return await this.openai
						.generateReply({
							userMessage: text,
							intent: 'awaiting_confirmation',
							cart: session.cart,
							currency,
							quoteFlowData: flow.collectedData,
							lastBotMessage: session.lastBotMessage ?? undefined,
						})
						.catch(
							() => 'Listo, quedó corregido. ¿Le armo la cotización con estos datos?',
						);
				}

				// Any other message (cart edits, product adds/removes) → let the normal pipeline handle it
				return null;
			}

			// Generar la cotización
			try {
				const data = flow.collectedData!;
				const shopId =
					session.lastCountryInfo?.shopId ?? countryInfo?.shopId ?? '';
				const items = mapCartToQuoteItems(session.cart ?? []);

				if (items.length === 0) {
					session.pendingQuoteFlow = null;
					return 'Todavía no tengo productos anotados para armarle la cotización. ¿Qué le anoto?';
				}

				// Si no tenemos customerId, buscar persona existente por DNI
				// para evitar SequelizeUniqueConstraintError en person.dni
				if (!data.customerId && data.dni) {
					const existingPerson = await PersonModel.findOne({
						where: { dni: data.dni },
						attributes: ['id'],
					});
					if (existingPerson) {
						data.personId = existingPerson.id;
						const existingCustomer = await CustomerModel.findOne({
							where: { personId: existingPerson.id },
							attributes: ['id'],
						});
						if (existingCustomer) {
							data.customerId = existingCustomer.id;
						}
					}
				}

				// Quitar código de país del teléfono (ej: 573127600792 → 3127600792)
				const rawPhone = data.phoneNumber ?? phoneNumber;
				const localPhone = rawPhone.replace(/^(57|593)/, '');

				const result = await this.quoteService.create({
					quoteData: {
						shopId,
						items,
						status: QuoteStatus.PENDING,
						discountType: 'FIXED',
						discount: 0,
						shipping: 0,
						requestedBy: ENV.AGENT_SYSTEM_USER_ID,
						currency: currency as 'COP' | 'USD',
					},
					customerData: {
						fullName: data.fullName ?? '',
						dni: data.dni ?? '',
						email: '',
						phoneNumber: localPhone,
						location: data.location ?? '',
						cityId: String(data.cityId ?? ''),
						customerId: data.customerId,
						personId: data.personId,
					},
				});

				// Limpiar flujo y carrito
				session.pendingQuoteFlow = null;
				session.cart = [];
				session.selectedProduct = undefined;

				// Guardar referencia de la cotización para el flujo de compra
				session.lastQuoteId = result.newQuote.id;
				session.lastQuoteSerial = result.newQuote.serialNumber;

				// Resolver customerId y personId finales.
				// Para clientes nuevos, quoteService.create() crea la persona internamente
				// y solo devuelve customerId; necesitamos buscar personId para que
				// billing/service pueda llamar a customerService.update correctamente.
				const finalCustomerId =
					data.customerId ?? result.newQuote.customerId ?? undefined;
				let finalPersonId = data.personId;
				if (!finalPersonId && finalCustomerId) {
					const customerRecord = await CustomerModel.findByPk(finalCustomerId, {
						attributes: ['personId'],
					});
					if (customerRecord)
						finalPersonId = customerRecord.get('personId') as string;
				}

				// Iniciar flujo de compra en paso de confirmación de cotización.
				// Se lleva collectedData (con customerId + personId resueltos) para que
				// billing/service pueda llamar a customerService.update correctamente.
				session.pendingPurchaseFlow = {
					step: 'awaiting_quote_confirmation',
					purchaseFromQuote: true,
					quoteId: result.newQuote.id,
					quoteSerial: result.newQuote.serialNumber,
					currency,
					collectedData: {
						fullName: data.fullName,
						dni: data.dni,
						phoneNumber: data.phoneNumber ?? phoneNumber,
						location: data.location,
						cityId: data.cityId,
						cityName: data.cityName,
						customerId: finalCustomerId,
						personId: finalPersonId,
					},
				};

				const serial = result.newQuote.serialNumber;

				// Enviar PDF por WhatsApp antes de devolver el mensaje de confirmación
				let pdfSent = false;
				try {
					const buffer = await this.docsService.generateQuote(serial);
					const filename = `CTZ-${serial}.pdf`;
					const quoteResult = await this.quoteService.getOne(serial);

					if (quoteResult.status === 200) {
						const quote = quoteResult.quote;
						const mediaId = await this.whatsAppService.uploadMedia(
							buffer,
							filename,
							botPhoneNumberId,
						);
						const { total } = calculateTotals(quote);
						const recipientPhone = `${quote.callingCode}${quote.phoneNumber}`;
						const formattedTotal = formatCurrency(total);
						const caption = `📄 Cotización #${serial} por un total de ${formattedTotal}.\n\n`;

						const sentId = await this.whatsAppService.sendDocument(
							recipientPhone,
							mediaId,
							botPhoneNumberId,
							filename,
							caption,
						);
						await this.aiStateService.registerSelfSend(sentId);
						pdfSent = true;
						// Sin esta fila el panel no muestra el PDF que envió Gema, solo los
						// que se envían desde el panel (human_document).
						this.logService
							.logMessage({
								phoneNumber,
								botPhoneNumberId,
								direction: 'outbound',
								text: `[Documento] ${filename}`,
								intent: 'ai_document',
								countryPrefix: null,
								source: 'ai',
								messageId: sentId ?? null,
							})
							.catch(err =>
								console.error(
									'[WhatsApp Agent] Error saving quote PDF log:',
									err,
								),
							);
					}
				} catch (err) {
					console.error(
						`[WhatsApp Agent] Error sending quote PDF for ${serial}:`,
						err,
					);
				}

				// Sin el documento, el mensaje de siempre daba por hecho que el cliente
				// lo tenía. La cotización sí quedó creada, así que el flujo sigue igual;
				// solo se le dice la verdad y cómo pedirlo. No se promete que alguien
				// se lo envíe por iniciativa propia, porque la tienda no recibe aviso
				if (!pdfSent) {
					return `Su cotización #${serial} quedó registrada, pero no pude adjuntarle el documento en este momento. Si lo necesita, pídame hablar con un asesor y se lo enviarán. ¿Desea proceder con el pago?`;
				}

				return pickVariant([
					'Ahí le dejé la cotización. ¿Le paso de una vez los datos para el pago?',
					'Listo, ahí tiene su cotización. Si quiere, le paso los datos para pagar.',
				]);
			} catch (error) {
				console.error('[WhatsApp Agent] Error creating quote:', error);
				session.pendingQuoteFlow = null;
				return 'Disculpe, se me presentó un problema armando la cotización. ¿Me la vuelve a pedir en un momento?';
			}
		}

		return null;
	};

	/**
	 * Maneja cada paso del flujo de compra.
	 * Análogo a handleQuoteFlowStep pero para completar una compra con link de pago.
	 */
	handlePurchaseFlowStep = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		text: string,
		normalizedText: string,
		session: UserSession,
		countryInfo: {
			currency: string;
			stockIds: string[];
			shopId: string;
			isoCode: string;
		} | null,
	): Promise<string | null> => {
		const flow = session.pendingPurchaseFlow!;
		const isoCode =
			session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO';
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

		// Permitir cancelar el flujo. Con una oferta abierta ("solo me quedan 4, ¿se las
		// incluyo?") un "no quiero" la rechaza a ella, no al pago: lo decide el NLU.
		const answersOffer =
			flow.step === 'awaiting_receipt' &&
			(session.pendingStockConfirmQty !== undefined ||
				!!session.pendingChoiceQty);
		if (
			!answersOffer &&
			/\b(cancelar|cancelalo|no\s*quiero|dejalo|olvidalo)\b/i.test(
				normalizedText,
			)
		) {
			session.pendingPurchaseFlow = null;
			return pickVariant([
				'Entendido, no hay problema. Si más adelante necesita algo, me escribe.',
				'Listo, lo dejamos así entonces. Cuando quiera retomarlo, aquí estoy.',
			]);
		}

		// Si el cliente agradece en medio del flujo, reconocer y retomar el paso actual
		if (isFarewellOnly(normalizedText)) {
			const stepPrompts: Record<string, string> = {
				awaiting_out_of_stock_resolution:
					'Con gusto. ¿Seguimos con lo que hay disponible o prefiere otra opción?',
				awaiting_quote_confirmation:
					'Con gusto. ¿Le paso los datos para pagar lo de la cotización?',
				awaiting_customer_data:
					'Con gusto. Para el pedido me regala por favor su nombre completo y su cédula.',
				awaiting_address:
					'Con gusto. ¿Por favor me regala la dirección y la ciudad de entrega?',
				awaiting_city_selection:
					'Con gusto. ¿Me dice por favor en qué ciudad le hacemos la entrega?',
				awaiting_confirmation:
					'Con gusto. ¿Me confirma por favor si los datos están bien para seguir con el pago?',
				awaiting_payment_confirmation:
					'Con gusto. Cuando haga el pago, por favor me avisa.',
				awaiting_receipt: `Con gusto. ${receiptReminder()}`,
			};
			return stepPrompts[flow.step] ?? 'Con gusto. Sigamos con su pedido.';
		}

		// ── Paso 0b: resolución de ítems sin stock suficiente ──
		if (flow.step === 'awaiting_out_of_stock_resolution') {
			const blockedCtx = flow.blockedItemsContext ?? [];

			// Detectar intención del cliente
			const wantsTakeAvailable =
				/^(s[ií]|yes|vale|ok|dale|claro|listo|perfecto|bueno|de acuerdo|va|venga|inclúyel[ao]s?|incluyel[ao]s?|ponl[ao]s?|agr[eé]gal[ao]s?|ponme\s+l[ao]s?)\b/i.test(
					normalizedText.trim(),
				) ||
				/\b(as[ií]|llevar\s+(los|las|el|la)?\s*(disponibles?|que\s+hay)|quiero?\s+(los|las)?\s*disponibles?|con\s+(los|las)?\s*disponibles?|tomar?\s+(los|las)?\s*disponibles?|los\s+que\s+hay|lo\s+que\s+hay)\b/i.test(
					normalizedText,
				);

			// Detectar si el cliente pide una alternativa por nombre
			let chosenAlternative: {
				blockedItem: CartItem;
				variant: {
					variantId: string;
					name: string;
					stock: number;
					unitPrice: string | null;
				};
			} | null = null;
			for (const blocked of blockedCtx) {
				for (const alt of blocked.alternatives) {
					const altNorm = normalizeText(alt.name);
					if (normalizedText.includes(altNorm)) {
						chosenAlternative = { blockedItem: blocked.item, variant: alt };
						break;
					}
					// Intento por palabras clave (ej: "10 kilos")
					const altWords = altNorm.split(/\s+/).filter(w => w.length > 2);
					if (
						altWords.length > 0 &&
						altWords.every(w => normalizedText.includes(w))
					) {
						chosenAlternative = { blockedItem: blocked.item, variant: alt };
						break;
					}
				}
				if (chosenAlternative) break;
			}

			// Construir lista de ítems final (skip es el comportamiento por defecto)
			const updatedItems = [...(flow.items ?? [])];

			if (wantsTakeAvailable) {
				// Agregar ítems bloqueados con la cantidad disponible
				for (const blocked of blockedCtx) {
					if (blocked.availableStock > 0) {
						updatedItems.push({
							...blocked.item,
							quantity: blocked.availableStock,
						});
					}
				}
			} else if (chosenAlternative) {
				// Agregar la variante alternativa elegida (cantidad 1 por defecto)
				const { blockedItem, variant } = chosenAlternative;
				// Buscar stockItemId para la variante alternativa
				const productEntry = session.lastProductList?.find(
					p => p.productId === blockedItem.productId,
				);
				const altVariantEntry = productEntry?.variants.find(
					v => v.variantId === variant.variantId,
				);
				updatedItems.push({
					...blockedItem,
					productVariantId: variant.variantId,
					variantName: variant.name,
					stockItemId: altVariantEntry?.stockItemId ?? null,
					quantity: 1,
					unitPrice: variant.unitPrice,
				});
			}
			// else wantsSkip (o por defecto): no agregar los bloqueados

			flow.items = updatedItems;
			flow.blockedItemsContext = undefined;

			// Continuar con el flujo de compra normal
			const localPhone =
				flow.collectedData?.phoneNumber ?? stripCallingCode(phoneNumber);
			const existingCustomer = await this.customerService.findByPhone(
				localPhone,
				isoCode,
			);

			if (existingCustomer) {
				flow.collectedData = {
					fullName: existingCustomer.fullName,
					dni: existingCustomer.dni,
					phoneNumber: localPhone,
					location: existingCustomer.location,
					cityId: existingCustomer.cityId,
					cityName: existingCustomer.cityName
						? `${existingCustomer.cityName}${existingCustomer.regionName ? `, ${existingCustomer.regionName}` : ''}`
						: undefined,
					customerId: existingCustomer.id,
					personId: existingCustomer.personId,
				};
				flow.step = 'awaiting_confirmation';
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: 'existing_customer_purchase_confirmation',
						cart: updatedItems,
						currency,
						purchaseFlowData: flow.collectedData,
					})
					.catch(
						() =>
							'Ya tengo sus datos de la vez pasada. ¿Seguimos con esos para el pago?',
					);
			} else {
				flow.collectedData = { phoneNumber: localPhone };
				flow.step = 'awaiting_customer_data';
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: 'purchase_intent',
					})
					.catch(
						() =>
							'Perfecto. Para el pedido me regala su nombre completo y su cédula, por favor.',
					);
			}
		}

		// ── Paso 0: confirmar si procede desde la cotización existente ──
		if (flow.step === 'awaiting_quote_confirmation') {
			// Los datos ya fueron confirmados en el flujo de cotización. Interpretamos la
			// respuesta del cliente con el modelo (no por regex) para distinguir entre
			// aceptar, aplazar/rechazar o querer corregir algún dato.
			const decision = await this.openai.classifyConfirmationReply(
				text,
				session.lastBotMessage ??
					'¿Le paso los datos para el pago?',
			);

			// El cliente aplaza o no desea continuar ahora → no mostrar el pago.
			// Cerramos el flujo de compra para no quedar esperando un pago que no llega
			// y nos despedimos con calidez, dejando la puerta abierta.
			if (decision === 'decline') {
				session.pendingPurchaseFlow = null;
				return await this.openai
					.generateReply({
						userMessage: text,
						intent: 'farewell',
						lastBotMessage: session.lastBotMessage ?? undefined,
					})
					.catch(
						() =>
							'¡Claro que sí! Aquí estaré cuando decida. Que tenga un buen día 🙌',
					);
			}

			const isConfirm = decision === 'confirm';

			if (isConfirm) {
				// Cargar items de la cotización
				const quoteResult = await this.quoteService.getOne(flow.quoteSerial!);
				if (quoteResult.status === 200 && quoteResult.quote) {
					const quote = quoteResult.quote;
					const quoteItemsArr: Array<{
						name: string;
						quantity: number;
						price: number;
						productVariantId?: string;
						stockItemId?: string;
					}> = (quote.items ?? quote.quoteItems ?? []) as Array<{
						name: string;
						quantity: number;
						price: number;
						productVariantId?: string;
						stockItemId?: string;
					}>;
					const items: CartItem[] = quoteItemsArr.map(qi => ({
						productId: '',
						productVariantId: qi.productVariantId ?? '',
						stockItemId: qi.stockItemId ?? undefined,
						productName: qi.name,
						quantity: qi.quantity,
						unitPrice: String(qi.price),
						currency,
					}));
					const { total } = calculateTotals(quote);
					flow.items = items;
					flow.total = total;
					flow.currency = currency;
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					flow.quoteStockId = (quote as any).stockId ?? undefined;
					// eslint-disable-next-line @typescript-eslint/no-explicit-any
					flow.quoteShopId = (quote as any).shopId ?? undefined;
					flow.purchaseFromQuote = true;
					console.log(
						`[WhatsApp Agent] Quote items loaded for purchase: ${items.length} items, stockId=${flow.quoteStockId}, shopId=${flow.quoteShopId}`,
					);
					// Usar datos del cliente de la cotización si aún no los tenemos
					// (caso típico: el cliente retomó la compra tras volver a escribir,
					// el flujo solo traía quoteId/quoteSerial). Resolvemos personId desde
					// customerId porque billing → customerService.update lo necesita; sin él
					// la facturación falla y la cotización no se elimina.
					if (!flow.collectedData) {
						let resolvedPersonId: string | undefined;
						if (quote.customerId) {
							const customerRecord = await CustomerModel.findByPk(
								quote.customerId,
								{ attributes: ['personId'] },
							);
							if (customerRecord) {
								resolvedPersonId = customerRecord.get('personId') as string;
							}
						}
						flow.collectedData = {
							fullName: quote.fullName,
							dni: quote.dni,
							phoneNumber: quote.phoneNumber,
							location: quote.location,
							cityId: quote.cityId,
							cityName: quote.cityName
								? `${quote.cityName}${quote.regionName ? `, ${quote.regionName}` : ''}`
								: undefined,
							customerId: quote.customerId ?? undefined,
							personId: resolvedPersonId,
						};
					}
				}

				// Mostrar el pago por transferencia (QR por defecto) y esperar comprobante.
				return await this.presentQuotePurchasePayment(
					session,
					phoneNumber,
					botPhoneNumberId,
					countryInfo,
				);
			} else {
				// El cliente no quiere usar la cotización → iniciar flujo con datos nuevos
				// Cargar ítems de la cotización antes de limpiar la referencia para que
				// estén disponibles en el paso awaiting_confirmation (el carrito fue vaciado
				// al generar la cotización y session.cart = [] en este punto).
				if (flow.quoteSerial && (!flow.items || flow.items.length === 0)) {
					const savedSerial = flow.quoteSerial;
					const quoteResult = await this.quoteService.getOne(savedSerial);
					if (quoteResult.status === 200 && quoteResult.quote) {
						const quote = quoteResult.quote;
						const rejectedQuoteItems: Array<{
							name: string;
							quantity: number;
							price: number;
							productVariantId?: string;
							stockItemId?: string;
						}> = (quote.items ?? quote.quoteItems ?? []) as Array<{
							name: string;
							quantity: number;
							price: number;
							productVariantId?: string;
							stockItemId?: string;
						}>;
						flow.items = rejectedQuoteItems.map(qi => ({
							productId: '',
							productVariantId: qi.productVariantId ?? '',
							stockItemId: qi.stockItemId ?? undefined,
							productName: qi.name,
							quantity: qi.quantity,
							unitPrice: String(qi.price),
							currency,
						}));
						const { total } = calculateTotals(quote);
						flow.total = total;
						flow.currency = currency;
					}
				}

				const localPhone = stripCallingCode(phoneNumber);
				flow.purchaseFromQuote = false;
				flow.quoteId = undefined;
				flow.quoteSerial = undefined;

				// Verificar si ya existe el cliente
				const existingCustomer = await this.customerService.findByPhone(
					localPhone,
					isoCode,
				);
				if (existingCustomer) {
					flow.collectedData = {
						fullName: existingCustomer.fullName,
						dni: existingCustomer.dni,
						phoneNumber: localPhone,
						location: existingCustomer.location,
						cityId: existingCustomer.cityId,
						cityName: existingCustomer.cityName
							? `${existingCustomer.cityName}${existingCustomer.regionName ? `, ${existingCustomer.regionName}` : ''}`
							: undefined,
						customerId: existingCustomer.id,
						personId: existingCustomer.personId,
					};
					flow.step = 'awaiting_confirmation';
					return await this.openai
						.generateReply({
							userMessage: text,
							intent: 'existing_customer_purchase_confirmation',
							cart: flow.items ?? session.cart,
							currency,
							purchaseFlowData: flow.collectedData,
						})
						.catch(
							() =>
								'Ya tengo sus datos de la vez pasada. ¿Seguimos con esos para el pago?',
						);
				} else {
					flow.collectedData = { phoneNumber: localPhone };
					flow.step = 'awaiting_customer_data';
					return await this.openai
						.generateReply({
							userMessage: text,
							intent: 'purchase_intent',
						})
						.catch(
							() =>
								'Claro. Para el pedido me regala su nombre completo y su cédula, por favor.',
						);
				}
			}
		}

		// ── Paso 1-3: recopilación de datos del cliente (reutiliza lógica común) ──
		const commonReply = await this.handleCommonCollectionSteps(
			flow,
			text,
			normalizedText,
			flow.items ?? session.cart ?? [],
			currency,
			'awaiting_purchase_confirmation',
			'purchaseFlowData',
			isoCode,
		);
		if (commonReply !== null) return commonReply;

		// ── Paso 4: confirmación de datos antes del pago ──
		if (flow.step === 'awaiting_confirmation') {
			const startsAffirmative =
				/^(si|sí|vale|ok|dale|claro|listo|perfecto|bueno|confirmo|de acuerdo|va|venga|correcto|todo bien|esta bien|nada)\b/i.test(
					normalizedText.trim(),
				);
			const hasCorrection =
				/\b(cambiar|cambio|cambia|corregir|corrige|modificar|modifica|pero|mal|error|falta|no es|en vez de|en lugar de|la cedula|el nombre|la direccion|el telefono|el numero)\b/i.test(
					normalizedText,
				);
			const looksLikeDniCorrection =
				!startsAffirmative && /\b\d{6,12}\b/.test(normalizedText);
			const isConfirm =
				startsAffirmative && !hasCorrection && !looksLikeDniCorrection;

			if (!isConfirm) {
				const correctionResult = await this.openai.extractQuoteCorrection(
					text,
					flow.collectedData ?? {},
				);
				let dataChanged = false;
				if (correctionResult.fullName) {
					flow.collectedData = {
						...flow.collectedData,
						fullName: correctionResult.fullName,
					};
					dataChanged = true;
				}
				if (correctionResult.dni) {
					flow.collectedData = {
						...flow.collectedData,
						dni: correctionResult.dni,
					};
					dataChanged = true;
				}
				if (correctionResult.phoneNumber) {
					flow.collectedData = {
						...flow.collectedData,
						phoneNumber: correctionResult.phoneNumber,
					};
					dataChanged = true;
				}
				if (correctionResult.location) {
					flow.collectedData = {
						...flow.collectedData,
						location: correctionResult.location,
					};
					dataChanged = true;
				}
				if (correctionResult.city) {
					const resolved = await this.resolveCity(
						correctionResult.city,
						isoCode,
					);
					if (resolved.city) {
						const city = resolved.city;
						flow.collectedData = {
							...flow.collectedData,
							cityId: city.id,
							cityName: `${city.name}, ${city.regionName}`,
						};
						dataChanged = true;
					} else if (resolved.candidates.length > 0) {
						flow.cityCandidates = resolved.candidates;
						flow.step = 'awaiting_city_selection';
						return this.cityQuestion(resolved.candidates);
					}
				}
				if (dataChanged) {
					return await this.openai
						.generateReply({
							userMessage: text,
							intent: 'awaiting_purchase_confirmation',
							cart: flow.items ?? session.cart,
							currency,
							purchaseFlowData: flow.collectedData,
							lastBotMessage: session.lastBotMessage ?? undefined,
						})
						.catch(() => 'Listo, quedó corregido. ¿Seguimos con estos datos?');
				}

				// Any other message (cart edits, product adds/removes) → let the normal pipeline handle it
				return null;
			}

			// Confirmado — generar items y total si no están aún
			if (!flow.items || flow.items.length === 0) {
				flow.items = session.cart ?? [];
			}
			if (flow.total == null) {
				flow.total = flow.items.reduce((sum, item) => {
					return (
						sum +
						(item.unitPrice ? parseFloat(item.unitPrice) * item.quantity : 0)
					);
				}, 0);
				flow.currency = currency;
			}

			return this.presentPayment({
				flow,
				session,
				phoneNumber,
				botPhoneNumberId,
				isoCode,
				currency,
			});
		}

		// ── Paso 5: confirmación de pago (compatibilidad sesiones anteriores) ──
		if (flow.step === 'awaiting_payment_confirmation') {
			// Transicionar directamente a awaiting_receipt
			flow.step = 'awaiting_receipt';
			return receiptReminder();
		}

		// ── Paso 6: esperando recibo ──
		// El comprobante (imagen o PDF) lo maneja MediaHandlerService. Un mensaje de
		// texto en este paso no se responde aquí: pasa al NLU con el pago abierto.
		// Así una pregunta recibe su respuesta, un cambio de medio de pago llega
		// por el slot paymentMethod y un cambio al pedido rehace el pago
		// (IntentHandlerService.handleWhileAwaitingReceipt). Antes, todo lo que no
		// fuera una palabra clave de medio de pago recibía "necesitamos el
		// comprobante".
		if (flow.step === 'awaiting_receipt') return null;

		return null;
	};

	/**
	 * Envía los datos para pagar el pedido del flujo y lo deja esperando el
	 * comprobante: QR de Bancolombia (CO) o datos de transferencia (EC), o el medio
	 * que el cliente pidió (tarjeta o Nequi). Genera una referencia nueva.
	 * `intro` reemplaza la frase inicial (p. ej. al rehacer el pago tras cambiar
	 * el pedido). Devuelve '' cuando ya envió el QR como imagen con su texto.
	 */
	presentPayment = async ({
		flow,
		session,
		phoneNumber,
		botPhoneNumberId,
		isoCode,
		currency,
		intro,
	}: {
		flow: PendingPurchaseFlow;
		session: UserSession;
		phoneNumber: string;
		botPhoneNumberId: string;
		isoCode: string;
		currency: string;
		intro?: string;
	}): Promise<string> => {
		// Mostrar QR de transferencia y esperar comprobante
		const paymentRef = crypto.randomUUID();
		flow.paymentRef = paymentRef;
		flow.paymentMethod = 'BANK_TRANSFER_RT';
		flow.step = 'awaiting_receipt';

		// Si al decidir pagar pidió tarjeta o Nequi, se le envía ese medio de una
		// vez: mostrarle el QR y esperar a que lo pida otra vez sobra.
		const preferred = flow.preferredPaymentMethod;
		if (preferred === 'card' || preferred === 'nequi') {
			const preferredReply = await this.paymentMethodReply(
				flow,
				preferred,
				isoCode,
				currency,
			);
			if (preferredReply) {
				if (!intro) return preferredReply;
				// La frase de apertura ya anuncia el link: sin su propio encabezado.
				const body = preferredReply.replace(/^Le dejo el link para pagar con tarjeta:\s*/, '');
				return `${intro}\n\n${body}`;
			}
		}

		const totalStr = formatPrice(String(flow.total), flow.currency ?? currency);

		if (isoCode === 'CO') {
			const caption =
				`${intro ?? 'Le dejo el QR para que haga la transferencia.'}\n\n` +
				`Total: ${totalStr}\n\n` +
				`Ref: ${paymentRef}\n\n` +
				receiptReminder();
			const sent = await this.sendBancolombiaQrImage(
				phoneNumber,
				botPhoneNumberId,
				caption,
			);
			if (sent) {
				session.lastBotMessage = caption;
				return '';
			}
			return caption;
		}

		const items = flow.items ?? [];
		const itemLines =
			items.length > 0
				? items
						.map(i => {
							const name = i.variantName
								? `${i.productName} – ${i.variantName}`
								: i.productName;
							return `  • ${i.quantity}x ${name}`;
						})
						.join('\n')
				: '';

		return (
			(intro ? `${intro}\n\n` : '') +
			`Estos son los datos para la transferencia:\n\n${ENV.PAYMENT_QR_EC_INFO}\n\n` +
			(itemLines ? `Pedido:\n${itemLines}\n\n` : '') +
			`Total: ${totalStr}\n\n` +
			`Ref: ${paymentRef}\n\n` +
			receiptReminder()
		);
	};

	/**
	 * Datos para pagar con el medio que pidió el cliente, en lugar del QR: link
	 * de Bold (CO) o PayPhone (EC) para tarjeta, o los datos de Nequi (solo CO).
	 * Devuelve null si ese medio no existe en el país de la línea.
	 */
	paymentMethodReply = async (
		flow: PendingPurchaseFlow,
		method: 'card' | 'nequi',
		isoCode: string,
		currency: string,
	): Promise<string | null> => {
		const totalStr = flow.total
			? formatPrice(String(flow.total), flow.currency ?? currency)
			: '';

		if (method === 'nequi') {
			if (isoCode !== 'CO') return null;
			flow.paymentMethod = 'NEQUI';
			return (
				`Para pagar por Nequi:\n\n${this.paymentLinkService.getNequiInfo()}\n\n` +
				`Concepto/Ref: ${flow.paymentRef}\n` +
				(totalStr ? `Total: ${totalStr}\n\n` : '') +
				receiptReminder()
			);
		}

		try {
			const ref = flow.paymentRef ?? crypto.randomUUID();
			const link =
				isoCode === 'CO'
					? await this.paymentLinkService.getBoldLink(
							flow.total ?? 0,
							flow.currency ?? currency,
							ref,
						)
					: await this.paymentLinkService.getPayPhoneLink(
							flow.total ?? 0,
							flow.currency ?? currency,
							ref,
						);
			flow.paymentMethod = isoCode === 'CO' ? 'BOLD' : 'PAYPHONE';
			flow.paymentLink = link;
			return (
				`Le dejo el link para pagar con tarjeta:\n\n🔗 ${link}\n\n` +
				`Ref: ${flow.paymentRef}\n` +
				(totalStr ? `Total: ${totalStr}\n\n` : '') +
				receiptReminder()
			);
		} catch {
			return 'Disculpe, no me cargó el link de pago en este momento. Si le sirve, puede pagar por transferencia o por Nequi.';
		}
	};
}
