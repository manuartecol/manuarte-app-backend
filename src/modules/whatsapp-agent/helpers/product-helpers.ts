import {
	formatPrice,
	normalizeText,
	PRODUCT_FAMILY_WORDS,
	stemTerm,
} from '../utils';
import { ProductListEntry, CartItem } from '../types';

export function buildSelectionReply(
	product: ProductListEntry,
	currency: string,
): string {
	if (product.variants.length === 1) {
		const v = product.variants[0];
		const priceText = formatPrice(v.price, currency);
		const detail = v.name ? `${v.name} – ${priceText}` : priceText;
		return (
			`Perfecto 👌\n\n*${product.name}*\n${detail} · ${v.totalQty} disponibles` +
			'\n\n¿Le ayudo con la cotización o tiene alguna duda?'
		);
	}

	const variantLines = product.variants.map(v => {
		const priceText = formatPrice(v.price, currency);
		return `  - ${v.name} – ${priceText} (${v.totalQty} disponibles)`;
	});

	return (
		`Perfecto 👌\n\n*${product.name}* lo tenemos en estas presentaciones:\n\n` +
		variantLines.join('\n') +
		'\n\n¿Con cuál te quedas?'
	);
}

export function buildResumptionReply(product: ProductListEntry): string {
	const variantLines = product.variants.map(v => `• ${v.name}`).join('\n');
	return (
		`Hola 😊 retomamos donde lo dejamos.\n\nEstábamos viendo:\n\n*${product.name}*` +
		(product.description ? `\n_${product.description}_` : '') +
		(product.variants.length > 1 ? `\n${variantLines}` : '') +
		`\n\n¿Quiere continuar con ese o busca algo diferente?`
	);
}

/** Palabras sin significado de producto: solo coinciden enteras, nunca como parte de otra. */
const FUNCTION_WORDS = new Set([
	'para', 'como', 'unos', 'unas', 'este', 'esta', 'esos', 'esas', 'todo', 'toda',
	'otro', 'otra', 'cada', 'solo', 'sobre', 'entre',
]);

/**
 * Coincidencia difusa entre dos PALABRAS: igualdad exacta siempre vale; la
 * contención (una dentro de la otra) SOLO cuando la palabra más corta tiene
 * al menos 4 letras. Sin este mínimo, tokens cortos producen falsos positivos
 * de identidad: "termometro" contiene "tr" y matchearía la base "TR
 * PLUS-TRANSPARENTE"; "encerada" contiene "cera", etc.
 */
export function fuzzyWordMatch(a: string, b: string): boolean {
	if (a === b) return true;
	// "para" no es un pedazo de "parafina": con eso "otro kilo de parafina" cambiaba la
	// "cera de palma para moldes"
	if (FUNCTION_WORDS.has(a) || FUNCTION_WORDS.has(b)) return false;
	const shorterLen = Math.min(a.length, b.length);
	if (shorterLen < 4) return false;
	return a.includes(b) || b.includes(a);
}

/**
 * Score de coincidencia (0..1) entre un hint del NLU y el nombre de un
 * producto/ítem: proporción de palabras del hint que coinciden, donde la
 * coincidencia exacta vale 1 y la parcial (substring) 0.5. Evita el falso
 * positivo de "cualquier palabra matchea cualquier ítem".
 */
export function scoreNameMatch(hint: string, candidate: string): number {
	const hintWords = normalizeText(hint)
		.split(/\s+/)
		.filter(w => w.length > 2);
	if (hintWords.length === 0) return 0;
	const candidateWords = normalizeText(candidate).split(/\s+/);
	let score = 0;
	for (const hw of hintWords) {
		if (candidateWords.some(cw => cw === hw)) score += 1;
		else if (candidateWords.some(cw => fuzzyWordMatch(cw, hw))) score += 0.5;
	}
	return score / hintWords.length;
}

/**
 * true si TODAS las palabras significativas del hint coinciden (al menos
 * parcialmente) en el candidato. Determina identidad de producto: "aceite de
 * coco" NO es "Aceite Vegetal Ricino" aunque compartan la palabra "aceite".
 */
export function allHintWordsMatch(hint: string, candidate: string): boolean {
	const hintWords = normalizeText(hint)
		.split(/\s+/)
		.filter(w => w.length > 2);
	if (hintWords.length === 0) return false;
	const candidateWords = normalizeText(candidate).split(/\s+/);
	return hintWords.every(hw =>
		candidateWords.some(cw => fuzzyWordMatch(cw, hw)),
	);
}

/**
 * Cómo nombrar las unidades que quedan ("6 kilos", "4") y el pronombre que les
 * corresponde ("¿se los incluyo?", "¿se las incluyo?"). Sin esto el modelo usaba
 * siempre el femenino, también con los kilos.
 */
export function stockOfferWords(
	productName: string,
	variantName: string | undefined,
	units: number,
): { amount: string; verb: 'queda' | 'quedan'; pronoun: 'lo' | 'la' | 'los' | 'las' } {
	const label = normalizeText(`${productName} ${variantName ?? ''}`);
	const unit = /\b1 ?(?:kg|kilo)\b/.test(label)
		? 'kilo'
		: /\b1 ?(?:lt|l|litro)\b/.test(label)
			? 'litro'
			: undefined;
	const first = label.split(/\s+/)[0] ?? '';
	const feminine = !unit && (/as?$/.test(first) || /^bases?$/.test(first));
	const plural = units !== 1;
	return {
		amount: unit ? `${units} ${unit}${plural ? 's' : ''}` : `${units}`,
		verb: plural ? 'quedan' : 'queda',
		pronoun: feminine ? (plural ? 'las' : 'la') : plural ? 'los' : 'lo',
	};
}

const MENTION_CONNECTORS = new Set(['de', 'del', 'para', 'la', 'el', 'los', 'las', 'con']);
const MENTION_END = new Set([
	'y', 'e', 'o', 'ni', 'pero', 'mas', 'tambien', 'ademas', 'por', 'favor',
	'porfavor', 'porfa', 'gracias', 'que', 'mejor', 'entonces', 'ahora', 'listo',
	'no', 'sino', 'quiero', 'prefiero', 'quite', 'agregueme', 'deme', 'cambiela', 'cambielo',
	'es', 'era', 'son', 'eran', 'me', 'se', 'le',
]);
const isFamilyWord = (w: string): boolean =>
	PRODUCT_FAMILY_WORDS.has(w) || PRODUCT_FAMILY_WORDS.has(stemTerm(w));

export type ProductMention = {
	start: number;
	words: string[];
	/** Lo que va justo antes ("... 10 kilos de") y todo lo que va después */
	before: string;
	after: string;
	/** Lo que dijo el cliente, tal cual ("ceras de palma") */
	text: string;
};

const PRESENTATION_WORDS = /^(bloques?|cajas?|bultos?|pacas?|kilos?|litros?|gramos?)$/;

/** Las palabras del nombre de un producto que lo distinguen de otros y el cliente no dijo. */
export function unsaidNameWords(name: string, said: string[]): string[] {
	return normalizeText(name)
		.split(/[^a-z0-9]+/)
		.filter(
			w =>
				w.length > 2 &&
				!/\d/.test(w) &&
				!MENTION_CONNECTORS.has(w) &&
				!PRESENTATION_WORDS.test(w) &&
				!isFamilyWord(w) &&
				!said.some(s => fuzzyWordMatch(s, w)),
		);
}

/** Las palabras de la mención sin la presentación ("cera de palma en caja" → cera, palma). */
export const productWordsOf = (m: ProductMention): string[] =>
	m.words.filter(w => !PRESENTATION_WORDS.test(w));

const MEASURE =
	'\\d+(?:[.,]\\d+)?\\s?(?:kilogramos?|kilos?|kgs?|gramos?|grs?|g|litros?|lts?|l|mililitros?|ml|cc)';

/** La medida dicha justo después del producto ("fragancias de vainilla de 20 ml" → "20 ml"). */
export function measureAfterMention(m: ProductMention): string | undefined {
	return new RegExp(`^(${MEASURE})(?=\\s|$|[.,;])(?!\\s+(?:de|del)\\b)`).exec(
		m.after,
	)?.[1];
}

/** El peso o volumen dicho justo antes ("2 kilos de cera de palma" → "2 kilos"). */
export function measureBeforeMention(m: ProductMention): string | undefined {
	const lead = m.before.replace(/(\s+(?:de|del|la|el|los|las))+$/, '');
	return new RegExp(`(?:^|\\s)(${MEASURE})$`).exec(lead)?.[1];
}

/** true si el mensaje solo nombra el producto ("la de soya", "mejor la de soya, por favor"). */
export function onlyNamesProduct(m: ProductMention, normalizedText: string): boolean {
	const lead = normalizedText.split(/\s+/).filter(Boolean).slice(0, m.start);
	return (
		lead.every(w => PICK_WORDS.has(w.replace(/[.,;]/g, ''))) &&
		/^(?:(?:por favor|porfavor|porfa|gracias)[.,!]*\s*)*$/.test(m.after)
	);
}
const PICK_WORDS = new Set([
	'la', 'el', 'los', 'las', 'de', 'del', 'esa', 'ese', 'si', 'bueno', 'listo',
	'entonces', 'pues', 'mejor', 'quiero', 'prefiero', 'deme', 'dame', 'regaleme',
	'agregueme', 'sumeme', 'sumele',
]);

/** true si habla de más de lo mismo ("otra cera", "2 ceras más"), no de un producto nuevo. */
export const asksForMoreOfSame = (m: ProductMention): boolean =>
	/\b(otr[oa]s?|mas)\b/.test(m.before) || /^mas\b/.test(m.after);

/**
 * Las veces que el mensaje nombra algo parecido a `hint`, con las palabras tal como
 * las dijo el cliente ("cera de palma para moldes" para el hint "cera de palma").
 * `before` es lo que va justo antes ("... 10 kilos de"). Espera el texto normalizado.
 */
export function productMentions(
	normalizedText: string,
	hint: string,
): ProductMention[] {
	const hintWords = normalizeText(hint)
		.split(/\s+/)
		.filter(w => w.length > 2 && !MENTION_CONNECTORS.has(w) && !/\d/.test(w));
	const raw = normalizedText.split(/\s+/).filter(Boolean);
	// "La de soya, no la de palma" son dos productos: los separa la coma, si viene, y
	// "la de", que siempre abre otra referencia
	const tokens = raw.map(w => w.replace(/^[¿¡("]+|[.,;:!?)"]+$/g, '') || w);
	const closes = (k: number) => /[.,;:!?]$/.test(raw[k]);
	const out: ProductMention[] = [];
	for (let i = 0; i < tokens.length; i++) {
		if (!hintWords.some(h => fuzzyWordMatch(tokens[i], h))) continue;
		const words = [tokens[i]];
		let hasFamily = isFamilyWord(tokens[i]);
		let j = i + 1;
		for (; j < tokens.length && words.length < 8 && !closes(j - 1); j++) {
			const w = tokens[j];
			if (/^(la|el|las|los)$/.test(w) && /^del?$/.test(tokens[j + 1] ?? '')) break;
			if (MENTION_CONNECTORS.has(w)) continue;
			if (/\d/.test(w) || MENTION_END.has(w) || w in NUMBER_WORDS) break;
			// Otra palabra de familia abre otro producto, salvo "para jabón"
			if (isFamilyWord(w) && hasFamily && tokens[j - 1] !== 'para') break;
			hasFamily = hasFamily || isFamilyWord(w);
			if (w.length > 2) words.push(w);
		}
		out.push({
			start: i,
			words,
			before: tokens.slice(Math.max(0, i - 4), i).join(' '),
			after: tokens.slice(j).join(' '),
			text: tokens
				.slice(i, j)
				.join(' ')
				.replace(/(\s+(?:de|del|para|la|el|los|las|con))+$/, ''),
		});
		i = j - 1;
	}
	return out;
}

/** true si el cliente lo nombró para descartarlo ("no la de palma", "no quiero la de palma"). */
export const isRejectedMention = (m: ProductMention): boolean =>
	/\b(no|ni)(\s+(quiero|es|era|de|del|la|el|los|las))*$/.test(m.before) &&
	!/\bsino\b/.test(m.before);

/**
 * true si el cliente dijo cuánto quiere de `product` ("3 de soya", "un bloque de soya"). El
 * tamaño ("vainilla de 20 ml") y el artículo ("por una de vainilla") no son cantidad.
 */
export function statesAmountOf(normalizedText: string, product: string): boolean {
	const own = unsaidNameWords(product, []);
	const unit = '(?:bloques?|cajas?|bultos?|paquetes?|unidades|unidad|frascos?|kilos?|litros?|gramos?)';
	const number = `(?:\\d+|${Object.keys(NUMBER_WORDS).filter(w => !/^una?$|^uno$/.test(w)).join('|')})`;
	const before = new RegExp(`(?:^|\\s)(?:${number}(?:\\s+${unit})?|una?\\s+${unit})(?:\\s+(?:de|del|la|las|los|el))*$`);
	return productMentions(normalizedText, product)
		.filter(m => !isRejectedMention(m) && own.some(w => m.words.some(s => fuzzyWordMatch(s, w))))
		.some(
			m =>
				before.test(m.before) ||
				!!measureBeforeMention(m) ||
				new RegExp(`^(?:que sean |son |pero |mejor |solo |solamente |nada mas )*${number}\\b(?!\\s?(?:ml|g|gr|grs|gramos|cc)\\b)`).test(m.after),
		);
}

/** true si la mención trae el tipo de producto ("cera de soya"), no solo el detalle ("la de soya"). */
export const namesFamily = (m: ProductMention): boolean => m.words.some(isFamilyWord);

/** true si justo antes de nombrar el producto el cliente dijo esa cantidad ("10 kilos de"). */
export function mentionHasAmount(
	before: string,
	quantity: number | undefined,
	measureText: string | undefined,
): boolean {
	const lead = before.replace(/(\s+(?:de|del|la|el|los|las))+$/, '');
	if (measureText) return lead.endsWith(normalizeText(measureText));
	if (quantity === undefined) return false;
	const last = lead.split(/\s+/).pop() ?? '';
	return last === String(quantity) || NUMBER_WORDS[last] === quantity;
}

export function resolveVariant(
	product: ProductListEntry,
	hint?: string,
	userText?: string,
	/** Sin nada que diga cuál es, no se elige por el cliente */
	strict = false,
): ProductListEntry['variants'][0] | undefined {
	if (product.variants.length === 1) return product.variants[0];

	// 1) Hint-based match
	if (hint) {
		const normalizedHint = normalizeText(hint);
		const match =
			product.variants.find(v =>
				normalizeText(v.name).includes(normalizedHint),
			) ??
			product.variants.find(v =>
				normalizedHint.includes(normalizeText(v.name)),
			);
		if (match) return match;
	}

	// 2) User text keyword match: score each variant by how many of its
	//    distinctive words appear in the message
	if (userText) {
		const normalized = normalizeText(userText);
		let bestVariant: ProductListEntry['variants'][0] | undefined;
		let bestScore = 0;
		for (const v of product.variants) {
			const vWords = normalizeText(v.name)
				.split(/\s+/)
				.filter((w: string) => w.length > 1);
			const score = vWords.filter((w: string) => normalized.includes(w)).length;
			if (score > bestScore) {
				bestScore = score;
				bestVariant = v;
			}
		}
		if (bestVariant && bestScore > 0) return bestVariant;
	}

	if (strict) return undefined;

	// 3) Fallback: pick variant with highest stock (most popular)
	return product.variants.reduce((best, v) =>
		v.totalQty > best.totalQty ? v : best,
	);
}

/**
 * Convierte el nombre de una variante a gramos cuando es posible.
 * Ej: "100g" → 100, "Medio Kilo" → 500, "KILO" → 1000, "(APROX. 20 unidades)" → null
 */
export function parseVariantWeightGrams(variantName: string): number | null {
	const normalized = variantName.toLowerCase().trim();
	// "Medio Kilo" → 500g
	if (/\bmedio\s*kilo\b/.test(normalized)) return 500;
	// "1 kilo", "2 kilos", "1kg" → gramos
	const kiloMatch = normalized.match(/(\d+(?:[.,]\d+)?)\s*(?:kilo[s]?|kg)/);
	if (kiloMatch) return parseFloat(kiloMatch[1].replace(',', '.')) * 1000;
	// "kilo" o "kilos" sin número → 1000g
	if (/^\s*kilo[s]?\s*$/.test(normalized)) return 1000;
	// "100g", "250gr", "500 gramos" → gramos directos
	const gramMatch = normalized.match(
		/(\d+(?:[.,]\d+)?)\s*(?:gr(?:amo[s]?)?|g\b)/,
	);
	if (gramMatch) return parseFloat(gramMatch[1].replace(',', '.'));
	return null;
}

/**
 * Detecta si el texto del cliente especifica una cantidad por peso.
 * Devuelve el peso en gramos, o null si no hay unidad de peso reconocible.
 */
export function detectRequestedWeightGrams(text: string): number | null {
	const weightMatch = text.match(
		/\b(\d+(?:[.,]\d+)?)\s*(kilo[s]?|kg|gramo[s]?|gr|g)\b/i,
	);
	if (!weightMatch) {
		// Sin número: "medio kilo", "un kilo"
		if (/\bmedio\s*kilo\b/i.test(text)) return 500;
		if (/\b(un|1)\s+kilo\b/i.test(text)) return 1000;
		return null;
	}
	const val = parseFloat(weightMatch[1].replace(',', '.'));
	const unit = weightMatch[2].toLowerCase();
	return unit.startsWith('k') ? val * 1000 : val;
}

/**
 * Convierte el nombre de una variante a mililitros cuando es posible.
 * Ej: "20 ml" → 20, "20 cc" → 20, "1 lt" → 1000, "Medio Litro" → 500
 */
export function parseVariantVolumeMl(variantName: string): number | null {
	const normalized = normalizeText(variantName);
	if (/\bmedio\s*litro\b/.test(normalized)) return 500;
	const literMatch = normalized.match(/(\d+(?:[.,]\d+)?)\s*(?:litros?|lts?|l)\b/);
	if (literMatch) return parseFloat(literMatch[1].replace(',', '.')) * 1000;
	if (/^\s*litros?\s*$/.test(normalized)) return 1000;
	const mlMatch = normalized.match(
		/(\d+(?:[.,]\d+)?)\s*(?:ml|mililitros?|cc)\b/,
	);
	if (mlMatch) return parseFloat(mlMatch[1].replace(',', '.'));
	return null;
}

/**
 * Cantidad pedida o de una presentación en su dimensión: gramos para peso,
 * mililitros para volumen. Solo se comparan medidas de la misma dimensión: 500 ml
 * no se resuelve contra una presentación de 500 g
 */
export type Measure = { dimension: 'mass' | 'volume'; base: number };

/** Abreviatura con la que se nombra la base de cada dimensión en los mensajes */
export const MEASURE_BASE_LABEL: Record<Measure['dimension'], string> = {
	mass: 'g',
	volume: 'ml',
};

/** Unidad para hablarle al cliente de una cantidad: kg y litros desde 1, por debajo g y ml */
export function measureLabelUnit(measure: Measure): 'kg' | 'g' | 'litros' | 'ml' {
	if (measure.dimension === 'mass') return measure.base >= 1000 ? 'kg' : 'g';
	return measure.base >= 1000 ? 'litros' : 'ml';
}

/** "2 kg", "1.25 litros", "250 g" */
export function formatMeasureAmount(
	measure: Measure,
	unit: ReturnType<typeof measureLabelUnit> = measureLabelUnit(measure),
): string {
	const value = unit === 'ml' || unit === 'g' ? measure.base : measure.base / 1000;
	return `${Number(value.toFixed(3))} ${unit}`;
}

export function parseVariantMeasure(variantName: string): Measure | null {
	const grams = parseVariantWeightGrams(variantName);
	if (grams !== null) return { dimension: 'mass', base: grams };
	const ml = parseVariantVolumeMl(variantName);
	if (ml !== null) return { dimension: 'volume', base: ml };
	return null;
}

/** La medida de la presentación en la dimensión pedida, o null si es de otra */
export function variantAmountIn(
	variantName: string,
	dimension: Measure['dimension'],
): number | null {
	const measure = parseVariantMeasure(variantName);
	return measure?.dimension === dimension ? measure.base : null;
}

/**
 * Detecta si el texto del cliente especifica una cantidad por peso o por
 * volumen ("2 kilos", "500 ml", "1 litro", "20 cc").
 */
export function detectRequestedMeasure(text: string): Measure | null {
	const grams = detectRequestedWeightGrams(text);
	if (grams !== null) return { dimension: 'mass', base: grams };
	const volumeMatch = text.match(
		/\b(\d+(?:[.,]\d+)?)\s*(litros?|lts?|l|mililitros?|ml|cc)\b/i,
	);
	if (volumeMatch) {
		const val = parseFloat(volumeMatch[1].replace(',', '.'));
		const unit = volumeMatch[2].toLowerCase();
		const isLiter = unit.startsWith('l');
		return { dimension: 'volume', base: isLiter ? val * 1000 : val };
	}
	if (/\bmedio\s*litro\b/i.test(text)) return { dimension: 'volume', base: 500 };
	if (/\bun\s+litro\b/i.test(text)) return { dimension: 'volume', base: 1000 };
	return null;
}

const NUMBER_WORDS: Record<string, number> = {
	un: 1,
	una: 1,
	uno: 1,
	dos: 2,
	tres: 3,
	cuatro: 4,
	cinco: 5,
	seis: 6,
	siete: 7,
	ocho: 8,
	nueve: 9,
	diez: 10,
};

/**
 * La cantidad con que empieza el mensaje ("un bloque de soya", "2 mechas"), o
 * null si no empieza con una. Espera el texto ya normalizado
 */
export function leadingQuantity(normalizedText: string): number | null {
	const first = normalizedText.trim().split(/\s+/)[0] ?? '';
	if (/^\d{1,3}$/.test(first)) {
		const n = parseInt(first, 10);
		return n > 0 ? n : null;
	}
	return NUMBER_WORDS[first] ?? null;
}

/**
 * La cantidad que el cliente escribió junto a un producto ("5 fragancia mango", "dos de
 * cera de palma"), o null. El NLU a veces devuelve 1. Un peso ("5 kilos de cera") no cuenta:
 * entre el número y el producto solo puede ir "de" o "unidades".
 */
export function statedQuantity(normalizedText: string, hint: string): number | null {
	const words = normalizeText(hint)
		.split(/[^a-z0-9ñ]+/)
		.filter(w => w && !['de', 'del', 'la', 'el', 'para'].includes(w))
		.map(w => `${w.length > 4 ? w.replace(/e?s$/, '') : w}\\w*`);
	if (words.length === 0) return null;
	const match = normalizedText.match(
		new RegExp(
			`(?<![\\w.,]|\\b(?:la|el|opcion|numero) )(\\d{1,3}(?:\\.\\d{3})+|\\d{1,5}|${Object.keys(NUMBER_WORDS).join('|')})\\s+(?:unidad(?:es)?\\s+)?(?:de\\s+)?${words.join('[\\s/-]+(?:(?:de|del|la|el|para)\\s+)*')}`,
		),
	);
	if (!match) return null;
	// "1.000 mechas" son mil
	return NUMBER_WORDS[match[1]] ?? parseInt(match[1].replace(/\./g, ''), 10);
}

/** Corrige la cantidad del NLU con la escrita: "5 fragancias" llegaba como 1, y "5000", como 5. */
export function correctedQuantity(normalizedText: string, hint: string, quantity: number): number {
	const stated = statedQuantity(normalizedText, hint);
	return stated !== null && (quantity === 1 || stated >= 1000) ? stated : quantity;
}

const NUMBER_TOKEN = `(?:\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})`;
// "la 1", "el 2", "opción 3", "número 1": es la opción elegida, no la cantidad
const SELECTION_REF = new RegExp(
	`\\b(?:la|el|las|los|opcion|numero|nro)\\s+${NUMBER_TOKEN}\\b`,
	'g',
);
const QUANTITY_TOKEN = new RegExp(`\\b${NUMBER_TOKEN}\\b`, 'g');

/**
 * Cuántas quiere cuando se le ofreció una sola opción: en "solo 2" el número no puede ser
 * otra opción. "1" y "la 1" sí son la opción. Espera el texto ya normalizado
 */
export function quantityOfOnlyOption(normalizedText: string): number | null {
	if (normalizedText.trim() === '1' || detectRequestedMeasure(normalizedText)) return null;
	const counts = normalizedText.replace(SELECTION_REF, ' ').match(QUANTITY_TOKEN) ?? [];
	return counts.length === 1 ? leadingQuantity(counts[0]) : null;
}

/**
 * true si al elegir una opción el cliente dijo también cuántas quiere ("2 de la
 * 1", "la 1, tres unidades"). "bueno, la 1" o "1" solos no traen cantidad: el
 * número es la opción. Espera el texto ya normalizado
 */
export function statesQuantityBesidesSelection(
	normalizedText: string,
	selectionIndexes: number[],
): boolean {
	const rest = normalizedText.replace(SELECTION_REF, ' ');
	const numbers = rest.match(QUANTITY_TOKEN) ?? [];
	if (numbers.length === 0) return false;
	// Un número suelto en un mensaje corto ("1", "ok 2") es la opción
	const onlyNumber = numbers[0] as string;
	const value = /^\d+$/.test(onlyNumber)
		? parseInt(onlyNumber, 10)
		: NUMBER_WORDS[onlyNumber];
	if (
		rest === normalizedText &&
		numbers.length === 1 &&
		value !== undefined &&
		selectionIndexes.includes(value) &&
		normalizedText.split(/\s+/).length <= 3
	) {
		return false;
	}
	return true;
}

const MEASURE_UNIT =
	'(?:kg|kgs|kilos?|k|gr|grs|g|gramos?|lt|lts|l|litros?|ml|mililitros?|cc)';
const MEASURE_AMOUNT = `(?:\\d+\\s*${MEASURE_UNIT}|(?:un|una|medio)\\s+(?:kilo|litro))`;
const PACKAGE_FORM = '(?:bloque|caja|bulto|paca|bolsa|frasco|tarro|galon|garrafa)s?';

/** El texto sin las medidas ("2 kg", "20 ml", "medio kilo"), para buscar en él
 *  una cantidad suelta sin confundirla con el número de una medida. Espera el
 *  texto ya normalizado */
export function withoutMeasures(normalizedText: string): string {
	return normalizedText.replace(
		new RegExp(`\\b${MEASURE_AMOUNT}\\b`, 'g'),
		' ',
	);
}

// Aparte de NUMBER_WORDS, que también decide qué número es una opción de la lista
const LARGER_NUMBER_WORDS: Record<string, number> = {
	par: 2,
	once: 11,
	doce: 12,
	docena: 12,
	trece: 13,
	catorce: 14,
	quince: 15,
	dieciseis: 16,
	diecisiete: 17,
	dieciocho: 18,
	diecinueve: 19,
	veinte: 20,
	treinta: 30,
	cuarenta: 40,
	cincuenta: 50,
};

/**
 * true si el cliente dijo esa cantidad, en cifras o en letras, fuera de una medida:
 * "dos fragancias de 20 ml" dice 2; "500 gramos" no dice 500. Espera el texto ya
 * normalizado
 */
export function saysUnits(normalizedText: string, units: number): boolean {
	const text = withoutMeasures(normalizedText);
	if (new RegExp(`(^|\\D)${units}(\\D|$)`).test(text)) return true;
	const words = Object.entries({ ...NUMBER_WORDS, ...LARGER_NUMBER_WORDS })
		.filter(([, value]) => value === units)
		.map(([word]) => word);
	return (
		words.length > 0 &&
		new RegExp(`\\b(?:${words.join('|')})\\b(?!\\s+${MEASURE_UNIT}\\b)`).test(text)
	);
}

// "de 10 kg", "la que viene en 10 kilos", "en 500 ml", "presentación de 1 litro"
const PRESENTATION_CUE = new RegExp(
	`\\bde\\s+${MEASURE_AMOUNT}\\b` +
		`|\\bvienen?\\s+(?:en|de|por|x)\\s+${MEASURE_AMOUNT}\\b` +
		`|\\ben\\s+${MEASURE_AMOUNT}\\b` +
		`|\\bpresentacion(?:es)?\\b` +
		`|\\b${PACKAGE_FORM}\\s+(?:de\\s+|x\\s+)?${MEASURE_AMOUNT}\\b`,
);
// "10 kilos de cera": una cantidad del producto, no el tamaño del empaque
const QUANTITY_OF_PRODUCT = new RegExp(`\\b${MEASURE_AMOUNT}\\s+(?:de|del)\\b`);
const ASKING =
	/\b(tienes|tienen|tiene|tendras|tendran|hay|manejas|manejan|maneja|vendes|venden|vende|existe|existen|viene|vienen|pregunto|saber)\b/;
// Un pedido en imperativo ("dame la de 1 kg") no es una pregunta por la presentación
const ORDER_VERB =
	/\b(dame|deme|damelo|regalame|regaleme|agrega|agregame|agregue|agregueme|anade|anademe|ponme|pongame|mandame|mandeme|enviame|envieme|facturame|factureme|vendeme|vendame|despachame|despacheme)\b/;

/**
 * true cuando el cliente PREGUNTA si existe una presentación concreta ("¿no
 * tienes de 10 kg?", "¿la tienes en 500 ml?"), no cuando pide una cantidad
 * ("¿tienen 10 kilos de cera?") ni cuando ordena ("dame la de 1 kg").
 * Las frases típicas de presentación se reconocen aquí; el NLU cubre las demás,
 * salvo que el texto tenga la forma de una cantidad del producto
 */
export function isPresentationQuestion(
	text: string,
	nluSaysPresentation: boolean | undefined,
): boolean {
	const t = normalizeText(text);
	if (!(text.includes('?') || ASKING.test(t))) return false;
	if (ORDER_VERB.test(t)) return false;
	if (PRESENTATION_CUE.test(t)) return true;
	return nluSaysPresentation === true && !QUANTITY_OF_PRODUCT.test(t);
}

/**
 * Umbral (en gramos) a partir del cual un peso pedido SIN presentación explícita
 * deja de asumirse: el cliente podría querer kilos sueltos o un bloque/caja, así
 * que se le pregunta. Por debajo del umbral se resuelve directo a kilos sueltos.
 * Regla de negocio: "si pide 10 o más kilos sin especificar, hay que preguntar".
 */
export const PRESENTATION_AMBIGUITY_MIN_GRAMS = 10000;

/**
 * Interpreta la PREFERENCIA de presentación que el cliente expresó en texto libre
 * (o que el NLU pasó como hint): a granel ("bloque", "caja", "bulto") o suelta
 * ("de a kilo", "por kilo", "unidades", "sueltos"). Devuelve undefined si el texto
 * no expresa una preferencia clara (ej. solo un peso: "10 kilos").
 * Nota: es una lectura léxica del hint, NO clasificación de intención (eso lo hace el NLU).
 */
export function classifyPresentationPreference(
	text: string | undefined,
): 'bulk' | 'unit' | undefined {
	if (!text) return undefined;
	const t = normalizeText(text);
	if (/\b(bloque|bloques|caja|cajas|bulto|bultos|paca|pacas)\b/.test(t))
		return 'bulk';
	if (
		/\bde a kilo\b|\bpor kilos?\b|\bkilos? suelt/.test(t) ||
		/\b(unidad|unidades|individual|individuales|suelto|suelta|sueltos|sueltas)\b/.test(
			t,
		)
	)
		return 'unit';
	return undefined;
}

export type WeightedPresentationResult =
	| { mode: 'resolved'; variant: ProductListEntry['variants'][0]; units: number }
	| {
			mode: 'ambiguous';
			kilo: { variant: ProductListEntry['variants'][0]; units: number };
			bulk: Array<{ variant: ProductListEntry['variants'][0]; units: number }>;
	  }
	| { mode: 'none' };

export type PresentationForm = 'bloque' | 'caja' | 'bulto' | 'paca';

/**
 * La forma que nombró el cliente ("un bloque", "en caja"), en singular. Qué
 * presentación es un bloque lo dice su nombre en el catálogo, no su peso: en la
 * soya el bloque es de 1 kg y en otros productos puede no existir
 */
export function presentationFormKeyword(
	text: string | undefined,
): PresentationForm | undefined {
	if (!text) return undefined;
	const match = normalizeText(text).match(/\b(bloque|caja|bulto|paca)s?\b/);
	return match?.[1] as PresentationForm | undefined;
}

/** true si la presentación se llama con esa forma: "Bloque x 1 kg" para "bloque" */
export function variantHasForm(name: string, form: PresentationForm): boolean {
	return new RegExp(`\\b${form}s?\\b`).test(normalizeText(name));
}

/**
 * Política de resolución de un peso pedido contra las presentaciones de un
 * producto DUAL (se vende por KILO y también a granel: bloque/caja):
 * - Preferencia explícita del cliente ('bulk'/'unit') → resuelve directo a esa forma.
 * - Sin preferencia y peso < umbral → kilos sueltos (ej. "4 kilos" = 4 × KILO).
 * - Sin preferencia y peso ≥ umbral con opción a granel exacta → AMBIGUO (preguntar).
 * Devuelve { mode: 'none' } cuando el producto no es dual o el peso no aplica a esta
 * política; en ese caso el caller usa resolveVariantByWeight (comportamiento estándar).
 */
export function resolveWeightedPresentation(
	variants: ProductListEntry['variants'],
	requestedGrams: number,
	preference?: 'bulk' | 'unit',
	/** La forma que nombró el cliente: solo cuentan las presentaciones que la llevan en el nombre */
	form?: PresentationForm,
): WeightedPresentationResult {
	if (requestedGrams <= 0) return { mode: 'none' };
	const weighted = variants
		.map(v => ({ variant: v, grams: parseVariantWeightGrams(v.name) }))
		.filter(
			(x): x is { variant: ProductListEntry['variants'][0]; grams: number } =>
				x.grams !== null && x.grams > 0,
		);
	if (weighted.length === 0) return { mode: 'none' };

	const inStock = weighted.filter(w => w.variant.totalQty > 0);
	const pool = inStock.length > 0 ? inStock : weighted;

	const kilo = pool.find(w => w.grams === 1000);
	const hasBulk = pool.some(w => w.grams > 1000);
	// Solo intervenimos en productos DUALES (KILO + presentación mayor).
	if (!kilo || !hasBulk) return { mode: 'none' };

	const units = (grams: number) => Math.ceil(requestedGrams / grams);
	// Opciones a granel que cubren EXACTAMENTE el peso pedido (mayor primero: bloque antes que caja)
	const bulks = pool
		.filter(w => w.grams > 1000 && requestedGrams % w.grams === 0)
		.filter(w => !form || variantHasForm(w.variant.name, form))
		.sort((a, b) => b.grams - a.grams);

	// Preferencia explícita del cliente
	if (preference === 'unit')
		return { mode: 'resolved', variant: kilo.variant, units: units(kilo.grams) };
	if (preference === 'bulk' && bulks.length > 0)
		return {
			mode: 'resolved',
			variant: bulks[0].variant,
			units: units(bulks[0].grams),
		};

	// Sin preferencia: solo aplica a pesos múltiplos exactos de 1 kilo
	if (requestedGrams % 1000 !== 0) return { mode: 'none' };
	if (requestedGrams < PRESENTATION_AMBIGUITY_MIN_GRAMS)
		return { mode: 'resolved', variant: kilo.variant, units: units(kilo.grams) };
	if (bulks.length > 0)
		return {
			mode: 'ambiguous',
			kilo: { variant: kilo.variant, units: units(kilo.grams) },
			bulk: bulks.map(b => ({ variant: b.variant, units: units(b.grams) })),
		};
	return { mode: 'none' };
}

/**
 * Dado un peso en gramos y las variantes de un producto, devuelve la variante
 * más adecuada y la cantidad de unidades necesarias.
 *
 * Lógica:
 * 1. Preferir variantes donde `requestedGrams` sea múltiplo exacto de la variante.
 * 2. Entre candidatos exactos (o todos si no hay exactos), preferir la que da
 *    MENOS unidades (más eficiente para el cliente).
 */
export function resolveVariantByWeight(
	variants: ProductListEntry['variants'],
	requestedGrams: number,
): { variant: ProductListEntry['variants'][0]; units: number } | null {
	return resolveVariantByMeasure(variants, {
		dimension: 'mass',
		base: requestedGrams,
	});
}

/**
 * Lo mismo que `resolveVariantByWeight` para peso o volumen: solo considera las
 * presentaciones de la misma dimensión que lo pedido
 */
export function resolveVariantByMeasure(
	variants: ProductListEntry['variants'],
	requested: Measure,
): { variant: ProductListEntry['variants'][0]; units: number } | null {
	const measured = variants
		.map(v => ({
			variant: v,
			amount: variantAmountIn(v.name, requested.dimension),
		}))
		.filter(
			(vm): vm is { variant: ProductListEntry['variants'][0]; amount: number } =>
				vm.amount !== null && vm.amount > 0,
		);
	if (measured.length === 0) return null;

	// Solo presentaciones que cubren la cantidad exacta. Redondear hacia arriba
	// convertía "medio litro" en 1 litro sin preguntar
	const candidates = measured.filter(vm => requested.base % vm.amount === 0);
	if (candidates.length === 0) return null;

	// Menor cantidad de unidades = presentación más práctica para la cantidad pedida
	const best = candidates.reduce((a, b) => {
		const unitsA = Math.ceil(requested.base / a.amount);
		const unitsB = Math.ceil(requested.base / b.amount);
		return unitsB < unitsA ? b : a;
	});

	return {
		variant: best.variant,
		units: Math.ceil(requested.base / best.amount),
	};
}

/**
 * Construye el mensaje que pregunta al cliente qué quiere hacer
 * con los ítems del carrito que no tienen stock suficiente.
 */
export function buildOutOfStockResolutionMessage(
	blockedItemsContext: Array<{
		item: CartItem;
		availableStock: number;
		alternatives: Array<{
			variantId: string;
			name: string;
			stock: number;
			unitPrice: string | null;
		}>;
	}>,
): string {
	const lines: string[] = [];

	for (const blocked of blockedItemsContext) {
		const name = blocked.item.variantName
			? `${blocked.item.productName} ${blocked.item.variantName}`
			: blocked.item.productName;

		if (blocked.availableStock > 0) {
			lines.push(
				`De ${name} me pidió ${blocked.item.quantity} y solo me ${blocked.availableStock === 1 ? 'queda 1' : `quedan ${blocked.availableStock}`}. ¿Le incluyo lo que hay?`,
			);
		} else {
			lines.push(
				`De ${name} ya no me queda. ¿Seguimos sin eso?`,
			);
		}
	}

	return lines.join('\n\n');
}
