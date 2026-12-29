import { Op, QueryTypes } from 'sequelize';
import { sequelize } from '../../config/database';
import { WhatsAppMessageLogModel } from '../whatsapp-agent/logging/message-log.model';
import {
	getLineByPhoneNumberId,
	getRegisteredLines,
} from '../whatsapp-agent/lines';
import {
	ConversationListQuery,
	ConversationMessage,
	ConversationState,
	ConversationStats,
	ConversationSummary,
	DateRange,
	FailedDelivery,
	UnansweredQuestion,
} from './types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Mensajes por página en la vista de una conversación. */
const MESSAGES_PAGE_SIZE = 100;

/** Máximo de filas en las listas de detalle de las tarjetas. */
const DETAIL_LIMIT = 200;

/**
 * Límites del rango en hora de Bogotá: desde las 00:00 de `from` hasta las
 * 00:00 del día siguiente a `to`. La tienda piensa en días locales, y con UTC
 * los mensajes de la noche caerían en el día siguiente. Colombia no tiene
 * horario de verano, así que el desfase -05:00 es fijo.
 */
const rangeBounds = ({ from, to }: DateRange) => ({
	start: new Date(`${from}T00:00:00-05:00`),
	end: new Date(new Date(`${to}T00:00:00-05:00`).getTime() + DAY_MS),
});

const RANGE_SQL = `"createdDate" >= :start AND "createdDate" < :end`;

/** Escapa los comodines de LIKE en un texto de búsqueda. */
const escapeLike = (value: string): string => value.replace(/[\\%_]/g, '\\$&');

/**
 * Mensajes de una persona que no cuentan como atención de un vendedor: el
 * comando de prueba que reactiva a Gema y el PDF que el panel envía solo al
 * crear o editar un documento (el cliente puede no haber escrito nunca).
 */
const NOT_A_HUMAN_REPLY = `('test_command:resume', 'human_document')`;

/**
 * Conversaciones del rango con su estado. Una conversación existe solo si el
 * cliente escribió dentro del rango: un PDF enviado desde el panel a alguien
 * que no escribió no es una conversación. Se excluyen los números internos
 * (líneas y tiendas que reciben copia de los PDF).
 *
 * El último mensaje y el estado se toman de toda la conversación, no solo del
 * rango: interesa saber si el cliente sigue esperando hoy. El aviso de tienda
 * cerrada y el "En un momento le respondo" no cuentan como respuesta: el cliente
 * sigue esperando a un vendedor. Un sticker o un "gracias" no esperan ninguna.
 *
 * Orden de los estados: primero el cliente sin responder, porque es lo único
 * que hay que atender ya; luego Gema no activa, para que la semana 1 (solo en
 * horario) no infle los traspasos con mensajes que Gema nunca pudo atender.
 */
const conversationsSql = (hasInternal: boolean) => `
	WITH range_msgs AS (
		SELECT "botPhoneNumberId", "phoneNumber", direction, source, intent
		FROM whatsapp_message_log
		WHERE ${RANGE_SQL}
		${hasInternal ? 'AND "phoneNumber" NOT IN (:internal)' : ''}
	),
	conv AS (
		SELECT
			"botPhoneNumberId",
			"phoneNumber",
			COUNT(*) FILTER (WHERE direction = 'inbound')::int AS "customerCount",
			COUNT(*) FILTER (
				WHERE source = 'ai' AND COALESCE(intent, '') <> 'off_hours_notice'
			)::int AS "aiCount",
			COUNT(*) FILTER (
				WHERE source = 'human' AND COALESCE(intent, '') NOT IN ${NOT_A_HUMAN_REPLY}
			)::int AS "humanCount",
			COUNT(*) FILTER (WHERE intent = 'human_document')::int AS "documentCount",
			COALESCE(BOOL_OR(
				source = 'ai' AND COALESCE(intent, '') <> 'off_hours_notice'
			), false) AS ai_replied,
			COALESCE(BOOL_OR(
				(source = 'human' AND COALESCE(intent, '') NOT IN ${NOT_A_HUMAN_REPLY})
				OR intent IN (
					'human_handoff', 'ai_unavailable', 'skipped:paused', 'staff_pending'
				)
			), false) AS handed_off,
			COALESCE(BOOL_AND(
				direction <> 'inbound'
				OR intent IN ('skipped:allowlist', 'skipped:off_hours')
			), false) AS gema_inactive
		FROM range_msgs
		GROUP BY "botPhoneNumberId", "phoneNumber"
		HAVING COUNT(*) FILTER (WHERE direction = 'inbound') > 0
	),
	customers AS (
		SELECT DISTINCT ON (x.phone) x.phone, p."fullName"
		FROM customer c
		JOIN person p ON p.id = c."personId"
		CROSS JOIN LATERAL (
			SELECT regexp_replace(c."phoneNumber", '\\D', '', 'g') AS d
		) n
		CROSS JOIN LATERAL unnest(ARRAY[
			n.d,
			'57' || ltrim(n.d, '0'),
			'593' || ltrim(n.d, '0')
		]) AS x(phone)
		WHERE c."deletedDate" IS NULL AND n.d <> ''
		ORDER BY x.phone, c."createdDate" DESC
	),
	enriched AS (
		SELECT
			c."botPhoneNumberId",
			c."phoneNumber",
			c."customerCount",
			c."aiCount",
			c."humanCount",
			c."documentCount",
			cu."fullName" AS "customerName",
			last.text AS "lastMessageText",
			last.source AS "lastMessageSource",
			last."createdDate" AS "lastMessageAt",
			CASE
				WHEN last.direction = 'inbound' THEN 'unanswered'
				WHEN NOT c.ai_replied AND c.gema_inactive THEN 'inactive'
				WHEN c.handed_off THEN 'human'
				WHEN c.ai_replied THEN 'ai'
				ELSE 'human'
			END AS state
		FROM conv c
		LEFT JOIN customers cu ON cu.phone = c."phoneNumber"
		CROSS JOIN LATERAL (
			SELECT m.text, m.source, m.direction, m."createdDate"
			FROM whatsapp_message_log m
			WHERE m."botPhoneNumberId" = c."botPhoneNumberId"
				AND m."phoneNumber" = c."phoneNumber"
				AND COALESCE(m.intent, '') NOT IN ('off_hours_notice', 'skipped:no_reply')
				AND NOT (
					m.direction = 'outbound' AND COALESCE(m.intent, '') = 'staff_pending'
				)
			ORDER BY m."createdDate" DESC
			LIMIT 1
		) last
	)
`;

export class WhatsAppConversationService {
	private messageLogModel;

	constructor(messageLogModel: typeof WhatsAppMessageLogModel) {
		this.messageLogModel = messageLogModel;
	}

	/** La denylist es la misma para todas las líneas: basta con la primera. */
	private internalPhones = (): string[] =>
		getRegisteredLines()[0]?.denylist ?? [];

	list = async (
		query: ConversationListQuery,
	): Promise<{ conversations: ConversationSummary[]; total: number }> => {
		const internal = this.internalPhones();
		const searchDigits = query.search.replace(/\D/g, '');
		const searchText = query.search.trim();

		const conditions: string[] = [];
		if (query.state !== 'all') conditions.push('state = :state');
		if (searchText) {
			// Un texto con dígitos busca por teléfono; cualquier texto, por nombre.
			conditions.push(
				`(${searchDigits ? '"phoneNumber" LIKE :searchPhone OR ' : ''}"customerName" ILIKE :searchName)`,
			);
		}

		const rows = await sequelize.query<
			Omit<ConversationSummary, 'lineIsoCode'> & { total: string }
		>(
			`
			${conversationsSql(internal.length > 0)}
			SELECT *, COUNT(*) OVER () AS total
			FROM enriched
			${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
			ORDER BY "lastMessageAt" DESC
			LIMIT :limit OFFSET :offset
			`,
			{
				replacements: {
					...rangeBounds(query),
					internal,
					state: query.state,
					searchPhone: `%${escapeLike(searchDigits)}%`,
					searchName: `%${escapeLike(searchText)}%`,
					limit: query.pageSize,
					offset: (query.page - 1) * query.pageSize,
				},
				type: QueryTypes.SELECT,
			},
		);

		return {
			total: rows.length > 0 ? Number(rows[0].total) : 0,
			// eslint-disable-next-line @typescript-eslint/no-unused-vars
			conversations: rows.map(({ total, ...row }) => ({
				...row,
				lineIsoCode:
					getLineByPhoneNumberId(row.botPhoneNumberId)?.isoCode ?? null,
			})),
		};
	};

	/**
	 * Mensajes de una conversación completa, sin importar el rango de la lista:
	 * un traspaso de ayer es el contexto de lo que el cliente escribe hoy. Se
	 * devuelven los más recientes, en orden cronológico, y `before` pide los
	 * anteriores.
	 */
	messages = async (
		botPhoneNumberId: string,
		phoneNumber: string,
		before: Date | null,
	): Promise<{ messages: ConversationMessage[]; hasMore: boolean }> => {
		const rows = await this.messageLogModel.findAll({
			where: {
				botPhoneNumberId,
				phoneNumber,
				...(before ? { createdDate: { [Op.lt]: before } } : {}),
			},
			attributes: [
				'id',
				'direction',
				'source',
				'text',
				'intent',
				'createdDate',
			],
			order: [['createdDate', 'DESC']],
			limit: MESSAGES_PAGE_SIZE + 1,
			raw: true,
		});

		const hasMore = rows.length > MESSAGES_PAGE_SIZE;
		const page = (
			rows.slice(0, MESSAGES_PAGE_SIZE) as unknown as ConversationMessage[]
		).reverse();
		return { messages: page, hasMore };
	};

	stats = async (range: DateRange): Promise<ConversationStats> => {
		const internal = this.internalPhones();
		const bounds = rangeBounds(range);

		const states = await sequelize.query<{
			state: ConversationState;
			count: number;
		}>(
			`
			${conversationsSql(internal.length > 0)}
			SELECT state, COUNT(*)::int AS count
			FROM enriched
			GROUP BY state
			`,
			{
				replacements: { ...bounds, internal },
				type: QueryTypes.SELECT,
			},
		);
		const byState = Object.fromEntries(states.map(s => [s.state, s.count]));

		const [questions] = await sequelize.query<{ count: number }>(
			`
			SELECT COUNT(*)::int AS count
			FROM whatsapp_query_log
			WHERE ${this.unansweredQuestionWhere(internal.length > 0)}
			`,
			{ replacements: { ...bounds, internal }, type: QueryTypes.SELECT },
		);

		const [deliveries] = await sequelize.query<{ count: number }>(
			`
			SELECT COUNT(*)::int AS count
			FROM whatsapp_error_log
			WHERE context LIKE 'deliveryFailed:%' AND ${RANGE_SQL}
			`,
			{ replacements: bounds, type: QueryTypes.SELECT },
		);

		const ai = byState.ai ?? 0;
		const human = byState.human ?? 0;
		const unanswered = byState.unanswered ?? 0;
		const inactive = byState.inactive ?? 0;

		return {
			conversations: ai + human + unanswered + inactive,
			ai,
			human,
			unanswered,
			inactive,
			unansweredQuestions: questions?.count ?? 0,
			failedDeliveries: deliveries?.count ?? 0,
		};
	};

	/**
	 * Lo que Gema no supo responder: búsquedas de producto sin resultados ni
	 * sugerencias, y preguntas generales sin FAQ ni ficha que las respalde.
	 */
	private unansweredQuestionWhere = (hasInternal: boolean) => `
		"productFound" = false AND "suggestionsShown" = false
		AND ${RANGE_SQL}
		${hasInternal ? 'AND "phoneNumber" NOT IN (:internal)' : ''}
	`;

	unansweredQuestions = async (
		range: DateRange,
	): Promise<UnansweredQuestion[]> => {
		const internal = this.internalPhones();
		return sequelize.query<UnansweredQuestion>(
			`
			SELECT id, "phoneNumber", "rawText", "queryType", "createdDate"
			FROM whatsapp_query_log
			WHERE ${this.unansweredQuestionWhere(internal.length > 0)}
			ORDER BY "createdDate" DESC
			LIMIT :limit
			`,
			{
				replacements: { ...rangeBounds(range), internal, limit: DETAIL_LIMIT },
				type: QueryTypes.SELECT,
			},
		);
	};

	failedDeliveries = async (range: DateRange): Promise<FailedDelivery[]> =>
		sequelize.query<FailedDelivery>(
			`
			SELECT
				id,
				"phoneNumber",
				substring(context FROM 'deliveryFailed:(.*)') AS code,
				"errorMessage",
				"createdDate"
			FROM whatsapp_error_log
			WHERE context LIKE 'deliveryFailed:%' AND ${RANGE_SQL}
			ORDER BY "createdDate" DESC
			LIMIT :limit
			`,
			{
				replacements: { ...rangeBounds(range), limit: DETAIL_LIMIT },
				type: QueryTypes.SELECT,
			},
		);
}
