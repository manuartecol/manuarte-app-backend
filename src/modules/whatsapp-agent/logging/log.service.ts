import { Op } from 'sequelize';
import {
	WhatsAppMessageLogModel,
	MessageSource,
} from './message-log.model';
import { WhatsAppQueryLogModel, QueryType } from './query-log.model';
import { WhatsAppErrorLogModel } from './error-log.model';

/** Quedó para un vendedor: lo que escribió el cliente y la frase de espera de Gema. */
export const STAFF_PENDING_INTENT = 'staff_pending';

/** No espera respuesta: un sticker, una reacción o un "ok, gracias" al vendedor. */
export const NO_REPLY_INTENT = 'skipped:no_reply';

/** Hasta cuándo se busca lo último que habló un vendedor con el cliente. */
const STAFF_THREAD_DAYS = 7;
const STAFF_THREAD_MESSAGES = 16;

export interface ThreadMessage {
	from: 'cliente' | 'tienda';
	text: string;
	at: Date;
	isHuman: boolean;
}

const toThreadMessage = (row: WhatsAppMessageLogModel): ThreadMessage => ({
	from: row.direction === 'inbound' ? 'cliente' : 'tienda',
	text: row.text,
	at: (row as unknown as { createdDate: Date }).createdDate,
	isHuman: row.source === 'human',
});

export class WhatsAppLogService {
	/**
	 * Si Gema ya le ha respondido a este número en esta línea. Decide si se
	 * presenta. No basta con que el cliente haya escrito: quien solo ha hablado
	 * con un vendedor, o recibió el aviso de tienda cerrada, aún no la conoce.
	 */
	async hasMetGema(
		phoneNumber: string,
		botPhoneNumberId: string,
	): Promise<boolean> {
		const reply = await WhatsAppMessageLogModel.findOne({
			where: {
				phoneNumber,
				botPhoneNumberId,
				source: 'ai',
				intent: { [Op.or]: [null, { [Op.ne]: 'off_hours_notice' }] },
			},
			attributes: ['id'],
		});
		return !!reply;
	}

	/**
	 * Los últimos mensajes de un chat que quedó en manos de un vendedor, en orden:
	 * él fue el último en responder, o el cliente sigue esperándolo (lo que mandó
	 * no lo puede leer Gema). Null si la última en atender fue Gema o no hay nada.
	 */
	async getStaffThread(
		phoneNumber: string,
		botPhoneNumberId: string,
	): Promise<ThreadMessage[] | null> {
		const rows = await WhatsAppMessageLogModel.findAll({
			where: {
				phoneNumber,
				botPhoneNumberId,
				createdDate: {
					[Op.gt]: new Date(Date.now() - STAFF_THREAD_DAYS * 24 * 60 * 60 * 1000),
				},
				intent: {
					[Op.or]: [
						null,
						{
							[Op.notIn]: [
								'off_hours_notice',
								'test_command:resume',
								'skipped:command',
								NO_REPLY_INTENT,
							],
						},
					],
				},
			},
			attributes: ['direction', 'source', 'text', 'intent', 'createdDate'],
			order: [['createdDate', 'DESC']],
			limit: STAFF_THREAD_MESSAGES,
			raw: true,
		});

		const lastReplyAt = rows.findIndex(r => r.direction === 'outbound');
		const lastReply = rows[lastReplyAt];
		const unanswered = lastReplyAt < 0 ? rows : rows.slice(0, lastReplyAt);
		const isWithStaff =
			lastReply?.source === 'human' ||
			lastReply?.intent === STAFF_PENDING_INTENT ||
			unanswered.some(
				r => r.intent === 'skipped:off_hours' && r.text.startsWith('['),
			);
		if (!isWithStaff) return null;

		return rows.reverse().map(toThreadMessage);
	}

	/**
	 * Momento del último mensaje del cliente en una línea, según el log. Sirve
	 * para saber si sigue abierta la ventana de 24 h de Meta, en la que se puede
	 * escribir sin plantilla. Si el mensaje no quedó registrado (por ejemplo, un
	 * audio o un evento que llegó con el webhook caído), devuelve una fecha más
	 * antigua o null: el llamador usa entonces la plantilla, que siempre se puede
	 * enviar. El error contrario no ocurre, porque solo se registra lo que llegó.
	 */
	async getLastCustomerMessageAt(
		phoneNumber: string,
		botPhoneNumberId: string,
	): Promise<Date | null> {
		const row = await WhatsAppMessageLogModel.findOne({
			where: { phoneNumber, botPhoneNumberId, direction: 'inbound' },
			order: [['createdDate', 'DESC']],
			attributes: ['createdDate'],
		});
		return (row?.get('createdDate') as Date | undefined) ?? null;
	}

	/**
	 * Momento del último mensaje del chat, lo haya escrito el cliente, un
	 * vendedor o Gema. El aviso automático de tienda cerrada no cuenta: nadie
	 * está conversando.
	 */
	async getLastActivityAt(
		phoneNumber: string,
		botPhoneNumberId: string,
	): Promise<Date | null> {
		const row = await WhatsAppMessageLogModel.findOne({
			where: {
				phoneNumber,
				botPhoneNumberId,
				intent: { [Op.or]: [null, { [Op.ne]: 'off_hours_notice' }] },
			},
			order: [['createdDate', 'DESC']],
			attributes: ['createdDate'],
		});
		return (row?.get('createdDate') as Date | undefined) ?? null;
	}

	/**
	 * Lo que el cliente escribió con la tienda cerrada y nadie ha respondido, en
	 * orden. El aviso automático no cuenta como respuesta. Se acota a 4 días, el
	 * cierre más largo posible (Semana Santa), y a los mensajes más recientes.
	 */
	async getUnansweredOffHoursTexts(
		phoneNumber: string,
		botPhoneNumberId: string,
	): Promise<string[]> {
		const since = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
		const lastReply = await WhatsAppMessageLogModel.findOne({
			where: {
				phoneNumber,
				botPhoneNumberId,
				direction: 'outbound',
				createdDate: { [Op.gt]: since },
				intent: { [Op.or]: [null, { [Op.ne]: 'off_hours_notice' }] },
			},
			order: [['createdDate', 'DESC']],
			attributes: ['createdDate'],
		});
		const rows = await WhatsAppMessageLogModel.findAll({
			where: {
				phoneNumber,
				botPhoneNumberId,
				direction: 'inbound',
				intent: 'skipped:off_hours',
				createdDate: {
					[Op.gt]: (lastReply?.get('createdDate') as Date | undefined) ?? since,
				},
				// Audios y fotos quedan como "[audio]" o "[image] ¿tiene esto?"
				text: { [Op.notLike]: '[%' },
			},
			order: [['createdDate', 'DESC']],
			attributes: ['text'],
			limit: 5,
		});
		return rows.map(row => row.get('text') as string).reverse();
	}

	async logMessage(data: {
		phoneNumber: string;
		botPhoneNumberId: string;
		direction: 'inbound' | 'outbound';
		text: string;
		intent: string | null;
		countryPrefix: string | null;
		source?: MessageSource | null;
		messageId?: string | null;
	}): Promise<string> {
		const row = await WhatsAppMessageLogModel.create({
			phoneNumber: data.phoneNumber,
			botPhoneNumberId: data.botPhoneNumberId,
			direction: data.direction,
			text: data.text,
			intent: data.intent,
			countryPrefix: data.countryPrefix,
			// Por defecto, lo entrante es del cliente y lo saliente lo generó la
			// IA. El único caso que se desvía es el echo de un mensaje escrito por
			// una persona, que pasa 'human' explícitamente.
			source:
				data.source ?? (data.direction === 'inbound' ? 'customer' : 'ai'),
			messageId: data.messageId ?? null,
		});
		console.log(
			`[WhatsAppLogService] Message log saved — direction: ${data.direction}, phone: ${data.phoneNumber}`,
		);
		return row.get('id') as string;
	}

	/** El mensaje no espera respuesta: el panel no lo cuenta como cliente esperando. */
	async markNoReply(id: string): Promise<void> {
		await WhatsAppMessageLogModel.update(
			{ intent: NO_REPLY_INTENT },
			{ where: { id } },
		);
	}

	/** Los últimos mensajes de un chat antes de `beforeId`, en orden. */
	async getMessagesBefore(
		phoneNumber: string,
		botPhoneNumberId: string,
		beforeId: string,
	): Promise<ThreadMessage[]> {
		const rows = await WhatsAppMessageLogModel.findAll({
			where: { phoneNumber, botPhoneNumberId, id: { [Op.ne]: beforeId } },
			attributes: ['direction', 'source', 'text', 'createdDate'],
			order: [['createdDate', 'DESC']],
			limit: 6,
			raw: true,
		});
		return rows.reverse().map(toThreadMessage);
	}

	async logQuery(data: {
		phoneNumber: string;
		botPhoneNumberId: string;
		rawText: string;
		searchTerms: string[];
		productFound: boolean;
		suggestionsShown: boolean;
		replyText: string;
		countryPrefix: string | null;
		queryType?: QueryType;
	}) {
		await WhatsAppQueryLogModel.create({
			phoneNumber: data.phoneNumber,
			botPhoneNumberId: data.botPhoneNumberId,
			rawText: data.rawText,
			searchTerms: data.searchTerms,
			productFound: data.productFound,
			suggestionsShown: data.suggestionsShown,
			replyText: data.replyText,
			countryPrefix: data.countryPrefix,
			queryType: data.queryType ?? 'product_search',
		});
		console.log(
			`[WhatsAppLogService] Query log saved for ${data.phoneNumber} — found: ${data.productFound}, suggestions: ${data.suggestionsShown}`,
		);
	}

	async logError(data: {
		context: string;
		error: unknown;
		phoneNumber?: string;
		botPhoneNumberId?: string;
		rawText?: string;
	}) {
		const err =
			data.error instanceof Error ? data.error : new Error(String(data.error));
		await WhatsAppErrorLogModel.create({
			context: data.context,
			errorMessage: err.message,
			errorStack: err.stack ?? null,
			phoneNumber: data.phoneNumber ?? null,
			botPhoneNumberId: data.botPhoneNumberId ?? null,
			rawText: data.rawText ?? null,
		});
		console.error(
			`[WhatsAppLogService] Error log saved — context: ${data.context}`,
			err.message,
		);
	}
}
