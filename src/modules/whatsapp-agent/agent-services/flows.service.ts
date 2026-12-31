import crypto from 'crypto';
import { AiStateService } from './ai-state.service';
import fs from 'fs';
import path from 'path';
import { PersonModel } from '../../person/model';
import { CustomerModel } from '../../customer/model';
import { OpenAIService, type FlowReply } from '../openai.service';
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
	throwAiUnavailable,
} from '../utils';
import { ProductSearchService } from './product-search.service';
import { stripCallingCode, isFarewellOnly } from '../helpers/intent-detection';
import { mapCartToQuoteItems } from '../helpers/cart-helpers';
import { askPendingItems } from '../helpers/pending-items';
import { buildOutOfStockResolutionMessage } from '../helpers/product-helpers';
import {
	CartItem,
	CollectionFlow,
	GivenData,
	PendingPurchaseFlow,
	PendingQuoteFlow,
	UserSession,
} from '../types';
import { WhatsAppLogService } from '../logging/log.service';

type CityCandidate = { id: number; name: string; regionName: string };
/** Lo deja para después: el flujo sigue abierto con los datos que ya dio */
const LATER_REPLY = 'Claro, sin problema. Cuando quiera me escribe y seguimos.';

export type CheckoutKind = 'quote' | 'purchase';
/** Cómo abre el resumen: datos de antes, recién dados, corregidos, o cambió el pedido */
type ConfirmationOpening = 'known' | 'new' | 'corrected' | 'updated';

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
	 * Abre la cotización o la compra con todo lo que ya se sabe del cliente: lo que hay
	 * registrado y lo que escribió antes en el chat. Solo se le pide lo que falte.
	 */
	startCheckout = async (
		session: UserSession,
		phoneNumber: string,
		kind: CheckoutKind,
		isoCode: string,
		currency: string,
		items: CartItem[],
	): Promise<string> => {
		const localPhone = stripCallingCode(phoneNumber);
		const customer = await this.customerService.findByPhone(localPhone, isoCode);
		const collectedData: CollectionFlow['collectedData'] = customer
			? {
					fullName: customer.fullName,
					dni: customer.dni,
					phoneNumber: localPhone,
					location: customer.location,
					cityId: customer.cityId,
					cityName: customer.cityName
						? `${customer.cityName}${customer.regionName ? `, ${customer.regionName}` : ''}`
						: undefined,
					customerId: customer.id,
					personId: customer.personId,
				}
			: { phoneNumber: localPhone };
		const given = session.givenData ?? {};
		const quoteFlow: PendingQuoteFlow = { step: 'awaiting_customer_data', collectedData };
		const purchaseFlow: PendingPurchaseFlow = {
			step: 'awaiting_customer_data',
			collectedData,
			purchaseFromQuote: false,
			items: items.map(i => ({ ...i })),
			currency,
			preferredPaymentMethod: given.paymentMethod,
		};
		const flow: CollectionFlow = kind === 'quote' ? quoteFlow : purchaseFlow;
		session.pendingQuoteFlow = kind === 'quote' ? quoteFlow : null;
		session.pendingPurchaseFlow = kind === 'purchase' ? purchaseFlow : null;

		// "Soy Laura" no alcanza para una factura: el nombre del chat vale si es completo
		const chatName = session.collectedCustomerName;
		const { problem } = await this.applyData(
			session,
			flow,
			{
				...given,
				fullName:
					given.fullName ??
					(!customer && chatName?.trim().includes(' ') ? chatName : undefined),
				city: given.city ?? (customer?.cityId ? undefined : session.collectedCity),
			},
			isoCode,
		);
		return (
			problem ??
			this.nextStep(
				flow,
				kind,
				items,
				currency,
				customer && !given.fullName && !given.dni && !given.location ? 'known' : 'new',
				session.lastBotMessage,
			)
		);
	};

	/** Guarda los datos en el flujo y en la sesión. `problem`: lo que hay que aclarar de la ciudad. */
	private applyData = async (
		session: UserSession,
		flow: CollectionFlow,
		data: GivenData,
		isoCode: string,
	): Promise<{ changed: boolean; problem?: string }> => {
		const { city, dni, phoneNumber, location } = data;
		// "Soy Marta" no reemplaza el "Marta Ruiz" registrado: al facturar se guarda en su ficha
		const fullName =
			data.fullName?.trim().includes(' ') || !flow.collectedData?.fullName
				? data.fullName
				: undefined;
		const fresh = Object.fromEntries(
			Object.entries({ fullName, dni, phoneNumber, location }).filter(([, v]) => !!v),
		);
		flow.collectedData = { ...flow.collectedData, ...fresh };
		session.givenData = { ...session.givenData, ...fresh, ...(city ? { city } : {}) };
		const changed = Object.keys(fresh).length > 0;
		if (!city) return { changed };

		const resolved = await this.resolveCity(city, isoCode, true);
		if (resolved.city) {
			const { id, name, regionName } = resolved.city;
			flow.collectedData.cityId = id;
			flow.collectedData.cityName = `${name}, ${regionName}`;
			flow.cityCandidates = undefined;
			return { changed: true };
		}
		if (resolved.candidates.length > 0) {
			flow.cityCandidates = resolved.candidates;
			flow.step = 'awaiting_city_selection';
			return { changed: true, problem: this.cityQuestion(resolved.candidates) };
		}
		flow.step = 'awaiting_address';
		return {
			changed,
			problem: `No me aparece la ciudad "${city}". ¿Me la escribe de nuevo, por favor?`,
		};
	};

	/** Pasa al dato que falta, o al resumen para confirmar si ya están todos. */
	private nextStep = (
		flow: CollectionFlow,
		kind: CheckoutKind,
		items: CartItem[],
		currency: string,
		opening: ConfirmationOpening,
		recent = '',
	): string => {
		const { fullName, dni, location, cityId } = flow.collectedData ?? {};
		if (!fullName || !dni) flow.step = 'awaiting_customer_data';
		else if (!location || !cityId) flow.step = 'awaiting_address';
		else flow.step = 'awaiting_confirmation';
		return flow.step === 'awaiting_confirmation'
			? this.confirmationText(flow, kind, items, currency, opening)
			: this.pendingQuestion(flow, kind, recent);
	};

	/** El dato que falta o la confirmación pendiente, en una pregunta. */
	pendingQuestion = (
		flow: CollectionFlow,
		kind: CheckoutKind,
		recent = '',
	): string => {
		const { fullName, dni, location, cityId } = flow.collectedData ?? {};
		const what = kind === 'quote' ? 'la cotización' : 'el pedido';
		const fresh = (options: string[]): string => {
			const unused = options.filter(o => !recent.includes(o));
			return pickVariant(unused.length > 0 ? unused : options);
		};
		if (flow.step === 'awaiting_city_selection' && flow.cityCandidates?.length) {
			return this.cityQuestion(flow.cityCandidates);
		}
		if (flow.step === 'awaiting_confirmation') {
			return kind === 'quote'
				? '¿Le armo la cotización con esos datos?'
				: '¿Le paso los datos para el pago?';
		}
		if (!fullName || !dni) {
			const missing =
				!fullName && !dni
					? 'su nombre completo y su cédula'
					: !fullName
						? 'su nombre completo'
						: 'su número de cédula';
			return fresh([
				`Para ${what} me regala por favor ${missing}.`,
				`¿Me regala ${missing} para ${what}, por favor?`,
			]);
		}
		if (location) return '¿Y en qué ciudad le hacemos la entrega, por favor?';
		const missing = cityId ? 'la dirección' : 'la dirección y la ciudad';
		return fresh([
			`¿Me regala por favor ${missing} de entrega?`,
			`Para ${what} me falta ${missing} de entrega, ¿${cityId ? 'me la' : 'me las'} regala por favor?`,
		]);
	};

	/** El resumen que el cliente confirma. Lo escribe el código: son datos y precios. */
	confirmationText = (
		flow: CollectionFlow,
		kind: CheckoutKind,
		items: CartItem[],
		currency: string,
		opening: ConfirmationOpening,
	): string => {
		const { fullName, dni, location, cityName } = flow.collectedData ?? {};
		const intro = {
			known: 'Ya tengo sus datos de la vez pasada:',
			new: 'Le quedaría así:',
			corrected: 'Listo, ya quedó corregido:',
			updated: 'Entonces le quedaría así:',
		}[opening];
		const lines = items.map(i => {
			const name = i.variantName ? `${i.productName} ${i.variantName}` : i.productName;
			return `- ${i.quantity}x ${name}${i.unitPrice ? ` = ${formatPrice(String(Number(i.unitPrice) * i.quantity), i.currency)}` : ''}`;
		});
		const total = items.reduce(
			(sum, i) => sum + (i.unitPrice ? Number(i.unitPrice) * i.quantity : 0),
			0,
		);
		return [
			intro,
			`Nombre: ${fullName}\nCédula: ${dni}\nDirección: ${location}\nCiudad: ${cityName}`,
			`Pedido:\n${lines.join('\n')}`,
			`Total: ${formatPrice(String(total), currency)}`,
			kind === 'quote'
				? '¿Está todo bien para armarle la cotización?'
				: '¿Está todo bien para pasarle los datos del pago?',
		].join('\n\n');
	};

	/**
	 * La respuesta del cliente mientras da sus datos o confirma. Devuelve null cuando
	 * pide o pregunta otra cosa: la atiende el camino de siempre y el flujo sigue abierto.
	 * 'confirmed' es que aceptó el resumen.
	 */
	private handleCollectionReply = async (
		session: UserSession,
		flow: CollectionFlow,
		kind: CheckoutKind,
		text: string,
		normalizedText: string,
		reply: FlowReply,
		items: CartItem[],
		currency: string,
		isoCode: string,
	): Promise<string | null> => {
		const recent = session.lastBotMessage ?? '';
		const next = (opening: ConfirmationOpening): string => {
			const text = this.nextStep(flow, kind, items, currency, opening, recent);
			const open = session.openOrder;
			if (!open || flow.step !== 'awaiting_confirmation') return text;
			// Ya están los datos, pero le faltan productos por definir: primero eso
			session.pendingQuoteFlow = null;
			session.pendingPurchaseFlow = null;
			session.checkoutAfterAnswer = kind === 'quote' ? 'request_quote' : 'purchase_intent';
			session.awaitsOrderAnswer = true;
			return `Gracias, ya tengo sus datos.\n\n${askPendingItems(session, open.items, currency, false, '', true)}`;
		};

		if (flow.step === 'awaiting_city_selection' && !reply.otraCosa) {
			const selected = this.pickCityCandidate(flow.cityCandidates ?? [], normalizedText);
			if (selected) {
				flow.collectedData = {
					...flow.collectedData,
					cityId: selected.id,
					cityName: `${selected.name}, ${selected.regionName}`,
				};
				session.givenData = { ...session.givenData, city: `${selected.name} ${selected.regionName}` };
				flow.cityCandidates = undefined;
				return next('new');
			}
		}

		const wasConfirming = flow.step === 'awaiting_confirmation';
		if (reply.daDatos) {
			const data = await this.openai
				.extractOrderData(text, recent)
				.catch(throwAiUnavailable);
			const { changed, problem } = await this.applyData(session, flow, data, isoCode);
			if (reply.otraCosa) return null;
			if (problem) return problem;
			if (changed) return next(wasConfirming ? 'corrected' : 'new');
			return wasConfirming ? '¿Qué dato le corrijo?' : next('new');
		}
		if (reply.otraCosa) return null;
		if (wasConfirming) return reply.rechaza ? '¿Qué le corrijo?' : null;
		return reply.acepta ? next('new') : null;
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
		const answersOrder = !!session.awaitsOrderAnswer;
		session.awaitsOrderAnswer = false;
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

		const reply = await this.openai.readFlowReply(text, session.lastBotMessage ?? '');
		if (reply.medioDePago) {
			session.givenData = { ...session.givenData, paymentMethod: reply.medioDePago };
		}
		// "Sí" a "¿se lo incluyo?" habla del producto, no de los datos
		if (answersOrder && !reply.daDatos) return null;
		if (reply.aplaza && !reply.cancela && !reply.otraCosa && !reply.daDatos) {
			return LATER_REPLY;
		}
		if (reply.cancela && !reply.otraCosa) {
			session.pendingQuoteFlow = null;
			return pickVariant([
				'Listo, dejamos la cotización ahí. Si más adelante la necesita, me escribe.',
				'Entendido, no hay problema. Cuando quiera retomarla, aquí estoy.',
			]);
		}

		// Si el cliente agradece en medio del flujo, reconocer y retomar el paso actual
		if (isFarewellOnly(normalizedText) && !reply.acepta) {
			return `Con gusto. ${this.pendingQuestion(flow, 'quote')}`;
		}

		const confirms =
			flow.step === 'awaiting_confirmation' &&
			reply.acepta &&
			!reply.otraCosa &&
			!reply.daDatos;
		if (!confirms) {
			return this.handleCollectionReply(
				session,
				flow,
				'quote',
				text,
				normalizedText,
				reply,
				session.cart ?? [],
				currency,
				session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO',
			);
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
			session.quotedCart = session.cart;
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

		// ── Esperando comprobante ──
		// El comprobante (imagen o PDF) lo maneja MediaHandlerService. Un mensaje de
		// texto en este paso no se responde aquí: pasa al NLU con el pago abierto. Así
		// una pregunta recibe su respuesta, un cambio de medio de pago llega por el slot
		// paymentMethod y un cambio al pedido rehace el pago
		// (IntentHandlerService.handleWhileAwaitingReceipt).
		if (flow.step === 'awaiting_receipt') {
			return isFarewellOnly(normalizedText)
				? `Con gusto. ${receiptReminder()}`
				: null;
		}

		const answersOrder = !!session.awaitsOrderAnswer;
		session.awaitsOrderAnswer = false;
		const reply = await this.openai.readFlowReply(text, session.lastBotMessage ?? '');
		if (reply.medioDePago) flow.preferredPaymentMethod = reply.medioDePago;
		if (answersOrder && !reply.daDatos) return null;
		if (reply.aplaza && !reply.cancela && !reply.otraCosa && !reply.daDatos) {
			return LATER_REPLY;
		}
		if (reply.cancela && !reply.otraCosa) {
			session.pendingPurchaseFlow = null;
			return pickVariant([
				'Entendido, no hay problema. Si más adelante necesita algo, me escribe.',
				'Listo, lo dejamos así entonces. Cuando quiera retomarlo, aquí estoy.',
			]);
		}
		const acceptsOnly = reply.acepta && !reply.otraCosa && !reply.daDatos;

		// ── Paso 0b: resolución de ítems sin stock suficiente ──
		if (flow.step === 'awaiting_out_of_stock_resolution') {
			const blockedCtx = flow.blockedItemsContext ?? [];

			// Detectar si el cliente pide una alternativa por nombre
			const chosen = blockedCtx
				.flatMap(blocked => blocked.alternatives.map(variant => ({ blocked, variant })))
				.find(({ variant }) => {
					const name = normalizeText(variant.name);
					const words = name.split(/\s+/).filter(w => w.length > 2);
					return (
						normalizedText.includes(name) ||
						(words.length > 0 && words.every(w => normalizedText.includes(w)))
					);
				});
			// Pide o pregunta otra cosa: lo agotado sigue por resolver, no se descarta callado
			if (!chosen && (reply.otraCosa || (!reply.acepta && !reply.rechaza))) return null;
			// "No" a "ya no me queda, ¿seguimos sin eso?": no quiere seguir así
			if (!chosen && !reply.acepta && blockedCtx.every(b => b.availableStock === 0)) {
				session.pendingPurchaseFlow = null;
				session.cart = [...(flow.items ?? [])];
				return 'Claro. ¿Qué le cambio o qué le agrego al pedido?';
			}

			const items = [...(flow.items ?? [])];
			if (chosen) {
				const { item } = chosen.blocked;
				const entry = session.lastProductList
					?.find(p => p.productId === item.productId)
					?.variants.find(v => v.variantId === chosen.variant.variantId);
				items.push({
					...item,
					productVariantId: chosen.variant.variantId,
					variantName: chosen.variant.name,
					stockItemId: entry?.stockItemId ?? null,
					quantity: Math.min(item.quantity, chosen.variant.stock),
					unitPrice: chosen.variant.unitPrice,
				});
				// Los demás agotados se siguen preguntando: no se quitan callados
				const others = blockedCtx.filter(b => b !== chosen.blocked);
				if (others.length > 0) {
					flow.items = items;
					flow.blockedItemsContext = others;
					return `Listo, le incluyo ${item.productName} ${chosen.variant.name}.\n\n${buildOutOfStockResolutionMessage(others)}`;
				}
			} else if (reply.acepta) {
				for (const { item, availableStock } of blockedCtx) {
					if (availableStock > 0) items.push({ ...item, quantity: availableStock });
				}
			}
			session.cart = items;
			if (items.length === 0) {
				session.pendingPurchaseFlow = null;
				return 'Listo, eso no se lo incluyo. ¿Le ayudo con otra cosa?';
			}
			session.givenData = {
				...session.givenData,
				paymentMethod: flow.preferredPaymentMethod,
			};
			return this.startCheckout(session, phoneNumber, 'purchase', isoCode, currency, items);
		}

		// ── Paso 0: confirmar si procede desde la cotización existente ──
		if (flow.step === 'awaiting_quote_confirmation') {
			if (acceptsOnly) {
				return this.presentQuotePurchasePayment(
					session,
					phoneNumber,
					botPhoneNumberId,
					countryInfo,
				);
			}
			// Corrige un dato: la cotización ya no sirve, la compra sigue con el dato nuevo
			if (reply.daDatos && !reply.otraCosa && session.quotedCart?.length) {
				session.cart = session.quotedCart;
				session.lastQuoteId = undefined;
				session.lastQuoteSerial = undefined;
				Object.assign(flow, {
					step: 'awaiting_confirmation',
					items: session.cart.map(i => ({ ...i })),
					total: undefined,
					purchaseFromQuote: false,
					quoteId: undefined,
					quoteSerial: undefined,
				});
			} else if (reply.rechaza && !reply.otraCosa) {
				session.pendingPurchaseFlow = null;
				return pickVariant([
					'Claro, sin problema. Ahí le queda la cotización; cuando quiera pagar, me escribe.',
					'Listo, no hay afán. Cuando se decida, me escribe y le paso los datos para el pago.',
				]);
			} else {
				if (isFarewellOnly(normalizedText)) {
					return 'Con gusto. ¿Le paso los datos para pagar lo de la cotización?';
				}
				return null;
			}
		}

		// ── Pasos 1-4: datos del cliente y confirmación ──
		if (flow.step !== 'awaiting_payment_confirmation') {
			if (isFarewellOnly(normalizedText) && !reply.acepta) {
				return `Con gusto. ${this.pendingQuestion(flow, 'purchase')}`;
			}
			if (flow.step !== 'awaiting_confirmation' || !acceptsOnly) {
				return this.handleCollectionReply(
					session,
					flow,
					'purchase',
					text,
					normalizedText,
					reply,
					flow.items ?? session.cart ?? [],
					currency,
					isoCode,
				);
			}

			// Confirmado: el total sale de los ítems que acaba de ver
			if (!flow.items?.length) flow.items = session.cart ?? [];
			flow.total = flow.items.reduce(
				(sum, i) => sum + (i.unitPrice ? parseFloat(i.unitPrice) * i.quantity : 0),
				0,
			);
			flow.currency = currency;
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
