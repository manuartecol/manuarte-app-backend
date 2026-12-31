import { getSession, saveSession } from '../session.store';
import { getLineByPhoneNumberId } from '../lines';
import { ENV } from '../../../config/env';
import { WhatsAppService } from '../../whatsapp/service';
import { QuoteService } from '../../quote/service';
import { CountryService } from './country.service';
import { AiStateService } from './ai-state.service';
import { BillingService } from '../../billing/service';
import { BillingStatus, PaymentMethod } from '../../billing/types';
import { isStaffAvailable } from '../utils';
import { UserSession } from '../types';
import { OpenAIService } from '../openai.service';
import { receiptProblem, ReceiptReading } from '../helpers/receipt';
import { StockItemModel } from '../../stock-item/model';
import { ProductVariantModel } from '../../product-variant/model';

type SendReplyFn = (
	to: string,
	botPhoneNumberId: string,
	text: string,
) => Promise<unknown>;

type LeaveMediaToStaffFn = (
	phoneNumber: string,
	botPhoneNumberId: string,
	label: string,
) => Promise<void>;

type LeaveReceiptToStaffFn = (
	phoneNumber: string,
	botPhoneNumberId: string,
	error: unknown,
) => Promise<void>;

export class MediaHandlerService {
	constructor(
		private countryService: CountryService,
		private quoteService: QuoteService,
		private whatsAppService: WhatsAppService,
		private sendReply: SendReplyFn,
		private billingService: BillingService,
		private aiStateService: AiStateService,
		private leaveMediaToStaff: LeaveMediaToStaffFn,
		private openai: OpenAIService,
		private leaveReceiptToStaff: LeaveReceiptToStaffFn,
	) {}

	handleIncomingImage = (
		phoneNumber: string,
		botPhoneNumberId: string,
		mediaId: string,
		mediaType: 'image' | 'document',
		label: string,
		processingQueue: Map<string, Promise<void>>,
	): Promise<void> => {
		// Misma clave que el agente (<phoneNumberId>:<teléfono>): comparten Map,
		// así que un comprobante y un texto del mismo cliente en la misma línea
		// se siguen procesando en serie, y dos líneas no se bloquean entre sí.
		const key = `${botPhoneNumberId}:${phoneNumber}`;
		const prev = processingQueue.get(key);
		let resolveCurrent!: () => void;
		const current = new Promise<void>(resolve => {
			resolveCurrent = resolve;
		});
		processingQueue.set(key, current);
		const run = async () => {
			if (prev) await prev;
			try {
				await this.doHandleIncomingImage(
					phoneNumber,
					botPhoneNumberId,
					mediaId,
					mediaType,
					label,
				);
			} finally {
				resolveCurrent();
				if (processingQueue.get(key) === current) {
					processingQueue.delete(key);
				}
			}
		};
		return run();
	};

	private doHandleIncomingImage = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		mediaId: string,
		mediaType: 'image' | 'document',
		label: string,
	): Promise<void> => {
		// Segunda comprobación: la media llega por una vía propia y se procesa en
		// cola, así que un empleado puede haber tomado la conversación entre la
		// recepción y este punto. Procesar un comprobante aquí generaría una
		// factura mientras una persona ya está atendiendo el caso.
		if (await this.aiStateService.isPaused(botPhoneNumberId, phoneNumber)) {
			console.log(
				`[WhatsApp Agent] Media from ${phoneNumber} skipped: a human is handling the conversation.`,
			);
			await this.leaveMediaToStaff(phoneNumber, botPhoneNumberId, label);
			return;
		}

		const session: UserSession = await getSession(botPhoneNumberId, phoneNumber);

		const step = session.pendingPurchaseFlow?.step;
		if (
			step !== 'awaiting_receipt' &&
			step !== 'awaiting_payment_confirmation'
		) {
			await this.leaveMediaToStaff(phoneNumber, botPhoneNumberId, label);
			return;
		}

		const flow = session.pendingPurchaseFlow!;
		const line = getLineByPhoneNumberId(botPhoneNumberId);
		const countryInfo = line
			? await this.countryService.resolveForLine(line)
			: null;

		const shopId =
			flow.quoteShopId ??
			session.lastCountryInfo?.shopId ??
			countryInfo?.shopId ??
			'';
		const stockId =
			flow.quoteStockId ??
			session.lastCountryInfo?.stockIds?.[0] ??
			countryInfo?.stockIds?.[0] ??
			'';

		console.log(
			`[WhatsApp Agent] Receipt received: phoneNumber=${phoneNumber}, shopId=${shopId}, stockId=${stockId}, itemCount=${flow.items?.length ?? 0}, quoteId=${flow.quoteId ?? 'N/A'}`,
		);

		let receipt: ReceiptReading;
		try {
			receipt = await this.openai.readReceipt(
				await this.whatsAppService.downloadMedia(mediaId, botPhoneNumberId),
			);
		} catch (error) {
			// Sin poder leerlo no se sabe si es un pago: tampoco se le dice que lo sea
			console.error('[WhatsApp Agent] Could not read receipt:', error);
			await this.leaveMediaToStaff(phoneNumber, botPhoneNumberId, label);
			return;
		}
		if (receipt.tipo === 'otro') {
			await this.leaveMediaToStaff(phoneNumber, botPhoneNumberId, label);
			return;
		}

		const problem = receiptProblem(receipt, {
			total: flow.total,
			currency: flow.currency ?? 'USD',
			isoCode: line?.isoCode ?? 'CO',
		});
		if (problem) {
			await this.closePurchase(session, botPhoneNumberId, phoneNumber);
			await this.leaveReceiptToStaff(phoneNumber, botPhoneNumberId, `Receipt: ${problem}`);
			return;
		}

		// Enriquecer items: para items con productVariantId pero sin stockItemId, buscar stockItemId
		const enrichedItems = await Promise.all(
			(flow.items ?? []).map(async item => {
				if (!item.stockItemId && item.productVariantId && stockId) {
					try {
						const si = await StockItemModel.findOne({
							where: { stockId, active: true },
							include: [
								{
									model: ProductVariantModel,
									as: 'productVariants',
									where: { id: item.productVariantId },
									required: true,
									attributes: [],
									through: { attributes: [] },
								},
							],
							attributes: ['id'],
						});
						if (si) {
							return { ...item, stockItemId: si.getDataValue('id') as string };
						}
					} catch (e) {
						console.error('[WhatsApp Agent] Error looking up stockItemId:', e);
					}
				}
				return item;
			}),
		);

		// Intentar crear la factura automáticamente si los ítems tienen los IDs necesarios
		const validItems = enrichedItems.filter(
			i => i.stockItemId && i.productVariantId,
		);
		const allItemsValid =
			validItems.length > 0 && validItems.length === enrichedItems.length;

		// Leer el comprobante toma segundos: un vendedor pudo tomar el chat mientras tanto
		if (await this.aiStateService.isPaused(botPhoneNumberId, phoneNumber)) {
			await this.leaveMediaToStaff(phoneNumber, botPhoneNumberId, label);
			return;
		}

		let billSerial: string | undefined;
		let billingError: unknown = 'Billing skipped: incomplete order data';
		if (!(await this.aiStateService.claimReceipt(botPhoneNumberId, receipt.referencia!))) {
			billingError = 'Receipt: reference already used';
		} else if (allItemsValid && shopId && stockId && flow.paymentRef) {
			try {
				const billingResult = await this.billingService.create({
					billingData: {
						shopId,
						stockId,
						status: BillingStatus.PAID,
						payments: [
							{
								paymentMethod: (flow.paymentMethod ??
									'BANK_TRANSFER_RT') as PaymentMethod,
								amount: flow.total ?? 0,
								paymentReference: flow.paymentRef,
							},
						],
						subtotal: flow.total ?? 0,
						discountType: 'FIXED',
						discount: 0,
						shipping: '0',
						comments: 'Pedido realizado por WhatsApp',
						currency: flow.currency ?? 'USD',
						requestedBy: ENV.AGENT_SYSTEM_USER_ID,
						clientRequestId: flow.paymentRef,
						...(flow.quoteId ? { quoteId: flow.quoteId } : {}),
						items: validItems.map(i => ({
							stockItemId: i.stockItemId!,
							productVariantId: i.productVariantId!,
							billingId: '',
							stockId,
							name: i.variantName
								? `${i.productName} ${i.variantName}`
								: i.productName,
							quantity: i.quantity,
							price: parseFloat(i.unitPrice ?? '0'),
							totalPrice: parseFloat(i.unitPrice ?? '0') * i.quantity,
							currency: (i.currency ?? flow.currency ?? 'USD') as 'COP' | 'USD',
						})),
					},
					customerData: {
						fullName: flow.collectedData?.fullName ?? '',
						dni: flow.collectedData?.dni ?? '',
						email: '',
						phoneNumber: flow.collectedData?.phoneNumber ?? phoneNumber,
						location: flow.collectedData?.location ?? '',
						cityId: String(flow.collectedData?.cityId ?? ''),
						customerId: flow.collectedData?.customerId,
						personId: flow.collectedData?.personId,
					},
				});
				billSerial = billingResult.newBilling?.serialNumber;
				console.log(
					`[WhatsApp Agent] Billing created: serial=${billSerial}, receipt=${mediaType}:${mediaId}`,
				);
			} catch (billingErr) {
				console.error('[WhatsApp Agent] Error creating billing:', billingErr);
				billingError = billingErr;
			}
		} else if (!allItemsValid) {
			const itemDetails = enrichedItems
				.map(
					i =>
						`{name=${i.productName}, variantId=${i.productVariantId || 'MISSING'}, stockItemId=${i.stockItemId || 'MISSING'}}`,
				)
				.join(', ');
			console.warn(
				`[WhatsApp Agent] Skipping billing: allItemsValid=false. stockId=${stockId}, shopId=${shopId}, quoteId=${flow.quoteId ?? 'N/A'}, items=[${itemDetails}]`,
			);
		}

		// Sin factura no hay compra confirmada: lo resuelve un vendedor
		if (!billSerial) {
			await this.closePurchase(session, botPhoneNumberId, phoneNumber);
			await this.leaveReceiptToStaff(phoneNumber, botPhoneNumberId, billingError);
			return;
		}

		// El aviso de pedido nuevo a la tienda se retiró: con Coexistence el
		// personal ya ve el comprobante y la confirmación en este mismo chat, y
		// la línea del agente es la propia tienda, así que el aviso se enviaría a
		// sí misma. Queda pendiente decidir cómo avisar de una venta hecha por la
		// IA sin duplicar lo que ya está a la vista.

		// Eliminar cotización si se creó la factura exitosamente
		if (flow.quoteId) {
			await this.quoteService
				.delete(flow.quoteId)
				.catch(e =>
					console.error(
						'[WhatsApp Agent] Error deleting quote after billing:',
						e,
					),
				);
			console.log(
				`[WhatsApp Agent] Quote ${flow.quoteId} deleted after billing ${billSerial}`,
			);
		}

		// Marca la compra como recién completada: el cierre/saludo siguiente debe sonar a
		// "gracias por su compra / un gusto atenderlo", no a "me avisa cualquier cosa".
		session.lastPurchaseAt = Date.now();

		await this.closePurchase(session, botPhoneNumberId, phoneNumber);

		// Sin citar el horario: en un festivo o un domingo se contradiría.
		const offHoursNote = !isStaffAvailable(line?.isoCode)
			? '\n\n⏰ En este momento nuestro equipo no está disponible, pero recibirá su pedido y le contactará apenas vuelva a atender.'
			: '';

		const reply =
			`✅ ¡Comprobante recibido! Nuestro equipo lo verificará y le confirmará el pedido en breve.` +
			`\n\n📦 *Nota importante*: El flete (envío) no está incluido en el pago. Nuestro equipo se pondrá en contacto con usted para coordinar el envío y confirmar el costo.` +
			offHoursNote +
			`\n\n¡Gracias por su compra! 🎉`;

		await this.sendReply(phoneNumber, botPhoneNumberId, reply);
	};

	/**
	 * El cliente ya pagó: ni el pedido ni la cotización se le vuelven a ofrecer, aunque
	 * la factura la termine haciendo un vendedor.
	 */
	private closePurchase = async (
		session: UserSession,
		botPhoneNumberId: string,
		phoneNumber: string,
	): Promise<void> => {
		session.pendingPurchaseFlow = null;
		session.cart = [];
		session.lastQuoteId = undefined;
		session.lastQuoteSerial = undefined;
		session.quotedCart = undefined;
		await saveSession(botPhoneNumberId, phoneNumber, session);
	};
}
