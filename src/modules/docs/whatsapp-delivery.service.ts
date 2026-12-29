import axios from 'axios';
import { ENV } from '../../config/env';
import { WhatsAppService } from '../whatsapp/service';
import { WhatsAppLogService } from '../whatsapp-agent/logging/log.service';
import type { WhatsAppAgentService } from '../whatsapp-agent/service';
import { getRegisteredLines, WhatsAppLine } from '../whatsapp-agent/lines';
import { normalizePhone } from '../whatsapp-agent/helpers/phone-access';
import { formatCurrency } from './utils';

type DocKind = 'quote' | 'billing';

export interface DocDelivery {
	kind: DocKind;
	countryIsoCode: string;
	/** Teléfono del cliente con indicativo, en cualquier formato. */
	recipientPhone: string;
	buffer: Buffer;
	filename: string;
	serialNumber: string;
	customerName: string;
	total: number;
}

const TEMPLATE_BY_KIND: Record<DocKind, string> = {
	quote: 'send_quote',
	billing: 'send_billing',
};

type CaptionByKind = Record<
	DocKind,
	(name: string, serial: string, total: string) => string
>;

/**
 * Texto para retomar el contacto por la línea, dentro de la ventana de 24 h
 * pero sin una conversación en curso. Es el mismo de las plantillas
 * `send_quote` y `send_billing` del WABA del agente, para que el cliente reciba
 * igual el documento con o sin plantilla. Si se cambia una plantilla en Meta,
 * hay que cambiarlo aquí también.
 */
const FORMAL_CAPTION: CaptionByKind = {
	quote: (name, serial, total) =>
		`Hola *${name}*, 👋\n\n` +
		`Le compartimos la cotización *#${serial}*\n\n` +
		`💰 Total: *${total}*\n\n` +
		'Si tiene alguna pregunta o desea realizar el pedido, responda a este mensaje.',
	billing: (name, serial, total) =>
		`Hola *${name}*, 👋\n\n` +
		`Le enviamos la factura *#${serial}* de su compra.\n\n` +
		`💰 Total: *${total}*\n\n` +
		'Gracias por su preferencia. Si tiene alguna pregunta, responda a este mensaje.',
};

/**
 * Texto en medio de una conversación: sin saludo ni invitación a responder, que
 * ahí suenan fuera de contexto.
 */
const CHAT_CAPTION: CaptionByKind = {
	quote: (_name, serial, total) =>
		`Le comparto la cotización *#${serial}*. Total: *${total}*`,
	billing: (_name, serial, total) =>
		`Le comparto la factura *#${serial}*. Total: *${total}*. ¡Gracias por su compra!`,
};

/** Tiempo desde el último mensaje del chat en que se considera en curso. */
const ACTIVE_CHAT_MS = 2 * 60 * 60 * 1000;

const NO_NAME_GREETING = 'estimado cliente';

/**
 * Nombre para el saludo en la conversación de la línea: solo el primer nombre,
 * con mayúscula inicial, como saluda Gema. El panel lo entrega en mayúsculas
 * ("CARLOS HERNANDEZ"), que en un chat se lee como un grito. El consumidor
 * final no llega aquí, porque no tiene teléfono. El saludo neutro es solo una
 * defensa ante un nombre vacío: Meta no acepta una variable vacía.
 */
const greetingName = (customerName: string): string => {
	const first = customerName.trim().split(/\s+/)[0] ?? '';
	if (!first) {
		return NO_NAME_GREETING;
	}
	return (
		first.charAt(0).toLocaleUpperCase('es') +
		first.slice(1).toLocaleLowerCase('es')
	);
};

/**
 * Países cuyos documentos salen por la línea del agente. Ecuador sigue por el
 * número de documentos hasta que su línea esté conectada y tenga plantillas.
 */
const LINE_DELIVERY_COUNTRIES = new Set(['CO']);

/**
 * Ventana de atención de Meta: 24 h desde el último mensaje del cliente, en la
 * que se puede escribir sin plantilla. Se dejan 10 min de margen porque el log
 * registra el mensaje un poco después de que el cliente lo envía.
 */
const CUSTOMER_WINDOW_MS = 24 * 60 * 60 * 1000 - 10 * 60 * 1000;

/** Meta: mensaje libre fuera de la ventana de 24 h. */
const OUTSIDE_WINDOW_ERROR = 131047;

const metaErrorCode = (error: unknown): number | null => {
	if (!axios.isAxiosError(error)) return null;
	const code = error.response?.data?.error?.code;
	return typeof code === 'number' ? code : null;
};

/**
 * Errores 132xxx: la plantilla no existe, está pausada o desactivada, o sus
 * variables no coinciden en el WABA de la línea.
 */
const isTemplateError = (error: unknown): boolean => {
	const code = metaErrorCode(error);
	return code !== null && code >= 132000 && code < 133000;
};

/**
 * Entrega por WhatsApp de una cotización o factura enviada desde el panel.
 *
 * Con la línea del país registrada, el documento sale por esa línea, en la
 * misma conversación que el cliente tiene con Gema: directo si la ventana de
 * 24 h está abierta, con plantilla si no. Luego la IA se pausa en esa
 * conversación, como cuando un vendedor escribe desde la app. Sin línea, o si
 * la plantilla de la línea no está disponible, sale por el número de
 * documentos, como antes, y solo entonces la tienda recibe una copia: lo que
 * sale por la línea ya queda en su propio chat.
 */
export class DocsWhatsAppDeliveryService {
	private whatsAppService;
	private logService;
	private agentService;

	constructor(
		whatsAppService: WhatsAppService,
		logService: WhatsAppLogService,
		agentService: WhatsAppAgentService,
	) {
		this.whatsAppService = whatsAppService;
		this.logService = logService;
		this.agentService = agentService;
	}

	deliver = async (doc: DocDelivery): Promise<void> => {
		const line = LINE_DELIVERY_COUNTRIES.has(doc.countryIsoCode)
			? getRegisteredLines().find(l => l.isoCode === doc.countryIsoCode)
			: undefined;

		if (line && (await this.sendThroughLine(line, doc))) return;

		const mediaId = await this.whatsAppService.uploadMedia(
			doc.buffer,
			doc.filename,
		);
		await this.whatsAppService.sendTemplate(
			doc.recipientPhone,
			mediaId,
			this.templateParams(doc),
		);
		this.sendShopCopy(doc, mediaId);
	};

	/**
	 * Devuelve false cuando el documento debe salir por el número de documentos:
	 * la plantilla de la línea no está disponible, o la línea tiene las
	 * plantillas apagadas y la ventana de 24 h está cerrada. Cualquier otro fallo
	 * sube, igual que antes: el vendedor debe saber que no llegó.
	 */
	private sendThroughLine = async (
		line: WhatsAppLine,
		doc: DocDelivery,
	): Promise<boolean> => {
		const phone = normalizePhone(doc.recipientPhone);
		const name = greetingName(doc.customerName);

		const lastCustomerAt = await this.logService.getLastCustomerMessageAt(
			phone,
			line.phoneNumberId,
		);
		const windowOpen =
			!!lastCustomerAt &&
			Date.now() - lastCustomerAt.getTime() < CUSTOMER_WINDOW_MS;

		if (!windowOpen && !line.templatesEnabled) {
			console.log(
				`[Docs WhatsApp] Templates off on line ${line.isoCode} and window closed for ${phone}; using the documents number.`,
			);
			return false;
		}

		const mediaId = await this.whatsAppService.uploadMedia(
			doc.buffer,
			doc.filename,
			line.phoneNumberId,
		);

		let messageId: string | null = null;
		let sent = false;

		if (windowOpen) {
			const lastActivityAt = await this.logService.getLastActivityAt(
				phone,
				line.phoneNumberId,
			);
			const isActiveChat =
				!!lastActivityAt &&
				Date.now() - lastActivityAt.getTime() < ACTIVE_CHAT_MS;
			const caption = (isActiveChat ? CHAT_CAPTION : FORMAL_CAPTION)[doc.kind](
				name,
				doc.serialNumber,
				formatCurrency(doc.total),
			);

			try {
				messageId = await this.whatsAppService.sendDocument(
					phone,
					mediaId,
					line.phoneNumberId,
					doc.filename,
					caption,
				);
				sent = true;
			} catch (error) {
				// El log puede creer abierta una ventana que Meta ya cerró: se
				// reintenta con plantilla en vez de fallar.
				if (metaErrorCode(error) !== OUTSIDE_WINDOW_ERROR) throw error;
				console.warn(
					`[Docs WhatsApp] Window closed for ${phone} on line ${line.isoCode}; retrying with template.`,
				);
			}
		}

		// Meta cerró la ventana antes de lo que dice el log y la línea no puede
		// usar plantillas: mismo camino que con la ventana cerrada.
		if (!sent && !line.templatesEnabled) return false;

		if (!sent) {
			try {
				messageId = await this.whatsAppService.sendTemplate(
					phone,
					mediaId,
					this.templateParams(doc, name),
					line.phoneNumberId,
				);
			} catch (error) {
				if (!isTemplateError(error)) throw error;
				console.error(
					`[Docs WhatsApp] Template ${TEMPLATE_BY_KIND[doc.kind]} unavailable on line ${line.isoCode}; falling back to the documents number.`,
				);
				this.logService
					.logError({
						context: 'docsDelivery:templateUnavailable',
						error,
						phoneNumber: phone,
						botPhoneNumberId: line.phoneNumberId,
					})
					.catch(e =>
						console.error('[Docs WhatsApp] Failed to save error log:', e),
					);
				return false;
			}
		}

		await this.agentService.recordStaffSend({
			line,
			customerPhone: phone,
			messageId,
			text: `[Documento] ${doc.filename}`,
			intent: 'human_document',
		});
		return true;
	};

	/**
	 * Copia a la tienda por el número de documentos. Va aparte y sin esperar:
	 * su fallo no afecta al cliente.
	 */
	private sendShopCopy = (doc: DocDelivery, mediaId: string): void => {
		const shopPhone =
			doc.countryIsoCode === 'CO'
				? ENV.SHOP_NOTIFY_CO_PHONE
				: ENV.SHOP_NOTIFY_EC_PHONE;
		if (!shopPhone) return;

		this.whatsAppService
			.sendTemplate(shopPhone, mediaId, this.templateParams(doc))
			.catch(err =>
				console.error('Error sending WhatsApp to shop:', err.message),
			);
	};

	/**
	 * Por la línea, `customerName` es el saludo (`greetingName`). Por el número
	 * de documentos y en la copia a la tienda se mantiene el nombre completo en
	 * mayúsculas, como siempre.
	 */
	private templateParams = (
		doc: DocDelivery,
		customerName: string = doc.customerName,
	) => ({
		customerName,
		serialNumber: doc.serialNumber,
		total: doc.total,
		docName: doc.filename,
		templateName: TEMPLATE_BY_KIND[doc.kind],
	});
}
