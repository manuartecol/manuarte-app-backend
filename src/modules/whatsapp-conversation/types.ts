import { MessageSource } from '../whatsapp-agent/logging/message-log.model';
import { QueryType } from '../whatsapp-agent/logging/query-log.model';

/**
 * Estado de una conversación. Cada una cae en uno solo, así que los conteos
 * suman el total:
 * - `unanswered`: el último mensaje es del cliente y nadie le respondió.
 * - `inactive`: Gema no estaba activa para el cliente (allowlist o fuera de
 *   horario en el modo solo horario) y no respondió.
 * - `human`: pasó a un vendedor (respondió una persona, el cliente lo pidió o
 *   Gema estaba en pausa porque una persona lo atendía).
 * - `ai`: Gema respondió y no hizo falta un vendedor.
 */
export type ConversationState = 'ai' | 'human' | 'unanswered' | 'inactive';

export type StateFilter = ConversationState | 'all';

/** Rango en días de Bogotá, ambos extremos incluidos (YYYY-MM-DD). */
export interface DateRange {
	from: string;
	to: string;
}

export interface ConversationListQuery extends DateRange {
	state: StateFilter;
	search: string;
	page: number;
	pageSize: number;
}

export interface ConversationSummary {
	botPhoneNumberId: string;
	/** País de la línea, o null si ya no está registrada. */
	lineIsoCode: string | null;
	phoneNumber: string;
	customerName: string | null;
	/** Último mensaje de la conversación, aunque sea posterior al rango. */
	lastMessageAt: Date;
	lastMessageText: string;
	lastMessageSource: MessageSource | null;
	customerCount: number;
	aiCount: number;
	humanCount: number;
	documentCount: number;
	state: ConversationState;
}

export interface ConversationMessage {
	id: string;
	direction: 'inbound' | 'outbound';
	source: MessageSource | null;
	text: string;
	intent: string | null;
	createdDate: Date;
}

export interface ConversationStats {
	conversations: number;
	ai: number;
	human: number;
	unanswered: number;
	inactive: number;
	unansweredQuestions: number;
	failedDeliveries: number;
}

export interface UnansweredQuestion {
	id: string;
	phoneNumber: string;
	rawText: string;
	queryType: QueryType;
	createdDate: Date;
}

export interface FailedDelivery {
	id: string;
	phoneNumber: string | null;
	/** Código de Meta, sacado del contexto `deliveryFailed:<código>`. */
	code: string;
	errorMessage: string;
	createdDate: Date;
}
