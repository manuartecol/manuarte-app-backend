import type { CartItem } from '../types';
import { formatPrice, normalizeText, pickVariant } from '../utils';

/**
 * Las frases con que Gema confirma un cambio al pedido. Las arma el código, no el
 * modelo: son datos (qué cambió y cuánto quedó), y al redactarlas el modelo a veces
 * nombraba algo que no cambió o equivocaba la cantidad. Las frases rotan para
 * no repetir la del mensaje anterior.
 */

const CONNECTORS = new Set(['de', 'del', 'para', 'con', 'en', 'sin', 'al', 'a', 'y', 'la', 'el', 'los', 'las']);
/** Lo que el catálogo agrega y nadie dice; "velas" solo suelta, no en "gel para velas" */
const FILLER = /^(full|refinada|100%?|ecologica|velas)$/;

/** Una cantidad de algo en palabras, y su género para concordar ("los 2 kilos", "las 4 fragancias"). */
type Worded = {
	/** "2 kilos de cera de palma de vaso", "5 fragancias de avena de 20 ml" */
	text: string;
	/** Unidad que se cuenta cuando no es el producto mismo: "kilos", "caja" */
	unit?: string;
	/** El producto sin cantidad: "cera de palma de vaso", "fragancia de avena" */
	name: string;
	/** Con el tamaño, para cuando el pedido trae el mismo producto en otro: "fragancia de avena de 20 ml" */
	sized: string;
	feminine: boolean;
};

/** El tamaño puede venir dentro del nombre en un pedido rehecho desde una cotización ("Parafina – 1 kg"). */
const splitItem = (item: CartItem): { name: string; variant: string } => {
	if (item.variantName) return { name: item.productName, variant: item.variantName };
	const m = /^(.*\S)\s+[–-]\s+(\d.*|\w+ x \d.*|Unidad)$/.exec(item.productName);
	return m ? { name: m[1], variant: m[2] } : { name: item.productName, variant: '' };
};

/** El nombre del catálogo como lo diría una persona: "Cera de Palma / de Vaso" → "cera de palma de vaso". */
const spokenProductName = (productName: string): string => {
	const words = productName
		.replace(/\([^)]*\)/g, ' ')
		.replace(/\s+[-–](?=\s|$).*$/, '')
		.replace(/\s*\/\s*(de|del|para|con)\s/gi, ' $1 ')
		.replace(/\s*\/.*$/, '')
		.trim()
		.toLowerCase()
		.split(/\s+/);
	return words
		.filter((w, i) => i === 0 || CONNECTORS.has(words[i - 1]) || !FILLER.test(normalizeText(w)))
		.join(' ')
		.replace(/^fragancia (?!de |del |para )/, 'fragancia de ');
};

const pluralOf = (word: string): string =>
	/s$/.test(word)
		? word
		: /[aeiouáéó]$/.test(word)
			? `${word}s`
			: `${word.replace(/ó(?=n$)/, 'o')}es`;

const isFeminine = (word: string): boolean =>
	/(as?|bases?|ción)$/.test(word) && !/^(aroma|aromas)$/.test(word);

const wordItem = (item: CartItem, units: number): Worded => {
	const { name: rawName, variant } = splitItem(item);
	const name = spokenProductName(rawName);
	const many = units !== 1;
	const counted = (unit: string, size = ''): Worded => {
		const u = many ? pluralOf(unit) : unit;
		return { text: `${units} ${u}${size} de ${name}`, unit: u, name, sized: name, feminine: isFeminine(unit) };
	};
	if (/^1 ?(kg|kilo)$/i.test(variant)) return counted('kilo');
	if (/^1 ?(lt|l|litro)$/i.test(variant)) return counted('litro');
	const pack = /^(\p{L}+)(?: x (\d.*))?$/u.exec(variant);
	if (pack && (pack[2] || /^(paquete|caja|bloque|bolsa)$/i.test(pack[1]))) {
		return counted(pack[1].toLowerCase(), pack[2] ? ` de ${pack[2].toLowerCase()}` : '');
	}
	const [head, next] = name.split(' ');
	const detail = !variant || /^unidad$/i.test(variant)
		? ''
		: /^\d+(?:[.,]\d+)? ?\p{L}+$/u.test(variant)
			? ` de ${variant.toLowerCase()}`
			: ` (${variant.toLowerCase()})`;
	// "2 fragancias de avena", pero "2 unidades de mecha encerada": con un adjetivo
	// después del nombre habría que concordarlo también
	const adjective = many && next && !CONNECTORS.has(next) && head !== 'molde';
	if (adjective || (!many && /[^s]s$/.test(head))) {
		return { text: `${units} ${many ? 'unidades' : 'unidad'} de ${name}${detail}`, name, sized: `${name}${detail}`, feminine: true };
	}
	const noun = many ? [pluralOf(head), ...name.split(' ').slice(1)].join(' ') : name;
	return { text: `${units} ${noun}${detail}`, name, sized: `${name}${detail}`, feminine: isFeminine(head) };
};

/** "la fragancia de avena", "el aceite de coco", "las flores secas". */
const withArticle = (name: string): { text: string; plural: boolean } => {
	const head = name.split(' ')[0];
	const plural = /[^s]s$/.test(head) && !/^gas$/.test(head);
	const fem = isFeminine(head);
	return { text: `${fem ? (plural ? 'las' : 'la') : plural ? 'los' : 'el'} ${name}`, plural };
};

const joinList = (parts: string[]): string =>
	parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`;

/** Una de las frases, evitando la que ya usó en sus últimos mensajes. */
const pickFresh = (options: string[], recent: string, mark = (o: string) => o): string => {
	const fresh = options.filter(o => !recent.includes(mark(o)));
	return pickVariant(fresh.length ? fresh : options);
};

export type OrderChange = {
	kind: 'add' | 'more' | 'set' | 'remove';
	item: CartItem;
	/** Lo que quedó en el pedido, o lo que tenía si se quitó */
	quantity: number;
	/** Cuánto se sumó, si `kind` es 'more' */
	extra?: number;
};

/** Qué cambió de verdad en el pedido durante el turno. `fixed`: variantes a las que se les fijó un total. */
export const orderChanges = (
	before: CartItem[],
	after: CartItem[],
	fixed: ReadonlySet<string> = new Set(),
): OrderChange[] => {
	const key = (i: CartItem) => i.productVariantId ?? i.productId;
	const changes: OrderChange[] = [];
	for (const b of before) {
		if (!after.some(a => key(a) === key(b))) {
			changes.push({ kind: 'remove', item: b, quantity: b.quantity });
		}
	}
	for (const a of after) {
		const old = before.find(b => key(b) === key(a))?.quantity;
		if (old === undefined) changes.push({ kind: 'add', item: a, quantity: a.quantity });
		else if (old < a.quantity && !fixed.has(key(a))) {
			changes.push({ kind: 'more', item: a, quantity: a.quantity, extra: a.quantity - old });
		} else if (old !== a.quantity) changes.push({ kind: 'set', item: a, quantity: a.quantity });
	}
	const order = ['remove', 'set', 'more', 'add'];
	return changes.sort((x, y) => order.indexOf(x.kind) - order.indexOf(y.kind));
};

/** "avena" para la fragancia de avena; los demás se nombran completos. */
const shortName = (name: string): string => name.replace(/^fragancia de /, '');

const moreOf = (c: OrderChange, nameOf: (c: OrderChange) => string): string => {
	const w = wordItem(c.item, c.extra ?? 1);
	return `${c.extra}${w.unit ? ` ${w.unit}` : ''} más de ${shortName(nameOf(c))}`;
};

export const changeSentence = (changes: OrderChange[], cart: CartItem[], recent: string): string => {
	// "La fragancia de vainilla" no dice cuál si hay de 20 ml y de 100 g en el pedido
	const nameOf = (c: OrderChange): string => {
		const w = wordItem(c.item, 1);
		const key = c.item.productVariantId ?? c.item.productId;
		const others = [...cart, ...changes.map(x => x.item)].some(
			i => (i.productVariantId ?? i.productId) !== key && wordItem(i, 1).name === w.name,
		);
		return others ? w.sized : w.name;
	};
	if (changes.length > 3) {
		return pickFresh(['Listo, ya le hice los cambios.', 'Vale, ya quedó todo como me dijo.'], recent);
	}
	const opener = (o: string) => o.split(',')[0] + ',';
	if (changes.length === 1) {
		const [c] = changes;
		const w = wordItem(c.item, c.kind === 'more' ? (c.extra ?? 1) : c.quantity);
		if (c.kind === 'add') {
			return pickFresh(
				[`Listo, le sumé ${w.text}.`, `Vale, le agregué ${w.text}.`, `Claro, ya le incluí ${w.text}.`],
				recent,
				opener,
			);
		}
		if (c.kind === 'more') {
			const one = c.extra === 1;
			const those = w.feminine ? (one ? 'esa' : 'esas') : one ? 'ese' : 'esos';
			const others = w.feminine ? (one ? 'otra' : 'otras') : one ? 'otro' : 'otros';
			const amount = `${one ? '' : ` ${c.extra}`}${w.unit ? ` ${w.unit}` : ''}`;
			return pickFresh(
				[
					`Listo, le sumé ${moreOf(c, nameOf)}. Con ${those} van ${c.quantity}.`,
					`Vale, le agregué ${others}${amount} de ${shortName(nameOf(c))}, ya son ${c.quantity}.`,
				],
				recent,
				opener,
			);
		}
		if (c.kind === 'set') {
			const second = w.unit
				? `Vale, entonces queda en ${c.quantity} ${w.unit} ${withArticle(w.name).text}.`
				: `Vale, entonces ${c.quantity === 1 ? 'queda' : 'quedan'} ${w.text}.`;
			return pickFresh([`Listo, le dejé ${w.text}.`, second], recent, opener);
		}
		const { text, plural } = withArticle(nameOf(c));
		return pickFresh(
			[`Listo, le quité ${text}.`, `Vale, ya no ${plural ? 'van' : 'va'} ${text}.`],
			recent,
			opener,
		);
	}
	const sentence = (open: string, add: string): string => {
		const parts: string[] = [];
		const group = (kinds: OrderChange['kind'][], verb: string, word: (c: OrderChange) => string) => {
			const own = changes.filter(c => kinds.includes(c.kind));
			if (own.length) parts.push(`le ${verb} ${joinList(own.map(word))}`);
		};
		group(['remove'], 'quité', c => withArticle(nameOf(c)).text);
		group(['set'], 'dejé', c => wordItem(c.item, c.quantity).text);
		group(['more', 'add'], add, c =>
			c.kind === 'more' ? moreOf(c, nameOf) : wordItem(c.item, c.quantity).text,
		);
		return `${open}, ${joinList(parts)}.`;
	};
	return pickFresh([sentence('Listo', 'sumé'), sentence('Vale', 'agregué')], recent, opener);
};

export const orderClosing = (recent = ''): string =>
	pickFresh(['¿Le agrego algo más?', '¿Necesita algo más?', '¿Qué más le incluyo?'], recent);

/** El mensaje completo: qué cambió, el pedido con su total, y el cierre o lo que quedó por preguntar. */
export const confirmChangesText = (input: {
	changes: OrderChange[];
	cart: CartItem[];
	currency: string;
	/** Los últimos mensajes de Gema, para no repetir la misma frase */
	recent: string;
	/** Lo que va debajo del pedido en vez del cierre (preguntas, avisos) */
	below?: string[];
}): string => {
	const { changes, cart, currency, recent } = input;
	const parts = [changeSentence(changes, cart, recent)];
	if (cart.length) {
		const lines = cart.map(i => {
			const name = i.variantName ? `${i.productName} ${i.variantName}` : i.productName;
			return i.unitPrice
				? `- ${i.quantity}x ${name} = ${formatPrice(String(Number(i.unitPrice) * i.quantity), i.currency)}`
				: `- ${i.quantity}x ${name}`;
		});
		const total = cart.reduce((sum, i) => sum + (i.unitPrice ? Number(i.unitPrice) * i.quantity : 0), 0);
		const intro = pickFresh(['Su pedido queda así:', 'Entonces lleva:', 'Con eso va así:'], recent);
		parts.push(`${intro}\n${lines.join('\n')}`, `Total: ${formatPrice(String(total), currency)}`);
	}
	parts.push(...(input.below ?? [orderClosing(recent)]));
	return parts.filter(Boolean).join('\n\n');
};

/** Pidió más de algo que ya lleva completo: no hay más y nada cambió. */
export const noMoreStockText = (item: CartItem, recent = ''): string => {
	const w = wordItem(item, item.quantity);
	if (item.quantity === 1) {
		return `Ya lleva lo último que me quedaba de ${w.sized}, no tengo más por ahora.`;
	}
	return pickFresh(
		[
			`Ya lleva ${w.feminine ? 'las' : 'los'} ${w.text} que me quedaban, no tengo más por ahora.`,
			`${w.feminine ? 'Esas' : 'Esos'} ${w.text} eran ${w.feminine ? 'las últimas' : 'los últimos'} que tenía, por ahora no me queda más.`,
		],
		recent,
		o => (o.startsWith('Ya lleva') ? 'Ya lleva l' : 'que tenía, por ahora'),
	);
};
