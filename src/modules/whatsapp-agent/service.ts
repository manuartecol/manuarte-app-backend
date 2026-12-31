import axios, { AxiosError } from 'axios';
import { ENV } from '../../config/env';
import {
	NO_REPLY_INTENT,
	STAFF_PENDING_INTENT,
	ThreadMessage,
	WhatsAppLogService,
} from './logging/log.service';
import { CountryService } from './agent-services/country.service';
import { MediaHandlerService } from './agent-services/media-handler.service';
import {
	OpenAIService,
	NLUIntent,
	stripClosingQuestion,
	type StaffMatter,
} from './openai.service';
import { PaymentLinkService } from './payment-link.service';
import { ProductSearchService } from './agent-services/product-search.service';
import { FlowsService } from './agent-services/flows.service';
import {
	AiUnavailableError,
	getTimeGreeting,
	isLunchBreak,
	isStaffAvailable,
	isWithinClosingGrace,
	isWithinOfficeHours,
	nextOpening,
	nextOpeningPhrase,
	normalizeText,
	truncateText,
	stemTerm,
	PRODUCT_FAMILY_WORDS,
} from './utils';
import { QuoteService } from '../quote/service';
import { QuoteModel } from '../quote/model';

import { WhatsAppService } from '../whatsapp/service';
import { CustomerService } from '../customer/service';
import { CustomerModel } from '../customer/model';
import { CityService } from '../city/service';
import { CityModel } from '../city/model';

import { DocsService } from '../docs/service';
import { BillingService } from '../billing/service';
import { BillingModel } from '../billing/model';
import {
	WHATSAPP_API_TIMEOUT_MS,
	BUFFER_WAIT_MS,
	REPLY_DELAY_MS,
	STAFF_IDLE_MINUTES,
	CONVERSATION_HISTORY_MAX_TURNS,
	CONVERSATION_HISTORY_MESSAGE_MAX_CHARS,
} from './constants';
import {
	BufferEntry,
	CartChange,
	CoexistenceWebhookPayload,
	ConversationTurn,
	UserSession,
	WebhookChange,
	WebhookMessage,
	WebhookStatus,
	WebhookValue,
	CartItem,
	ProductListEntry,
} from './types';
import {
	isExplicitHumanRequest,
	stripCallingCode,
} from './helpers/intent-detection';
import { getSession, saveSession } from './session.store';
import {
	detectRequestedMeasure,
	leadingQuantity,
	correctedQuantity,
	quantityOfOnlyOption,
	fuzzyWordMatch,
	allHintWordsMatch,
	isPresentationQuestion,
	statesQuantityBesidesSelection,
	variantAmountIn,
} from './helpers/product-helpers';
import { introduceGema } from './helpers/introduction';
import {
	AiStateService,
	type PauseReason,
	OffHoursNoticeKind,
} from './agent-services/ai-state.service';
import {
	isAiAllowed,
	isInternalPhone,
	normalizePhone,
} from './helpers/phone-access';
import {
	getLineByPhoneNumberId,
	getRegisteredLines,
	logRegisteredLines,
	WhatsAppLine,
} from './lines';
import { checkWebhookSignatureConfig } from '../../middlewares/verifyMetaSignature';

import {
	IntentHandlerService,
	IntentContext,
} from './agent-services/intent-handler.service';
import { RagDocService } from '../rag-docs/service';
import { RagDocModel } from '../rag-docs/model';

/**
 * Contenido que Gema no sabe leer pero que sí es un cliente escribiendo: queda
 * para un vendedor y, con la tienda cerrada, también recibe el aviso.
 */
const UNREADABLE_CONTENT = new Set([
	'audio',
	'video',
	'sticker',
	'location',
	'contacts',
	'order',
]);

/** Frases con que Gema deja al cliente esperando a un vendedor, sin nombrarlo. */
const STAFF_PENDING_REPLY = {
	confirmar: 'Permítame y lo confirmo.',
	vendedor: 'En un momento le respondo.',
	media: 'Permítame un momento y le respondo.',
};
/** Lo que dice en lugar de esas frases si la tienda está en el almuerzo. */
const LUNCH_REPLY = 'Estamos en la hora de almuerzo. A la 1 p. m. le respondemos.';

/** Mensajes con que arma el pedido: se atienden aunque además haya que pasarlo al vendedor. */
const ORDER_INTENTS = new Set(['edit_cart', 'multi_product_add', 'select_product']);

/**
 * El mensaje puede traer datos del cliente (cédula, dirección): vale la pena leerlos
 * aparte aunque Gema no los haya pedido. Solo evita la lectura en los mensajes cortos.
 */
const mayCarryCustomerData = (text: string): boolean =>
	text.length > 100 || /#|\d[\d.\s-]{5,}\d/.test(text);

/** La opción de la lista que señaló por su número o su medida, si es del producto que dijo el NLU. */
const pickedFromList = (
	list: ProductListEntry[],
	change: { action: string; product?: string; variant?: string },
	normalizedText: string,
): { product: string; variant: string } | undefined => {
	if (change.action !== 'new' || !change.product || change.variant) return undefined;
	const own = list.filter(e => allHintWordsMatch(change.product!, `${e.name} ${e.variants.map(v => v.name).join(' ')}`));
	const measure = detectRequestedMeasure(normalizedText);
	if (measure) {
		const fits = own.flatMap(e =>
			e.variants
				.filter(v => variantAmountIn(v.name, measure.dimension) === measure.base)
				.map(v => ({ product: e.name, variant: v.name })),
		);
		return fits.length === 1 ? fits[0] : undefined;
	}
	// Solo si lo señala ("la 2", "opción 2"): en "agrégueme 2" el número es la cantidad
	const index = normalizedText.match(
		/^\D*\b(?:la|el|opcion|numero)\s+(\d{1,2})\b\D*$/,
	)?.[1];
	const entry = index ? list[Number(index) - 1] : undefined;
	return entry && own.includes(entry) && entry.variants.length === 1
		? { product: entry.name, variant: entry.variants[0].name }
		: undefined;
};

/** "La 1 porfa", "1 y 3": los números de opción, si el mensaje no dice nada más. */
const optionNumbers = (normalizedText: string, options: number): number[] => {
	const words = normalizedText.split(/[^a-z0-9ñ]+/).filter(Boolean);
	const numbers = words.filter(w => /^\d{1,2}$/.test(w)).map(Number);
	const isOnlyNumbers = words.every(w => /^\d{1,2}$/.test(w) || OPTION_WORDS.has(w));
	return isOnlyNumbers && numbers.every(n => n >= 1 && n <= options) ? numbers : [];
};
/** "La de 1 kg", "la caja": solo señala una presentación; no pide quitar ni cambiar nada. */
const onlyPicksSize = (normalizedText: string): boolean =>
	normalizedText
		.split(/[^a-z0-9ñ]+/)
		.filter(Boolean)
		.every(w => /^\d+(?:kg|g|gr|ml|lt|l)?$/.test(w) || OPTION_WORDS.has(w) || SIZE_WORDS.has(w));
const SIZE_WORDS = new Set(
	'de un una kg kilo kilos g gr gramos ml mililitros l lt litro litros caja bloque bulto unidad x'.split(' '),
);
const OPTION_WORDS = new Set(
	'la el las los opcion opciones numero y e si dale por favor porfa gracias'.split(' '),
);

/** true si, quitando los datos que se leyeron, en el mensaje queda algo más que etiquetas. */
const saysMoreThan = (text: string, data: string[]): boolean => {
	const flat = (s: string) => normalizeText(s).replace(/\s+/g, '');
	const known = data.map(flat);
	return normalizeText(text.replace(/(\d)[.\s](?=\d{3})/g, '$1'))
		.split(/\s+/)
		.some(w => w.length > 2 && !DATA_LABELS.has(w) && !known.some(k => k.includes(w)));
};
const DATA_LABELS = new Set([
	'nombre',
	'cedula',
	'nit',
	'direccion',
	'telefono',
	'celular',
	'ciudad',
	'mis',
	'datos',
	'para',
	'son',
	'las',
	'los',
]);

/** Tiempo en que el cliente siente que sigue en la misma charla con la tienda. */
const SAME_CHAT_MS = 24 * 60 * 60 * 1000;

/** Intenciones con que el cliente deja la pregunta de opciones y sigue con otra cosa. */
const MOVES_ON_FROM_CHOICE = new Set([
	'request_quote',
	'purchase_intent',
	'order_complete',
	'cancel_order',
	'general_question',
	'human_handoff',
	'farewell',
	'greeting',
	'smalltalk',
]);

const cartSignature = (cart: CartItem[] | undefined): string =>
	JSON.stringify(
		(cart ?? []).map(i => [i.productVariantId ?? i.productId, i.quantity]),
	);

export class WhatsAppAgentService {
	// Buffer y cola se clavean por <phoneNumberId>:<teléfono>, igual que la
	// sesión y la pausa en Redis. Sin el prefijo de línea, el mismo cliente
	// escribiendo a dos líneas compartiría buffer: sus mensajes se mezclarían
	// en un solo turno y se procesarían con el país de la primera línea.
	private messageBuffer = new Map<string, BufferEntry>();
	private processingQueue = new Map<string, Promise<void>>();

	/**
	 * Comando de pruebas que el equipo escribe en el chat para devolver la
	 * conversación a la IA sin esperar al TTL. Solo se reconoce en un echo —es
	 * decir, escrito por el personal—, nunca en un mensaje del cliente: si no,
	 * un cliente podría reactivar la IA mientras una persona lo atiende.
	 *
	 * Requiere WHATSAPP_AGENT_TEST_COMMANDS=true, que viene apagada. En
	 * Coexistence no hay canal privado, así que el cliente ve el comando en su
	 * conversación: es aceptable mientras ambos lados son personas probando, y
	 * no debe estar activo con clientes reales.
	 */
	private readonly RESUME_COMMAND = '#gema-on';

	/**
	 * Acepta `#gema-on`, `#gema on` y `#gemaon`, en cualquier capitalización.
	 * La tolerancia es deliberada: con una comparación exacta, una errata del
	 * personal no reactivaría la IA sino que la *pausaría* —el comando pasaría
	 * por mensaje normal— y quien lo escribió creería haber hecho lo contrario
	 * de lo que hizo. Nadie escribe esto por accidente.
	 */
	private isResumeCommand = (text: string | null | undefined): boolean =>
		/^#gema[\s-]?on$/i.test((text ?? '').trim());

	private conversationKey = (
		botPhoneNumberId: string,
		phoneNumber: string,
	): string => `${botPhoneNumberId}:${phoneNumber}`;

	/**
	 * Aviso honesto cuando el traspaso ocurre con la tienda cerrada. Sin esto la
	 * IA promete "enseguida le atienden" un domingo por la noche y el cliente se
	 * queda en silencio hasta que alguien abra.
	 */
	/**
	 * Mensaje cuando el modelo falla: en horario, que lo atienden en un momento;
	 * fuera de horario, cuándo abre la tienda ("mañana desde las 8 a. m."). Con
	 * el trato que Gema ya le dio ("Sr. Carlos, …") si lo hay.
	 */
	private aiUnavailableReply = (
		botPhoneNumberId: string,
		session: UserSession,
	): string => {
		const isoCode = getLineByPhoneNumberId(botPhoneNumberId)?.isoCode;
		let body: string;
		if (isLunchBreak(isoCode)) return LUNCH_REPLY;
		if (isStaffAvailable(isoCode)) {
			body = 'en un momento le atendemos.';
		} else {
			const when = nextOpeningPhrase(isoCode);
			body = when
				? `le atendemos ${when}` // ya termina en punto: "8 a. m."
				: 'le atendemos apenas abramos.';
		}
		return session.customerHonorific
			? `${session.customerHonorific}, ${body}`
			: body.charAt(0).toUpperCase() + body.slice(1);
	};

	/**
	 * El modelo no respondió en este turno: la conversación pasa al equipo. Se
	 * avisa al cliente sin hablar de fallas, se pausa la IA (igual que un
	 * traspaso, para que no siga respondiendo a ciegas) y queda el error en
	 * whatsapp_error_log. Carrito y datos del cliente quedan en la sesión.
	 */
	private handleAiUnavailable = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		session: UserSession,
		text: string,
		err: AiUnavailableError,
	): Promise<void> => {
		console.error(
			`[WhatsApp Agent] AI unavailable (${err.stage}) for ${phoneNumber} on line ${botPhoneNumberId}; handing over to the team.`,
			err.cause,
		);
		this.logService
			.logError({
				context: `aiUnavailable:${err.stage}`,
				error: err.cause ?? err,
				phoneNumber,
				botPhoneNumberId,
				rawText: text,
			})
			.catch(() => {});
		this.logService
			.logMessage({
				phoneNumber,
				botPhoneNumberId,
				direction: 'inbound',
				text,
				intent: 'ai_unavailable',
				countryPrefix: this.countryPrefixOf(phoneNumber),
			})
			.catch(() => {});

		const reply = this.aiUnavailableReply(botPhoneNumberId, session);
		session.lastBotMessage = reply;
		await saveSession(botPhoneNumberId, phoneNumber, session);
		await this.sendReply(phoneNumber, botPhoneNumberId, reply);
		// Después de enviar: sendReply no envía nada en una conversación pausada.
		await this.aiStateService.pause(
			botPhoneNumberId,
			phoneNumber,
			'ai_unavailable',
		);
		this.logService
			.logMessage({
				phoneNumber,
				botPhoneNumberId,
				direction: 'outbound',
				text: reply,
				intent: 'ai_unavailable',
				countryPrefix: this.countryPrefixOf(phoneNumber),
			})
			.catch(() => {});
	};

	/** Cuándo le van a contestar, si el cliente pidió un vendedor y no hay quien atienda ya. */
	private handoffNote = (botPhoneNumberId: string): string =>
		isLunchBreak(getLineByPhoneNumberId(botPhoneNumberId)?.isoCode)
			? `\n\n${LUNCH_REPLY}`
			: this.offHoursHandoffNote(botPhoneNumberId);

	/** La frase con que Gema deja la conversación al vendedor, según la hora. */
	private staffPendingReply = (
		botPhoneNumberId: string,
		kind: keyof typeof STAFF_PENDING_REPLY,
	): string =>
		isLunchBreak(getLineByPhoneNumberId(botPhoneNumberId)?.isoCode)
			? LUNCH_REPLY
			: STAFF_PENDING_REPLY[kind];

	private offHoursHandoffNote = (botPhoneNumberId: string): string =>
		isStaffAvailable(getLineByPhoneNumberId(botPhoneNumberId)?.isoCode)
			? ''
			: '\n\n⏰ En este momento nuestro equipo no está disponible, pero verá su mensaje y le responderá apenas vuelva a atender.';

	/**
	 * Al devolver la conversación a la IA, su hilo de diálogo ya no vale: el
	 * historial solo tiene lo que ocurrió ANTES de la intervención, porque los
	 * mensajes del personal llegan por el canal de echo y nunca entran en el
	 * contexto. Si no se limpia, la IA retoma como si el cliente siguiera donde
	 * lo dejó y puede repetir o contradecir lo que la persona acaba de resolver.
	 * Se conserva la identidad (nombre, ciudad, país); se descarta el diálogo.
	 *
	 * Por el camino normal esto ocurre solo: la sesión dura 2 h y la pausa más,
	 * así que al expirar ya no hay hilo. El comando reactiva al instante, así
	 * que hay que hacerlo explícito para que ambos caminos se comporten igual.
	 */
	private resetDialogueState = async (
		botPhoneNumberId: string,
		phoneNumber: string,
	): Promise<void> => {
		const session = await getSession(botPhoneNumberId, phoneNumber);
		if (Object.keys(session).length === 0) return;

		session.conversationHistory = [];
		session.lastBotMessage = undefined;
		session.lastProductList = undefined;
		session.remainingProductList = undefined;
		session.awaitingMoreProducts = undefined;
		session.lastSearchQuery = undefined;
		session.selectedProduct = undefined;
		session.selectedVariantName = undefined;
		session.pendingPresentationChoice = null;
		session.pendingStockConfirmQty = undefined;
		session.pendingStockInCart = undefined;
		session.missingProductRequest = undefined;
		await saveSession(botPhoneNumberId, phoneNumber, session);
	};

	/**
	 * Una conversación en pausa no puede conservar flujos a medias: al expirar
	 * el TTL la IA no debe retomar un formulario que una persona ya resolvió por
	 * su cuenta. El contexto (nombre, ciudad, historial) sí se conserva.
	 */
	private clearInFlightFlows = async (
		botPhoneNumberId: string,
		phoneNumber: string,
	): Promise<void> => {
		const session = await getSession(botPhoneNumberId, phoneNumber);
		if (
			!session.pendingPurchaseFlow &&
			!session.pendingQuoteFlow &&
			!session.openOrder &&
			!session.checkoutAfterAnswer &&
			!session.awaitsOrderAnswer &&
			!session.pendingChoiceQty
		) {
			return;
		}

		session.pendingPurchaseFlow = null;
		session.pendingQuoteFlow = null;
		// Tampoco lo que Gema le había preguntado: un "sí" al vendedor no es para ella
		session.openOrder = undefined;
		session.checkoutAfterAnswer = undefined;
		session.awaitsOrderAnswer = undefined;
		session.pendingChoiceQty = null;
		await saveSession(botPhoneNumberId, phoneNumber, session);
		console.log(
			`[WhatsApp Agent] Cleared in-flight flows for ${phoneNumber}: the conversation moved to a human.`,
		);
	};
	private logService = new WhatsAppLogService();
	private openai = new OpenAIService();
	private paymentLinkService = new PaymentLinkService();
	private quoteService = new QuoteService(QuoteModel);
	private billingService = new BillingService(BillingModel);
	private docsService = new DocsService(this.quoteService, this.billingService);
	private whatsAppService = new WhatsAppService();
	private customerService = new CustomerService(CustomerModel);
	private cityService = new CityService(CityModel);
	private countryService = new CountryService(this.logService);
	private aiStateService = new AiStateService();
	private productSearchService = new ProductSearchService(
		this.logService,
		this.openai,
	);
	private flowsService = new FlowsService(
		this.openai,
		this.customerService,
		this.cityService,
		this.quoteService,
		this.docsService,
		this.whatsAppService,
		this.paymentLinkService,
		this.productSearchService,
		this.aiStateService,
		this.logService,
	);
	private mediaHandlerService!: MediaHandlerService;
	private intentHandlerService!: IntentHandlerService;
	private ragDocService = new RagDocService(RagDocModel, this.openai);

	constructor() {
		logRegisteredLines();
		const hasLines = getRegisteredLines().length > 0;
		checkWebhookSignatureConfig(hasLines);
		// Con el token del bot, el número de documentos no puede enviar: fallan
		// los PDF de Ecuador y las copias a las tiendas.
		if (hasLines && !ENV.WHATSAPP_DOCS_ACCESS_TOKEN) {
			console.warn(
				'[WhatsApp Agent] ⚠️  WHATSAPP_DOCS_ACCESS_TOKEN not set: the documents number falls back to WHATSAPP_ACCESS_TOKEN, ' +
					'which belongs to the agent WABA. PDF sends through the documents number will fail.',
			);
		}
		if (ENV.WHATSAPP_AGENT_TEST_COMMANDS) {
			console.warn(
				`[WhatsApp Agent] ⚠️  Test commands enabled: "${this.RESUME_COMMAND}" written by the staff resumes the AI. ` +
					'Customers can read it in their own chat — do not leave this on in production.',
			);
		}
		this.mediaHandlerService = new MediaHandlerService(
			this.countryService,
			this.quoteService,
			this.whatsAppService,
			this.sendReply,
			this.billingService,
			this.aiStateService,
			this.leaveMediaToStaff,
			this.openai,
			this.leaveReceiptToStaff,
		);
		this.intentHandlerService = new IntentHandlerService(
			this.openai,
			this.productSearchService,
			this.quoteService,
			this.paymentLinkService,
			this.customerService,
			this.logService,
			this.ragDocService,
			this.flowsService,
		);
	}

	verifyWebhook = (mode: string, token: string, challenge: string) => {
		console.log('[WhatsApp Webhook] Verification attempt', {
			mode,
			tokenProvided: token,
			expectedToken: ENV.WHATSAPP_VERIFY_TOKEN,
			challenge,
			timestamp: new Date().toISOString(),
		});

		if (mode !== 'subscribe') {
			console.log('[WhatsApp Webhook] Invalid mode:', mode);
			return { status: 403, message: 'Modo inválido' };
		}

		if (token !== ENV.WHATSAPP_VERIFY_TOKEN) {
			console.log(
				'[WhatsApp Webhook] Invalid token. Expected:',
				ENV.WHATSAPP_VERIFY_TOKEN,
				'Got:',
				token,
			);
			return { status: 403, message: 'Token de verificación inválido' };
		}

		console.log(
			'[WhatsApp Webhook] Validation successful, returning challenge',
		);
		return { status: 200, challenge };
	};

	receiveMessage = async (body: unknown) => {
		const payload = body as CoexistenceWebhookPayload;

		// Los eventos `history` y `smb_app_state_sync` usan otro sobre
		// (event/data, sin `entry`). No los usamos: se descartan aquí.
		if (!payload?.entry) {
			console.warn('[WhatsApp Agent] Payload without entry, ignoring.');
			return { status: 200, message: 'Sin datos para procesar.' };
		}

		try {
			// Un mismo POST puede traer varias entries, varios changes y varios
			// mensajes o echoes. Leer solo el índice [0] perdería mensajes.
			for (const entry of payload.entry) {
				for (const change of entry?.changes ?? []) {
					await this.handleWebhookChange(change);
				}
			}
		} catch (error) {
			console.error('[WhatsApp Agent] Error processing message:', error);
			this.logService
				.logError({ context: 'receiveMessage', error })
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to save error log:', e),
				);
			return { status: 500, message: 'Error interno del servidor.' };
		}
		return { status: 200, message: 'Mensaje recibido.' };
	};

	/**
	 * Demultiplexor: el campo `field` del change decide el tipo de evento. Con
	 * Coexistence conviven en el mismo webhook los mensajes del cliente
	 * (`messages`) y los que el personal escribe desde WhatsApp Business App o
	 * WhatsApp Web (`smb_message_echoes`).
	 */
	private handleWebhookChange = async (
		change: WebhookChange,
	): Promise<void> => {
		const value = change?.value;
		const phoneNumberId = value?.metadata?.phone_number_id ?? null;

		// La línea identifica la operación (país, tienda, inventario, moneda) y
		// aísla el estado. Un phone_number_id no registrado se ignora: falla
		// cerrado en vez de atender con una configuración indeterminada.
		const line = getLineByPhoneNumberId(phoneNumberId);
		if (!line) {
			console.log(
				`[WhatsApp Agent] Unregistered phone_number_id (${phoneNumberId ?? 'none'}), ignoring event.`,
			);
			return;
		}

		switch (change.field) {
			case 'messages':
				await this.handleMessagesChange(line, value);
				return;
			case 'smb_message_echoes':
				await this.handleEchoesChange(line, value);
				return;
			default:
				console.log(
					`[WhatsApp Agent] Unhandled webhook field "${change.field ?? 'undefined'}", ignoring.`,
				);
		}
	};

	/**
	 * Ejecuta el manejo de un evento liberando su marcador de deduplicación si
	 * falla. `markSeen` se consume al principio para que un reintento de Meta no
	 * duplique la respuesta, pero si el trabajo posterior revienta (Redis caído,
	 * por ejemplo) devolvemos 500 y Meta reintenta: sin liberar el marcador, ese
	 * reintento se descartaría por duplicado y el evento se perdería. Para un
	 * echo eso significa que la IA seguiría respondiendo pese a que una persona
	 * ya había intervenido.
	 */
	private withSeenRollback = async (
		messageId: string | null,
		run: () => Promise<void>,
	): Promise<void> => {
		try {
			await run();
		} catch (error) {
			await this.aiStateService
				.releaseSeen(messageId)
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to release seen marker:', e),
				);
			throw error;
		}
	};

	/** Mensajes entrantes de clientes. */
	private handleMessagesChange = async (
		line: WhatsAppLine,
		value: WebhookValue | undefined,
	): Promise<void> => {
		if (value?.statuses?.length) {
			this.reportFailedDeliveries(line, value.statuses);
			return;
		}

		for (const message of value?.messages ?? []) {
			await this.withSeenRollback(message?.id ?? null, () =>
				this.handleInboundMessage(line, message),
			);
		}
	};

	/**
	 * Meta responde 200 al enviar y solo después avisa si no pudo entregar el
	 * mensaje (número sin WhatsApp, cuenta sin método de pago, límite de
	 * plantillas...). Sin esto, un PDF que nunca llegó se daba por enviado y el
	 * motivo se perdía. Los estados normales (sent, delivered, read) se ignoran.
	 */
	private reportFailedDeliveries = (
		line: WhatsAppLine,
		statuses: WebhookStatus[],
	): void => {
		for (const status of statuses) {
			if (status?.status !== 'failed') continue;

			const error = status.errors?.[0];
			const code = error?.code ?? 'unknown';
			const detail = [error?.title, error?.error_data?.details]
				.filter(Boolean)
				.join(' — ');
			console.warn(
				`[WhatsApp Agent] Delivery failed for ${status.recipient_id ?? 'unknown'} on line ${line.isoCode} (${status.id ?? 'no id'}): ${code} ${detail}`,
			);
			this.logService
				.logError({
					context: `deliveryFailed:${code}`,
					error: new Error(`${code} ${detail}`.trim()),
					phoneNumber: status.recipient_id,
					botPhoneNumberId: line.phoneNumberId,
					rawText: status.id,
				})
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to save error log:', e),
				);
		}
	};

	private handleInboundMessage = async (
		line: WhatsAppLine,
		message: WebhookMessage,
	): Promise<void> => {
		const botPhoneNumberId = line.phoneNumberId;
		// Se normaliza una sola vez en la entrada para que buffer, cola, sesión,
		// pausa y logs usen exactamente la misma clave de conversación.
		const phoneNumber = normalizePhone(message?.from) || null;
		const timestamp = message?.timestamp ?? null;
		const messageId = message?.id ?? null;
		const text = message?.text?.body ?? null;
		const imageId = message?.image?.id ?? null;
		const documentId = message?.document?.id ?? null;

		if (!phoneNumber) {
			console.warn('[WhatsApp Agent] Inbound message without sender, ignoring.');
			return;
		}

		// Conversación del equipo, no de un cliente: ni se guarda ni se traza.
		if (isInternalPhone(line, phoneNumber)) {
			console.log('[WhatsApp Agent] Message from an internal number, ignoring.');
			return;
		}

		if (timestamp) {
			const ageMs = Date.now() - Number(timestamp) * 1000;
			const MAX_AGE_MS = 5 * 60 * 1000; // 5 minutos
			if (ageMs > MAX_AGE_MS) {
				console.warn(
					`[WhatsApp Agent] Stale message (${Math.round(ageMs / 1000)}s old), ignoring.`,
				);
				return;
			}
		}

		// Idempotencia: Meta reintenta el POST si tardamos en responder. Sin esto,
		// el mismo mensaje se contestaría dos veces.
		if (!(await this.aiStateService.markSeen(messageId))) {
			console.log(
				`[WhatsApp Agent] Duplicate message ${messageId}, already processed.`,
			);
			return;
		}

		console.log('[WhatsApp Agent] Incoming message:', {
			text,
			botPhoneNumberId,
			phoneNumber,
			timestamp,
			messageId,
			...(message.context && {
				context: { id: message.context.id, fields: Object.keys(message.context) },
			}),
			...(message.referral && {
				referral: {
					type: message.referral.source_type,
					id: message.referral.source_id,
				},
			}),
		});

		const mediaId = imageId ?? documentId ?? null;
		const mediaType = imageId
			? ('image' as const)
			: documentId
				? ('document' as const)
				: null;

		const isClosed = await this.isClosedFor(line, phoneNumber);
		const type = message?.type ?? 'media';
		const caption = message?.image?.caption ?? message?.document?.caption;
		const content = text ?? (caption ? `[${type}] ${caption}` : `[${type}]`);
		const isReaction = type === 'reaction';
		if (!text && !mediaId && !isReaction && !UNREADABLE_CONTENT.has(type)) {
			console.warn('[WhatsApp Agent] Event without text or media, ignoring.');
			return;
		}

		const access = isAiAllowed(line, phoneNumber);
		if (!access.allowed) {
			console.log(
				`[WhatsApp Agent] AI not enabled for ${phoneNumber} (${access.reason}), leaving it to human attention.`,
			);
			this.logForStaff(
				line,
				phoneNumber,
				content,
				`skipped:${access.reason}`,
				messageId,
			);
			return;
		}

		// Con la tienda cerrada un sticker sí recibe el aviso: puede ser su saludo.
		if (isReaction || (type === 'sticker' && !isClosed)) {
			this.logInbound(line, phoneNumber, content, NO_REPLY_INTENT, messageId);
			return;
		}

		// El comando de prueba solo vale en un echo del personal. Escrito desde el
		// lado del cliente (un tester que se equivoca de teléfono) no es una
		// consulta: sin esto Gema lo busca en el catálogo, responde "no lo
		// encontré" y queda en whatsapp_query_log como pregunta sin respuesta.
		if (this.isResumeCommand(text)) {
			console.log(
				`[WhatsApp Agent] Resume command written by customer ${phoneNumber}; ignoring.`,
			);
			this.logInbound(line, phoneNumber, text ?? '', 'skipped:command', messageId);
			return;
		}

		// Una persona está atendiendo esta conversación. El mensaje se registra
		// como historial pero NO se encola: al expirar la pausa no debe
		// procesarse retrospectivamente, solo un mensaje nuevo posterior
		// reactiva la IA.
		const pause = await this.aiStateService.getPause(botPhoneNumberId, phoneNumber);
		// Con la tienda cerrada, un vendedor que ya no escribe no va a contestar: el
		// cliente recibe el aviso en vez de silencio. Un pago ya tuvo el suyo.
		const isStaffGone =
			isClosed &&
			!isWithinClosingGrace(line.isoCode) &&
			pause?.reason !== 'receipt_review' &&
			Date.now() - (pause?.lastHumanAt ?? 0) > STAFF_IDLE_MINUTES * 60_000;
		if (pause && !isStaffGone) {
			console.log(
				`[WhatsApp Agent] Conversation with ${phoneNumber} is handled by a human, skipping AI.`,
			);
			this.logForStaff(
				line,
				phoneNumber,
				content,
				'skipped:paused',
				messageId,
			);
			return;
		}

		// Va después de la pausa: si lo atiende un vendedor, no recibe el aviso.
		if (isClosed) {
			const session = await getSession(botPhoneNumberId, phoneNumber);
			const step = session.pendingPurchaseFlow?.step;
			const isReceipt =
				!!mediaId &&
				(step === 'awaiting_receipt' || step === 'awaiting_payment_confirmation');
			this.logForStaff(
				line,
				phoneNumber,
				isReceipt
					? '[Comprobante de pago por revisar]'
					: content,
				'skipped:off_hours',
				messageId,
			);
			this.sendOffHoursNotice(
				line,
				phoneNumber,
				isReceipt ? 'receipt' : 'general',
				!!pause || !!session.conversationHistory?.length,
			).catch(err =>
				console.error('[WhatsApp Agent] Error sending off-hours notice:', err),
			);
			return;
		}

		if (mediaId && mediaType) {
			this.handleIncomingImage(
				phoneNumber,
				botPhoneNumberId,
				mediaId,
				mediaType,
				content,
			).catch(err =>
				console.error('[WhatsApp Agent] Error handling incoming media:', err),
			);
		} else if (text) {
			this.bufferMessage(phoneNumber, botPhoneNumberId, text);
		} else {
			this.runInTurn(phoneNumber, botPhoneNumberId, () =>
				this.leaveMediaToStaff(phoneNumber, botPhoneNumberId, content),
			).catch(err =>
				console.error('[WhatsApp Agent] Error handling incoming media:', err),
			);
		}
	};

	/**
	 * Echoes: mensajes salientes del negocio escritos desde WhatsApp Business
	 * App o WhatsApp Web. Son la señal de intervención humana.
	 *
	 * Meta NO marca el origen en el payload, así que un envío del propio agente
	 * sería indistinguible de uno escrito a mano. De ahí la comprobación contra
	 * los wamid que registramos al enviar.
	 */
	private handleEchoesChange = async (
		line: WhatsAppLine,
		value: WebhookValue | undefined,
	): Promise<void> => {
		for (const echo of value?.message_echoes ?? []) {
			await this.withSeenRollback(echo?.id ?? null, () =>
				this.handleBusinessEcho(line, echo),
			);
		}
	};

	private handleBusinessEcho = async (
		line: WhatsAppLine,
		echo: WebhookMessage,
	): Promise<void> => {
		// Un `revoke` es la eliminación de un mensaje anterior, no actividad nueva.
		if (echo?.type === 'revoke') {
			console.log('[WhatsApp Agent] Echo of a revoked message, ignoring.');
			return;
		}

		const messageId = echo?.id ?? null;

		if (!(await this.aiStateService.markSeen(messageId))) {
			console.log(
				`[WhatsApp Agent] Duplicate echo ${messageId}, already processed.`,
			);
			return;
		}

		if (await this.aiStateService.isSelfSend(messageId)) {
			console.log(
				`[WhatsApp Agent] Echo ${messageId} is one of our own sends, ignoring.`,
			);
			return;
		}

		// En un echo, `from` es el número del negocio y `to` el del cliente.
		// Tomar `from` aquí resolvería todas las conversaciones a la misma clave.
		const customerPhone = normalizePhone(echo?.to) || null;
		if (!customerPhone) {
			console.warn('[WhatsApp Agent] Echo without recipient, ignoring.');
			return;
		}

		// Las notificaciones de pedido que el propio bot envía a las tiendas
		// también generan echo: no son una intervención sobre un cliente.
		if (isInternalPhone(line, customerPhone)) {
			console.log(
				'[WhatsApp Agent] Echo addressed to an internal number, ignoring.',
			);
			return;
		}

		// El personal devuelve la conversación a la IA. Va antes de pausar: este
		// mensaje no es una intervención, es el final de una.
		if (
			ENV.WHATSAPP_AGENT_TEST_COMMANDS &&
			this.isResumeCommand(echo?.text?.body)
		) {
			const wasPaused = await this.aiStateService.clearPause(
				line.phoneNumberId,
				customerPhone,
			);
			if (wasPaused) {
				await this.resetDialogueState(line.phoneNumberId, customerPhone);
			}
			console.log(
				`[WhatsApp Agent] Test command "${this.RESUME_COMMAND}" from staff for ${customerPhone} on line ${line.isoCode}: ` +
					`${wasPaused ? 'AI resumed' : 'the conversation was not paused'}.`,
			);
			this.logService
				.logMessage({
					phoneNumber: customerPhone,
					botPhoneNumberId: line.phoneNumberId,
					direction: 'outbound',
					text: this.describeEchoContent(echo),
					intent: 'test_command:resume',
					countryPrefix: this.countryPrefixOf(customerPhone),
					source: 'human',
					messageId,
				})
				.catch(err =>
					console.error('[WhatsApp Agent] Error saving test command log:', err),
				);
			return;
		}

		console.log(
			`[WhatsApp Agent] Human agent replied to ${customerPhone} on line ${line.isoCode}; pausing AI.`,
		);

		await this.handOverToHuman(line, customerPhone);

		this.logService
			.logMessage({
				phoneNumber: customerPhone,
				botPhoneNumberId: line.phoneNumberId,
				direction: 'outbound',
				text: this.describeEchoContent(echo),
				intent: 'human_agent',
				countryPrefix: this.countryPrefixOf(customerPhone),
				source: 'human',
				messageId,
			})
			.catch(err =>
				console.error('[WhatsApp Agent] Error saving human agent log:', err),
			);
	};

	/**
	 * Una persona tomó la conversación: la IA se pausa, se descartan los flujos
	 * a medias y los mensajes del cliente que esperaban el debounce (una
	 * respuesta de la IA encima de la de la persona sería duplicada). Es el
	 * mismo efecto para un echo del personal y para un documento enviado desde
	 * el panel.
	 */
	private handOverToHuman = async (
		line: WhatsAppLine,
		customerPhone: string,
	): Promise<void> => {
		await this.aiStateService.pause(
			line.phoneNumberId,
			customerPhone,
			'human_reply',
		);
		await this.clearInFlightFlows(line.phoneNumberId, customerPhone);
		this.discardBufferedMessages(line.phoneNumberId, customerPhone);
	};

	/**
	 * Registra un envío del personal hecho por la API de la línea (hoy, un PDF
	 * desde el panel). Ese mensaje no pasa por la app de WhatsApp Business, así
	 * que no hay echo que pause a la IA: se pausa aquí. El wamid se registra como
	 * propio por si Meta emitiera un echo, para no procesarlo dos veces.
	 *
	 * El documento ya llegó al cliente cuando esto se ejecuta, así que un fallo
	 * aquí se registra pero no se propaga: el vendedor no debe ver un error de
	 * un envío que sí salió.
	 */
	recordStaffSend = async (data: {
		line: WhatsAppLine;
		customerPhone: string;
		messageId: string | null;
		text: string;
		intent: string;
	}): Promise<void> => {
		const { line, messageId, text, intent } = data;
		const customerPhone = normalizePhone(data.customerPhone);

		try {
			await this.aiStateService.registerSelfSend(messageId);
			if (isInternalPhone(line, customerPhone)) return;
			await this.handOverToHuman(line, customerPhone);
			console.log(
				`[WhatsApp Agent] Staff sent a document to ${customerPhone} on line ${line.isoCode}; pausing AI.`,
			);
		} catch (error) {
			console.error(
				`[WhatsApp Agent] Could not pause AI after a staff send to ${customerPhone}:`,
				error,
			);
			this.logService
				.logError({
					context: 'recordStaffSend',
					error,
					phoneNumber: customerPhone,
					botPhoneNumberId: line.phoneNumberId,
				})
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to save error log:', e),
				);
		}

		this.logService
			.logMessage({
				phoneNumber: customerPhone,
				botPhoneNumberId: line.phoneNumberId,
				direction: 'outbound',
				text,
				intent,
				countryPrefix: this.countryPrefixOf(customerPhone),
				source: 'human',
				messageId,
			})
			.catch(err =>
				console.error('[WhatsApp Agent] Error saving staff send log:', err),
			);
	};

	/** Texto legible de un echo, para el historial. */
	private describeEchoContent = (echo: WebhookMessage): string => {
		if (echo?.text?.body) return echo.text.body;
		if (echo?.type === 'edit') {
			return echo.edit?.message?.text?.body ?? '[mensaje editado]';
		}
		return `[${echo?.type ?? 'mensaje'}]`;
	};

	/**
	 * Prefijo telefónico del CLIENTE. Es un dato descriptivo para el log: no
	 * decide la operación, que viene dada por la línea.
	 */
	private countryPrefixOf = (phoneNumber: string): string | null =>
		phoneNumber.startsWith('593')
			? '+593'
			: phoneNumber.startsWith('57')
				? '+57'
				: null;

	/**
	 * Si Gema no debe atender a este cliente ahora por estar la tienda cerrada.
	 * Durante `CLOSING_GRACE_MINUTES` tras el cierre sigue con quien ya venía
	 * conversando, para no cortarle la compra a la mitad. A cualquier hora, si
	 * Gema tiene un mensaje suyo por responder, el siguiente es del mismo turno.
	 */
	private isClosedFor = async (
		line: WhatsAppLine,
		phoneNumber: string,
	): Promise<boolean> => {
		if (!line.officeHoursOnly || isWithinOfficeHours(line.isoCode)) return false;

		const key = this.conversationKey(line.phoneNumberId, phoneNumber);
		if (this.messageBuffer.has(key) || this.processingQueue.has(key)) return false;
		if (!isWithinClosingGrace(line.isoCode)) return true;

		const session = await getSession(line.phoneNumberId, phoneNumber);
		const isOngoing =
			!!session.conversationHistory?.length ||
			!!session.pendingPurchaseFlow ||
			!!session.pendingQuoteFlow;
		return !isOngoing;
	};

	/**
	 * Aviso de tienda cerrada: uno de cada tipo por cliente hasta la próxima
	 * apertura. Tras un comprobante, la conversación queda para un vendedor: al
	 * abrir, la sesión ya venció y Gema no sabría de qué pago le hablan.
	 */
	private sendOffHoursNotice = async (
		line: WhatsAppLine,
		phoneNumber: string,
		kind: OffHoursNoticeKind,
		isOngoing: boolean,
	): Promise<void> => {
		const opening = nextOpening(line.isoCode);
		const ttlSeconds = opening
			? Math.max(60, Math.ceil((opening.at.getTime() - Date.now()) / 1000))
			: 24 * 60 * 60;
		const isFirst = await this.aiStateService.claimOffHoursNotice(
			line.phoneNumberId,
			phoneNumber,
			kind,
			ttlSeconds,
		);
		if (!isFirst) return;

		// La frase de apertura ya termina en punto: "mañana desde las 8 a. m."
		const when = opening?.phrase ?? 'apenas abramos.';
		const notice =
			kind === 'receipt'
				? `Recibimos su comprobante, gracias. Ahora estamos cerrados, así que le confirmamos el pago ${when}`
				: (isOngoing ? '' : 'Hola, gracias por escribirnos. ') +
					`Ahora estamos cerrados, pero recibimos su mensaje y le respondemos ${when}`;
		const isSent = await this.sendReply(
			phoneNumber,
			line.phoneNumberId,
			notice,
			true,
		);
		if (!isSent) {
			await this.aiStateService.releaseOffHoursNotice(
				line.phoneNumberId,
				phoneNumber,
				kind,
			);
			return;
		}
		if (kind === 'receipt') {
			await this.aiStateService.pause(
				line.phoneNumberId,
				phoneNumber,
				'receipt_review',
				ttlSeconds + ENV.WHATSAPP_AI_PAUSE_TTL_SECONDS,
			);
		}
		await this.logService.logMessage({
			phoneNumber,
			botPhoneNumberId: line.phoneNumberId,
			direction: 'outbound',
			text: notice,
			intent: 'off_hours_notice',
			countryPrefix: this.countryPrefixOf(phoneNumber),
		});
	};

	private logInbound = (
		line: WhatsAppLine,
		phoneNumber: string,
		text: string,
		intent: string | null,
		messageId: string | null,
	): void => {
		this.logService
			.logMessage({
				phoneNumber,
				botPhoneNumberId: line.phoneNumberId,
				direction: 'inbound',
				text,
				intent,
				countryPrefix: this.countryPrefixOf(phoneNumber),
				source: 'customer',
				messageId,
			})
			.catch(err =>
				console.error('[WhatsApp Agent] Error saving inbound log:', err),
			);
	};

	/**
	 * Registra un mensaje que Gema no va a contestar y le queda a un vendedor. Si es
	 * una despedida, después se marca para que el panel no lo muestre como cliente
	 * esperando; primero se guarda, para no perderlo si el modelo falla.
	 */
	private logForStaff = (
		line: WhatsAppLine,
		phoneNumber: string,
		text: string,
		intent: string,
		messageId: string | null,
	): void => {
		const save = async () => {
			const id = await this.logService.logMessage({
				phoneNumber,
				botPhoneNumberId: line.phoneNumberId,
				direction: 'inbound',
				text,
				intent,
				countryPrefix: this.countryPrefixOf(phoneNumber),
				source: 'customer',
				messageId,
			});
			// Un audio o una foto ("[audio]") siempre los debe ver alguien.
			if (text.startsWith('[')) return;
			const thread = await this.logService.getMessagesBefore(
				phoneNumber,
				line.phoneNumberId,
				id,
			);
			if (!(await this.openai.expectsReply(thread, text))) {
				await this.logService.markNoReply(id);
			}
		};
		save().catch(err =>
			console.error('[WhatsApp Agent] Error saving inbound log:', err),
		);
	};

	/**
	 * Cancela el debounce pendiente de un cliente. Gema ya no contesta lo
	 * acumulado, pero queda en el registro para quien lo atienda.
	 */
	private discardBufferedMessages = (
		botPhoneNumberId: string,
		phoneNumber: string,
	): void => {
		const key = this.conversationKey(botPhoneNumberId, phoneNumber);
		const buffered = this.messageBuffer.get(key);
		if (!buffered) return;

		clearTimeout(buffered.timer);
		this.messageBuffer.delete(key);
		const line = getLineByPhoneNumberId(botPhoneNumberId);
		if (line) {
			this.logInbound(
				line,
				phoneNumber,
				buffered.texts.join('\n'),
				'skipped:paused',
				null,
			);
		}
		console.log(
			`[WhatsApp Agent] Discarded ${buffered.texts.length} buffered message(s) from ${phoneNumber}: a human took over.`,
		);
	};

	private bufferMessage = (
		phoneNumber: string,
		botPhoneNumberId: string,
		text: string,
	) => {
		const key = this.conversationKey(botPhoneNumberId, phoneNumber);
		const existing = this.messageBuffer.get(key);

		if (existing) {
			clearTimeout(existing.timer);
			existing.texts.push(text);
		} else {
			this.messageBuffer.set(key, {
				botPhoneNumberId,
				texts: [text],
				timer: setTimeout(() => {}, 0), // placeholder, se reemplaza abajo
			});
		}

		const entry = this.messageBuffer.get(key)!;
		entry.timer = setTimeout(() => {
			this.messageBuffer.delete(key);
			const combined = entry.texts.join('\n');
			console.log(
				`[WhatsApp Agent] Processing ${entry.texts.length} buffered message(s) from ${phoneNumber}: "${entry.texts.join(' | ')}"`,
			);
			this.processAndReply(phoneNumber, entry.botPhoneNumberId, combined).catch(
				err => {
					console.error('[WhatsApp Agent] Error in processAndReply:', err);
					this.logService
						.logError({
							context: 'processAndReply',
							error: err,
							phoneNumber,
							botPhoneNumberId: entry.botPhoneNumberId,
						})
						.catch(e =>
							console.error('[WhatsApp Agent] Failed to save error log:', e),
						);
				},
			);
		}, BUFFER_WAIT_MS);
	};

	/**
	 * Deja al cliente esperando a un vendedor: se lo dice una vez y se aparta, para
	 * no repetir la frase si insiste.
	 */
	private leaveToStaff = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		received: string,
		reply: string,
		reason: PauseReason = 'staff_pending',
	): Promise<void> => {
		const line = getLineByPhoneNumberId(botPhoneNumberId);
		if (!line) return;

		this.logInbound(line, phoneNumber, received, STAFF_PENDING_INTENT, null);
		const text = reply + this.offHoursHandoffNote(botPhoneNumberId);
		const isSent = await this.sendReply(phoneNumber, botPhoneNumberId, text);
		// Si un vendedor ya tomó el chat, su pausa manda y no se toca.
		if (!(await this.aiStateService.isPaused(botPhoneNumberId, phoneNumber))) {
			await this.aiStateService.pause(
				botPhoneNumberId,
				phoneNumber,
				reason,
			);
		}
		await this.clearInFlightFlows(botPhoneNumberId, phoneNumber);
		if (!isSent) return;

		await this.logService.logMessage({
			phoneNumber,
			botPhoneNumberId,
			direction: 'outbound',
			text,
			intent: STAFF_PENDING_INTENT,
			countryPrefix: this.countryPrefixOf(phoneNumber),
		});
	};

	/** Un audio, una foto o algo más que Gema no puede leer. */
	private leaveMediaToStaff = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		label: string,
	): Promise<void> => {
		const line = getLineByPhoneNumberId(botPhoneNumberId);
		if (!line) return;

		// Lo que escribió junto con la foto o el audio es parte de lo mismo.
		this.discardBufferedMessages(botPhoneNumberId, phoneNumber);
		if (await this.aiStateService.isPaused(botPhoneNumberId, phoneNumber)) {
			this.logInbound(line, phoneNumber, label, 'skipped:paused', null);
			return;
		}

		const [hasMetGema, staffThread] = await Promise.all([
			this.logService.hasMetGema(phoneNumber, botPhoneNumberId),
			this.logService.getStaffThread(phoneNumber, botPhoneNumberId),
		]);
		const isStranger = !hasMetGema && !this.isSameChat(staffThread);
		await this.leaveToStaff(
			phoneNumber,
			botPhoneNumberId,
			label,
			isStranger
				? introduceGema(this.staffPendingReply(botPhoneNumberId, 'media'), getTimeGreeting())
				: this.staffPendingReply(botPhoneNumberId, 'media'),
		);
	};

	/**
	 * Un comprobante que Gema no pudo facturar. El cliente pudo haber pagado: se le
	 * dice que llegó, sin darle el pago por confirmado, y queda registrado el motivo.
	 */
	private leaveReceiptToStaff = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		error: unknown,
	): Promise<void> => {
		await this.logService
			.logError({ context: 'receipt', error, phoneNumber, botPhoneNumberId })
			.catch(e => console.error('[WhatsApp Agent] Failed to save error log:', e));

		const label = '[Comprobante de pago por revisar]';
		const line = getLineByPhoneNumberId(botPhoneNumberId);
		if (line && (await this.aiStateService.isPaused(botPhoneNumberId, phoneNumber))) {
			this.logInbound(line, phoneNumber, label, 'skipped:paused', null);
			return;
		}
		await this.leaveToStaff(
			phoneNumber,
			botPhoneNumberId,
			label,
			'Recibimos su comprobante, gracias. Permítame y lo confirmo.',
			'receipt_review',
		);
	};

	/** Si un vendedor le escribió hace poco: presentarse o saludar de cero sobraría. */
	private isSameChat = (thread: ThreadMessage[] | null): boolean =>
		!!thread?.some(
			m => m.isHuman && Date.now() - m.at.getTime() < SAME_CHAT_MS,
		);

	/**
	 * Cola serial por usuario: garantiza que no se procesen dos mensajes del mismo
	 * número en paralelo, evitando que un handler sobrescriba los cambios de sesión
	 * (carrito) que hizo otro handler concurrente.
	 */
	private runInTurn = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		task: () => Promise<void>,
	): Promise<void> => {
		const key = this.conversationKey(botPhoneNumberId, phoneNumber);
		const prev = this.processingQueue.get(key);
		let resolveCurrent!: () => void;
		const current = new Promise<void>(resolve => {
			resolveCurrent = resolve;
		});
		this.processingQueue.set(key, current);
		if (prev) await prev;

		try {
			await task();
		} finally {
			resolveCurrent();
			// Limpiar la entrada solo si sigue siendo la nuestra (no hay otra en cola)
			if (this.processingQueue.get(key) === current) {
				this.processingQueue.delete(key);
			}
		}
	};

	private processAndReply = (
		phoneNumber: string,
		botPhoneNumberId: string,
		text: string,
	): Promise<void> =>
		this.runInTurn(phoneNumber, botPhoneNumberId, async () => {
			await this.doProcessAndReply(phoneNumber, botPhoneNumberId, text);

			// Invariante al cerrar el turno, cualquiera que sea la salida: una
			// conversación en pausa no conserva flujos a medias. Cubre tanto el
			// traspaso como el caso en que un empleado tomó la conversación
			// mientras este turno se procesaba.
			if (await this.aiStateService.isPaused(botPhoneNumberId, phoneNumber)) {
				await this.clearInFlightFlows(botPhoneNumberId, phoneNumber);
			}
		});

	private doProcessAndReply = async (
		phoneNumber: string,
		botPhoneNumberId: string,
		receivedText: string,
	) => {
		// Si el chat lo llevaba un vendedor, primero se lee lo que hablaron: Gema no
		// lo vio, y contestaría como si el cliente llegara de cero.
		const staffThread = await this.logService
			.getStaffThread(phoneNumber, botPhoneNumberId)
			.catch(err => {
				console.error('[WhatsApp Agent] Could not load the staff chat:', err);
				return null;
			});
		const staffChat = staffThread
			? await this.openai.readStaffChat(staffThread, receivedText)
			: null;
		if (staffChat) {
			console.log(
				`[WhatsApp Agent] Staff chat with ${phoneNumber} resumed as "${staffChat.kind}".`,
			);
		}
		if (staffChat?.kind === 'cierre') {
			const line = getLineByPhoneNumberId(botPhoneNumberId);
			if (line) {
				this.logInbound(line, phoneNumber, receivedText, NO_REPLY_INTENT, null);
			}
			return;
		}
		if (staffChat?.kind === 'confirmar' || staffChat?.kind === 'vendedor') {
			await this.leaveToStaff(
				phoneNumber,
				botPhoneNumberId,
				receivedText,
				this.staffPendingReply(botPhoneNumberId, staffChat.kind),
			);
			return;
		}
		// Lo que Gema recordaba es de antes del vendedor (ver resetDialogueState).
		if (staffChat) await this.resetDialogueState(botPhoneNumberId, phoneNumber);
		const isResumingStaffChat = staffChat?.kind === 'continua';

		// Read session first so we can reuse cached countryInfo
		const session: UserSession = await getSession(botPhoneNumberId, phoneNumber);

		// Use cached country info from session if available — avoids a DB query on every message
		const line = getLineByPhoneNumberId(botPhoneNumberId);
		// Lo que escribió con la tienda cerrada se atiende junto con este mensaje,
		// como si lo hubiera enviado en varias partes. Sin esto, a un "¿entonces?"
		// de la mañana Gema no sabría qué pidió anoche. Al log va solo lo recibido.
		const offHoursTexts =
			line?.officeHoursOnly && !session.lastActivityAt && !isResumingStaffChat
				? await this.logService
						.getUnansweredOffHoursTexts(phoneNumber, botPhoneNumberId)
						.catch(err => {
							console.error(
								'[WhatsApp Agent] Could not load off-hours messages:',
								err,
							);
							return [];
						})
				: [];
		const isFollowUp =
			offHoursTexts.length > 0 &&
			(await this.openai.continuesOffHours(offHoursTexts, receivedText));
		// "Quiero 2" → "¿qué producto le interesa?" → "la de mango": son 2 de mango. Si
		// contesta con otra cosa, lo que pidió antes se deja.
		const missingProductRequest = session.missingProductRequest;
		session.missingProductRequest = undefined;
		const answer = missingProductRequest
			? await this.openai.readProductTopic(
					receivedText,
					session.conversationHistory,
				)
			: null;
		const namesMissingProduct = !!answer?.isNamed;
		if (answer && !answer.isNamed && answer.topic !== 'ajeno') {
			// "No sé, el de la foto": solo quien ve la foto puede contestarle.
			await saveSession(botPhoneNumberId, phoneNumber, session);
			await this.leaveToStaff(
				phoneNumber,
				botPhoneNumberId,
				receivedText,
				this.staffPendingReply(botPhoneNumberId, 'media'),
			);
			return;
		}
		const text = isFollowUp
			? [...offHoursTexts, receivedText].join('\n')
			: namesMissingProduct
				? `${missingProductRequest} ${receivedText}`
				: (staffChat?.request ?? receivedText);
		const normalizedText = normalizeText(text);
		const countryInfo =
			session.lastCountryInfo ??
			(line ? await this.countryService.resolveForLine(line) : null);
		const countryPrefix = this.countryPrefixOf(phoneNumber);
		// Los interceptores (traspaso, compra, cotización, presentación) responden
		// antes del NLU, que es donde se registra el mensaje entrante. Sin esto el
		// panel no ve lo que el cliente escribió dentro de un flujo, y la ventana
		// de 24 h se calcula con un mensaje más viejo que el real.
		const logInterceptedInbound = (flowIntent: string): void => {
			this.logService
				.logMessage({
					phoneNumber,
					botPhoneNumberId,
					direction: 'inbound',
					text: receivedText,
					intent: flowIntent,
					countryPrefix,
				})
				.catch(err =>
					console.error('[WhatsApp Agent] Error saving inbound log:', err),
				);
		};
		const now = Date.now();
		const RESUMPTION_THRESHOLD_MS = 30 * 60 * 1000; // 30 minutos
		const hasActiveList = (session.lastProductList?.length ?? 0) > 0;
		const isNewSession = !session.lastActivityAt;
		// Al seguir la charla del vendedor no se saluda: ya venían hablando.
		const isFirstInteraction = isNewSession && !isResumingStaffChat;
		const isResumption =
			!isNewSession &&
			now - session.lastActivityAt! > RESUMPTION_THRESHOLD_MS &&
			hasActiveList;

		// ── Lookup de primera interacción y nombre de cliente (solo en primera sesión) ──
		if (isNewSession) {
			const isoCode = countryInfo?.isoCode ?? 'CO';
			const localPhone = stripCallingCode(phoneNumber);
			const [hasMetGema, existingCustomer] = await Promise.all([
				this.logService.hasMetGema(phoneNumber, botPhoneNumberId),
				this.customerService.findByPhone(localPhone, isoCode),
			]);
			const isKnownChat = isResumingStaffChat || this.isSameChat(staffThread);
			session.isFirstEverInteraction = !hasMetGema && !isKnownChat;
			if (existingCustomer?.fullName) {
				session.knownCustomerName = existingCustomer.fullName;
			}
			// Si no hay datos del cliente, el bot va a pedir nombre y ciudad en su
			// respuesta. No en un chat que ya venía: pudo darlos, y la cotización los pide.
			if (!existingCustomer && !isKnownChat) {
				session.awaitingNameAndCity = true;
			}
			console.log(
				`[WhatsApp Agent] isFirstEverInteraction=${session.isFirstEverInteraction}, knownCustomerName=${session.knownCustomerName ?? 'none'}`,
			);
		}

		// ── Extracción de nombre y ciudad cuando el cliente los da informalmente ──
		let nameJustCollected = false;
		if (
			!isFirstInteraction &&
			session.awaitingNameAndCity &&
			!session.collectedCustomerName &&
			!session.pendingQuoteFlow &&
			!session.pendingPurchaseFlow
		) {
			try {
				const extracted = await this.openai.extractNameAndCity(text);
				if (extracted.name) {
					session.collectedCustomerName = extracted.name;
					session.awaitingNameAndCity = false;
					nameJustCollected = true;
					console.log(
						`[WhatsApp Agent] Collected customer name: "${extracted.name}"${extracted.city ? `, city: "${extracted.city}"` : ''}`,
					);
				}
				if (extracted.city) {
					session.collectedCity = extracted.city;
				}
			} catch (err) {
				console.warn('[WhatsApp Agent] Failed to extract name/city:', err);
			}
		}

		session.lastActivityAt = now;
		await saveSession(botPhoneNumberId, phoneNumber, session);

		// ── Petición explícita de hablar con una persona, por encima del flujo ──
		// Los interceptores de compra y cotización responden antes de que el NLU
		// llegue a clasificar, así que sin esta salida un cliente atascado en el
		// formulario pediría ayuda y el bot le seguiría pidiendo la cédula: justo
		// el momento en que más falta hace el traspaso.
		if (
			(session.pendingPurchaseFlow || session.pendingQuoteFlow) &&
			isExplicitHumanRequest(normalizedText)
		) {
			logInterceptedInbound('human_handoff');
			const handoffReply =
				'Con gusto le comunico con una persona del equipo. Dejo aquí la conversación para que le atiendan. 🙌' +
				this.handoffNote(botPhoneNumberId);

			session.lastBotMessage = handoffReply;
			await saveSession(botPhoneNumberId, phoneNumber, session);
			await this.sendReply(phoneNumber, botPhoneNumberId, handoffReply);
			await this.aiStateService.pause(
				botPhoneNumberId,
				phoneNumber,
				'customer_request',
			);
			console.log(
				`[WhatsApp Agent] ${phoneNumber} asked for a human while in a flow; pausing AI.`,
			);
			this.logService
				.logMessage({
					phoneNumber,
					botPhoneNumberId,
					direction: 'outbound',
					text: handoffReply,
					intent: 'human_handoff',
					countryPrefix: this.countryPrefixOf(phoneNumber),
				})
				.catch(err =>
					console.error('[WhatsApp Agent] Error saving outbound log:', err),
				);
			return;
		}

		// ── Interceptor: flujo de compra activo ──
		if (session.pendingPurchaseFlow) {
			let purchaseReply: string | null;
			try {
				purchaseReply = await this.flowsService.handlePurchaseFlowStep(
					phoneNumber,
					botPhoneNumberId,
					text,
					normalizedText,
					session,
					countryInfo,
				);
			} catch (err) {
				if (!(err instanceof AiUnavailableError)) throw err;
				await this.handleAiUnavailable(
					phoneNumber,
					botPhoneNumberId,
					session,
					receivedText,
					err,
				);
				return;
			}
			if (purchaseReply !== null) {
				logInterceptedInbound('purchase_flow');
				// Cadena vacía: handlePurchaseFlowStep ya envió todo en un solo
				// mensaje (ej. imagen del QR con caption) y no requiere texto adicional.
				if (purchaseReply) {
					session.lastBotMessage = purchaseReply;
				}
				await saveSession(botPhoneNumberId, phoneNumber, session);
				if (purchaseReply) {
					await new Promise(resolve => setTimeout(resolve, REPLY_DELAY_MS));
					await this.sendReply(phoneNumber, botPhoneNumberId, purchaseReply);
				}
				this.logService
					.logMessage({
						phoneNumber,
						botPhoneNumberId,
						direction: 'outbound',
						text: purchaseReply || session.lastBotMessage || '',
						intent: 'purchase_flow',
						countryPrefix: this.countryPrefixOf(phoneNumber),
					})
					.catch(err =>
						console.error('[WhatsApp Agent] Error saving outbound log:', err),
					);
				return;
			}
		}

		// ── Interceptor: flujo de cotización activo ──
		if (session.pendingQuoteFlow) {
			let quoteReply: string | null;
			try {
				quoteReply = await this.flowsService.handleQuoteFlowStep(
					phoneNumber,
					botPhoneNumberId,
					text,
					normalizedText,
					session,
					countryInfo,
				);
			} catch (err) {
				if (!(err instanceof AiUnavailableError)) throw err;
				await this.handleAiUnavailable(
					phoneNumber,
					botPhoneNumberId,
					session,
					receivedText,
					err,
				);
				return;
			}
			if (quoteReply !== null) {
				logInterceptedInbound('quote_flow');
				session.lastBotMessage = quoteReply;
				await saveSession(botPhoneNumberId, phoneNumber, session);
				const countryPrefix = this.countryPrefixOf(phoneNumber);
				await new Promise(resolve => setTimeout(resolve, REPLY_DELAY_MS));
				await this.sendReply(phoneNumber, botPhoneNumberId, quoteReply);
				this.logService
					.logMessage({
						phoneNumber,
						botPhoneNumberId,
						direction: 'outbound',
						text: quoteReply,
						intent: 'quote_flow',
						countryPrefix,
					})
					.catch(err =>
						console.error('[WhatsApp Agent] Error saving outbound log:', err),
					);
				return;
			}
		}

		// ── Interceptor: elección de presentación pendiente (kilos sueltos vs bloque/caja) ──
		// Si el turno anterior le preguntó al cliente cómo prefiere llevar un peso
		// (ej. "10 kilos" → sueltos o en bloque), resolvemos su respuesta aquí antes del
		// NLU. Si el mensaje no expresa una preferencia clara, el método limpia el
		// pendiente y devuelve null → sigue el flujo normal.
		if (session.pendingPresentationChoice) {
			const presentationReply =
				await this.intentHandlerService.resolvePendingPresentationChoice(
					session,
					phoneNumber,
					botPhoneNumberId,
					text,
					normalizedText,
					countryInfo,
				);
			if (presentationReply !== null) {
				logInterceptedInbound('presentation_choice');
				// Cadena vacía: con el pago abierto ya salió el QR nuevo como imagen con
				// su texto, y no hay nada más que enviar.
				const presentationSent = presentationReply === '';
				if (!presentationSent) session.lastBotMessage = presentationReply;
				const presentationUserTurn: ConversationTurn = {
					role: 'user',
					text: truncateText(text, CONVERSATION_HISTORY_MESSAGE_MAX_CHARS),
					ts: now,
				};
				const presentationBotTurn: ConversationTurn = {
					role: 'bot',
					text: (presentationReply || session.lastBotMessage || '').slice(
						0,
						CONVERSATION_HISTORY_MESSAGE_MAX_CHARS,
					),
					ts: Date.now(),
				};
				session.conversationHistory = [
					...(session.conversationHistory ?? []),
					presentationUserTurn,
					presentationBotTurn,
				].slice(-CONVERSATION_HISTORY_MAX_TURNS * 2);
				await saveSession(botPhoneNumberId, phoneNumber, session);
				if (!presentationSent) {
					await new Promise(resolve => setTimeout(resolve, REPLY_DELAY_MS));
					await this.sendReply(phoneNumber, botPhoneNumberId, presentationReply);
				}
				this.logService
					.logMessage({
						phoneNumber,
						botPhoneNumberId,
						direction: 'outbound',
						text: presentationReply || session.lastBotMessage || '',
						intent: 'presentation_choice',
						countryPrefix,
					})
					.catch(err =>
						console.error('[WhatsApp Agent] Error saving outbound log:', err),
					);
				return;
			}
		}

		// ── NLU: clasificación de intención y extracción de slots ──
		// Única fuente de intención. Reemplaza el antiguo motor de reglas/regex: una
		// sola llamada al LLM produce el intent y todos los slots estructurados.
		let intent: string;
		let aiSearchQuery: string | undefined;
		let aiSelectionIndexes: number[] | undefined;
		let aiVariantHint: string | undefined;
		let aiQuantity: number | undefined;
		let aiQuantities: number[] | undefined;
		let aiProductList:
			| Array<{ productHint: string; quantity: number; variantHint?: string }>
			| undefined;
		let aiReasoning: string | undefined;
		let aiChanges: CartChange[] | undefined;
		let aiNeedsClarification: boolean | undefined;
		let aiRecommendFromList: boolean | undefined;
		let aiFaqTopic: string | undefined;
		let aiPaymentMethod: 'card' | 'nequi' | 'transfer' | undefined;
		let aiSecondaryIntent: NLUIntent | undefined;
		let asksPresentation = false;
		let staffMatter: StaffMatter = 'ninguno';
		let bringsOnlyData = false;
		let declinesPending = false;

		try {
			const activeProductsList = hasActiveList
				? (session.lastProductList ?? []).map((p, i) => {
						const variantNames = p.variants.map(v => v.name).filter(Boolean);
						const label =
							variantNames.length === 1
								? `${p.name} – ${variantNames[0]}`
								: variantNames.length > 1
									? `${p.name} (variantes: ${variantNames.join(', ')})`
									: p.name;
						return { index: i + 1, label };
					})
				: undefined;

			// Van a la par con el NLU para no sumar espera
			// "¿Le incluyo algo de esto o seguimos sin eso?": un "sin eso" no puede agregarlo
			const pendingAnswerRead =
				session.awaitsOrderAnswer && (session.openOrder || session.checkoutAfterAnswer)
					? this.openai.readPendingAnswer(text, session.lastBotMessage ?? '')
					: Promise.resolve(null);
			const staffMatterRead = this.openai.readStaffMatter(
				text,
				session.conversationHistory,
			);
			const givenDataRead =
				!session.pendingPurchaseFlow &&
				!session.pendingQuoteFlow &&
				(isFirstInteraction || mayCarryCustomerData(text))
					? this.openai
							.extractOrderData(text, session.lastBotMessage)
							.then(({ onlyData, ...read }) => {
								// "¿Hacen envíos a Cartagena?" no dice que viva allá
								const data = read.location ? read : { ...read, city: undefined };
								const given = Object.entries(data).filter(([, v]) => !!v);
								if (given.length === 0) return;
								session.givenData = {
									...session.givenData,
									...Object.fromEntries(given),
								};
								session.collectedCustomerName ??= data.fullName;
								if (data.fullName) session.awaitingNameAndCity = false;
								bringsOnlyData =
									!!(data.dni || data.location) &&
									(onlyData || !saysMoreThan(text, given.map(([, v]) => String(v))));
							})
							.catch(err =>
								console.warn('[WhatsApp Agent] Could not read customer data:', err),
							)
					: Promise.resolve();
			const nluRead = this.openai.detectIntentWithAI(
				text,
				hasActiveList,
				activeProductsList,
				session.awaitingMoreProducts,
				session.selectedProduct,
				// Compra desde cotización: el carrito quedó vacío al cotizar y el pedido
				// vive en el flujo de pago. El NLU necesita verlo para entender "agrégame
				// otra" o "quita la vainilla" mientras espera el comprobante.
				session.cart?.length
					? session.cart
					: (session.pendingPurchaseFlow?.items ??
						(session.lastQuoteId ? session.quotedCart : undefined) ??
						session.cart),
				session.lastBotMessage,
				session.conversationHistory,
			);
			// Todas juntas: si una falla sola antes de esperarla, Node cierra el proceso
			const [nluResult, matter, pendingAnswer] = await Promise.all([
				nluRead,
				staffMatterRead,
				pendingAnswerRead,
				givenDataRead,
			]);
			// "Ya hice el pago" del pedido que armó con Gema no es un pedido de antes
			staffMatter =
				matter === 'pedido_hecho' && session.pendingPurchaseFlow ? 'ninguno' : matter;

			const primaryIntent = nluResult.primary;
			aiSearchQuery = primaryIntent.searchQuery;
			aiSelectionIndexes = primaryIntent.selectionIndexes;
			aiVariantHint = primaryIntent.variantHint;
			aiQuantity = primaryIntent.quantity;
			aiQuantities = primaryIntent.quantities;
			aiProductList = primaryIntent.productList;
			aiNeedsClarification = primaryIntent.needsClarification;
			aiRecommendFromList = primaryIntent.recommendFromList;
			aiFaqTopic = primaryIntent.faqTopic;
			aiPaymentMethod = primaryIntent.paymentMethod;
			// NUEVO: Razonamiento y cambios basados en modelo (más flexible que slots)
			aiReasoning = primaryIntent.reasoning;
			aiChanges = primaryIntent.changes;
			aiSecondaryIntent = nluResult.secondary ?? undefined;
			asksPresentation = isPresentationQuestion(
				text,
				primaryIntent.asksPresentation,
			);

			// unknown + producto seleccionado → seguir la conversación del producto.
			// unknown + sin contexto → saludo genérico.
			intent =
				primaryIntent.intent === 'unknown'
					? session.selectedProduct
						? 'product_followup'
						: 'greeting'
					: primaryIntent.intent;

			// Lista activa de un solo producto + cantidad sin selección previa →
			// selección implícita del único producto (preserva comportamiento anterior).
			if (
				(intent === 'product_followup' || intent === 'greeting') &&
				!session.selectedProduct &&
				aiQuantity !== undefined &&
				hasActiveList &&
				(session.lastProductList?.length ?? 0) === 1
			) {
				intent = 'select_product';
				aiSelectionIndexes = [1];
			}

			// Se le ofreció una sola opción ("Tengo el alcohol de 1 lt, ¿le sirve?") y
			// responde "sí": es esa opción. El NLU lo tomaba como intención de compra
			// sin productos y preguntaba qué quería
			// o lo vuelve a pedir como producto nuevo ("dale" → new del mismo producto),
			// lo que repetía la oferta en bucle
			const offered = session.lastProductList?.[0];
			const reAsksOffered =
				!!offered &&
				(intent === 'edit_cart' || intent === 'multi_product_add') &&
				(aiChanges?.length ?? 0) > 0 &&
				aiChanges!.every(
					c =>
						c.action === 'new' &&
						!!c.product &&
						allHintWordsMatch(c.product, offered.name),
				);
			// "¿Y no tienes la de 10 kg?" tras la oferta no la acepta: pregunta por otra
			if (
				session.pendingChoiceQty &&
				!asksPresentation &&
				(session.lastProductList?.length ?? 0) === 1 &&
				session.pendingChoiceQty.variantIds.includes(
					session.lastProductList![0].variants[0]?.variantId,
				) &&
				(reAsksOffered ||
					(['affirmation', 'purchase_intent', 'product_followup', 'greeting'].includes(
						intent,
					) &&
						!(aiProductList?.length ?? 0)))
			) {
				intent = 'select_product';
				aiSelectionIndexes = [1];
			}

			const said = normalizedText.split(/[^a-z0-9ñ]+/).filter(w => w.length > 2);
			const isNamed = (product?: string): boolean => {
				const words = normalizeText(product ?? '')
					.split(/[^a-z0-9ñ]+/)
					.filter(w => w.length > 2 && !/^\d/.test(w));
				// "Fragancia de coco" no nombra la de vainilla
				const own = words.filter(w => !PRODUCT_FAMILY_WORDS.has(stemTerm(w)));
				return (own.length > 0 ? own : words).some(w => said.some(s => fuzzyWordMatch(s, w)));
			};
			// "No, y quíteme la vainilla": además cambia algo que ya lleva
			const changesOrder = !!aiChanges?.some(
				c =>
					c.action !== 'new' &&
					isNamed(c.product) &&
					(session.cart ?? []).some(i =>
						allHintWordsMatch(c.product!, `${i.productName} ${i.variantName ?? ''}`),
					),
			);
			if (pendingAnswer === 'seguir') {
				declinesPending = true;
				// "Ya no quiero nada, cancele todo" no es seguir sin eso
				if (!changesOrder && !['cancel_order', 'human_handoff', 'complaint'].includes(intent)) {
					intent = 'order_complete';
					aiSecondaryIntent = undefined;
				}
			} else if (
				pendingAnswer === 'incluir' &&
				['affirmation', 'purchase_intent', 'order_complete', 'greeting'].includes(intent) &&
				!aiSelectionIndexes?.length &&
				session.pendingChoiceQty?.isOneEach
			) {
				intent = 'affirmation';
			} else if (pendingAnswer === 'incluir' && intent !== 'select_product') {
				if (!ORDER_INTENTS.has(intent)) intent = 'which_pending';
			}

			// "La de 1 kg" de la transparente: el NLU a veces quitaba la blanca que ya llevaba.
			// Cambiar de presentación el mismo producto sí es un cambio.
			if (intent === 'edit_cart' && (aiChanges?.length ?? 0) > 1 && onlyPicksSize(normalizedText)) {
				const added = aiChanges!.filter(c => c.action === 'new' && c.product);
				aiChanges = aiChanges!.filter(
					c =>
						c.action === 'new' ||
						added.some(a => allHintWordsMatch(a.product!, c.product ?? '')),
				);
			}
			// "La 1 porfa" o "la de 1 kg" sobre la lista: el NLU dice cuál producto es, pero al
			// escribirlo como agregado nuevo se come la presentación y se le volvía a preguntar
			if (intent === 'edit_cart' && aiChanges?.length === 1 && hasActiveList) {
				const [change] = aiChanges;
				const listed = pickedFromList(session.lastProductList ?? [], change, normalizedText);
				if (listed) aiChanges = [{ ...change, ...listed }];
			}

			// "Factúrame X" es un pedido, no una cotización. El NLU lo confunde aunque
			// el prompt lo diga, y por cotización el cliente terminaba en otro flujo
			if (
				intent === 'request_quote' &&
				/\b(factur|vendeme|despachame)/.test(normalizedText) &&
				!/\bcotiz/.test(normalizedText)
			) {
				intent = (aiProductList?.length ?? 0) > 0 ? 'multi_product_add' : 'search_product';
				aiQuantity ??= aiProductList?.[0]?.quantity;
			}

			// Solo cantidad + producto, sin pregunta ("un bloque de soya apf",
			// "2 mechas"): es un pedido. Sin cantidad el NLU lo tomaba como consulta y
			// solo mostraba el producto. Un peso o volumen ("500 gramos") no cuenta
			if (
				intent === 'search_product' &&
				aiQuantity === undefined &&
				!text.includes('?') &&
				detectRequestedMeasure(normalizedText) === null
			) {
				const leadingQty = leadingQuantity(normalizedText);
				if (leadingQty !== null) aiQuantity = leadingQty;
			}

			// "5 fragancia mango 20 ml": el NLU a veces devuelve 1. Si el producto viene
			// repetido, el NLU ya separó las unidades.
			for (const [i, p] of (aiProductList ?? []).entries()) {
				if (aiProductList!.some((o, j) => j !== i && o.productHint === p.productHint)) continue;
				p.quantity = correctedQuantity(normalizedText, p.productHint, p.quantity);
			}
			for (const [i, c] of (aiChanges ?? []).entries()) {
				if (c.action !== 'new' || !c.product) continue;
				if (aiChanges!.some((o, j) => j !== i && o.product === c.product)) continue;
				c.quantity = correctedQuantity(normalizedText, c.product, c.quantity ?? 1);
			}

			// "Sí" o "sin la arcilla" después de un pedido: el NLU a veces repite lo que ya
			// se agregó y se cobraba dos veces. Sumar algo que ya lleva exige que lo diga.
			const asksForMore =
				/\b(?:otr[oa]s?|mas)\b/.test(normalizedText) ||
				statesQuantityBesidesSelection(normalizedText, []) ||
				session.pendingStockConfirmQty !== undefined;
			const namesAnother = !!aiChanges?.some(c => isNamed(c.product));
			if (intent === 'edit_cart' && aiChanges?.length && (!asksForMore || namesAnother)) {
				const real = aiChanges.filter(c => {
					const isRepeated =
						c.action === 'increase' ||
						(c.action === 'new' &&
							!!c.product &&
							(session.cart?.length
								? session.cart
								: (session.pendingPurchaseFlow?.items ?? [])
							).some(i =>
								allHintWordsMatch(c.product!, `${i.productName} ${i.variantName ?? ''}`),
							));
					// "No, deme 2 de coco" le dice no a lo ofrecido, no a lo que ya lleva
					const isUnrelated =
						!!pendingAnswer && namesAnother && (c.action === 'remove' || c.action === 'set');
					return !(isRepeated || isUnrelated) || isNamed(c.product);
				});
				if (real.length < aiChanges.length) {
					console.log('[WhatsApp Agent] Dropped repeated additions the customer did not ask for');
					aiChanges = real;
					if (real.length === 0) intent = 'order_complete';
				}
			}
			// "Sí, y agrégueme 2 de coco": el "sí" es a lo ofrecido, que el NLU dejaba por fuera
			const offers = session.pendingChoiceQty;
			if (
				pendingAnswer === 'incluir_y_mas' &&
				offers?.isOneEach &&
				[
					...(aiChanges ?? []).map(c => c.product),
					...(aiProductList ?? []).map(p => p.productHint),
				].some(isNamed)
			) {
				for (const p of session.lastProductList ?? []) {
					const variant = p.variants[0];
					if (!offers.variantIds.includes(variant.variantId)) continue;
					const { quantity, measure } = offers.byVariant?.[variant.variantId] ?? offers;
					const size = measure && variantAmountIn(variant.name, measure.dimension);
					const units = size && measure.base % size === 0 ? measure.base / size : quantity;
					if (intent === 'multi_product_add' && aiProductList?.length) {
						const listed = aiProductList.find(i => allHintWordsMatch(i.productHint, p.name));
						if (listed) {
							if (!isNamed(p.name)) listed.quantity = units;
							continue;
						}
						aiProductList.push({ productHint: p.name, quantity: units, variantHint: variant.name });
					} else {
						const accepted: CartChange = {
							action: 'new',
							product: p.name,
							quantity: units,
							variant: variant.name,
						};
						const isOffer = (c: CartChange): boolean =>
							!!c.product && allHintWordsMatch(c.product, `${p.name} ${variant.name}`);
						// "Sí, las 2 de mango y 1 de coco": si la nombra, vale la cantidad que dijo
						if (isNamed(p.name) && aiChanges?.some(isOffer)) continue;
						intent = 'edit_cart';
						aiChanges = [...(aiChanges ?? []).filter(c => !isOffer(c)), accepted];
					}
				}
			}
			// "Sí" a "¿se lo incluyo?", sin nombrar nada ni decir cuántas: es lo que se ofreció
			if (
				pendingAnswer === 'incluir' &&
				session.pendingChoiceQty?.isOneEach &&
				// "Solo 2" son dos, no las que se ofrecieron
				normalizedText.split(/\s+/).every(w => leadingQuantity(w) === null) &&
				![
					...(aiChanges ?? []).map(c => c.product),
					...(aiProductList ?? []).map(p => p.productHint),
				].some(isNamed) &&
				!aiSelectionIndexes?.length
			) {
				intent = 'affirmation';
				aiSecondaryIntent = undefined;
			}

			// "Bueno, la 1" tras pedir "dos ceras": el NLU a veces toma el número de la
			// opción como cantidad y pisaba las dos. Si el mensaje no trae otra
			// cantidad, manda la que pidió antes de ver las opciones
			if (
				intent === 'select_product' &&
				session.pendingChoiceQty &&
				(aiQuantity !== undefined || aiQuantities !== undefined) &&
				!statesQuantityBesidesSelection(normalizedText, aiSelectionIndexes ?? [])
			) {
				aiQuantity = undefined;
				aiQuantities = undefined;
			}

			// "Solo 2" a "solo me quedan 4, ¿se lo incluyo?": el NLU agregaba las 4 o le
			// cambiaba la cantidad a otro producto del pedido
			const offeredOne =
				session.pendingChoiceQty?.isOneEach && session.lastProductList?.length === 1
					? session.lastProductList[0].variants[0]
					: undefined;
			const onlyOptionQty =
				offeredOne &&
				pendingAnswer &&
				pendingAnswer !== 'seguir' &&
				!text.includes('?') &&
				// "2 de coco" no son dos de lo ofrecido
				![
					...(aiChanges ?? []).map(c => c.product ?? ''),
					...(aiProductList ?? []).map(p => p.productHint),
				].some(p => isNamed(p) && !allHintWordsMatch(p, session.lastProductList![0].name)) &&
				normalizedText.trim().split(/\s+/).length <= 4
					? quantityOfOnlyOption(normalizedText)
					: null;
			if (onlyOptionQty !== null) {
				intent = 'select_product';
				aiSelectionIndexes = [1];
				aiQuantity = Math.min(onlyOptionQty, offeredOne!.totalQty);
				aiQuantities = undefined;
				aiChanges = undefined;
				aiProductList = undefined;
				aiSecondaryIntent = undefined;
			}
			// El NLU a veces cambia de renglón: "la 1" traía la primera de otra búsqueda
			// También si antes de contestar preguntó otra cosa y la lista sigue abierta
			const isListShown =
				(!!pendingAnswer || !!session.openOrder) &&
				(session.lastProductList?.length ?? 0) > 1 &&
				!!session.pendingChoiceQty?.byVariant &&
				session.pendingChoiceQty.variantIds.join() ===
					session.lastProductList!.map(p => p.variants[0]?.variantId).join();
			const listSize = isListShown ? session.lastProductList!.length : 0;
			// "3 de la 2"
			const several = normalizedText
				.trim()
				.match(/^(?:deme |quiero )?(\d{1,3}) de (?:la|el) (\d{1,2})$/);
			const hasSeveral = !!several && Number(several[2]) >= 1 && Number(several[2]) <= listSize;
			const numbered = hasSeveral
				? [Number(several[2])]
				: optionNumbers(normalizedText, listSize);
			if (numbered.length > 0) {
				staffMatter = 'ninguno';
				declinesPending = false;
				intent = 'select_product';
				aiSelectionIndexes = numbered;
				aiQuantity = hasSeveral ? Number(several[1]) : undefined;
				aiQuantities = undefined;
				aiChanges = undefined;
				aiProductList = undefined;
				aiSecondaryIntent = undefined;
			}
			// Un "sí" suelto con varias presentaciones no dice cuál: el NLU elegía la más cara
			if (
				listSize > 0 &&
				numbered.length === 0 &&
				!session.pendingChoiceQty?.isOneEach &&
				/^(?:(?:si|claro|dale|bueno|por favor|porfa|gracias)[\s,.!]*)+$/.test(normalizedText.trim())
			) {
				intent = 'which_pending';
				staffMatter = 'ninguno';
				aiSecondaryIntent = undefined;
			}
			// Contestó por el producto: no es un asunto para la tienda
			if (pendingAnswer === 'incluir' && staffMatter === 'pedido_hecho') staffMatter = 'ninguno';

			// Búsqueda nueva → limpiar el producto seleccionado previo.
			if (intent === 'search_product') {
				session.selectedProduct = undefined;
			}

			console.log(
				`[WhatsApp Agent] AI intent: ${primaryIntent.intent}` +
					(nluResult.secondary
						? ` + secondary: ${nluResult.secondary.intent}`
						: '') +
					(aiSearchQuery ? `, searchQuery: "${aiSearchQuery}"` : '') +
					(aiSelectionIndexes ? `, selection: [${aiSelectionIndexes}]` : '') +
					(aiVariantHint ? `, variantHint: "${aiVariantHint}"` : '') +
					(aiQuantity !== undefined ? `, qty: ${aiQuantity}` : '') +
					(asksPresentation ? ', asksPresentation' : '') +
					(aiProductList
						? `, productList: ${JSON.stringify(aiProductList)}`
						: '') +
					(aiNeedsClarification ? ', needsClarification' : '') +
					(aiFaqTopic ? `, faqTopic: "${aiFaqTopic}"` : '') +
					(aiReasoning ? `, reasoning: "${aiReasoning}"` : '') +
					(aiChanges ? `, changes: ${JSON.stringify(aiChanges)}` : ''),
			);
		} catch (err) {
			// Sin NLU no se adivina la intención: responder a ciegas (antes, un
			// saludo genérico) ignora lo que dijo el cliente y el punto del flujo.
			// El SDK de OpenAI ya reintentó los errores pasajeros.
			console.warn('[WhatsApp Agent] AI intent detection failed:', err);
			await this.handleAiUnavailable(
				phoneNumber,
				botPhoneNumberId,
				session,
				receivedText,
				new AiUnavailableError('nlu', err),
			);
			return;
		}

		// Resumption: si el cliente vuelve tras una pausa larga y no trae una solicitud
		// concreta nueva, retomar el contexto del producto anterior.
		if (
			isResumption &&
			(intent === 'greeting' || intent === 'product_followup')
		) {
			intent = 'resumption';
		}

		// Si el cliente acaba de dar su nombre/ciudad, tratarlo como name_collected —
		// SALVO que el mismo mensaje también traiga un pedido/consulta de producto (p. ej.
		// mensajes juntados por el buffer: "Carlos desde Soledad\nDame 4 aceites"). En ese
		// caso el nombre ya quedó guardado y dejamos que el intent del NLU procese el
		// producto (si no, se perdería el pedido y el bot confirmaría algo sin agregarlo).
		if (nameJustCollected) {
			// ¿El mensaje trae ADEMÁS un pedido/consulta con contenido real de producto?
			const hasProductContent =
				(intent === 'search_product' && !!aiSearchQuery) ||
				(intent === 'multi_product_add' &&
					((aiProductList?.length ?? 0) > 0 || (aiChanges?.length ?? 0) > 0)) ||
				(intent === 'edit_cart' && (aiChanges?.length ?? 0) > 0) ||
				(intent === 'select_product' &&
					(aiSelectionIndexes?.length ?? 0) > 0) ||
				intent === 'request_quote' ||
				intent === 'purchase_intent' ||
				intent === 'show_cart' ||
				// "Laura Gómez, ¿me regala la dirección?": también preguntó algo
				!!aiFaqTopic ||
				['general_question', 'human_handoff', 'complaint', 'cancel_order'].includes(intent);
			if (!hasProductContent) {
				intent = 'name_collected';
			} else {
				console.log(
					`[WhatsApp Agent] Name collected but message also has product intent (${intent}); processing product, name saved.`,
				);
			}
		}

		// Mandó su cédula o su dirección sin que se las pidieran: no elige un producto
		if (bringsOnlyData) {
			intent = 'data_given';
			aiFaqTopic = undefined;
			aiSelectionIndexes = undefined;
			aiSecondaryIntent = undefined;
		}

		console.log(
			`[WhatsApp Agent] Intent detected: ${intent} (resumption: ${isResumption}, staff matter: ${staffMatter})`,
		);

		// Un pedido ya hecho, una recogida, cuándo despachan o alguien del equipo: eso solo
		// lo sabe la tienda. Si además está armando el pedido, primero se le anota.
		const needsStaff = staffMatter !== 'ninguno' && intent !== 'human_handoff';
		const staffReply = this.staffPendingReply(
			botPhoneNumberId,
			staffMatter === 'despacho' ? 'confirmar' : 'vendedor',
		);
		if (needsStaff && !ORDER_INTENTS.has(intent)) {
			const isStranger =
				session.isFirstEverInteraction && !session.hasIntroducedByName;
			if (isStranger) session.hasIntroducedByName = true;
			await saveSession(botPhoneNumberId, phoneNumber, session);
			await this.leaveToStaff(
				phoneNumber,
				botPhoneNumberId,
				receivedText,
				isStranger ? introduceGema(staffReply, getTimeGreeting()) : staffReply,
			);
			return;
		}

		this.logService
			.logMessage({
				phoneNumber,
				botPhoneNumberId,
				direction: 'inbound',
				text: receivedText,
				intent,
				countryPrefix,
			})
			.catch(err => {
				console.error(
					'[WhatsApp Agent] Error saving inbound message log:',
					err,
				);
				this.logService
					.logError({
						context: 'logMessage:inbound',
						error: err,
						phoneNumber,
						botPhoneNumberId,
						rawText: text,
					})
					.catch(e =>
						console.error('[WhatsApp Agent] Failed to save error log:', e),
					);
			});

		const ctx: IntentContext = {
			session,
			phoneNumber,
			botPhoneNumberId,
			text,
			normalizedText,
			countryInfo,
			isFirstInteraction,
			answersMissingProduct: !!missingProductRequest,
			hasActiveList,
			aiSearchQuery,
			aiSelectionIndexes,
			aiVariantHint,
			aiQuantity,
			aiQuantities,
			aiProductList,
			aiReasoning: aiReasoning,
			aiChanges: aiChanges,
			aiNeedsClarification,
			aiRecommendFromList,
			aiFaqTopic,
			aiPaymentMethod,
			asksPresentation,
			// Si pasa a un vendedor, el cobro lo sigue él
			secondaryIntent: needsStaff ? undefined : aiSecondaryIntent,
			declinesPending,
			knownCustomerName:
				session.knownCustomerName ?? session.collectedCustomerName,
			// Cliente nuevo sin datos: el cierre de la respuesta debe pedir nombre y ciudad,
			// pero SOLO una vez (no en cada turno). Si el cliente no responde, se recogen
			// más adelante en el flujo de cotización/compra.
			awaitingNameAndCity:
				session.awaitingNameAndCity === true &&
				!session.askedNameAndCity &&
				!session.pendingQuoteFlow &&
				!session.pendingPurchaseFlow,
		};

		// En cuanto este turno incluya la solicitud de nombre y ciudad, marcamos que ya
		// se pidió para no repetirla en los siguientes mensajes.
		if (ctx.awaitingNameAndCity) {
			session.askedNameAndCity = true;
		}

		// La cantidad pedida antes de mostrar opciones solo vale para la respuesta a
		// esa pregunta. Si en este turno el cliente siguió con otra cosa, se
		// descarta abajo: si no, se sumaría a un pedido posterior del mismo producto.
		const pendingChoiceAtStart = session.pendingChoiceQty ?? null;
		const cartAtStart = cartSignature(session.cart);
		// Igual con la cantidad ofrecida por poco stock ("solo me quedan 16, ¿se
		// las incluyo?"): si no la tomó en este turno, un "sí" posterior a otra
		// cosa no debe agregar esas unidades.
		const pendingStockAtStart = session.pendingStockConfirmQty;
		const stockOfferAtStart = session.stockOfferSeq;

		let handlerReply: string;
		try {
			handlerReply = await this.intentHandlerService.handle(intent, ctx);
		} catch (err) {
			if (!(err instanceof AiUnavailableError)) throw err;
			await this.handleAiUnavailable(
				phoneNumber,
				botPhoneNumberId,
				session,
				receivedText,
				err,
			);
			return;
		}
		if (
			pendingChoiceAtStart &&
			session.pendingChoiceQty === pendingChoiceAtStart &&
			!session.openOrder &&
			(MOVES_ON_FROM_CHOICE.has(intent) ||
				cartSignature(session.cart) !== cartAtStart)
		) {
			session.pendingChoiceQty = null;
		}
		if (
			pendingStockAtStart !== undefined &&
			session.pendingStockConfirmQty === pendingStockAtStart &&
			session.stockOfferSeq === stockOfferAtStart &&
			(MOVES_ON_FROM_CHOICE.has(intent) ||
				cartSignature(session.cart) !== cartAtStart)
		) {
			session.pendingStockConfirmQty = undefined;
		}
		if (session.pendingStockConfirmQty === undefined) {
			session.pendingStockInCart = undefined;
		}
		// Misma honestidad que en la salida desde un flujo: si la tienda está
		// cerrada, no prometemos atención inmediata.
		let replyText =
			intent === 'human_handoff' && handlerReply
				? handlerReply + this.handoffNote(botPhoneNumberId)
				: handlerReply;

		if (needsStaff && replyText) {
			replyText = `${stripClosingQuestion(replyText)}\n\n${staffReply}${this.offHoursHandoffNote(botPhoneNumberId)}`;
		}

		// A un "muchas gracias" suelto no se le contesta presentándose
		if (
			replyText &&
			intent !== 'farewell' &&
			session.isFirstEverInteraction &&
			!session.hasIntroducedByName
		) {
			replyText = introduceGema(replyText, getTimeGreeting());
			session.hasIntroducedByName = true;
		}

		// Una respuesta vacía ('') significa que el handler ya envió todo por su cuenta
		// (p. ej. el QR de pago como imagen con caption): no hay texto adicional que enviar.
		// En ese caso, session.lastBotMessage ya fue fijado por el handler.
		const handlerSentOwnMessage = replyText === '';

		// Guardar último mensaje del bot en la sesión para contexto en próximas respuestas
		if (!handlerSentOwnMessage) {
			session.lastBotMessage = replyText;
		}

		// Actualizar historial de conversación (máx CONVERSATION_HISTORY_MAX_TURNS entradas)
		const botTurnText = handlerSentOwnMessage
			? (session.lastBotMessage ?? '')
			: replyText;
		const userTurn: ConversationTurn = {
			role: 'user',
			text: truncateText(text, CONVERSATION_HISTORY_MESSAGE_MAX_CHARS),
			ts: now,
		};
		const botTurn: ConversationTurn = {
			role: 'bot',
			text: truncateText(botTurnText, CONVERSATION_HISTORY_MESSAGE_MAX_CHARS),
			ts: Date.now(),
		};
		// Cómo trató Gema al cliente ("Sr. Carlos"). Lo decide el modelo según el
		// nombre; se guarda para cuando el modelo no esté disponible (ver
		// aiUnavailableReply). Se lee de la respuesta de Gema, no del cliente.
		const honorific = botTurnText.match(
			/\b(Sra?)\.\s+([A-ZÁÉÍÓÚÑ][a-záéíóúñ]+)/,
		);
		if (honorific) session.customerHonorific = `${honorific[1]}. ${honorific[2]}`;
		session.conversationHistory = [
			...(session.conversationHistory ?? []),
			userTurn,
			botTurn,
		].slice(-CONVERSATION_HISTORY_MAX_TURNS * 2);

		await saveSession(botPhoneNumberId, phoneNumber, session);

		if (!handlerSentOwnMessage) {
			await new Promise(resolve => setTimeout(resolve, REPLY_DELAY_MS));
			await this.sendReply(phoneNumber, botPhoneNumberId, replyText);
		}

		// El cliente pidió hablar con una persona: la IA se aparta y deja la
		// conversación al equipo, igual que si el personal hubiera escrito.
		// Va DESPUÉS de enviar a propósito: `sendReply` suprime cualquier mensaje
		// si la conversación ya está en pausa, así que pausar antes silenciaría
		// la propia despedida y el cliente se quedaría sin respuesta.
		if (intent === 'human_handoff' || needsStaff) {
			await this.aiStateService.pause(
				botPhoneNumberId,
				phoneNumber,
				needsStaff ? 'staff_pending' : 'customer_request',
			);
			await this.clearInFlightFlows(botPhoneNumberId, phoneNumber);
			console.log(
				`[WhatsApp Agent] ${phoneNumber} asked for a human on line ${botPhoneNumberId}; pausing AI.`,
			);
		}

		this.logService
			.logMessage({
				phoneNumber,
				botPhoneNumberId,
				direction: 'outbound',
				text: handlerSentOwnMessage ? (session.lastBotMessage ?? '') : replyText,
				// "Le comunico con un asesor" no lo atiende: sigue esperando a uno.
				intent:
					intent === 'human_handoff' || needsStaff ? STAFF_PENDING_INTENT : null,
				countryPrefix,
			})
			.catch(err => {
				console.error(
					'[WhatsApp Agent] Error saving outbound message log:',
					err,
				);
				this.logService
					.logError({
					context: 'logMessage:outbound',
					error: err,
					phoneNumber,
					botPhoneNumberId,
				})
					.catch(e =>
						console.error('[WhatsApp Agent] Failed to save error log:', e),
					);
			});
	};

	private handleIncomingImage = (
		phoneNumber: string,
		botPhoneNumberId: string,
		mediaId: string,
		mediaType: 'image' | 'document',
		label: string,
	): Promise<void> => {
		return this.mediaHandlerService.handleIncomingImage(
			phoneNumber,
			botPhoneNumberId,
			mediaId,
			mediaType,
			label,
			this.processingQueue,
		);
	};

	private sendReply = async (
		to: string,
		botPhoneNumberId: string,
		replyText: string,
		/** El aviso de tienda cerrada sale aunque un vendedor la tenga en pausa. */
		ignorePause = false,
	): Promise<boolean> => {
		// Último punto de control antes de salir. El turno puede tardar más de
		// 15 s (debounce + LLM + REPLY_DELAY_MS), de sobra para que un empleado
		// conteste mientras se procesa: sin esta comprobación la IA respondería
		// encima de la persona. Cubre también los interceptores de flujo, que
		// envían por su cuenta.
		if (
			!ignorePause &&
			(await this.aiStateService.isPaused(botPhoneNumberId, to))
		) {
			console.log(
				`[WhatsApp Agent] Reply to ${to} suppressed: a human took over mid-turn.`,
			);
			return false;
		}

		if (!ENV.WHATSAPP_ACCESS_TOKEN) {
			console.error('[WhatsApp Agent] WHATSAPP_ACCESS_TOKEN not set.');
			this.logService
				.logError({
					context: 'sendReply',
					error: new Error('WHATSAPP_ACCESS_TOKEN not set'),
					phoneNumber: to,
					botPhoneNumberId,
				})
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to save error log:', e),
				);
			return false;
		}

		try {
			const response = await axios.post(
				`https://graph.facebook.com/v21.0/${botPhoneNumberId}/messages`,
				{
					messaging_product: 'whatsapp',
					to,
					type: 'text',
					text: {
						body: replyText,
					},
				},
				{
					headers: {
						Authorization: `Bearer ${ENV.WHATSAPP_ACCESS_TOKEN}`,
						'Content-Type': 'application/json',
					},
					timeout: WHATSAPP_API_TIMEOUT_MS,
				},
			);
			// Se registra el wamid propio para que su eventual echo no se
			// interprete como una intervención humana.
			await this.aiStateService.registerSelfSend(
				response.data?.messages?.[0]?.id ?? null,
			);
			console.log(`[WhatsApp Agent] Reply sent to ${to}`);
			return true;
		} catch (error) {
			if (error instanceof AxiosError) {
				if (error.code === 'ECONNABORTED') {
					console.error(`[WhatsApp Agent] Timeout sending reply to ${to}`);
					this.logService
						.logError({
							context: 'sendReply:timeout',
							error,
							phoneNumber: to,
							botPhoneNumberId,
						})
						.catch(e =>
							console.error('[WhatsApp Agent] Failed to save error log:', e),
						);
				} else {
					console.error(
						`[WhatsApp Agent] WhatsApp API error [${error.response?.status}]:`,
						error.response?.data,
					);
					this.logService
						.logError({
							context: `sendReply:apiError:${error.response?.status ?? 'unknown'}`,
							error,
							phoneNumber: to,
							botPhoneNumberId,
						})
						.catch(e =>
							console.error('[WhatsApp Agent] Failed to save error log:', e),
						);
				}
			} else {
				console.error(
					'[WhatsApp Agent] Unexpected error sending reply:',
					error,
				);
				this.logService
					.logError({
						context: 'sendReply:unexpected',
						error,
						phoneNumber: to,
						botPhoneNumberId,
					})
					.catch(e =>
						console.error('[WhatsApp Agent] Failed to save error log:', e),
					);
			}
			return false;
		}
	};
}

/**
 * Instancia única. El buffer de mensajes y la cola viven en memoria dentro de
 * ella, así que quien necesite pausar a la IA desde fuera del webhook (el envío
 * de documentos desde el panel) tiene que usar la misma instancia: con otra, el
 * descarte del buffer no alcanzaría los mensajes pendientes.
 */
export const whatsAppAgentService = new WhatsAppAgentService();
