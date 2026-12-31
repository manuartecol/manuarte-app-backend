import { formatInTimeZone, fromZonedTime, toZonedTime } from 'date-fns-tz';
import {
	CO_HOLIDAYS,
	CO_HOLIDAYS_COVERED_UNTIL,
	CLOSING_GRACE_MINUTES,
	OFFICE_HOURS,
} from './constants';
import type { LineIsoCode } from './lines';

export function normalizeText(text: string): string {
	return text
		.toLowerCase()
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '') // quitar tildes
		.replace(/[^a-z0-9\s]/g, '') // quitar caracteres especiales
		.trim();
}

export function stemTerm(word: string): string {
	// Plurales españoles en -[aeiou]les: esenciales→esencial, naturales→natural
	if (word.length > 5) {
		if (
			word.endsWith('ales') ||
			word.endsWith('eles') ||
			word.endsWith('iles') ||
			word.endsWith('oles') ||
			word.endsWith('ules')
		) {
			return word.slice(0, -2);
		}
		// Plurales de consonante en -ones/-ores: jabones→jabon, colores→color.
		// El singular termina en consonante (jabón, color), por eso se quita "es"
		// y no solo la "s" (que dejaría "jabone" y no matchearía "jabon" en BD).
		if (word.endsWith('ones') || word.endsWith('ores')) {
			return word.slice(0, -2);
		}
	}
	if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
	return word;
}

/**
 * SYNONYM_REPLACEMENTS: términos que el cliente usa pero que NO aparecen en los nombres
 * de productos en BD. El término original se reemplaza por sus valores en la búsqueda.
 * Ejemplo: "esencias" → buscar "fragancia" (no buscar "esencia" en BD).
 */
export const SYNONYM_REPLACEMENTS: Record<string, string[]> = {
	// El cliente dice "esencias"/"perfume"/"aroma" pero en BD el producto es "fragancia"
	esencia: ['fragancia'],
	perfume: ['fragancia'],
	aroma: ['fragancia'],
	// El cliente dice "castor" pero en BD el producto es "ricino"
	castor: ['ricino'],
	// "Pabilo" en BD solo está en el adhesivo y el centrador
	pabilo: ['mecha'],
	soja: ['soya'],
	shea: ['karite'],
	caolin: ['kaolin'],
};

export const SYNONYMS: Record<string, string[]> = {
	// Pabilos / Mechas — bidireccional: cada término expande al otro
	pabilo: ['mecha'],
	mecha: ['pabilo'],
	wick: ['mecha', 'pabilo'],

	btms: ['emulsionante', 'emulsificante', 'cetilico'],

	// Ceras
	soja: ['soya'],
	soya: ['soja'],
	parafina: ['cera'],
	cera: ['parafina', 'soya'],

	// Mantecas
	shea: ['manteca', 'karite'],
	karite: ['manteca'],
	cacao: ['manteca'],

	// Colorantes / Pigmentos / Micas
	colorante: ['pigmento', 'mica', 'tinte'],
	pigmento: ['colorante', 'mica'],
	mica: ['pigmento', 'colorante'],
	tinte: ['colorante', 'pigmento'],

	// Bases / Glicerina / Jabón
	jabon: ['glicerina', 'base'],
	glicerina: ['base'],
	base: ['glicerina'],

	// Envases / Recipientes
	recipiente: ['envase', 'frasco', 'tarro', 'vaso'],
	frasco: ['envase'],
	tarro: ['envase'],
	contenedor: ['envase'],

	// Preservantes / Conservantes
	conservante: ['preservante'],
	preservante: ['conservante'],

	// Tensioactivos / Surfactantes
	surfactante: ['tensioactivo'],
	tensioactivo: ['betaina', 'texapon'],
	betaina: ['tensioactivo'],
	texapon: ['tensioactivo'],

	// Emulsionantes
	emulsificante: ['emulsionante'],
	emulsionante: ['emulsificante', 'cetilico'],

	// Soda Cáustica / NaOH
	sosa: ['soda', 'caustica'],
	naoh: ['soda', 'caustica'],
	hidroxido: ['soda', 'caustica'],
	caustica: ['soda'],

	// Bolsas / Tulas / Empaques
	bolsa: ['tula'],
	tula: ['bolsa'],
	empaque: ['bolsa', 'tula', 'caja'],

	// Spray / Atomizador
	spray: ['atomizador'],
	atomizador: ['spray'],

	// Balanza
	bascula: ['balanza'],

	// Moldes
	silicona: ['molde'],
	forma: ['molde'],
};

/**
 * Normalizaciones de consultas RAG: variantes lexicales que los clientes usan para
 * preguntar sobre temas de FAQ pero que el modelo de embeddings puntúa por debajo del
 * umbral por diferencias lexicales (ej: "métodos de pago" vs "medios de pago").
 * Cada entrada: [patrón regex, término canónico usado en los FAQ de BD].
 */
export const RAG_QUERY_NORMALIZATIONS: [RegExp, string][] = [
	[/m[eé]todos?\s+de\s+pago/gi, 'medios de pago'],
	[/formas?\s+de\s+pago/gi, 'medios de pago'],
	[/m[eé]todos?\s+de\s+env[ií]o/gi, 'opciones de envío'],
	[/formas?\s+de\s+env[ií]o/gi, 'opciones de envío'],
	[/transportadoras?/gi, 'empresa de mensajería'],
	[/courier/gi, 'empresa de mensajería'],
	[/agencias?\s+de\s+transporte/gi, 'empresa de mensajería'],
	[/empresas?\s+de\s+log[ií]stica/gi, 'empresa de mensajería'],
	[/empresa(s)?\s+de\s+env[ií]os?/gi, 'empresa de mensajería'],
	[
		/con\s+qu[eé]\s+empresa(s)?\s+.{0,20}(env[ií]os?|pedidos?|despachos?)/gi,
		'con cuáles empresas de mensajería realizan los despachos',
	],
	[/despachos?/gi, 'envío'],
	[
		/env[ií]o\s+gratis|env[ií]o\s+sin\s+costo|env[ií]o\s+gratuito/gi,
		'costo de envío',
	],
	[/retirar|recoger.*tienda|retiro.*local/gi, 'recogida en tienda'],
	[/domicilio/gi, 'envío a domicilio'],
	[/factura\s+electr[oó]nica|facturaci[oó]n/gi, 'factura electrónica'],
	[/garantia|garant[ií]a/gi, 'garantía de productos'],
	[/devoluci[oó]n|cambio.*producto/gi, 'política de devoluciones'],
];

export function normalizeRagQuery(text: string): string {
	let out = text;
	for (const [re, rep] of RAG_QUERY_NORMALIZATIONS) out = out.replace(re, rep);
	return out;
}

/**
 * Palabras genéricas de categoría de producto (aceite, cera, manteca…) que no son
 * identificadores únicos de un producto específico.
 * Usadas para detectar cambios de producto en la búsqueda RAG.
 */
export const PRODUCT_FAMILY_WORDS = new Set([
	'aceite',
	'vegetal',
	'esencial',
	'mineral',
	'natural',
	'manteca',
	'cera',
	'pigmento',
	'colorante',
	'extracto',
	'fragancia',
	'jabon',
	'crema',
	'gel',
	'base',
	'emulsionante',
	'conservante',
	'polvo',
	'liquido',
]);

export function formatPrice(price: string | null, currency: string): string {
	if (!price) return 'precio no disponible';
	const num = Number(price);
	if (currency === 'COP') {
		return `$${num.toLocaleString('es-CO', { maximumFractionDigits: 0 })}`;
	}
	return `$${num.toFixed(2)}`;
}

/**
 * Saludo según la hora ACTUAL en Colombia/Ecuador (ambas UTC-5, sin horario de
 * verano). El modelo no conoce la hora, así que se la inyectamos para que no
 * salude "buenos días" por la tarde.
 */
export function getTimeGreeting(): 'Buenos días' | 'Buenas tardes' | 'Buenas noches' {
	const now = toZonedTime(new Date(), 'America/Bogota');
	const h = now.getHours();
	if (h >= 5 && h < 12) return 'Buenos días';
	if (h >= 12 && h < 19) return 'Buenas tardes';
	return 'Buenas noches';
}

let holidaysExpiredWarned = false;

/** Festivo de Colombia en la fecha de Bogotá de `date`. */
export function isColombianHoliday(date: Date = new Date()): boolean {
	const ymd = formatInTimeZone(date, 'America/Bogota', 'yyyy-MM-dd');
	if (ymd > CO_HOLIDAYS_COVERED_UNTIL && !holidaysExpiredWarned) {
		holidaysExpiredWarned = true;
		console.warn(
			`[WhatsApp Agent] ⚠️  CO_HOLIDAYS only covers until ${CO_HOLIDAYS_COVERED_UNTIL}: holidays are no longer recognized. Add the new year in whatsapp-agent/constants.ts.`,
		);
	}
	return CO_HOLIDAYS.has(ymd);
}

/**
 * Si la tienda de la línea está abierta. Domingo y, en Colombia, festivo =
 * cerrado. Sin línea conocida se usa el horario de Colombia, que es la que
 * atiende Gema. `date` es opcional solo para poder probar una hora concreta.
 */
export function isWithinOfficeHours(
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): boolean {
	const hours = OFFICE_HOURS[isoCode] ?? OFFICE_HOURS.CO;
	if (hours.usesColombianHolidays && isColombianHoliday(date)) return false;

	const now = toZonedTime(date, hours.timeZone);
	const day = now.getDay(); // 0=Dom, 1=Lun, ..., 6=Sáb
	const minutes = now.getHours() * 60 + now.getMinutes();
	const range =
		day >= 1 && day <= 5 ? hours.weekdays : day === 6 ? hours.saturday : null;
	return !!range && minutes >= range.open && minutes < range.close;
}

/** Si la tienda está cerrada por almuerzo, dentro de su horario. */
export const isLunchBreak = (
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): boolean => {
	const { lunch, timeZone } = OFFICE_HOURS[isoCode] ?? OFFICE_HOURS.CO;
	if (!lunch || !isWithinOfficeHours(isoCode, date)) return false;
	const now = toZonedTime(date, timeZone);
	const minutes = now.getHours() * 60 + now.getMinutes();
	return now.getDay() !== 6 && minutes >= lunch.open && minutes < lunch.close;
};

/** Rato tras el cierre en que el encargado suele seguir en la tienda. */
export const isWithinClosingGrace = (
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): boolean =>
	!isWithinOfficeHours(isoCode, date) &&
	isWithinOfficeHours(
		isoCode,
		new Date(date.getTime() - CLOSING_GRACE_MINUTES * 60_000),
	);

/** Si hay alguien en la tienda: horario de atención más el rato tras el cierre. */
export const isStaffAvailable = (
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): boolean =>
	isWithinOfficeHours(isoCode, date) || isWithinClosingGrace(isoCode, date);

/**
 * Corta un texto a `max` unidades sin partir un emoji. `slice` cuenta unidades
 * UTF-16 y un emoji como 📸 ocupa dos: cortarlo deja medio par suelto, que hace
 * que OpenAI rechace la petición entera ("400 invalid_json").
 */
export const truncateText = (text: string, max: number): string => {
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};

/**
 * El modelo de IA no respondió (el SDK ya reintentó los errores pasajeros).
 * Quien atiende el turno pasa la conversación al equipo en vez de responder
 * con un texto genérico que ignora lo que dijo el cliente.
 */
export class AiUnavailableError extends Error {
	constructor(
		public stage: 'nlu' | 'reply' | 'search',
		public cause?: unknown,
	) {
		super(`AI unavailable at ${stage}`);
		this.name = 'AiUnavailableError';
	}
}

/**
 * Qué día es hoy y qué festivos vienen en la semana, para que el modelo no conteste
 * "¿abren mañana?" solo con el horario de siempre.
 */
export const calendarNote = (
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): string => {
	const { timeZone, usesColombianHolidays } = OFFICE_HOURS[isoCode] ?? OFFICE_HOURS.CO;
	const spoken = (d: Date): string => {
		const local = toZonedTime(d, timeZone);
		return `${WEEKDAY_NAMES[local.getDay()]} ${formatInTimeZone(d, timeZone, 'dd/MM/yyyy')}`;
	};
	const closed = usesColombianHolidays
		? Array.from({ length: 8 }, (_, i) => new Date(date.getTime() + i * 86_400_000)).filter(d =>
				isColombianHoliday(d),
			)
		: [];
	return (
		`Hoy es ${spoken(date)}.` +
		(closed.length > 0 ? ` Festivos en que la tienda NO abre: ${closed.map(spoken).join(', ')}.` : '')
	);
};

/** Para `.catch()` de una redacción sin respaldo con contexto. */
export const throwAiUnavailable = (err: unknown): never => {
	throw new AiUnavailableError('reply', err);
};

const WEEKDAY_NAMES = [
	'domingo',
	'lunes',
	'martes',
	'miércoles',
	'jueves',
	'viernes',
	'sábado',
];

/** 480 → "8 a. m."; 510 → "8:30 a. m."; 840 → "2 p. m.". */
const formatOpeningTime = (minutes: number): string => {
	const h24 = Math.floor(minutes / 60);
	const m = minutes % 60;
	const suffix = h24 < 12 ? 'a. m.' : h24 === 12 && m === 0 ? 'm.' : 'p. m.';
	const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
	return `${h12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${suffix}`;
};

/**
 * Próxima apertura de la tienda de la línea, con el mismo horario y festivos que
 * `isWithinOfficeHours()`. Devuelve null si queda a más de 4 días (no pasa con
 * el horario actual, pero así un error en la tabla nunca le promete al cliente
 * una fecha absurda).
 */
export function nextOpening(
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): { at: Date; phrase: string } | null {
	const hours = OFFICE_HOURS[isoCode] ?? OFFICE_HOURS.CO;
	const todayYmd = formatInTimeZone(date, hours.timeZone, 'yyyy-MM-dd');
	// Mediodía local de hoy: sumar días desde ahí nunca cae en la fecha vecina.
	const todayNoon = fromZonedTime(`${todayYmd}T12:00:00`, hours.timeZone);

	for (let offset = 0; offset <= 4; offset++) {
		const dayNoon = new Date(todayNoon.getTime() + offset * 86_400_000);
		const ymd = formatInTimeZone(dayNoon, hours.timeZone, 'yyyy-MM-dd');
		if (hours.usesColombianHolidays && isColombianHoliday(dayNoon)) continue;
		const weekday = toZonedTime(dayNoon, hours.timeZone).getDay();
		const range =
			weekday >= 1 && weekday <= 5
				? hours.weekdays
				: weekday === 6
					? hours.saturday
					: null;
		if (!range) continue;
		const hh = String(Math.floor(range.open / 60)).padStart(2, '0');
		const mm = String(range.open % 60).padStart(2, '0');
		const opening = fromZonedTime(`${ymd}T${hh}:${mm}:00`, hours.timeZone);
		if (opening.getTime() <= date.getTime()) continue;

		const when =
			offset === 0
				? 'hoy'
				: offset === 1
					? 'mañana'
					: `el ${WEEKDAY_NAMES[weekday]}`;
		return {
			at: opening,
			phrase: `${when} desde las ${formatOpeningTime(range.open)}`,
		};
	}
	return null;
}

/**
 * Cuándo vuelve a abrir la tienda, en palabras: "hoy desde las 8 a. m.",
 * "mañana desde las 9 a. m." o "el lunes desde las 8 a. m.".
 */
export const nextOpeningPhrase = (
	isoCode: LineIsoCode = 'CO',
	date: Date = new Date(),
): string | null => nextOpening(isoCode, date)?.phrase ?? null;

/**
 * Una de varias redacciones de un mismo mensaje fijo, al azar. Un texto que
 * sale idéntico cada vez que pasa lo mismo se nota armado; con variantes suena
 * más a una persona.
 */
export const pickVariant = (variants: readonly string[]): string =>
	variants[Math.floor(Math.random() * variants.length)];

/** Recordatorio de enviar el comprobante, tras los datos de pago o una respuesta. */
export const receiptReminder = (): string =>
	pickVariant([
		'Cuando pague, por favor me envía el comprobante por aquí. 📸',
		'Apenas pague, por favor me comparte el comprobante por este chat. 📸',
		'Cuando haga el pago, me manda por favor el comprobante por aquí. 📸',
	]);
