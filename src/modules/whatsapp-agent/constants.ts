export const WHATSAPP_API_TIMEOUT_MS = 10_000;
export const BUFFER_WAIT_MS = 10_000; // espera antes de procesar mensajes acumulados
export const REPLY_DELAY_MS = 2_500; // delay para simular tiempo de escritura humano
export const SESSION_TTL_SECONDS = 60 * 60 * 2; // 2 horas
export const MAX_PRODUCT_RESULTS = 5;
export const CONVERSATION_HISTORY_MAX_TURNS = 5;
export const CONVERSATION_HISTORY_MESSAGE_MAX_CHARS = 300;

/**
 * Horario de atención por línea, en la hora local de cada país. Solo decide si
 * la tienda está abierta (`isWithinOfficeHours()`): los avisos al cliente no lo
 * citan, para no contradecirse en festivos. Si cambia, actualizar también la
 * FAQ "¿Como los contacto?" de `rag_docs`, que lo dice en texto. Confirmado por
 * el cliente el 2026-12-18.
 */
export const OFFICE_HOURS = {
	CO: {
		timeZone: 'America/Bogota',
		weekdays: { open: 8 * 60, close: 17 * 60 }, // lunes a viernes 8:00–17:00
		saturday: { open: 9 * 60, close: 14 * 60 }, // sábado 9:00–14:00
		// Lunes a viernes cierran a mediodía. Gema sigue atendiendo: solo cambia lo
		// que promete al pasar la conversación a un vendedor (`isLunchBreak()`).
		lunch: { open: 12 * 60, close: 13 * 60 },
		// Solo Colombia tiene tabla de festivos; Ecuador tiene otros.
		usesColombianHolidays: true,
	},
	EC: {
		timeZone: 'America/Guayaquil',
		weekdays: { open: 9 * 60, close: 18 * 60 }, // lunes a viernes 9:00–18:00
		saturday: { open: 9 * 60, close: 14 * 60 }, // sábado 9:00–14:00
		lunch: null,
		usesColombianHolidays: false,
	},
} as const;

/**
 * Con el modo solo en horario, minutos tras el cierre en los que Gema termina
 * las conversaciones que ya tenía abiertas: el encargado suele seguir en la
 * tienda. Quien escriba por primera vez en ese rato recibe el aviso de cerrado.
 */
export const CLOSING_GRACE_MINUTES = 30;

/**
 * Con la tienda cerrada, minutos sin escribir tras los cuales se entiende que el
 * vendedor ya no está en la conversación y el cliente debe recibir el aviso.
 */
export const STAFF_IDLE_MINUTES = 30;

/**
 * Festivos de Colombia (Ley 51 de 1983, "Ley Emiliani"), en fecha de Bogotá.
 * La tienda de Barranquilla no abre en festivo: `isWithinOfficeHours()` los
 * trata como domingo en la línea de Colombia. Es una tabla fija para no depender de una librería por 20 fechas.
 *
 * ACTUALIZAR CADA AÑO antes del 1 de enero: agregar el año siguiente y cambiar
 * `CO_HOLIDAYS_COVERED_UNTIL`. Pasada esa fecha el agente avisa en el log que
 * la tabla está vencida y deja de reconocer festivos.
 */
export const CO_HOLIDAYS: ReadonlySet<string> = new Set([
	// 2026 (desde que el agente entra en producción)
	'2026-12-08', // Inmaculada Concepción
	'2026-12-25', // Navidad
	// 2027 (Pascua: 28 de marzo)
	'2027-01-01', // Año Nuevo
	'2027-01-11', // Reyes Magos (6 ene → lunes)
	'2027-03-22', // San José (19 mar → lunes)
	'2027-03-25', // Jueves Santo
	'2027-03-26', // Viernes Santo
	'2027-05-01', // Día del Trabajo
	'2027-05-10', // Ascensión (→ lunes)
	'2027-05-31', // Corpus Christi (→ lunes)
	'2027-06-07', // Sagrado Corazón (→ lunes)
	'2027-07-05', // San Pedro y San Pablo (29 jun → lunes)
	'2027-07-20', // Independencia
	'2027-08-07', // Batalla de Boyacá
	'2027-08-16', // Asunción (15 ago → lunes)
	'2027-10-18', // Día de la Raza (12 oct → lunes)
	'2027-11-01', // Todos los Santos
	'2027-11-15', // Independencia de Cartagena (11 nov → lunes)
	'2027-12-08', // Inmaculada Concepción
	'2027-12-25', // Navidad
]);

/** Último día que cubre `CO_HOLIDAYS` (YYYY-MM-DD, Bogotá). */
export const CO_HOLIDAYS_COVERED_UNTIL = '2027-12-31';
