import { Op } from 'sequelize';
import {
	WhatsAppMessageLogModel,
	MessageSource,
} from './message-log.model';
import { WhatsAppQueryLogModel, QueryType } from './query-log.model';
import { WhatsAppErrorLogModel } from './error-log.model';

export class WhatsAppLogService {
	/**
	 * Devuelve true si el número ya envió al menos un mensaje al bot (según la tabla de logs).
	 * Se usa para distinguir clientes que nunca han hablado con el bot de los que sí.
	 */
	async hasInteractedBefore(
		phoneNumber: string,
		botPhoneNumberId: string,
	): Promise<boolean> {
		// Acotado a la línea: un cliente con historial en Colombia sigue siendo
		// una primera interacción cuando escribe por primera vez a Ecuador.
		// Lo que escribió con la tienda cerrada no cuenta: Gema no le respondió y
		// todavía no se ha presentado.
		const count = await WhatsAppMessageLogModel.count({
			where: {
				phoneNumber,
				botPhoneNumberId,
				direction: 'inbound',
				intent: { [Op.or]: [null, { [Op.ne]: 'skipped:off_hours' }] },
			},
		});
		return count > 0;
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
				// Sin texto solo queda una etiqueta: "[audio]", "[image]"
				text: { [Op.notLike]: '[%]' },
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
	}) {
		await WhatsAppMessageLogModel.create({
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
