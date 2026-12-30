import { WhatsAppLine } from '../lines';

/**
 * Normaliza un número a dígitos (E.164 sin '+'), tal como WhatsApp lo entrega
 * en `messages[].from` y en `message_echoes[].to`. Tolera '+', espacios,
 * guiones y paréntesis para que las variables de entorno puedan escribirse
 * en el formato que resulte más cómodo.
 */
export function normalizePhone(raw: string | null | undefined): string {
	return (raw ?? '').replace(/\D/g, '');
}

/** Parsea una lista de números separados por comas, normalizando y deduplicando. */
export function parsePhoneList(raw: string | null | undefined): string[] {
	const normalized = (raw ?? '')
		.split(',')
		.map(normalizePhone)
		.filter(phone => phone.length > 0);

	return [...new Set(normalized)];
}

/** Si el número es del equipo o de otra línea, y no de un cliente. */
export const isInternalPhone = (line: WhatsAppLine, phone: string): boolean =>
	line.denylist.includes(normalizePhone(phone));

export type AiAccessDecision =
	| { allowed: true }
	| { allowed: false; reason: 'denylist' | 'allowlist' };

/**
 * Decide si la IA puede responder a un número en una línea concreta.
 *
 * La denylist es permanente e independiente del modo de pruebas: la resuelve
 * el registro de líneas e incluye el número de cualquier línea, los de tienda
 * que reciben copia de las cotizaciones y facturas en PDF y los del equipo. Sin ella, la réplica
 * de un vendedor se trataría como la de un cliente cualquiera.
 */
export function isAiAllowed(
	line: WhatsAppLine,
	customerPhone: string,
): AiAccessDecision {
	const phone = normalizePhone(customerPhone);

	if (isInternalPhone(line, phone)) {
		return { allowed: false, reason: 'denylist' };
	}

	if (!line.allowlistEnabled) {
		return { allowed: true };
	}

	return line.allowlist.includes(phone)
		? { allowed: true }
		: { allowed: false, reason: 'allowlist' };
}
