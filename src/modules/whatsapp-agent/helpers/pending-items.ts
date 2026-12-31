import type { CartChangeResult, ProductListEntry, RequestedMeasure, UserSession } from '../types';
import { formatPrice } from '../utils';
import { formatMeasureAmount, stockOfferWords, variantAmountIn } from './product-helpers';

/**
 * Lo que el cliente pidió y no entró al pedido. Lo escribe el código y va completo:
 * cuando el mensaje traía varios productos, solo se preguntaba por el primero y de
 * los demás no se le decía nada.
 */
export type PendingItem =
	| {
			kind: 'choice';
			hint: string;
			quantity: number;
			measure?: RequestedMeasure;
			/** Por qué no entró directo ("de 250 ml no tengo") */
			why?: string;
			options: ProductListEntry[];
	  }
	| { kind: 'soldOut'; name: string }
	| { kind: 'notFound'; hint: string };

const capitalized = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** "jojoba ni extracto de caléndula": siempre va en una negación */
const joinList = (parts: string[]): string =>
	parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} ni ${parts[parts.length - 1]}`;

/** Lo que sigue sin contestar de la lista: "arcilla blanca, aceite de ricino y gel de aloe vera". */
export const openOrderNames = (items: PendingItem[]): string => {
	const names = unique(items.flatMap(i => (i.kind === 'choice' ? [i.hint] : [])));
	return names.length < 2
		? (names[0] ?? '')
		: `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
};

const unique = (names: string[]): string[] => [...new Set(names)];

/** Las preguntas y avisos en que quedó un cambio al pedido, o nada si se hizo completo. */
export const pendingFromResult = (r: Partial<CartChangeResult>): PendingItem[] => {
	if (r.productChoice) {
		const { hint, quantity, measure, noExactMeasure, options } = r.productChoice;
		const why = noExactMeasure
			? `de ${formatMeasureAmount(noExactMeasure)} no tengo`
			: undefined;
		return [{ kind: 'choice', hint, quantity, measure, why, options }];
	}
	if (r.presentationChoice) {
		const { product, requestedGrams } = r.presentationChoice;
		const fits = product.variants.filter(v => {
			const grams = variantAmountIn(v.name, 'mass');
			return v.totalQty > 0 && !!grams && requestedGrams % grams === 0;
		});
		const measure = { dimension: 'mass' as const, base: requestedGrams };
		return [
			{
				kind: 'choice',
				hint: product.name,
				quantity: 1,
				measure,
				why: `para los ${formatMeasureAmount(measure)}`,
				options: fits.map(v => ({ ...product, variants: [v] })),
			},
		];
	}
	if (r.bulkUnavailable) {
		const { product, bulkName, requestedGrams, kiloVariant } = r.bulkUnavailable;
		return [
			{
				kind: 'choice',
				hint: product.name,
				quantity: 1,
				measure: { dimension: 'mass', base: requestedGrams },
				why: `no me queda ${bulkName.toLowerCase()}`,
				options: [{ ...product, variants: [kiloVariant] }],
			},
		];
	}
	if (r.stockShortage) {
		const { product, variant, available, inCart, mode } = r.stockShortage;
		const words = stockOfferWords(
			product.name,
			variant.name,
			mode === 'increase' && inCart ? available - inCart : available,
		);
		return [
			{
				kind: 'choice',
				hint: product.name,
				quantity: available,
				why: `solo me ${words.verb} ${words.amount}`,
				options: [{ ...product, variants: [variant] }],
			},
		];
	}
	return [];
};

/**
 * El informe de lo pendiente. Las opciones van numeradas de corrido y quedan como la
 * lista activa, cada una con la cantidad que se pidió: "la 1 y la 3" las agrega todas.
 */
export const askPendingItems = (
	session: UserSession,
	items: PendingItem[],
	currency: string,
	/** Ya va arriba lo que sí se agregó */
	hasAdded: boolean,
	/** Cierre cuando no queda nada por elegir */
	closing: string,
	/** Ya se le había preguntado y va a cobrar: puede seguir sin eso */
	isLastCall = false,
): string => {
	const seen = new Set<string>();
	const all = items.filter(i => i.kind === 'choice');
	const choices = all.flatMap(c => {
		// El mismo producto dos veces en la lista: se pregunta una vez, diciéndolo
		const options = c.options.filter(o => !seen.has(o.variants[0].variantId));
		options.forEach(o => seen.add(o.variants[0].variantId));
		const times = all.filter(o => o.hint === c.hint).length;
		const why = [c.why, times > 1 ? `lo anotó ${times} veces` : '']
			.filter(Boolean)
			.join('; ');
		return options.length > 0 ? [{ ...c, options, why }] : [];
	});

	let n = 0;
	const blocks = choices.map(c => {
		const lines = c.options.map(o => {
			const v = o.variants[0];
			const price = v.price ? ` – ${formatPrice(v.price, currency)}` : '';
			return `${++n}. ${[o.name, v.name].filter(Boolean).join(' ')}${price}`;
		});
		return `${capitalized(c.hint)}${c.why ? ` (${c.why})` : ''}:\n${lines.join('\n')}`;
	});
	const soldOut = unique(items.flatMap(i => (i.kind === 'soldOut' ? [i.name] : [])));
	const notFound = unique(items.flatMap(i => (i.kind === 'notFound' ? [i.hint] : [])));
	const gone = [
		soldOut.length > 0 ? `En este momento no tengo ${joinList(soldOut)}.` : '',
		notFound.length > 0 ? `No me aparece ${joinList(notFound.map(h => `"${h}"`))}.` : '',
	].filter(Boolean);

	if (choices.length > 0) {
		session.lastProductList = choices.flatMap(c => c.options);
		session.pendingChoiceQty = {
			quantity: 1,
			variantIds: session.lastProductList.map(o => o.variants[0].variantId),
			isOneEach: choices.every(c => c.options.length === 1),
			byVariant: Object.fromEntries(
				choices.flatMap(c =>
					c.options.map(o => [
						o.variants[0].variantId,
						{ quantity: c.quantity, measure: c.measure },
					]),
				),
			),
		};
	}
	session.openOrder =
		choices.length > 0 && !isLastCall ? { items: choices, isSidetracked: false } : undefined;
	return [
		blocks.length > 0 ? gone.join(' ') : '',
		blocks.length > 0
			? isLastCall
				? 'De lo que me pidió falta definir esto:'
				: hasAdded
				? 'De lo demás que me pidió tengo esto:'
				: 'De lo que me pidió tengo esto:'
			: '',
		...blocks,
		blocks.length > 0 ? '' : gone.join(' '),
		isLastCall && n > 0
			? '¿Le incluyo algo de esto o seguimos sin eso?'
			: n > 1 ? '¿Cuáles le incluyo?' : n === 1 ? '¿Se lo incluyo?' : closing,
	]
		.filter(Boolean)
		.join('\n\n');
};
