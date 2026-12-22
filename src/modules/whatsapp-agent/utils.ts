import { formatInTimeZone, toZonedTime } from 'date-fns-tz';
import {
	CO_HOLIDAYS,
	CO_HOLIDAYS_COVERED_UNTIL,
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
