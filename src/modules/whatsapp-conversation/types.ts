import { MessageSource } from '../whatsapp-agent/logging/message-log.model';
import { QueryType } from '../whatsapp-agent/logging/query-log.model';

/**
 * Quién lleva la conversación ahora, según el último que respondió. Cada una cae
 * en un solo estado, así que los conteos suman el total:
 * - `unanswered`: el cliente escribió algo que espera respuesta y nadie le ha
 *   respondido.
 * - `ai`: la última respuesta fue de Gema.
 * - `handed_off`: la lleva un vendedor y Gema había participado poco antes.
 * - `human`: la lleva un vendedor sin que Gema participara.
 */
export type ConversationState = 'ai' | 'handed_off' | 'human' | 'unanswered';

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
	/** Desde cuándo espera el cliente. Solo en `unanswered`. */
	waitingSince: Date | null;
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
	handed_off: number;
	human: number;
	unanswered: number;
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
