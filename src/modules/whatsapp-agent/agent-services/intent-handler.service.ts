import crypto from 'crypto';
import { saveSession } from '../session.store';
import {
	OpenAIService,
	OpenAIProduct,
	OpenAIContext,
	stripClosingQuestion,
} from '../openai.service';
import { PaymentLinkService } from '../payment-link.service';
import { ProductSearchService } from './product-search.service';
import { FlowsService, type CheckoutKind } from './flows.service';
import { CountryContext } from './country.service';
import { WhatsAppLogService } from '../logging/log.service';
import { QuoteService } from '../../quote/service';
import { CustomerService } from '../../customer/service';
import { calculateTotals } from '../../docs/utils';
import {
	formatPrice,
	normalizeText,
	stemTerm,
	SYNONYM_REPLACEMENTS,
	PRODUCT_FAMILY_WORDS,
	normalizeRagQuery,
	AiUnavailableError,
	calendarNote,
	throwAiUnavailable,
	truncateText,
	pickVariant,
	receiptReminder,
} from '../utils';
import { MAX_PRODUCT_RESULTS } from '../constants';
import { RagDocService, RagSearchResult } from '../../rag-docs/service';
import {
	ProductListEntry,
	CartItem,
	CartChange,
	CartChangeResult,
	PendingPurchaseFlow,
	PendingPresentationChoice,
	PresentationOption,
	ProductChoice,
	CollectionFlow,
	UserSession,
} from '../types';
import { stripCallingCode, isFarewellOnly } from '../helpers/intent-detection';
import {
	buildSelectionReply,
	buildResumptionReply,
	resolveVariant,
	parseVariantWeightGrams,
	presentationFormKeyword,
	variantHasForm,
	detectRequestedWeightGrams,
	detectRequestedMeasure,
	parseVariantMeasure,
	variantAmountIn,
	resolveVariantByMeasure,
	measureLabelUnit,
	formatMeasureAmount,
	MEASURE_BASE_LABEL,
	buildOutOfStockResolutionMessage,
	scoreNameMatch,
	allHintWordsMatch,
	fuzzyWordMatch,
	classifyPresentationPreference,
	resolveWeightedPresentation,
	WeightedPresentationResult,
	PRESENTATION_AMBIGUITY_MIN_GRAMS,
	Measure,
	statesQuantityBesidesSelection,
	withoutMeasures,
	stockOfferWords,
	productMentions,
	isRejectedMention,
	unsaidNameWords,
	statesAmountOf,
	onlyNamesProduct,
} from '../helpers/product-helpers';
import { addToCart } from '../helpers/cart-helpers';
import {
	askPendingItems,
	openOrderNames,
	pendingFromResult,
	type PendingItem,
} from '../helpers/pending-items';
import {
	changeSentence,
	confirmChangesText,
	noMoreStockText,
	orderChanges,
	orderClosing,
	type OrderChange,
} from '../helpers/order-wording';

/** Intenciones que representan una interacción productiva (el cliente avanza hacia la
 *  compra): al detectarlas reiniciamos el contador de frustración de la sesión. */
const PRODUCTIVE_INTENTS = new Set([
	'select_product',
	'search_product',
	'edit_cart',
	'multi_product_add',
	'purchase_intent',
	'request_quote',
	'show_cart',
	'affirmation',
]);

/** Etiqueta legible de un ítem del carrito ("Cera de Palma KILO"). */
const cartItemLabel = (item: CartItem): string =>
	item.variantName
		? `${item.productName} ${item.variantName}`
		: item.productName;

/**
 * Palabras de instrucción/relleno que NO cuentan como mención de producto al
 * analizar el mensaje del cliente (guarda anti-arrastre del NLU).
 */
const CART_INSTRUCTION_STOPWORDS = new Set([
	'que',
	'quiero',
	'quita',
	'quitar',
	'quite',
	'quitame',
	'elimina',
	'eliminar',
	'borra',
	'borrar',
	'saca',
	'sacar',
	'retira',
	'retirar',
	'agrega',
	'agregar',
	'agregame',
	'anade',
	'anadir',
	'suma',
	'sumar',
	'pon',
	'ponme',
	'ponga',
	'dame',
	'deme',
	'cambia',
	'cambiar',
	'cambiame',
	'deja',
	'dejar',
	'mejor',
	'solo',
	'sola',
	'sean',
	'sea',
	'son',
	'mas',
	'menos',
	'otro',
	'otra',
	'otros',
	'otras',
	'una',
	'uno',
	'unos',
	'unas',
	'los',
	'las',
	'este',
	'esta',
	'ese',
	'esa',
	'eso',
	'del',
	'para',
	'por',
	'con',
	'sin',
	'favor',
	'porfavor',
	'gracias',
	'listo',
	'vale',
	'total',
	'cantidad',
	'unidad',
	'unidades',
	'pedido',
	'carrito',
	'orden',
	'ahora',
	'tambien',
	'entonces',
]);

/** Palabras significativas del mensaje del cliente (sin instrucciones, números ni relleno). */
const significantTextWords = (normalizedText: string): string[] =>
	normalizedText
		.split(/\s+/)
		.filter(
			w =>
				w.length > 2 && !/^\d+$/.test(w) && !CART_INSTRUCTION_STOPWORDS.has(w),
		);

/** true si alguna palabra del nombre del ítem aparece en el mensaje (exacta o parcial). */
const itemMentionedInText = (textWords: string[], label: string): boolean => {
	const labelWords = normalizeText(label)
		.split(/\s+/)
		.filter(w => w.length > 2 && !/^\d+$/.test(w));
	return labelWords.some(lw => textWords.some(tw => fuzzyWordMatch(tw, lw)));
};

/**
 * Infiere si el cliente está haciendo JABONES o VELAS, mirando el carrito y los
 * últimos mensajes del cliente. Sirve para priorizar productos del uso correcto en
 * categorías que existen para ambos (ej. colorantes "para jabon" vs "para velas").
 * Devuelve undefined si no hay señal clara o hay empate.
 */
const inferCraftContext = (
	session: UserSession,
): 'jabon' | 'vela' | undefined => {
	const text = [
		...(session.cart ?? []).map(i => `${i.productName} ${i.variantName ?? ''}`),
		...(session.conversationHistory ?? [])
			.filter(t => t.role === 'user')
			.slice(-6)
			.map(t => t.text),
	]
		.map(s => normalizeText(s))
		.join(' ');
	const has = (kw: string) => text.includes(kw);
	let jabon = 0;
	let vela = 0;
	if (has('jabon')) jabon += 2; // jabon, jabones, jaboncillo…
	if (has('glicerina')) jabon += 1; // base de glicerina = jabón
	if (has('vela')) vela += 2;
	if (has('pabilo') || has('mecha')) vela += 1;
	if (jabon > vela && jabon > 0) return 'jabon';
	if (vela > jabon && vela > 0) return 'vela';
	return undefined;
};

/** Vocabulario de palabras de productos conocidos (carrito + lista activa). */
const buildProductVocab = (
	cart: CartItem[],
	list?: ProductListEntry[],
): string[] => {
	const vocab: string[] = [];
	for (const item of cart) {
		vocab.push(...normalizeText(cartItemLabel(item)).split(/\s+/));
	}
	for (const entry of list ?? []) {
		vocab.push(...normalizeText(entry.name).split(/\s+/));
	}
	return vocab.filter(w => w.length > 2 && !/^\d+$/.test(w));
};

/** true si la palabra indica un producto: familia ("aceite", "cera"...) o vocabulario conocido. */
const isProductIndicator = (word: string, vocab: string[]): boolean =>
	PRODUCT_FAMILY_WORDS.has(word) ||
	PRODUCT_FAMILY_WORDS.has(stemTerm(word)) ||
	vocab.some(vw => fuzzyWordMatch(vw, word));

/** true si el mensaje nombra algún producto explícitamente (no es solo pronombre/cantidad). */
const textNamesAnyProduct = (textWords: string[], vocab: string[]): boolean =>
	textWords.some(w => isProductIndicator(w, vocab));

/**
 * true si el producto candidato ES el que pidió el cliente: todas las palabras
 * DISTINTIVAS del hint (las que no son de familia como "aceite"/"cera"/"base")
 * deben coincidir en el nombre real, considerando sinónimos de BD
 * ("castor" → "ricino"). Evita aceptar "Aceite Vegetal Aguacate" cuando se
 * pidió "aceite de coco" solo porque comparten la familia.
 */
const matchesRequestedProduct = (hint: string, candidate: string): boolean => {
	const candidateWords = normalizeText(candidate).split(/\s+/);
	const hintWords = normalizeText(hint)
		.split(/\s+/)
		.filter(w => w.length > 2);
	if (hintWords.length === 0) return false;
	const distinctive = hintWords.filter(
		w => !PRODUCT_FAMILY_WORDS.has(w) && !PRODUCT_FAMILY_WORDS.has(stemTerm(w)),
	);
	const significant = distinctive.length > 0 ? distinctive : hintWords;
	return significant.every(hw => {
		const terms = [hw, ...(SYNONYM_REPLACEMENTS[stemTerm(hw)] ?? [])];
		return terms.some(term =>
			candidateWords.some(cw => fuzzyWordMatch(cw, term)),
		);
	});
};

export type IntentContext = {
	session: UserSession;
	phoneNumber: string;
	botPhoneNumberId: string;
	text: string;
	normalizedText: string;
	countryInfo: CountryContext | null;
	isFirstInteraction: boolean;
	/** true si en el turno anterior se le preguntó de qué producto hablaba. */
	answersMissingProduct?: boolean;
	hasActiveList: boolean;
	aiSearchQuery?: string;
	/** Producto que pidió agregar y no se encontró: si lo que sale es otra cosa, hay que decirlo */
	askedToAdd?: string;
	aiSelectionIndexes?: number[];
	aiVariantHint?: string;
	aiQuantity?: number;
	aiQuantities?: number[];
	aiProductList?: Array<{
		productHint: string;
		quantity: number;
		variantHint?: string;
	}>;
	aiReasoning?: string; // Razonamiento del modelo sobre qué hacer
	aiChanges?: CartChange[];
	/** true cuando la IA no pudo extraer un slot necesario y conviene pedir una aclaración */
	aiNeedsClarification?: boolean;
	/** true cuando el cliente pide recomendación sobre cuál elegir entre los productos mostrados */
	aiRecommendFromList?: boolean;
	/** Tema canónico de FAQ identificado por el NLU (ej. 'store_location'). El handler lo
	 *  resuelve con un lookup determinístico por título en vez de fiarse del score semántico. */
	aiFaqTopic?: string;
	/** Medio de pago que nombró el cliente (purchase_intent del NLU). */
	aiPaymentMethod?: 'card' | 'nequi' | 'transfer';
	/** El cliente pregunta si existe una presentación de un tamaño ("¿no tienes de
	 *  10 kg?"); no está pidiendo esa cantidad */
	asksPresentation?: boolean;
	/** Lo que el cambio al pedido de este turno no pudo hacer como se pidió, en
	 *  datos para que el modelo lo redacte (stock insuficiente, no encontrado). Lo
	 *  llenan edit_cart y multi_product_add; lo usa quien arma un mensaje propio en
	 *  vez de la respuesta del modelo (el pago rehecho tras cambiar el pedido). */
	editIssues?: string[];
	/** Algo de lo que pidió quedó por elegir o no se encontró: no se cotiza ni se cobra todavía */
	hasUnresolved?: boolean;
	/** Lo que falta por definir de lo que pidió, para decirlo después del QR nuevo */
	pendingText?: string;
	/** Contestó que no quiere nada de lo que faltaba por definir */
	declinesPending?: boolean;
	/** Cómo se armó lo que pidió ("van en 5 de 20 ml"): va también si sigue a cotizar o pagar */
	orderNote?: string;
	/** El cliente acaba de responder a "solo me quedan N, ¿se las incluyo?". */
	answeredStockOffer?: boolean;
	/** Intención secundaria detectada en el mismo mensaje (multi-intent). El handler primario puede usarla para enriquecer la respuesta. */
	secondaryIntent?: import('../openai.service').NLUIntent;
	knownCustomerName?: string;
	/** true cuando el cliente es nuevo y aún no tenemos su nombre/ciudad: el cierre debe pedirlos. */
	awaitingNameAndCity?: boolean;
};

/** Un ítem que acaba de entrar al pedido, para confirmarlo */
type AddedEntry = {
	product: ProductListEntry;
	variant: ProductListEntry['variants'][0];
	quantity: number;
};

/**
 * Cuando en el mismo mensaje se agregó un producto y se pregunta por otro, la
 * lista de opciones debe decir de qué producto es ("De cera de palma tenemos
 * estas opciones:"); si no, se lee como más opciones de lo agregado. El modelo
 * no lo respeta siempre ("Contamos con:"), así que la línea que abre la lista
 * se fija aquí. La lista se ubica por los precios de las opciones, no por la
 * primera línea numerada (el modelo puede numerar otra cosa antes). Si no la
 * encuentra, no cambia nada.
 */
const withChoiceHeader = (
	reply: string,
	options: ProductListEntry[],
	currency: string,
	fallbackName: string,
): string => {
	const lines = reply.split('\n');
	const isNumbered = (l: string) => /^\s*\d+[.)]\s/.test(l);
	const prices = options
		.map(o => o.variants[0]?.price)
		.filter((p): p is string => !!p)
		.map(p => formatPrice(p, currency));
	let first = lines.findIndex(
		l => isNumbered(l) && prices.some(p => l.includes(p)),
	);
	if (first < 0) return reply;
	while (first > 0 && isNumbered(lines[first - 1])) first--;

	const header = `De ${choiceSubject(options, fallbackName)} tenemos estas opciones:`;
	let prev = first - 1;
	while (prev >= 0 && !lines[prev].trim()) prev--;
	if (prev >= 0 && lines[prev].trim().endsWith(':')) {
		lines[prev] = header;
	} else {
		lines.splice(first, 0, header);
	}
	return lines.join('\n');
};

/**
 * Cómo nombrar el producto de una pregunta de opciones: las palabras con que
 * empiezan todos los nombres ("Cera de Palma para Moldes" y "Cera de Palma / de
 * Vaso" → "cera de palma"). Sin nada en común, lo que escribió el cliente.
 */
const choiceSubject = (
	options: ProductListEntry[],
	fallback: string,
): string => {
	const words = options.map(o => o.name.split(/\s+/));
	const common: string[] = [];
	for (let i = 0; i < Math.min(...words.map(w => w.length)); i++) {
		const w = words[0][i];
		if (!words.every(ws => ws[i]?.toLowerCase() === w.toLowerCase())) break;
		common.push(w);
	}
	while (
		common.length &&
		/^(de|del|para|con|y|la|el|\/|-|–)$/i.test(common[common.length - 1])
	) {
		common.pop();
	}
	const name = common.length ? common.join(' ') : fallback.trim();
	// Las siglas (APF, BPF) se dejan en mayúscula
	return name
		.split(/\s+/)
		.map(w => (/^[A-Z0-9]{2,}$/.test(w) ? w : w.toLowerCase()))
		.join(' ');
};

/**
 * Quita del mensaje las líneas que vuelven a ofrecer lo disponible ("solo me
 * quedan 16, ¿se las incluyo?") cuando el cliente ya respondió a esa oferta: el
 * modelo a veces la repite al verla en el historial. Nunca toca el resumen.
 */
const withoutStockOffer = (reply: string): string => {
	if (!reply) return reply;
	const kept = reply.split('\n').filter(line => {
		const t = line.trim();
		if (!t || /^(-|\d+[.)])\s/.test(t) || /^total\b/i.test(t)) return true;
		return !/\b(stock|disponibles?|solo (me )?(quedan|queda|tengo|tenia|hay))\b/.test(
			normalizeText(t),
		);
	});
	return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
};

/** El primer número del mensaje ("sí, solo 5" → 5). */
const leadingNumber = (normalizedText: string): number | undefined => {
	const m = /\b(\d{1,4})\b/.exec(normalizedText);
	return m ? parseInt(m[1], 10) : undefined;
};

type StockShortage = NonNullable<CartChangeResult['stockShortage']>;

/** El nombre como lo diría una persona: "Cera de Palma / de Vaso" → "cera de palma de vaso". */
const spokenName = (name: string): string =>
	name
		.replace(/\s+[-–]\s.*$/, '')
		.replace(/\s*\/\s*/g, ' ')
		.toLowerCase()
		.trim();

/** true si alguna nota habla de existencias o de algo que quedó sin resolver. */
const notesHaveIssue = (notes: string[]): boolean =>
	notes.some(n =>
		/STOCK|NO SE SUMÓ|NO DISPONIBLE|NO ENCONTRADO|NO APLICADO|NO ESTÁ|FALTA|solo había/.test(n),
	);

/** Una oferta por poco stock en palabras: "6 kilos", y si ya lleva de eso, "7 más". */
const shortageFacts = (
	ss: StockShortage,
): {
	label: string;
	units: number;
	amount: string;
	more: '' | ' más';
	verb: string;
	pronoun: string;
} => {
	const sums = ss.mode === 'increase' && !!ss.inCart;
	const units = sums ? ss.available - ss.inCart! : ss.available;
	const words = stockOfferWords(ss.product.name, ss.variant.name, units);
	return {
		label: [ss.product.name, ss.variant.name].filter(Boolean).join(' '),
		units,
		amount: words.amount,
		more: sums ? ' más' : '',
		verb: words.verb,
		pronoun: words.pronoun,
	};
};

/** La nota para el modelo cuando no alcanza el stock y se le pregunta si lleva lo que hay. */
const shortageNote = (ss: StockShortage): string => {
	const { label, amount, more, verb, pronoun } = shortageFacts(ss);
	const fixed = ss.inCart && !more;
	return (
		`NO AGREGADO POR STOCK: ${label} — solo ${verb} ${amount}${more}${fixed ? ` en total (en el pedido siguen las ${ss.inCart} que ya tenía)` : ''}. SÍ hay: PROHIBIDO decir que no está disponible. ` +
		`La pregunta de cierre ES si quiere llevar eso (ej. "De ${spokenName(ss.product.name)} solo me ${verb} ${amount}${more}, ¿${fixed ? `se ${pronoun} dejo` : `se ${pronoun} incluyo`}?"). ` +
		`NO repitas la cantidad que pidió (ya la sabe) y NO le pidas más detalles`
	);
};

/** "de la cera de palma de vaso", "del aceite de vaselina". */
const ofProduct = (name: string): string => {
	const spoken = spokenName(name);
	return /^(\S*a|base)(\s|$)/.test(spoken) ? `de la ${spoken}` : `del ${spoken}`;
};
const capitalized = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * true si el cliente dijo un peso o volumen ("2 kilos de cera") y el NLU lo dejó por
 * fuera, sin ponerlo tampoco en la cantidad: se agregaba 1.
 */
const lostAmount = (
	amount: string | undefined,
	quantity: number | undefined,
	hint: string | undefined,
): amount is string =>
	!!amount &&
	!/^1\s?\D/.test(amount) &&
	(quantity ?? 1) === 1 &&
	!(hint && (detectRequestedMeasure(hint) || presentationFormKeyword(hint)));

const MISSING_PRODUCT_QUESTION = {
	precio: 'Claro, ¿de qué producto le doy el precio?',
	interes: 'Claro, ¿qué producto le interesa?',
};
/** Intenciones con que el NLU clasifica un mensaje al que le falta el producto. */
const MAY_LACK_PRODUCT = new Set([
	'general_question',
	'search_product',
	'select_product',
	'product_followup',
	'multi_product_add',
	'edit_cart',
	'purchase_intent',
	'affirmation',
	// El primer mensaje que el NLU no entiende ("me interesa") llega como saludo
	'greeting',
	'unknown',
]);

/** "2 kilos de cera de palma de vaso", "5 de fragancia avena 20 ml". */
const spokenAmountOf = (label: string, units: number): string => {
	const { amount } = stockOfferWords(label, undefined, units);
	return `${amount} de ${spokenName(withoutUnitSize(label))}`;
};
const withoutUnitSize = (label: string): string =>
	label.replace(/\s+1 ?(?:kg|kilo|lt|l|litro)$/i, '');

/** La pregunta por lo que queda, cuando el mismo mensaje trae otros cambios. */
const stockQuestionText = (ss: StockShortage): string => {
	const { amount, more, verb, pronoun } = shortageFacts(ss);
	const total = ss.inCart && !more;
	return `${capitalized(ofProduct(ss.product.name))} solo me ${verb} ${amount}${more}${total ? ' en total' : ''}, ¿se ${pronoun} ${total ? 'dejo' : 'incluyo'}?`;
};

/** true si el texto del modelo da por hecho un cambio al pedido. */
const claimsChange = (reply: string): boolean =>
	/\b(hecho|(le|se|lo|la|los|las) (quite|sume|agregue|inclui|deje|cambie|anadi|actualice)|(he|ha) (quitado|sumado|agregado|incluido|cambiado|actualizado)|queda asi)\b/.test(
		normalizeText(reply).replace(/\bno (le|se|lo|la|los|las) \w+/g, ''),
	);

/** El último mensaje de Gema, para no repetir la misma frase. */
const lastReplyOf = (session: UserSession): string =>
	session.lastBotMessage ??
	[...(session.conversationHistory ?? [])].reverse().find(t => t.role === 'bot')?.text ??
	'';

/** Ya lleva todo lo que había de ese producto. */
const noMoreOf = (session: UserSession, label: string, inCart: number): string =>
	noMoreStockText(
		(session.cart ?? []).find(i => cartItemLabel(i) === label) ??
			({ productId: '', productName: label, quantity: inCart } as CartItem),
		lastReplyOf(session),
	);

/** Deja la oferta de lo disponible como pregunta abierta: el "sí" del siguiente turno la toma. */
const offerPartialStock = (session: UserSession, ss: StockShortage): void => {
	session.selectedProduct = ss.product.name;
	session.selectedVariantName = ss.variant.name;
	session.lastProductList = [{ ...ss.product, variants: [ss.variant] }];
	session.pendingStockConfirmQty = ss.available;
	session.stockOfferSeq = (session.stockOfferSeq ?? 0) + 1;
	session.pendingStockInCart = ss.inCart
		? {
				variantId: ss.variant.variantId,
				quantity: ss.inCart,
				mode: ss.mode ?? 'set',
			}
		: undefined;
};

const choiceNames = (choice: ProductChoice): string =>
	choice.options
		.map(o => `${o.name} ${o.variants[0].name}`.trim())
		.join('; ');

/**
 * true si el NLU sacó dos cambios de una sola mención ("cortador metálico" y
 * "cortador ondulado" de un único "cortador"): el que no se encontró sobra. Con dos
 * menciones son dos productos, y callar el que falló hacía inventar el motivo.
 */
const isDuplicateMention = (
	normalizedText: string,
	failed: string,
	others: string[],
): boolean => {
	const words = normalizeText(failed)
		.split(/\s+/)
		.filter(w => w.length > 3);
	const shared = words.find(w =>
		others.some(o =>
			normalizeText(o)
				.split(/\s+/)
				.some(ow => fuzzyWordMatch(ow, w)),
		),
	);
	if (!shared) return false;
	const said = normalizedText
		.split(/\s+/)
		.filter(w => fuzzyWordMatch(w, shared)).length;
	return said <= 1;
};

/** El mensaje para buscar cada producto: un salto de línea los separa igual que una coma. */
const listText = (text: string): string =>
	text.split(/\n+/).map(normalizeText).filter(Boolean).join(', ');

/** Pidió agregar algo que no está en el catálogo o está agotado. */
const isFailedAdd = (r: CartChangeResult): boolean =>
	r.change.action === 'new' &&
	!!r.change.product &&
	(r.status === 'needs_search' ||
		r.status === 'not_found' ||
		(r.status === 'no_op' && r.availableStock !== undefined));

/** Un cambio al pedido que no quedó como lo pidió, en datos para que lo redacte el modelo. */
const changeIssue = (result: CartChangeResult): string[] => {
	const ref = result.itemLabel ?? result.change.product ?? 'ese producto';
	if (result.status === 'applied' && result.capped) {
		return [`${ref}: pidió ${result.requestedQuantity ?? 'más'}, solo hay ${result.availableStock}; se le dejaron ${result.availableStock}`];
	}
	if (result.stockShortage) {
		const { label, amount, more } = shortageFacts(result.stockShortage);
		return [`${label}: no se ${more ? 'sumó' : 'agregó'} porque solo quedan ${amount}${more}. Dile que si los quiere te avise`];
	}
	if (result.noMoreStock) {
		return [`${ref}: ya lleva todas las que había, no quedan más; no se sumó nada`];
	}
	if (result.productChoice) {
		return [`"${result.productChoice.hint}": falta que el cliente elija cuál quiere (${choiceNames(result.productChoice)}); todavía no se agregó`];
	}
	if (result.presentationChoice || result.bulkUnavailable) {
		const pc = (result.presentationChoice ?? result.bulkUnavailable)!;
		const how = result.bulkUnavailable
			? `no hay ${result.bulkUnavailable.bulkName}; de a 1 kg quedan ${result.bulkUnavailable.kiloVariant.totalQty}`
			: 'falta que el cliente diga si lo quiere en kilos sueltos o en la presentación grande';
		return [`${pc.product.name}: ${how}; todavía no se agregó`];
	}
	if (result.status === 'no_op' && result.availableStock !== undefined) {
		return [`${ref}: agotado, no se pudo agregar`];
	}
	if (result.status === 'not_found') {
		return [`"${result.change.product ?? 'ese producto'}": no está en el pedido, no se cambió nada de eso`];
	}
	if (result.status === 'needs_search') {
		return [`"${result.change.product ?? 'ese producto'}": no se encontró en el catálogo`];
	}
	return [];
};

/** Qué cambió entre dos versiones del pedido, en datos ("Fragancia Avena 20 ml: 1 → 2"). */
const describeCartDiff = (before: CartItem[], after: CartItem[]): string[] => {
	const key = (i: CartItem) => i.productVariantId ?? i.productId;
	const label = (i: CartItem) => (i.variantName ? `${i.productName} ${i.variantName}` : i.productName);
	const out: string[] = [];
	for (const a of after) {
		const b = before.find(x => key(x) === key(a));
		if (!b) out.push(`agregado: ${a.quantity}x ${label(a)}`);
		else if (b.quantity !== a.quantity) out.push(`${label(a)}: ${b.quantity} → ${a.quantity}`);
	}
	for (const b of before) {
		if (!after.some(a => key(a) === key(b))) out.push(`quitado: ${label(b)}`);
	}
	return out;
};

/** Pasos en que Gema espera un dato o una confirmación para cotizar o cobrar. */
const COLLECTING_STEPS = new Set([
	'awaiting_out_of_stock_resolution',
	'awaiting_customer_data',
	'awaiting_address',
	'awaiting_city_selection',
	'awaiting_confirmation',
]);

/** Lo que pide después de cotizar y que habla de ese mismo pedido. */
const USES_QUOTED_ORDER = new Set([
	'edit_cart',
	'multi_product_add',
	'search_product',
	'select_product',
	'affirmation',
	'show_cart',
	'product_followup',
	'request_quote',
]);

/** La intención, si es cotizar o pagar. */
const checkoutGoal = (intent?: string): 'request_quote' | 'purchase_intent' | undefined =>
	intent === 'request_quote' || intent === 'purchase_intent' ? intent : undefined;

/** Contesta la última pregunta eligiendo algo más. */
const ORDER_ANSWERS = new Set(['select_product', 'multi_product_add', 'edit_cart']);

/** Su respuesta puede terminar ofreciendo un producto. */
const ASKS_ABOUT_PRODUCT = new Set([
	'search_product',
	'show_more',
	'product_followup',
	'select_product',
	'multi_product_add',
	'edit_cart',
	'objection',
]);

/** Con esto va a cotizar o a pagar: antes se aclara lo que falta de su lista. */
const BEFORE_CHECKOUT = new Set([
	'request_quote',
	'purchase_intent',
	'order_complete',
	'data_given',
]);

/** "Los 100 ml de gel de aloe vera van en 5 de 20 ml." */
const conversionNote = (c: { name: string; asked: string; units: number; size: string }): string =>
	`Los ${c.asked} de ${spokenName(c.name)} van en ${c.units} de ${c.size}.`;

export class IntentHandlerService {
	constructor(
		private openai: OpenAIService,
		private productSearchService: ProductSearchService,
		private quoteService: QuoteService,
		private paymentLinkService: PaymentLinkService,
		private customerService: CustomerService,
		private logService: WhatsAppLogService,
		private ragDocService: RagDocService,
		private flowsService: FlowsService,
	) {}

	handle = async (intent: string, ctx: IntentContext): Promise<string> => {
		const { session } = ctx;
		const { openOrder, pendingChoiceQty, stockOfferSeq } = session;
		session.awaitsOrderAnswer = false;
		const reply = await this.handleTurn(intent, ctx);
		// Las interceptan los flujos de datos y pago: hay que saber qué se le preguntó
		session.awaitsOrderAnswer =
			session.awaitsOrderAnswer ||
			!!ctx.hasUnresolved ||
			!!session.pendingPresentationChoice ||
			(!!session.openOrder && session.openOrder !== openOrder) ||
			(!!session.pendingChoiceQty && session.pendingChoiceQty !== pendingChoiceQty) ||
			(session.pendingStockConfirmQty !== undefined && session.stockOfferSeq !== stockOfferSeq);
		return reply;
	};

	private handleTurn = async (intent: string, ctx: IntentContext): Promise<string> => {
		const { session } = ctx;
		if (intent === 'which_pending') {
			ctx.hasUnresolved = true;
			return '¿Cuáles le incluyo? Me puede decir los números.';
		}
		// "Sí" a "¿se lo incluyo?" con una sola opción por producto: son las que se ofrecieron
		const offeredIds = session.pendingChoiceQty?.isOneEach
			? session.pendingChoiceQty.variantIds
			: [];
		const isStillShown =
			offeredIds.length > 0 &&
			offeredIds.join() ===
				(session.lastProductList ?? []).map(p => p.variants[0]?.variantId).join();
		if (intent === 'affirmation' && isStillShown) {
			intent = 'select_product';
			ctx.aiSelectionIndexes = offeredIds.map((_, i) => i + 1);
		}
		// "Agrégueme 2" con varios productos a la vista: el NLU elegía uno al azar
		const bareCount = this.countWithoutProduct(intent, ctx);
		if (bareCount) {
			session.pendingChoiceQty = {
				quantity: bareCount,
				variantIds: session.lastProductList!.flatMap(p => p.variants.map(v => v.variantId)),
			};
			ctx.hasUnresolved = true;
			return `Claro, ¿de cuál le incluyo ${bareCount}?`;
		}
		if (ctx.declinesPending || (intent === 'order_complete' && !session.cart?.length)) {
			session.openOrder = undefined;
			session.pendingChoiceQty = null;
		}
		const kind: CheckoutKind = session.pendingQuoteFlow ? 'quote' : 'purchase';
		const flow = session.pendingQuoteFlow ?? session.pendingPurchaseFlow;
		const step = flow?.step;
		const cartBefore = this.cartSignature(session.cart);
		const choiceBefore = session.pendingChoiceQty;
		const offerBefore = session.stockOfferSeq;
		const open = session.openOrder;
		if (open && BEFORE_CHECKOUT.has(intent)) {
			const asked = askPendingItems(
				session,
				open.items,
				session.lastCountryInfo?.currency ?? ctx.countryInfo?.currency ?? 'COP',
				false,
				'',
				// Sin nada en el pedido no hay con qué seguir: se le vuelve a preguntar
				!!session.cart?.length,
			);
			ctx.hasUnresolved = true;
			if (ctx.aiPaymentMethod) {
				session.givenData = { ...session.givenData, paymentMethod: ctx.aiPaymentMethod };
			}
			session.checkoutAfterAnswer =
				intent === 'request_quote' ? 'request_quote' : 'purchase_intent';
			await saveSession(ctx.botPhoneNumberId, ctx.phoneNumber, session);
			return intent === 'data_given' ? `Gracias, ya tengo sus datos.\n\n${asked}` : asked;
		}
		// Mandó otro dato sin contestar por la lista: todavía no se cobra, le faltan productos
		if (session.checkoutAfterAnswer && intent === 'data_given') {
			ctx.hasUnresolved = true;
			return 'Gracias. Solo me falta saber si le incluyo algo de la lista o seguimos sin eso.';
		}
		const resume = session.checkoutAfterAnswer;
		session.checkoutAfterAnswer = undefined;
		if (resume && session.cart?.length) {
			// "Sin eso" llega como quitar algo que no está en el pedido
			const cartLabels = session.cart.map(cartItemLabel);
			const wantsNoneOfIt =
				intent === 'order_complete' ||
				(intent === 'edit_cart' &&
					!!ctx.aiChanges?.length &&
					ctx.aiChanges.every(
						c =>
							c.action === 'remove' &&
							!cartLabels.some(l => allHintWordsMatch(c.product ?? '', l)),
					));
			if (wantsNoneOfIt) {
				intent = resume;
				ctx.aiChanges = undefined;
				ctx.aiProductList = undefined;
			}
		}
		let reply: string;
		try {
			reply = await this.withQuotedOrder(intent, ctx, () =>
				this.handleIntent(intent, ctx),
			);
		} finally {
			// Solo vale para el mensaje que sigue a la pregunta
			session.presentationAsked = undefined;
		}

		if (open && session.openOrder === open) {
			reply = this.remindOpenOrder(
				ctx,
				open,
				intent,
				reply,
				this.cartSignature(session.cart) !== cartBefore,
			);
		}

		// Preguntó otra cosa o todavía falta algo: al aclararlo se sigue con lo que iba a hacer
		if (
			resume &&
			!session.checkoutAfterAnswer &&
			(ctx.hasUnresolved ||
				session.openOrder ||
				['general_question', 'smalltalk', 'search_product', 'affirmation'].includes(intent))
		) {
			session.checkoutAfterAnswer = resume;
		}

		// Eligió algo más de lo que faltaba: sigue con la cotización o el pago que pidió
		if (
			resume &&
			ORDER_ANSWERS.has(intent) &&
			session.cart?.length &&
			this.cartSignature(session.cart) !== cartBefore &&
			!ctx.hasUnresolved &&
			!session.openOrder &&
			!session.pendingQuoteFlow &&
			!session.pendingPurchaseFlow
		) {
			const next = await this.startCheckout(
				ctx,
				resume === 'request_quote' ? 'quote' : 'purchase',
				session.cart,
			);
			return `${reply.split('\n\n')[0]}\n\n${next}`;
		}

		// Lo que cambió mientras daba sus datos también se cobra, y lo que falta por
		// preguntarle no se olvida porque haya hablado de otra cosa.
		const isOpen =
			!!flow &&
			(session.pendingQuoteFlow === flow || session.pendingPurchaseFlow === flow) &&
			flow.step === step;
		// "Tengo la de mango a $9.500, ¿le interesa?": el "sí" es a eso, no al pago
		if (
			isOpen &&
			this.cartSignature(session.cart) === cartBefore &&
			ASKS_ABOUT_PRODUCT.has(intent) &&
			reply.includes('?')
		) {
			ctx.hasUnresolved = true;
		}
		if (!isOpen || !COLLECTING_STEPS.has(flow.step)) return reply;
		const cart = session.cart ?? [];
		const changed = this.cartSignature(cart) !== cartBefore;
		const purchase = session.pendingPurchaseFlow;
		if (changed && cart.length === 0) {
			session.pendingQuoteFlow = null;
			session.pendingPurchaseFlow = null;
			return reply;
		}
		if (changed && purchase) {
			purchase.items = cart.map(i => ({ ...i }));
			purchase.total = undefined;
		}
		// Lo agotado se vuelve a revisar con el pedido nuevo cuando quiera pagar
		if (flow.step === 'awaiting_out_of_stock_resolution') {
			if (changed) session.pendingPurchaseFlow = null;
			return reply;
		}
		const asksSomethingElse =
			ctx.hasUnresolved ||
			(!!session.pendingChoiceQty && session.pendingChoiceQty !== choiceBefore) ||
			!!session.pendingPresentationChoice ||
			session.stockOfferSeq !== offerBefore ||
			intent === 'human_handoff';
		if (!reply || asksSomethingElse) return reply;
		const collecting = flow as CollectionFlow;
		const currency =
			session.lastCountryInfo?.currency ?? ctx.countryInfo?.currency ?? 'COP';
		if (changed) {
			// El resumen que sigue ya trae el pedido y el total
			const said = stripClosingQuestion(
				reply
					.split('\n\n')
					.filter(p => !/^- \d+x /m.test(p) && !/^Total/.test(p))
					.join('\n\n'),
			);
			return collecting.step === 'awaiting_confirmation'
				? `${said}\n\n${this.flowsService.confirmationText(collecting, kind, cart, currency, 'updated')}`
				: `${stripClosingQuestion(reply)}\n\n${this.flowsService.pendingQuestion(collecting, kind)}`;
		}
		const answersOnly = intent === 'general_question' || intent === 'smalltalk';
		if (!answersOnly && reply.includes('?')) return reply;
		return `${stripClosingQuestion(reply)}\n\n${this.flowsService.pendingQuestion(collecting, kind)}`;
	};

	/** La cantidad, si solo dijo cuántas quiere y hay varios productos entre los que escoger. */
	private countWithoutProduct = (intent: string, ctx: IntentContext): number | undefined => {
		const { session, normalizedText } = ctx;
		if (intent !== 'multi_product_add' && intent !== 'edit_cart') return undefined;
		if ((session.lastProductList?.length ?? 0) < 2 || session.selectedProduct) return undefined;
		const words = normalizedText.trim().split(/[^a-z0-9ñ]+/).filter(Boolean);
		const count = words.filter(w => /^\d{1,3}$/.test(w));
		if (count.length !== 1) return undefined;
		// "Agrégueme 2", "2 por favor", "deme 2 más": no dice de qué
		const rest = words.filter(w => w !== count[0] && !['por', 'favor', 'porfa', 'mas'].includes(w));
		return rest.length <= 1 && !/^(?:la|el|opcion|numero|cada)$/.test(rest[0] ?? '')
			? Number(count[0])
			: undefined;
	};

	/**
	 * Al cotizar el carrito queda vacío. Si después pide algo más, se suma a lo cotizado:
	 * antes se cobraba la cotización vieja y lo nuevo no se despachaba.
	 */
	private withQuotedOrder = async (
		intent: string,
		{ session }: IntentContext,
		run: () => Promise<string>,
	): Promise<string> => {
		const quoted = session.lastQuoteId ? session.quotedCart : undefined;
		if (
			!quoted?.length ||
			session.cart?.length ||
			session.pendingPurchaseFlow?.step === 'awaiting_receipt' ||
			!USES_QUOTED_ORDER.has(intent)
		) {
			return run();
		}
		session.cart = quoted.map(i => ({ ...i }));
		let reply: string;
		try {
			reply = await run();
		} catch (err) {
			session.cart = [];
			throw err;
		}
		if (this.cartSignature(session.cart) === this.cartSignature(quoted)) {
			if (!session.pendingQuoteFlow) session.cart = [];
			return reply;
		}
		session.lastQuoteId = undefined;
		session.lastQuoteSerial = undefined;
		session.quotedCart = undefined;
		if (session.pendingPurchaseFlow?.step === 'awaiting_quote_confirmation') {
			session.pendingPurchaseFlow = null;
		}
		return reply;
	};

	/**
	 * Preguntó por otra cosa sin contestar la lista ("¿y glicerina transparente?"): se le
	 * recuerda lo que falta. Si contestó eligiendo, lo que no eligió es que no lo quiere.
	 */
	private remindOpenOrder = (
		ctx: IntentContext,
		open: NonNullable<UserSession['openOrder']>,
		intent: string,
		reply: string,
		hasChanged: boolean,
	): string => {
		const { session } = ctx;
		if (intent === 'cancel_order' || intent === 'farewell') {
			session.openOrder = undefined;
			return reply;
		}
		if (!hasChanged) {
			if (intent !== 'search_product' || !reply) return reply;
			// Lo que acaba de preguntar también queda por definir
			const shown = session.lastProductList ?? [];
			const choice = this.productSearchService.buildProductChoice(
				ctx.aiSearchQuery ?? ctx.text,
				ctx.aiQuantity ?? 1,
				shown,
			);
			const known = new Set(
				open.items.flatMap(i =>
					i.kind === 'choice' ? i.options.map(o => o.variants[0].variantId) : [],
				),
			);
			const isNew = choice.options.some(o => !known.has(o.variants[0].variantId));
			session.openOrder = {
				items: isNew
					? [...open.items, ...pendingFromResult({ productChoice: choice })]
					: open.items,
				isSidetracked: true,
			};
			if (open.isSidetracked) return reply;
			return `${reply}\n\nDe su lista también falta saber si le incluyo ${openOrderNames(open.items)}.`;
		}
		const inCart = new Set((session.cart ?? []).map(i => i.productVariantId));
		const left = open.isSidetracked
			? open.items.filter(
					i =>
						i.kind === 'choice' &&
						!i.options.some(o => inCart.has(o.variants[0].variantId)),
				)
			: [];
		session.openOrder = left.length > 0 ? { items: left, isSidetracked: false } : undefined;
		return left.length > 0
			? `${stripClosingQuestion(reply)}\n\nDe su lista, ¿le incluyo también ${openOrderNames(left)}?`
			: reply;
	};

	/** Abre la cotización o el pago con lo que hay en el pedido. */
	private startCheckout = (
		ctx: IntentContext,
		kind: CheckoutKind,
		items: CartItem[],
	): Promise<string> => {
		const { session, countryInfo } = ctx;
		if (ctx.aiPaymentMethod) {
			session.givenData = { ...session.givenData, paymentMethod: ctx.aiPaymentMethod };
		}
		// Lo que quedó de una lista anterior ya no se pregunta: el próximo "sí" es a los datos
		session.pendingChoiceQty = null;
		return this.flowsService.startCheckout(
			session,
			ctx.phoneNumber,
			kind,
			session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO',
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'COP',
			items,
		);
	};

	/**
	 * Cuenta todo lo que pasó con un pedido de varios productos: lo que entró, lo que
	 * falta por elegir, lo agotado y lo que no está en el catálogo.
	 */
	private reportOrder = async (
		ctx: IntentContext,
		input: {
			before: CartItem[];
			pending: PendingItem[];
			/** Frases sueltas sobre lo que quedó igual o cómo se armó */
			notes?: string[];
			fixed?: ReadonlySet<string>;
			currency: string;
			/** Pidió cotizar o pagar en el mismo mensaje: se sigue con eso cuando conteste */
			goal?: 'request_quote' | 'purchase_intent';
		},
	): Promise<string> => {
		const { session } = ctx;
		const { before, pending, notes = [], currency } = input;
		const cart = session.cart ?? [];
		const recent = lastReplyOf(session);
		const changes = orderChanges(before, cart, input.fixed);
		ctx.hasUnresolved = pending.length > 0 || notes.length > 0;
		// Una sola pregunta por mensaje: el nombre y la ciudad quedan para después
		if (ctx.awaitingNameAndCity) session.askedNameAndCity = false;
		session.pendingStockConfirmQty = undefined;
		session.pendingStockInCart = undefined;
		const asked = askPendingItems(
			session,
			pending,
			currency,
			changes.length > 0,
			session.pendingPurchaseFlow?.step === 'awaiting_receipt'
				? ''
				: cart.length === 0
				? '¿Le ayudo con otra cosa?'
				: input.goal && pending.length > 0
					? '¿Seguimos sin eso?'
					: orderClosing(recent),
		);
		if (input.goal && (cart.length > 0 || session.openOrder)) {
			session.checkoutAfterAnswer = input.goal;
		}
		await saveSession(ctx.botPhoneNumberId, ctx.phoneNumber, session);
		const below = [notes.join(' '), asked].filter(Boolean);
		ctx.pendingText = below.join('\n\n');
		return changes.length > 0
			? confirmChangesText({ changes, cart, currency, recent, below })
			: below.join('\n\n');
	};

	private handleIntent = async (
		intent: string,
		ctx: IntentContext,
	): Promise<string> => {
		// Pago abierto esperando comprobante: el flujo de compra le cede los mensajes
		// de texto al NLU (ver FlowsService, paso awaiting_receipt).
		if (ctx.session.pendingPurchaseFlow?.step === 'awaiting_receipt') {
			const reply = await this.handleWhileAwaitingReceipt(ctx, intent);
			if (reply !== null) return reply;
			// Elegir una opción o pedir otro producto también cambia el pedido: el pago
			// se rehace igual, o el cliente pagaría el total anterior.
			const { session } = ctx;
			const wasEmpty = !session.cart?.length;
			this.loadOrderBeingPaid(session);
			const cartBefore = (session.cart ?? []).map(i => ({ ...i }));
			const routed = await this.route(intent, ctx);
			const changed =
				this.cartSignature(session.cart) !== this.cartSignature(cartBefore);
			if (changed && session.pendingPurchaseFlow?.step === 'awaiting_receipt') {
				return this.resendPayment(ctx, cartBefore);
			}
			if (!changed && wasEmpty) session.cart = [];
			return routed;
		}
		return this.route(intent, ctx);
	};

	/** En una compra desde cotización el pedido vive en el pago, no en el carrito. */
	private loadOrderBeingPaid = (session: UserSession): void => {
		const items = session.pendingPurchaseFlow?.items;
		if (!session.cart?.length && items?.length) {
			session.cart = items.map(i => ({ ...i }));
		}
	};

	/**
	 * La pregunta por el producto cuando el cliente habla de uno sin decir cuál y en la
	 * conversación no hay ninguno al que se refiera. Sin esto la búsqueda respondía con
	 * la pregunta frecuente más parecida.
	 */
	private askMissingProduct = async (
		intent: string,
		{ session, text, normalizedText, countryInfo, answersMissingProduct, aiSearchQuery }: IntentContext,
	): Promise<string | null> => {
		const hasProductInContext =
			!!session.lastProductList?.length ||
			!!session.selectedProduct ||
			!!session.cart?.length ||
			!!session.lastRagDocTitle ||
			!!session.lastQuoteId ||
			!!session.pendingPurchaseFlow ||
			!!session.pendingQuoteFlow;
		// Nunca dos veces seguidas: si la respuesta no lo aclaró, sigue el camino de siempre
		if (
			hasProductInContext ||
			answersMissingProduct ||
			!MAY_LACK_PRODUCT.has(intent)
		) {
			return null;
		}

		// "Fragancia de tiburón" sí dice cuál, aunque no exista
		const asked = normalizeText(aiSearchQuery ?? '').split(/\s+/);
		const isKind = (w: string) =>
			PRODUCT_FAMILY_WORDS.has(w) || PRODUCT_FAMILY_WORDS.has(stemTerm(w));
		if (asked.some(isKind) && asked.some(w => w.length > 3 && !isKind(w) && !/\d/.test(w))) {
			return null;
		}

		const { topic, isNamed } = await this.openai.readProductTopic(
			text,
			session.conversationHistory,
		);
		if (topic === 'ajeno' || isNamed) return null;
		// "Vainilla" a secas: el modelo no siempre sabe que es un producto, el catálogo sí
		const { productFound } = await this.productSearchService.buildProductReply(
			normalizedText,
			countryInfo ?? session.lastCountryInfo ?? null,
			text,
		);
		if (productFound) return null;
		session.missingProductRequest = text;
		// Una sola pregunta por mensaje: el nombre y la ciudad quedan para después
		session.askedNameAndCity = false;
		return MISSING_PRODUCT_QUESTION[topic];
	};

	private route = async (
		intent: string,
		ctx: IntentContext,
	): Promise<string> => {
		const missingProduct = await this.askMissingProduct(intent, ctx);
		if (missingProduct) return missingProduct;

		// "No los quiero" a "solo me quedan 7 más, ¿se las incluyo?": el NLU a veces lo da
		// como quitar ese producto, y se perdía el que ya llevaba. Si no lo nombra, el no
		// es a la oferta.
		if (
			intent === 'edit_cart' &&
			ctx.session.pendingStockConfirmQty !== undefined &&
			ctx.session.selectedProduct &&
			ctx.aiChanges?.length === 1 &&
			ctx.aiChanges[0].action === 'remove' &&
			matchesRequestedProduct(
				ctx.aiChanges[0].product ?? '',
				ctx.session.selectedProduct,
			) &&
			productMentions(ctx.normalizedText, ctx.session.selectedProduct).length === 0
		) {
			return this.cancelOrder(ctx, undefined, 'order_complete');
		}

		// "Sí, esas" a "solo tengo 4, ¿se las incluyo?": como lista de productos el NLU a veces
		// pone 1. Sin una cantidad en el mensaje vale lo ofrecido, que lo resuelve edit_cart.
		const listed = ctx.aiProductList;
		if (
			intent === 'multi_product_add' &&
			ctx.session.pendingStockConfirmQty !== undefined &&
			ctx.session.selectedProduct &&
			listed?.length === 1 &&
			matchesRequestedProduct(listed[0].productHint, ctx.session.selectedProduct) &&
			!statesQuantityBesidesSelection(ctx.normalizedText, [])
		) {
			return this.route('edit_cart', {
				...ctx,
				aiProductList: undefined,
				aiChanges: [
					{ action: 'new', product: listed[0].productHint, quantity: listed[0].quantity },
				],
			});
		}

		// "La de soya, no la de palma" a "¿cuál prefiere?": descartó una y eso elige la otra.
		// El NLU lo volvía cambios sobre otros productos del pedido.
		const asked = ctx.session.pendingChoiceQty ? (ctx.session.lastProductList ?? []) : [];
		if (
			asked.length > 1 &&
			['edit_cart', 'multi_product_add', 'search_product'].includes(intent) &&
			!ctx.text.includes('?')
		) {
			const family = normalizeText(asked[0].name).split(/\s+/)[0];
			const targets = [
				...(ctx.aiChanges ?? []).map(c => c.product ?? ''),
				...(ctx.aiProductList ?? []).map(p => p.productHint),
			];
			const isNamed = (name: string, rejected: boolean) =>
				productMentions(ctx.normalizedText, name).some(
					m =>
						isRejectedMention(m) === rejected &&
						unsaidNameWords(name, []).some(w => m.words.some(s => fuzzyWordMatch(s, w))),
				);
			const left = asked.flatMap((p, i) => (isNamed(p.name, true) ? [] : [i + 1]));
			if (
				left.length === 1 &&
				isNamed(asked[left[0] - 1].name, false) &&
				targets.every(t => normalizeText(t).startsWith(family))
			) {
				return this.route('select_product', {
					...ctx,
					aiChanges: undefined,
					aiProductList: undefined,
					aiSelectionIndexes: left,
					aiQuantity: undefined,
					aiQuantities: undefined,
				});
			}
		}

		// "La de soya" a "¿cuál prefiere?": el NLU a veces lo busca de nuevo en vez de
		// tomarlo como la opción. Solo si el mensaje no dice nada más que cuál.
		const { pendingChoiceQty, lastProductList } = ctx.session;
		if (intent === 'search_product' && pendingChoiceQty && !ctx.text.includes('?')) {
			const mention = productMentions(
				ctx.normalizedText,
				(lastProductList ?? []).map(p => p.name).join(' '),
			)[0];
			const options = mention
				? (lastProductList ?? []).flatMap((p, i) =>
						allHintWordsMatch(mention.words.join(' '), p.name) ? [i + 1] : [],
					)
				: [];
			if (
				options.length === 1 &&
				onlyNamesProduct(mention, ctx.normalizedText) &&
				!ctx.asksPresentation
			) {
				return this.route('select_product', {
					...ctx,
					aiSelectionIndexes: options,
					aiQuantity: undefined,
					aiQuantities: undefined,
				});
			}
		}

		// Si el producto discutido vía RAG no está disponible y el cliente intenta comprarlo,
		// redirigir al handler de afirmación para que informe que no hay stock + alternativas.
		if (
			ctx.session.outOfStockRagProductName &&
			!ctx.session.selectedProduct &&
			(intent === 'affirmation' ||
				intent === 'select_product' ||
				intent === 'product_followup')
		) {
			return this.handleIntentAffirmation(ctx);
		}

		// Si el cliente vuelve a escribir (saludo/retomada) y tiene una cotización
		// reciente sin flujo activo ni carrito, ofrecerle retomar la COMPRA de esa
		// cotización en vez de tratarlo como un inicio en frío (pedir datos de nuevo).
		if (
			(intent === 'greeting' || intent === 'resumption') &&
			ctx.session.lastQuoteId &&
			ctx.session.lastQuoteSerial &&
			!ctx.session.pendingPurchaseFlow &&
			!ctx.session.pendingQuoteFlow &&
			(ctx.session.cart?.length ?? 0) === 0
		) {
			return this.offerQuotePurchaseResumption(ctx);
		}

		// El NLU marcó la consulta como un tema canónico de FAQ (ej. ubicación de la
		// tienda). Ese tema se resuelve en handleIntentGeneralQuestion con un lookup
		// determinístico por título; garantizamos que llegue allí. Es una señal del NLU
		// (no un regex sobre el texto): la decisión de "esto es una pregunta de ubicación"
		// la tomó el clasificador, robusto a verbos y errores de tipeo.
		if (ctx.aiFaqTopic) {
			intent = 'general_question';
		}

		// Si el cliente retoma una interacción productiva (busca, elige, agrega, compra),
		// reiniciamos el contador de frustración: la conversación se reencauzó.
		if (PRODUCTIVE_INTENTS.has(intent) && ctx.session.frustrationCount) {
			ctx.session.frustrationCount = 0;
		}

		if (intent === 'data_given') {
			return this.handleDataGiven(ctx);
		} else if (intent === 'resumption') {
			return this.handleIntentResumption(ctx);
		} else if (intent === 'select_product') {
			// Aceptó "solo me quedan 4, ¿se las incluyo?": que no lo repita al confirmar
			const offered = ctx.session.pendingStockConfirmQty;
			const before = this.cartSignature(ctx.session.cart);
			const reply = await this.handleIntentSelectProduct(ctx);
			return offered !== undefined &&
				ctx.session.pendingStockConfirmQty === undefined &&
				this.cartSignature(ctx.session.cart) !== before
				? withoutStockOffer(reply)
				: reply;
		} else if (intent === 'search_product') {
			return this.handleIntentSearchProduct(ctx);
		} else if (intent === 'show_more') {
			return this.handleIntentShowMore(ctx);
		} else if (intent === 'objection') {
			return this.handleIntentObjection(ctx);
		} else if (intent === 'affirmation') {
			return this.handleIntentAffirmation(ctx);
		} else if (intent === 'general_question') {
			return this.handleIntentGeneralQuestion(ctx);
		} else if (intent === 'smalltalk') {
			return this.handleIntentSmalltalk(ctx);
		} else if (intent === 'human_handoff') {
			return this.handleIntentHumanHandoff(ctx);
		} else if (intent === 'complaint') {
			return this.handleIntentComplaint(ctx);
		} else if (intent === 'product_followup') {
			return this.handleIntentProductFollowup(ctx);
		} else if (intent === 'edit_cart' || intent === 'multi_product_add') {
			// "Agrégame otra vainilla y regálame la cotización": el NLU lo devuelve
			// como edit_cart + secondary request_quote (o purchase_intent). Antes la
			// secundaria se ignoraba y la cotización se perdía. Se sigue con ella en
			// el mismo turno solo si el carrito sí cambió: si quedó una pregunta
			// pendiente (elegir presentación), primero hay que responderla. El
			// resumen de la cotización ya muestra el carrito actualizado.
			const before = this.cartSignature(ctx.session.cart);
			const rawEditReply =
				intent === 'edit_cart'
					? await this.handleIntentEditCart(ctx)
					: await this.handleIntentMultiProductAdd(ctx);
			const editReply = ctx.answeredStockOffer
				? withoutStockOffer(rawEditReply)
				: rawEditReply;
			const cartChanged = this.cartSignature(ctx.session.cart) !== before;
			const canContinue =
				cartChanged &&
				(ctx.session.cart?.length ?? 0) > 0 &&
				!ctx.session.pendingQuoteFlow &&
				!ctx.session.pendingPurchaseFlow &&
				!ctx.session.pendingPresentationChoice &&
				!ctx.session.pendingChoiceQty &&
				ctx.session.pendingStockConfirmQty === undefined &&
				!ctx.hasUnresolved;
			const next = ctx.secondaryIntent;
			// "Para pagar con tarjeta": se recuerda aunque primero falte aclarar algo
			if (next?.paymentMethod) {
				ctx.session.givenData = {
					...ctx.session.givenData,
					paymentMethod: next.paymentMethod,
				};
			}
			if (canContinue && next?.intent === 'request_quote') {
				return this.handleIntentRequestQuote({
					...ctx,
					aiProductList: undefined,
					aiSearchQuery: undefined,
				});
			}
			if (canContinue && next?.intent === 'purchase_intent') {
				const payReply = await this.handleIntentPurchaseIntent({
					...ctx,
					aiProductList: undefined,
					aiSearchQuery: undefined,
					aiPaymentMethod: next.paymentMethod,
				});
				return ctx.orderNote && payReply ? `${ctx.orderNote}\n\n${payReply}` : payReply;
			}
			return editReply;
		} else if (intent === 'show_cart') {
			return this.handleIntentShowCart(ctx);
		} else if (intent === 'request_quote') {
			return this.handleIntentRequestQuote(ctx);
		} else if (intent === 'purchase_intent') {
			return this.handleIntentPurchaseIntent(ctx);
		} else if (intent === 'cancel_order') {
			return this.cancelOrder(ctx);
		} else if (intent === 'order_complete') {
			// "Solo eso" después de "¿le agrego algo más?": el NLU lo distingue de una
			// despedida. Con carrito, despedirse dejaba al cliente sin cotización ni
			// pago. Sin carrito no hay pedido que cerrar: se trata como despedida.
			if ((ctx.session.cart?.length ?? 0) > 0) {
				// "Eso es todo, quiero pagar": ya dijo qué sigue, no se le pregunta
				const next = ctx.secondaryIntent;
				if (next?.intent === 'purchase_intent') {
					return this.handleIntentPurchaseIntent({
						...ctx,
						aiPaymentMethod: next.paymentMethod,
					});
				}
				if (next?.intent === 'request_quote') {
					return this.handleIntentRequestQuote(ctx);
				}
				// "No, mejor no" a "solo me quedan 6, ¿se los incluyo?" también llega como
				// cierre del pedido: con una oferta abierta, lo que rechaza es la oferta.
				if (
					ctx.session.pendingStockConfirmQty !== undefined ||
					ctx.session.pendingChoiceQty
				) {
					return this.cancelOrder(ctx, undefined, 'order_complete');
				}
				return '¿Le genero la cotización o prefiere pagar de una vez?';
			}
			return this.handleIntentFarewell(ctx);
		} else if (intent === 'farewell') {
			return this.handleIntentFarewell(ctx);
		} else if (intent === 'name_collected') {
			return this.handleIntentNameCollected(ctx);
		} else {
			// Para intents 'greeting' que llegan con historial de sesión y son
			// cierres de conversación ("gracias", "listo gracias", "perfecto gracias"),
			// redirigir a farewell en lugar de responder con bienvenida
			if (ctx.session.lastBotMessage && isFarewellOnly(ctx.normalizedText)) {
				return this.handleIntentFarewell(ctx);
			}
			const afterPurchase =
				Boolean(ctx.session.lastPurchaseAt) &&
				!ctx.session.cart?.length &&
				!ctx.session.pendingPurchaseFlow &&
				!ctx.session.pendingQuoteFlow;
			return this.openai
				.generateReply({
					userMessage: ctx.text,
					isFirstInteraction: ctx.isFirstInteraction,
					knownCustomerName: ctx.knownCustomerName,
					askNameAndCity: ctx.awaitingNameAndCity,
					lastBotMessage: ctx.session.lastBotMessage,
					conversationHistory: ctx.session.conversationHistory,
					afterPurchase,
				})
				.catch(throwAiUnavailable);
		}
	};

	/** Dio los datos para el pedido antes de que se los pidieran: se sigue desde donde iba. */
	private handleDataGiven = async (ctx: IntentContext): Promise<string> => {
		const { session } = ctx;
		if (session.cart?.length) return this.handleIntentPurchaseIntent(ctx);
		return session.lastProductList?.length
			? 'Gracias, ya tengo sus datos. ¿Cuál de las opciones le incluyo?'
			: 'Gracias, ya tengo sus datos. ¿Qué productos va a llevar?';
	};

	private handleIntentResumption = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, text, countryInfo } = ctx;
		const lastProduct = session.lastProductList![0];
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
		return this.openai
			.generateReply({
				userMessage: text,
				resumptionProduct: lastProduct,
				currency,
			})
			.catch(() => buildResumptionReply(lastProduct));
	};

	/**
	 * El cliente regresa (saludo) tras haber generado una cotización pero sin
	 * compra en curso. En vez de empezar en frío, le recordamos que su cotización
	 * sigue lista y le preguntamos si desea proceder con la compra.
	 * NO dejamos un flujo activo: el ofrecimiento queda como lastBotMessage, así un
	 * "sí"/"voy a comprar" en el siguiente turno se clasifica como purchase_intent
	 * (→ pago con QR), y cualquier otra cosa que pida se atiende con normalidad.
	 */
	private offerQuotePurchaseResumption = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session } = ctx;
		return this.openai
			.generateReply({
				userMessage: ctx.text,
				intent: 'resume_quote_purchase',
				knownCustomerName: ctx.knownCustomerName,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
			})
			.catch(
				() =>
					`¡Hola de nuevo! 👋 Su cotización #${session.lastQuoteSerial} sigue lista. ¿Desea proceder con la compra?`,
			);
	};

	private handleIntentSelectProduct = async (
		ctx: IntentContext,
	): Promise<string> => {
		const {
			session,
			phoneNumber,
			text,
			normalizedText,
			countryInfo,
			aiSelectionIndexes,
			aiVariantHint,
			aiQuantity,
			aiQuantities,
		} = ctx;

		// Resolver intención secundaria (multi-intent) una sola vez al inicio del handler
		const secondaryCtx = await this.resolveSecondaryContext(
			ctx.secondaryIntent,
			ctx.text,
		);

		const indexes = aiSelectionIndexes ?? [];
		const list = session.lastProductList ?? [];
		let selectedItems = indexes
			.map(i => list[i - 1])
			.filter((p): p is ProductListEntry => !!p);

		// Un solo producto con sus presentaciones debajo ("1. Aceite de coco: 1 kg,
		// 250 g, 20 ml"): el cliente cuenta las presentaciones, "la 2" es la de 250 g.
		// Con varios productos, un número que no es de producto también se lee así.
		// Antes respondía "Solo tengo 1 opción en la lista"
		const flatList = list.flatMap(p =>
			p.variants.map(v => ({ ...p, variants: [v] })),
		);
		const oneGroupedProduct = list.length === 1 && list[0].variants.length > 1;
		const beyondProducts =
			indexes.length > 0 && indexes.every(i => i > list.length);
		if (
			(oneGroupedProduct || beyondProducts) &&
			flatList.length > list.length &&
			indexes.length > 0 &&
			indexes.every(i => i >= 1 && i <= flatList.length)
		) {
			// "La 1, la de 250 g": la presentación nombrada manda sobre el número
			selectedItems =
				aiVariantHint && oneGroupedProduct
					? [list[0]]
					: indexes.map(i => flatList[i - 1]);
		}

		if (selectedItems.length > 0) {
			const currency =
				session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

			const firstVariantHint = aiVariantHint;
			const resolvedVariant = resolveVariant(
				selectedItems[0],
				firstVariantHint,
				normalizedText,
			);
			session.selectedProduct = selectedItems[0].name;
			session.selectedVariantName = resolvedVariant?.name;

			const requestedMeasureInSelection =
				detectRequestedMeasure(normalizedText);

			// Eligió un producto que viene en varias presentaciones sin decir cuál: antes
			// se tomaba la de más existencias
			const unclear =
				requestedMeasureInSelection === null
					? selectedItems.filter(
							(item, i) =>
								!resolveVariant(item, i === 0 ? aiVariantHint : undefined, normalizedText, true) &&
								item.variants.filter(v => v.totalQty > 0).length > 1,
						)
					: [];
			if (unclear.length === 1 && selectedItems.length === 1) {
				return this.askProductChoice(
					session,
					ctx,
					this.productSearchService.buildProductChoice(
						unclear[0].name,
						aiQuantity ?? 1,
						unclear,
					),
					currency,
				);
			}

			// Cross-list weight resolution: when a weight is requested and a single product
			// is selected, search all related products in the list for the optimal variant.
			// Example: "dame 4 kilos de la white" → prefer WHITE KILO x4 over WHITE 10 KILOS x1.
			if (requestedMeasureInSelection !== null && selectedItems.length === 1) {
				const selectedKeywords = normalizeText(selectedItems[0].name)
					.split(/\s+/)
					.filter(w => w.length > 2);
				type VariantRef = {
					variant: ProductListEntry['variants'][0];
					product: ProductListEntry;
					grams: number;
				};
				const candidatePool: VariantRef[] = [];
				for (const listProduct of session.lastProductList ?? []) {
					const pNorm = normalizeText(listProduct.name);
					if (selectedKeywords.some(kw => pNorm.includes(kw))) {
						for (const v of listProduct.variants) {
							const g = variantAmountIn(
								v.name,
								requestedMeasureInSelection.dimension,
							);
							if (g !== null && g > 0) {
								candidatePool.push({
									variant: v,
									product: listProduct,
									grams: g,
								});
							}
						}
					}
				}
				if (candidatePool.length > 0) {
					const exact = candidatePool.filter(
						c => requestedMeasureInSelection.base % c.grams === 0,
					);
					const pool = exact.length > 0 ? exact : candidatePool;
					const best = pool.reduce((a, b) => {
						const uA = Math.ceil(requestedMeasureInSelection.base / a.grams);
						const uB = Math.ceil(requestedMeasureInSelection.base / b.grams);
						return uB < uA ? b : a;
					});
					// Only redirect when a genuinely better product or variant was found
					if (
						best.product.name !== selectedItems[0].name ||
						best.variant.name !== resolvedVariant?.name
					) {
						const units = Math.ceil(
							requestedMeasureInSelection.base / best.grams,
						);
						const cappedUnits = Math.min(units, best.variant.totalQty);
						const stockExceeded = cappedUnits < units;
						if (!stockExceeded) {
							addToCart(
								session,
								best.product,
								cappedUnits,
								currency,
								best.variant,
							);
						}
						session.selectedProduct = best.product.name;
						session.selectedVariantName = best.variant.name;
						const productForReply = {
							...best.product,
							variants: [best.variant],
						};
						await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
						if (!stockExceeded) {
							return this.confirmAddedToCart(
								ctx,
								[
									{
										product: best.product,
										variant: best.variant,
										quantity: cappedUnits,
									},
								],
								currency,
								secondaryCtx,
							);
						}
						return this.openai
							.generateReply({
								userMessage: text,
								selectedProduct: productForReply,
								quantity: stockExceeded ? undefined : cappedUnits,
								requestedQuantity: stockExceeded ? units : undefined,
								currency,
								...secondaryCtx,
							})
							.catch(() => buildSelectionReply(productForReply, currency));
					}
				}
			}

			let primaryItemQty: number | undefined;
			let primaryRequestedQty: number | undefined;
			let primaryCappedQty: number | undefined;
			const addedEntries: AddedEntry[] = [];
			const cartBefore = (session.cart ?? []).map(i => ({ ...i }));
			const pending: PendingItem[] = [];

			for (let i = 0; i < selectedItems.length; i++) {
				const item = selectedItems[i];
				if (unclear.includes(item)) {
					pending.push(
						...pendingFromResult({
							productChoice: this.productSearchService.buildProductChoice(
								item.name,
								aiQuantities?.[i] ?? aiQuantity ?? 1,
								[item],
							),
						}),
					);
					continue;
				}
				const itemVariantHint = i === 0 ? aiVariantHint : undefined;
				const itemVariant =
					i === 0
						? resolvedVariant
						: resolveVariant(item, itemVariantHint, normalizedText);
				const itemTotalQty = (
					itemVariant ? [itemVariant] : item.variants
				).reduce((sum, v) => sum + v.totalQty, 0);

				const variantGramsForItem =
					itemVariant && requestedMeasureInSelection
						? variantAmountIn(
								itemVariant.name,
								requestedMeasureInSelection.dimension,
							)
						: null;
				const weightBasedQty =
					requestedMeasureInSelection !== null && variantGramsForItem !== null
						? Math.ceil(requestedMeasureInSelection.base / variantGramsForItem)
						: undefined;

				const itemQty =
					weightBasedQty ??
					aiQuantities?.[i] ??
					aiQuantity ??
					this.takePendingChoiceQty(session, itemVariant) ??
					(itemTotalQty === 1 ? 1 : undefined);

				const cappedQty =
					itemQty !== undefined ? Math.min(itemQty, itemTotalQty) : undefined;
				const stockExceededForItem =
					itemQty !== undefined &&
					cappedQty !== undefined &&
					cappedQty < itemQty;

				if (stockExceededForItem && itemVariant && selectedItems.length > 1) {
					pending.push(
						...pendingFromResult({
							stockShortage: {
								product: item,
								variant: itemVariant,
								requested: itemQty,
								available: cappedQty,
							},
						}),
					);
				}
				if (i === 0) {
					primaryCappedQty = cappedQty;
					primaryItemQty = stockExceededForItem ? undefined : cappedQty;
					primaryRequestedQty = stockExceededForItem ? itemQty : undefined;
					// Stock insuficiente: no agregamos; dejamos el pendiente para que un "sí"
					// del cliente agregue la cantidad disponible.
					if (stockExceededForItem && cappedQty) {
						session.pendingStockConfirmQty = cappedQty;
					}
				}
				if (cappedQty && !stockExceededForItem) {
					addToCart(session, item, cappedQty, currency, itemVariant);
					if (itemVariant) {
						addedEntries.push({
							product: item,
							variant: itemVariant,
							quantity: cappedQty,
						});
					}
				}
			}

			await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
			if (pending.length > 0) {
				return this.reportOrder(ctx, { before: cartBefore, pending, currency });
			}

			// Todo lo elegido entró: se confirma con el pedido completo, como al agregar
			// directo. Antes era una frase aparte ("van 1 unidad… cada una")
			if (
				addedEntries.length > 0 &&
				addedEntries.length === selectedItems.length &&
				primaryRequestedQty === undefined
			) {
				return this.confirmAddedToCart(ctx, addedEntries, currency, secondaryCtx);
			}
			const selectedProductForReply = resolvedVariant
				? { ...selectedItems[0], variants: [resolvedVariant] }
				: selectedItems[0];

			const resolvedSelectedItems =
				selectedItems.length > 1
					? selectedItems.map((item, i) => {
							const hint = i === 0 ? aiVariantHint : undefined;
							const v =
								i === 0
									? resolvedVariant
									: resolveVariant(item, hint, normalizedText);
							return v ? { ...item, variants: [v] } : item;
						})
					: undefined;

			// Stock insuficiente en el ítem principal → no confirmar cantidad; pedir que
			// confirme si quiere la cantidad disponible (stockOnlyAvailable), sin `quantity`.
			const stockShort = primaryRequestedQty !== undefined;
			return this.openai
				.generateReply({
					userMessage: text,
					selectedProduct: selectedProductForReply,
					selectedProducts: resolvedSelectedItems,
					quantity:
						aiQuantities || stockShort
							? undefined
							: (primaryItemQty ?? primaryCappedQty),
					requestedQuantity: primaryRequestedQty,
					stockOnlyAvailable: stockShort ? primaryCappedQty : undefined,
					currency,
					...secondaryCtx,
				})
				.catch(() => buildSelectionReply(selectedProductForReply, currency));
		} else {
			const count = session.lastProductList!.length;
			return `Solo tengo ${count} opción${count !== 1 ? 'es' : ''} en la lista. Dígame un número del 1 al ${count}.`;
		}
	};

	private handleIntentSearchProduct = async (
		ctx: IntentContext,
	): Promise<string> => {
		const {
			session,
			phoneNumber,
			botPhoneNumberId,
			text,
			normalizedText,
			countryInfo,
			isFirstInteraction,
			aiSearchQuery,
			aiQuantity,
			aiVariantHint,
		} = ctx;
		const countryPrefix = phoneNumber.replace(/\d+$/, '');

		const secondaryCtx = await this.resolveSecondaryContext(
			ctx.secondaryIntent,
			ctx.text,
		);

		// Lo que se le mostró antes de esta búsqueda, para preguntas como "¿no
		// tienes de 10 kg?" que se refieren a eso
		const previousList = session.lastProductList;
		const previousSearchQuery = session.lastSearchQuery;
		session.selectedProduct = undefined;
		session.outOfStockRagProductName = undefined;
		const result = await this.productSearchService.buildProductReply(
			normalizedText,
			countryInfo,
			aiSearchQuery,
			inferCraftContext(session),
		);
		console.log(
			`[WhatsApp Agent] Search "${aiSearchQuery ?? normalizedText}" → found=${result.productFound} products=${result.products.length} outOfStock=${result.outOfStockProductName ?? 'none'} suggestions=${result.remainingProducts.length} country=${countryInfo?.currency ?? 'none'} stockIds=${JSON.stringify(countryInfo?.stockIds ?? [])}`,
		);
		session.lastProductList = result.products;
		session.remainingProductList = result.remainingProducts;
		session.awaitingMoreProducts = result.remainingProducts.length > 0;
		session.lastSearchQuery = aiSearchQuery ?? normalizedText;
		session.lastCountryInfo = countryInfo;

		const currency = countryInfo?.currency ?? 'USD';

		let autoAddedProduct: ProductListEntry | undefined;
		let autoAddedQty: number | undefined;
		let autoAddedVariant: ProductListEntry['variants'][0] | undefined;
		let autoAddedRequestedQty: number | undefined;
		let autoAddedStockExceededNote: string | undefined;

		// Usar el producto con mayor score (primero en la lista, ya ordenada por relevancia+stock).
		// Cuando hay varios resultados para la misma búsqueda (ej: "cera de palma" devuelve
		// "Cera de Palma / de Vaso" y "Cera de palma para Moldes - APF"), se toma el primero.
		const requestedMeasureFromText = detectRequestedMeasure(normalizedText);
		const requestedMeasureFromHint = aiVariantHint
			? detectRequestedMeasure(aiVariantHint)
			: null;
		const requestedMeasureForAutoAdd =
			requestedMeasureFromText ?? requestedMeasureFromHint;

		// "¿No tienes de 10 kg?": pregunta si existe esa presentación. Tratarlo como
		// pedido de 10 kg ofrecía 10 de 1 kg y nunca contestaba la pregunta
		if (
			ctx.asksPresentation &&
			requestedMeasureForAutoAdd !== null &&
			result.productFound &&
			result.products.length >= 1
		) {
			const presentationReply = await this.answerPresentationQuestion(
				ctx,
				result.products,
				requestedMeasureForAutoAdd,
				currency,
				{ list: previousList, searchQuery: previousSearchQuery },
			);
			if (presentationReply !== null) return presentationReply;
		}

		// Se parecen a lo que pidió, pero ninguno tiene ese nombre: se le pregunta
		if (
			result.picked &&
			(aiQuantity !== undefined || requestedMeasureForAutoAdd !== null || ctx.askedToAdd)
		) {
			return this.askProductChoice(
				session,
				ctx,
				this.productSearchService.buildProductChoice(
					aiSearchQuery ?? text,
					aiQuantity ?? 1,
					result.products,
					requestedMeasureForAutoAdd,
				),
				currency,
			);
		}

		if (
			(aiQuantity !== undefined || requestedMeasureForAutoAdd !== null) &&
			result.products.length >= 1 &&
			result.productFound
		) {
			// Con variantHint no-peso (ej. "bloque", "rosado"): preferir el producto cuya
			// variante realmente lo cumple, no siempre products[0]. Ej: "bloque de tr" trae
			// TR-transparente y Triple Butter; ambos tienen bloque, pero si el primero NO
			// tuviera esa presentación, saltamos al que sí. Evita agregar la variante
			// equivocada de un producto que no tiene lo pedido.
			// "Dos ceras APF" o "4 kilos de cera de palma" calzan con varios productos:
			// se pregunta cuál en vez de tomar el primero de la búsqueda
			const matchingProducts = aiSearchQuery
				? result.products.filter(p => allHintWordsMatch(aiSearchQuery, p.name))
				: [];
			if (matchingProducts.length > 1) {
				return this.askProductChoice(
					session,
					ctx,
					this.productSearchService.buildProductChoice(
						aiSearchQuery as string,
						aiQuantity ?? 1,
						matchingProducts,
						requestedMeasureForAutoAdd,
					),
					currency,
				);
			}
			let product = matchingProducts[0] ?? result.products[0];
			// "Un bloque de white": si ninguna presentación se llama bloque, no se
			// asume cuál es; se le muestran las que hay
			const namedForm =
				requestedMeasureForAutoAdd === null
					? presentationFormKeyword(aiVariantHint ?? normalizedText)
					: undefined;
			if (
				namedForm &&
				!product.variants.some(v => variantHasForm(v.name, namedForm))
			) {
				const inStock = product.variants.filter(v => v.totalQty > 0);
				if (inStock.length > 1) {
					return this.askProductChoice(
						session,
						ctx,
						{
							...this.productSearchService.buildProductChoice(
								aiSearchQuery ?? product.name,
								aiQuantity ?? 1,
								[product],
							),
							reason: `El cliente pidió "${namedForm}" y ninguna presentación de este producto se llama así. Díselo en una frase y ofrécele lo que hay.`,
						},
						currency,
					);
				}
			}
			if (aiVariantHint && requestedMeasureForAutoAdd === null) {
				const hintNorm = normalizeText(aiVariantHint);
				const satisfiesHint = (p: ProductListEntry) =>
					p.variants.some(v => {
						const vn = normalizeText(v.name);
						return (
							vn.length > 0 &&
							(vn.includes(hintNorm) || hintNorm.includes(vn))
						);
					});
				if (!satisfiesHint(product)) {
					const better = result.products.find(satisfiesHint);
					if (better) product = better;
				}
			}
			const requestedMeasure = requestedMeasureForAutoAdd;

			if (requestedMeasure !== null) {
				// Kilos sueltos frente a bloque o caja es solo de peso. En volumen no hay
				// presentación a granel: 0 g deja fuera esa política
				const isMass = requestedMeasure.dimension === 'mass';
				const requestedGrams = isMass ? requestedMeasure.base : 0;
				// Presentación dual (por KILO + bloque/caja): si el cliente no especifica
				// forma y el peso es ambiguo (≥ umbral), preguntar en vez de asumir.
				const pref = classifyPresentationPreference(
					aiVariantHint ?? normalizedText,
				);
				// "Bloque" o "caja" se buscan por el nombre de la presentación. Sin forma
				// nombrada, lo grande es cualquier presentación de más de 1 kg
				const form = presentationFormKeyword(aiVariantHint ?? normalizedText);
				const isBulkVariant = (name: string) =>
					form
						? variantHasForm(name, form)
						: (parseVariantWeightGrams(name) ?? 0) > 1000;
				const wp = resolveWeightedPresentation(
					product.variants,
					requestedGrams,
					pref,
					form,
				);
				if (wp.mode === 'ambiguous') {
					return this.askPresentationChoice(
						session,
						phoneNumber,
						ctx.botPhoneNumberId,
						product,
						requestedGrams,
						wp,
						currency,
						'add',
					);
				}
				// Presentación a granel pedida (peso ≥ umbral o palabra "bloque/caja")
				// pero sin stock aquí: si existe en catálogo, informar y ofrecer kilos.
				const wantsBulk =
					isMass &&
					(pref === 'bulk' ||
						requestedGrams >= PRESENTATION_AMBIGUITY_MIN_GRAMS);
				const inStockBulk = product.variants.some(v => isBulkVariant(v.name));
				const kiloVariant = product.variants.find(
					v => parseVariantWeightGrams(v.name) === 1000,
				);
				if (wp.mode === 'none' && wantsBulk && !inStockBulk && kiloVariant) {
					const stockIds =
						countryInfo?.stockIds ?? session.lastCountryInfo?.stockIds ?? [];
					const full =
						await this.productSearchService.getVariantsWithStock(
							product.productId,
							stockIds,
						);
					const bulks = full
						.filter(v => isBulkVariant(v.name))
						.sort(
							(a, b) =>
								(parseVariantWeightGrams(b.name) ?? 0) -
								(parseVariantWeightGrams(a.name) ?? 0),
						);
					// Preferir la presentación cuyo peso calza con lo pedido (no la más grande)
					const catalogBulk =
						bulks.find(
							v => parseVariantWeightGrams(v.name) === requestedGrams,
						) ?? bulks[0];
					if (catalogBulk) {
						return this.offerKiloForUnavailableBulk(
							session,
							phoneNumber,
							ctx.botPhoneNumberId,
							product,
							requestedGrams,
							kiloVariant,
							catalogBulk.name,
							currency,
							'add',
							undefined,
							undefined,
							isFirstInteraction,
						);
					}
				}
				const resolved =
					wp.mode === 'resolved'
						? { variant: wp.variant, units: wp.units }
						: resolveVariantByMeasure(product.variants, requestedMeasure);
				// Ninguna presentación cubre lo pedido exacto ("medio litro" con solo
				// 1 lt): no se redondea, se le muestran las que hay
				if (!resolved && product.variants.some(v => v.totalQty > 0)) {
					return this.askProductChoice(
						session,
						ctx,
						this.productSearchService.buildProductChoice(
							aiSearchQuery ?? product.name,
							aiQuantity ?? 1,
							[product],
							requestedMeasure,
						),
						currency,
					);
				}
				if (resolved) {
					const cappedUnits = Math.min(
						resolved.units,
						resolved.variant.totalQty,
					);
					const stockExceeded = cappedUnits < resolved.units;
					if (!stockExceeded) {
						addToCart(
							session,
							product,
							cappedUnits,
							currency,
							resolved.variant,
						);
					}
					session.selectedProduct = product.name;
					session.selectedVariantName = resolved.variant.name;
					if (cappedUnits > 0) {
						autoAddedProduct = product;
						autoAddedQty = cappedUnits;
						autoAddedVariant = resolved.variant;
						if (stockExceeded) {
							const variantAmount = variantAmountIn(
								resolved.variant.name,
								requestedMeasure.dimension,
							);
							const unitLabel = measureLabelUnit(requestedMeasure);
							const availableLabel =
								variantAmount !== null
									? `${formatMeasureAmount({ ...requestedMeasure, base: cappedUnits * variantAmount }, unitLabel)} (${cappedUnits} unidades de ${resolved.variant.name})`
									: `${cappedUnits} unidades de ${resolved.variant.name}`;
							const requestedLabel = formatMeasureAmount(
								requestedMeasure,
								unitLabel,
							);
							autoAddedStockExceededNote = `El cliente pidió ${requestedLabel} pero solo hay ${availableLabel} disponible(s). NO confirmes el pedido ni calcules total. Informa brevemente la cantidad disponible en ${unitLabel} y pregunta si quiere esa cantidad. Varía la frase: "Solo tenemos X ${unitLabel}, ¿las quiere?" u otra variación natural. NUNCA uses frases como "te lo llevo", "te la llevo" ni similares.`;
							session.pendingStockConfirmQty = cappedUnits;
						}
					}
					console.log(
						`[WhatsApp Agent] Auto-added to cart from search (${requestedMeasure.dimension}): ${product.name} – ${resolved.variant.name} x${cappedUnits} (${requestedMeasure.base}${MEASURE_BASE_LABEL[requestedMeasure.dimension]} → ${resolved.units} units, capped: ${cappedUnits})`,
					);
				}
			} else if (product.variants.length === 1 && aiQuantity !== undefined) {
				const variant = product.variants[0];
				const cappedUnits = Math.min(aiQuantity, variant.totalQty);
				const stockExceeded = cappedUnits < aiQuantity;
				if (!stockExceeded) {
					addToCart(session, product, cappedUnits, currency, variant);
				}
				session.selectedProduct = product.name;
				session.selectedVariantName = variant.name;
				if (cappedUnits > 0) {
					autoAddedProduct = product;
					autoAddedQty = cappedUnits;
					autoAddedVariant = variant;
					if (stockExceeded) {
						autoAddedRequestedQty = aiQuantity;
						session.pendingStockConfirmQty = cappedUnits;
					}
				}
				console.log(
					`[WhatsApp Agent] Auto-added to cart from search (single variant): ${product.name} – ${variant.name} x${cappedUnits}`,
				);
			} else if (aiVariantHint && aiQuantity !== undefined) {
				const resolved = resolveVariant(product, aiVariantHint, normalizedText, true);
				if (resolved) {
					const cappedUnits = Math.min(aiQuantity, resolved.totalQty);
					const stockExceeded = cappedUnits < aiQuantity;
					if (!stockExceeded) {
						addToCart(session, product, cappedUnits, currency, resolved);
					}
					session.selectedProduct = product.name;
					session.selectedVariantName = resolved.name;
					if (cappedUnits > 0) {
						autoAddedProduct = product;
						autoAddedQty = cappedUnits;
						autoAddedVariant = resolved;
						if (stockExceeded) {
							autoAddedRequestedQty = aiQuantity;
							session.pendingStockConfirmQty = cappedUnits;
						}
					}
					console.log(
						`[WhatsApp Agent] Auto-added to cart from search (variant hint "${aiVariantHint}"): ${product.name} – ${resolved.name} x${cappedUnits}`,
					);
				}
			} else if (aiQuantity !== undefined) {
				// Múltiples variantes disponibles SIN que el cliente especifique cuál
				// (ej. Cortador: Liso vs Ondulado; una base sin presentación). NO elegimos
				// por él: dejamos que se muestre el producto con sus variantes para que
				// escoja. Los colores no llegan aquí porque la búsqueda ya filtró a la
				// variante pedida (queda 1 → se agrega directo en la rama de arriba).
				const inStock = product.variants.filter(v => v.totalQty > 0);
				if (inStock.length === 1) {
					// Solo una disponible: agregarla directo (es la única opción real).
					const only = inStock[0];
					const cappedUnits = Math.min(aiQuantity, only.totalQty);
					if (cappedUnits > 0) {
						addToCart(session, product, cappedUnits, currency, only);
						session.selectedProduct = product.name;
						session.selectedVariantName = only.name;
						autoAddedProduct = product;
						autoAddedQty = cappedUnits;
						autoAddedVariant = only;
					}
					console.log(
						`[WhatsApp Agent] Auto-added (única variante disponible): ${product.name} – ${only.name} x${cappedUnits}`,
					);
				} else {
					// 2+ disponibles → mostrar opciones y preguntar (no auto-elegir).
					console.log(
						`[WhatsApp Agent] Product "${product.name}" has ${inStock.length} available variants and no hint → showing options instead of auto-adding.`,
					);
				}
			}
		}

		await saveSession(ctx.botPhoneNumberId, phoneNumber, session);

		// Detect "ya les llegó / ya llegó / volvió a llegar" arrival queries
		const isArrivalQuery =
			/\bya\b.{0,15}\bllego(ron)?\b|\bvolvio\s+a\s+llegar\b/.test(
				ctx.normalizedText,
			);

		let replyText: string;
		if (autoAddedProduct && autoAddedQty !== undefined) {
			const productForReply = autoAddedVariant
				? { ...autoAddedProduct, variants: [autoAddedVariant] }
				: autoAddedProduct;
			const stockExceeded =
				autoAddedStockExceededNote !== undefined ||
				autoAddedRequestedQty !== undefined;
			// Cliente conocido: saludo cálido de apertura ("Sr. X, con gusto").
			const firstTurnGreetingCtx = {
				isFirstInteraction,
				knownCustomerName: ctx.knownCustomerName,
				askNameAndCity: ctx.awaitingNameAndCity,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
			};
			if (stockExceeded) {
				// Stock insuficiente: NO se agregó nada. Informar la cantidad disponible y
				// preguntar (sin `quantity` confirmable, que confundía al modelo a "le sumé").
				replyText = await this.openai
					.generateReply({
						userMessage: text,
						selectedProduct: productForReply,
						requestedQuantity: autoAddedRequestedQty,
						stockOnlyAvailable: autoAddedStockExceededNote
							? undefined
							: autoAddedQty,
						stockExceededNote: autoAddedStockExceededNote,
						currency,
						isArrivalQuery,
						...firstTurnGreetingCtx,
						...secondaryCtx,
					})
					.catch(
						() =>
							`De ${spokenName(autoAddedProduct.name)} solo me quedan ${autoAddedQty}. ¿Se lo incluyo?`,
					);
			} else if (autoAddedVariant && this.confirmsByCode(ctx, secondaryCtx)) {
				replyText = await this.confirmAddedToCart(
					ctx,
					[{ product: autoAddedProduct, variant: autoAddedVariant, quantity: autoAddedQty }],
					currency,
					secondaryCtx,
				);
			} else {
				// Add limpio: usar el formato de RESUMEN del pedido (lista + total, apertura
				// variada "Su pedido queda así:") igual que el flujo edit_cart, en vez de la
				// confirmación aislada de una línea ("serían N unidades...").
				const addedLabel = autoAddedVariant?.name
					? `${autoAddedProduct.name} ${autoAddedVariant.name}`
					: autoAddedProduct.name;
				const addedLineTotal = autoAddedVariant?.price
					? ` = ${formatPrice(String(Number(autoAddedVariant.price) * autoAddedQty), currency)}`
					: '';
				replyText = await this.openai
					.generateReply({
						userMessage: text,
						intent: 'edit_cart',
						cart: session.cart,
						currency,
						editOutcomeNotes: [
							`AGREGADO: ${autoAddedQty}x ${addedLabel}${addedLineTotal}`,
						],
						...firstTurnGreetingCtx,
						...secondaryCtx,
					})
					.catch(() =>
						// Ya entró al pedido: la lista de productos no lo diría
						autoAddedVariant
							? this.confirmAddedToCart(
									ctx,
									[{ product: autoAddedProduct, variant: autoAddedVariant, quantity: autoAddedQty }],
									currency,
									secondaryCtx,
								)
							: result.replyText,
					);
			}
		} else {
			// No se encontró el producto y tampoco hay sugerencias que ofrecer: dejar que el
			// modelo aclare según el rubro (si es algo ajeno a insumos de velas/jabones y a
			// artículos relacionados con su fabricación, debe decir que no lo maneja).
			const productNotFound =
				!result.productFound &&
				result.products.length === 0 &&
				!result.outOfStockProductName;
			replyText = await this.openai
				.generateReply({
					userMessage: text,
					products: result.products.length > 0 ? result.products : undefined,
					hasMoreProducts: result.remainingProducts.length > 0,
					isFirstInteraction,
					knownCustomerName: ctx.knownCustomerName,
					askNameAndCity: ctx.awaitingNameAndCity,
					currency,
					outOfStockProductName: result.outOfStockProductName,
					isArrivalQuery,
					productNotFound,
					notFoundTerm: productNotFound
						? (aiSearchQuery ?? text)
						: ctx.askedToAdd &&
							  !result.outOfStockProductName &&
							  !result.products.some(p => matchesRequestedProduct(ctx.askedToAdd!, p.name))
							? ctx.askedToAdd
							: undefined,
					// Historial: necesario para que el modelo VARÍE la redacción (frase de
					// agotado, introducción de lista, pregunta de cierre) entre turnos.
					lastBotMessage: session.lastBotMessage,
					conversationHistory: session.conversationHistory,
					...secondaryCtx,
				})
				.catch(() => result.replyText);
		}

		try {
			console.log(
				'[WhatsApp Agent] Productos devueltos al cliente:',
				(result.products ?? []).map(p => ({
					id: p.productId,
					nombre: p.name,
					descripcion: p.description,
					variantes: p.variants.map(v => ({
						id: v.variantId,
						nombre: v.name,
						stock: v.totalQty,
						precio: v.price,
					})),
				})),
			);
		} catch (e) {
			console.error('[WhatsApp Agent] Error loggeando productos devueltos:', e);
		}

		this.logService
			.logQuery({
				phoneNumber,
				botPhoneNumberId,
				rawText: text,
				searchTerms: result.searchTerms,
				productFound: result.productFound,
				suggestionsShown: result.suggestionsShown,
				replyText,
				countryPrefix,
			})
			.catch(err => {
				console.error('[WhatsApp Agent] Error saving query log:', err);
				this.logService
					.logError({
						context: 'logQuery',
						error: err,
						phoneNumber,
						botPhoneNumberId: ctx.botPhoneNumberId,
						rawText: text,
					})
					.catch(e =>
						console.error('[WhatsApp Agent] Failed to save error log:', e),
					);
			});

		return replyText;
	};

	private handleIntentShowMore = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, phoneNumber, text, countryInfo } = ctx;
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

		if (session.awaitingMoreProducts) {
			const nextBatch = (session.remainingProductList ?? []).slice(
				0,
				MAX_PRODUCT_RESULTS,
			);
			const newRemaining = (session.remainingProductList ?? []).slice(
				MAX_PRODUCT_RESULTS,
			);
			session.lastProductList = [
				...(session.lastProductList ?? []),
				...nextBatch,
			];
			session.remainingProductList = newRemaining;
			session.awaitingMoreProducts = newRemaining.length > 0;
			await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
			return this.openai
				.generateReply({
					userMessage: text,
					products: nextBatch,
					hasMoreProducts: newRemaining.length > 0,
					isShowingMore: true,
					currency,
				})
				.catch(() => 'Aquí hay más opciones, dígame cuál le interesa.');
		} else if (session.lastProductList && session.lastProductList.length > 0) {
			// Ya se mostraron TODAS las opciones disponibles y no quedan más. Repetir
			// la misma lista confunde al cliente (cree que no le entendimos); en su
			// lugar le informamos que esos son todos los productos disponibles.
			return this.openai
				.generateReply({
					userMessage: text,
					noMoreProducts: true,
					currency,
					lastBotMessage: session.lastBotMessage,
					conversationHistory: session.conversationHistory,
				})
				.catch(
					() =>
						'Por el momento esos son todos los que tenemos disponibles. ¿Le interesa alguno?',
				);
		} else if (session.lastSearchQuery) {
			session.selectedProduct = undefined;
			const result = await this.productSearchService.buildProductReply(
				normalizeText(session.lastSearchQuery),
				countryInfo ?? session.lastCountryInfo ?? null,
				session.lastSearchQuery,
			);
			session.lastProductList = result.products;
			session.remainingProductList = result.remainingProducts;
			session.awaitingMoreProducts = result.remainingProducts.length > 0;
			session.lastCountryInfo = countryInfo ?? session.lastCountryInfo ?? null;
			await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
			return this.openai
				.generateReply({
					userMessage: text,
					products: result.products.length > 0 ? result.products : undefined,
					hasMoreProducts: result.remainingProducts.length > 0,
					isShowingMore: true,
					currency,
				})
				.catch(() => result.replyText);
		} else {
			return 'No tengo más opciones disponibles en este momento. ¿Puedo ayudarte con otra cosa?';
		}
	};

	private handleIntentObjection = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, text, countryInfo } = ctx;
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
		const selectedProductEntry = session.lastProductList?.find(
			p => p.name === session.selectedProduct,
		);
		return this.openai
			.generateReply({
				userMessage: text,
				intent: 'objection',
				selectedProduct: selectedProductEntry,
				products: session.lastProductList?.length
					? session.lastProductList
					: undefined,
				currency,
			})
			.catch(throwAiUnavailable);
	};

	private handleIntentAffirmation = async (
		ctx: IntentContext,
	): Promise<string> => {
		const {
			session,
			phoneNumber,
			text,
			normalizedText,
			countryInfo,
			aiQuantity,
		} = ctx;
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
		// "Sí" a "solo me quedan 7 más, ¿se las sumo?": es un cambio a algo que ya lleva
		const inCart = session.pendingStockInCart;
		const inCartIndex = (session.cart ?? []).findIndex(
			i => i.productVariantId === inCart?.variantId,
		);
		if (
			inCart &&
			session.pendingStockConfirmQty !== undefined &&
			inCartIndex >= 0
		) {
			const reply = await this.handleIntentEditCart({
				...ctx,
				aiChanges: [
					{
						action: inCart.mode,
						cartIndex: inCartIndex + 1,
						product: cartItemLabel(session.cart![inCartIndex]),
						quantity: aiQuantity ?? leadingNumber(normalizedText),
					},
				],
			});
			return withoutStockOffer(reply);
		}
		const affirmationProduct = session.selectedProduct
			? session.lastProductList?.find(p => p.name === session.selectedProduct)
			: session.lastProductList?.length === 1
				? session.lastProductList[0]
				: undefined;
		if (affirmationProduct) {
			if (!session.selectedProduct) {
				session.selectedProduct = affirmationProduct.name;
			}
			const sessionVariantAff = session.selectedVariantName
				? affirmationProduct.variants.find(
						v => v.name === session.selectedVariantName,
					)
				: undefined;
			const relevantVariants = sessionVariantAff
				? [sessionVariantAff]
				: affirmationProduct.variants;
			const totalQtyAff = relevantVariants.reduce(
				(sum, v) => sum + v.totalQty,
				0,
			);
			const impliedQty = totalQtyAff === 1 ? 1 : undefined;
			const bareNumberQtyAff = /^\d+$/.test(normalizedText.trim())
				? parseInt(normalizedText.trim(), 10)
				: undefined;
			const inlineQtyMatch = /\b(\d+)\b/.exec(normalizedText);
			const inlineQty = inlineQtyMatch
				? parseInt(inlineQtyMatch[1], 10)
				: undefined;
			const pendingQty = session.pendingStockConfirmQty;
			if (pendingQty !== undefined) session.pendingStockConfirmQty = undefined;
			// "Sí" a "solo me quedan 16, ¿se las incluyo?": si no dice otra cifra, son
			// las ofrecidas, aunque el NLU haya puesto una cantidad por defecto.
			const effectiveQtyAff =
				pendingQty !== undefined &&
				!statesQuantityBesidesSelection(normalizedText, [])
					? pendingQty
					: (aiQuantity ?? bareNumberQtyAff ?? inlineQty ?? impliedQty ?? pendingQty);
			const variantForStock =
				sessionVariantAff ??
				(affirmationProduct.variants.length === 1
					? affirmationProduct.variants[0]
					: undefined);
			const availableStock = variantForStock
				? variantForStock.totalQty
				: totalQtyAff;
			const productForAffReply = sessionVariantAff
				? { ...affirmationProduct, variants: [sessionVariantAff] }
				: affirmationProduct;

			// Pide MÁS de lo disponible → NO agregar; informar y preguntar si quiere lo que
			// hay (igual que select_product/search). Un "sí" posterior lo agrega.
			if (
				effectiveQtyAff !== undefined &&
				availableStock !== undefined &&
				effectiveQtyAff > availableStock &&
				availableStock > 0
			) {
				session.pendingStockConfirmQty = availableStock;
				await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
				return this.openai
					.generateReply({
						userMessage: text,
						selectedProduct: productForAffReply,
						requestedQuantity: effectiveQtyAff,
						stockOnlyAvailable: availableStock,
						lastBotMessage: session.lastBotMessage,
						currency,
					})
					.catch(
						() =>
							`Por ahora solo tenemos ${availableStock}. ¿Le incluyo esas ${availableStock}?`,
					);
			}

			if (effectiveQtyAff) {
				addToCart(
					session,
					affirmationProduct,
					effectiveQtyAff,
					currency,
					sessionVariantAff,
				);
			}
			await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
			if (
				effectiveQtyAff &&
				variantForStock &&
				effectiveQtyAff <= variantForStock.totalQty
			) {
				return this.confirmAddedToCart(
					ctx,
					[
						{
							product: affirmationProduct,
							variant: variantForStock,
							quantity: effectiveQtyAff,
						},
					],
					currency,
				);
			}
			return this.openai
				.generateReply({
					userMessage: text,
					selectedProduct: productForAffReply,
					quantity: effectiveQtyAff,
					lastBotMessage: session.lastBotMessage,
					currency,
				})
				.catch(throwAiUnavailable);
		} else {
			return this.openai
				.generateReply({
					userMessage: text,
					intent: 'affirmation',
					lastBotMessage: session.lastBotMessage,
					products: session.lastProductList?.length
						? session.lastProductList
						: undefined,
					outOfStockProductName: session.outOfStockRagProductName,
					currency,
				})
				.catch(throwAiUnavailable);
		}
	};

	/**
	 * Extrae palabras clave de producto del texto del usuario para el fallback de búsqueda
	 * por título. Busca el primer término específico (longitud > 3, no en PRODUCT_FAMILY_WORDS)
	 * que siga a una palabra de categoría (aceite, cera, etc.), saltando preposiciones cortas.
	 * Ejemplo: "aceite de aguacate" → ["aguacate"]
	 */
	private extractProductTitleKeywords = (text: string): string[] => {
		const words = normalizeText(text).split(/\s+/);
		const keywords: string[] = [];
		for (let i = 0; i < words.length - 1; i++) {
			if (PRODUCT_FAMILY_WORDS.has(words[i])) {
				for (let j = i + 1; j <= Math.min(i + 3, words.length - 1); j++) {
					if (words[j].length > 3 && !PRODUCT_FAMILY_WORDS.has(words[j])) {
						keywords.push(words[j]);
						break;
					}
				}
			}
		}
		return [...new Set(keywords)];
	};

	/**
	 * Preguntas conversacionales/meta que NO son sobre productos, cotizaciones ni
	 * compras (identidad del bot, por qué dijo algo, capacidades, charla casual).
	 * Se delega por completo al modelo usando el system prompt principal y el
	 * historial: nada de búsqueda de producto ni RAG, así la respuesta es coherente.
	 */
	private handleIntentSmalltalk = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { text, session, knownCustomerName } = ctx;
		return this.openai
			.generateReply({
				awaitingReceipt: ctx.session.pendingPurchaseFlow?.step === 'awaiting_receipt',
				userMessage: text,
				intent: 'smalltalk',
				knownCustomerName,
				// Primer mensaje (ej. "¿esto es Manuarte?"): saludar cordialmente al inicio.
				isFirstInteraction: ctx.isFirstInteraction,
				askNameAndCity: ctx.awaitingNameAndCity,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
			})
			.catch(throwAiUnavailable);
	};

	/**
	 * El cliente pide hablar con una persona. Aquí solo se compone la despedida;
	 * el traspaso real lo ejecuta `doProcessAndReply`, que tras enviar esta
	 * respuesta pausa la IA para esta conversación con el mismo mecanismo que una
	 * intervención humana (`wa:ai-pause:*`). Nunca se le ofrecen productos ni
	 * recetas aquí: es un momento sensible de atención.
	 */
	private handleIntentHumanHandoff = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { text, session, knownCustomerName } = ctx;
		return this.openai
			.generateReply({
				userMessage: text,
				intent: 'human_handoff',
				knownCustomerName,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
			})
			.catch(
				() =>
					'Con gusto le comunico con una persona del equipo. Enseguida alguien lo atiende por aquí. 🙌',
			);
	};

	/** A partir de esta cantidad de señales de frustración en la sesión, la respuesta
	 *  al reclamo ofrece transferir con una persona del equipo en vez de seguir intentando. */
	private FRUSTRATION_HANDOFF_THRESHOLD = 3;

	/**
	 * El cliente expresa una queja/frustración con la atención (sin pedir un humano
	 * explícitamente). Primero intentamos ayudarlo nosotros; solo tras varias señales
	 * de frustración (FRUSTRATION_HANDOFF_THRESHOLD) ofrecemos pasarlo con una persona.
	 */
	private handleIntentComplaint = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { text, session, phoneNumber, knownCustomerName } = ctx;
		session.frustrationCount = (session.frustrationCount ?? 0) + 1;
		const escalateToHuman =
			session.frustrationCount >= this.FRUSTRATION_HANDOFF_THRESHOLD;
		await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
		return this.openai
			.generateReply({
				userMessage: text,
				intent: 'complaint',
				escalateToHuman,
				knownCustomerName,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
			})
			.catch(() =>
				escalateToHuman
					? 'Lamento mucho la molestia. Con gusto lo comunico con una persona del equipo para atenderlo mejor. 🙌'
					: 'Lamento que se sienta así. Cuénteme qué necesita y con gusto le ayudo a resolverlo.',
			);
	};

	/** Margen de score coseno bajo el cual dos FAQ se consideran "empatadas". */
	private FAQ_AMBIGUITY_MARGIN = 0.05;

	/**
	 * Detecta si los resultados FAQ son ambiguos: varias FAQ hermanas con score
	 * dentro de un margen pequeño del top que comparten un token de familia (ej.
	 * "velas"). Devuelve las etiquetas limpias de las opciones a distinguir, o
	 * null si hay un ganador claro o no pertenecen a la misma familia.
	 */
	private detectAmbiguousFaqOptions = (
		ragResults: Array<{ type: string; title: string; score: number }>,
	): string[] | null => {
		if (ragResults.length < 2 || ragResults[0].type !== 'faq') return null;

		const topScore = ragResults[0].score;
		const candidates = ragResults.filter(
			r => r.type === 'faq' && topScore - r.score <= this.FAQ_AMBIGUITY_MARGIN,
		);
		if (candidates.length < 2) return null;

		const STOPWORDS = new Set([
			'como',
			'cual',
			'cuales',
			'que',
			'los',
			'las',
			'del',
			'una',
			'uno',
			'para',
			'hacer',
			'hace',
			'hacen',
			'donde',
			'cuando',
			'porque',
			'por',
			'mas',
			'puedo',
			'puede',
			'necesito',
			'quiero',
			'tengo',
			'sobre',
			'este',
			'esta',
			'con',
		]);
		const tokenize = (title: string): Set<string> =>
			new Set(
				normalizeText(title.replace(/^faq\s*[-–]\s*/i, ''))
					.split(/\s+/)
					.filter(w => w.length > 3 && !STOPWORDS.has(w)),
			);

		const tokenSets = candidates.map(c => tokenize(c.title));
		// Token de familia: presente en TODOS los candidatos.
		const shared = [...tokenSets[0]].filter(tok =>
			tokenSets.every(s => s.has(tok)),
		);
		if (shared.length === 0) return null;

		return candidates.map(c =>
			c.title
				.replace(/^FAQ\s*[-–]\s*/i, '')
				.replace(/[¿?]/g, '')
				.trim(),
		);
	};

	private handleIntentGeneralQuestion = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { text, isFirstInteraction, session, countryInfo, aiSearchQuery } =
			ctx;

		// Recomendación entre los productos ya mostrados ("¿cuál me recomienda?"):
		// recomendar UNO de la lista activa. Se hace ANTES del RAG para que una FAQ
		// tangencial (rendimiento, moldes…) no secuestre la respuesta.
		if (
			ctx.aiRecommendFromList &&
			session.lastProductList &&
			session.lastProductList.length > 0
		) {
			const currency =
				countryInfo?.currency ?? session.lastCountryInfo?.currency ?? 'USD';
			return this.openai
				.generateReply({
					awaitingReceipt: ctx.session.pendingPurchaseFlow?.step === 'awaiting_receipt',
					userMessage: text,
					intent: 'recommend_from_list',
					recommendationOptions: session.lastProductList,
					currency,
					lastBotMessage: session.lastBotMessage,
					conversationHistory: session.conversationHistory,
				})
				.catch(
					() =>
						'De estas opciones, le recomendaría la base de glicerina transparente por su versatilidad. ¿Se la incluyo?',
				);
		}

		// Detectar si el usuario está preguntando por un producto distinto al contexto de sesión.
		// Si el mensaje menciona una palabra de categoría (aceite, cera…) junto a un cualificador
		// específico que NO aparece en lastRagDocTitle, se excluye el contexto de sesión para
		// evitar que el embedding quede sesgado hacia el producto anterior.
		let includeSessionContext = Boolean(session.lastRagDocTitle);
		if (includeSessionContext && session.lastRagDocTitle) {
			const lastDocNorm = normalizeText(session.lastRagDocTitle);
			const normalizedUserText = normalizeText(text);
			if (
				normalizedUserText.split(/\s+/).some(w => PRODUCT_FAMILY_WORDS.has(w))
			) {
				const lastDocSpecific = lastDocNorm
					.split(/\s+/)
					.filter(
						w =>
							w.length > 3 &&
							!PRODUCT_FAMILY_WORDS.has(w) &&
							!/^[a-z]{1,2}$/.test(w),
					);
				if (lastDocSpecific.length > 0) {
					const userMentionsLastProduct = lastDocSpecific.some(w =>
						normalizedUserText.includes(w),
					);
					if (!userMentionsLastProduct) {
						includeSessionContext = false;
						console.log(
							`[RAG] Product switch detected — dropping session context for query: "${text}"`,
						);
					}
				}
			}
		}

		// Construir ragQuery: si hay contexto de sesión válido (mismo producto), enriquecer
		// la búsqueda para resolver follow-ups cortos ("¿Qué certificaciones tiene?").
		// Si se detectó cambio de producto, usar solo el texto del usuario.
		const contextParts = includeSessionContext
			? [
					session.lastRagDocTitle,
					session.lastSearchQuery,
					(session.lastBotMessage ? truncateText(session.lastBotMessage, 150) : undefined),
				].filter((s): s is string => Boolean(s))
			: [];
		const normalizedText = normalizeRagQuery(text);
		// Si el clasificador resolvió el follow-up a una consulta concreta, usarla directo (sin ruido de contexto)
		const ragQuery = aiSearchQuery
			? normalizeRagQuery(aiSearchQuery)
			: contextParts.length > 0
				? `${contextParts.join(' ')} ${normalizedText}`
				: normalizedText;

		let ragContext: string | undefined;
		let ragType: 'faq' | 'datasheet' | undefined;
		let isFirstRagMention = false;
		let ragBaseTitle = '';
		// Umbral relajado para general_question: el intent classifier ya certificó que
		// la pregunta es FAQ/política, no búsqueda de producto. Un umbral más bajo (0.50)
		// cubre variaciones de vocabulario (ej: "empresas de mensajería" ≈ "transportadoras")
		// sin riesgo de falsos positivos en búsqueda de catálogo.
		const RAG_FAQ_THRESHOLD = 0.5;
		try {
			let ragResults: RagSearchResult[] = [];

			// El NLU marcó esta consulta como un tema canónico de FAQ. La recuperación
			// semántica es demasiado inestable para estos FAQ (el embedding es el centroide
			// de la pregunta + paráfrasis, y "dirección"/"tienda" empujan a FAQ vecinas), así
			// que la resolvemos por título — determinístico y confiable. La DECISIÓN de que
			// esto es una pregunta de ubicación la tomó el clasificador NLU, no el código.
			if (ctx.aiFaqTopic === 'store_location') {
				// El país sale del prefijo telefónico (igual que moneda y pagos), no del texto:
				// Ecuador → sede de Quito; Colombia (o país desconocido) → sede de Barranquilla.
				const isoCode =
					countryInfo?.isoCode ?? session.lastCountryInfo?.isoCode;
				const countryKeyword = isoCode === 'EC' ? 'ecuador' : 'colombia';
				const addressFaq = await this.ragDocService.searchByTitle([
					'ubicada',
					countryKeyword,
				]);
				if (addressFaq.length > 0) {
					console.log(
						`[RAG] NLU faqTopic=store_location — resolved address FAQ by title (${countryKeyword}): "${addressFaq[0].title}"`,
					);
					ragResults = addressFaq;
				}
			}

			if (ragResults.length === 0) {
				ragResults = await this.ragDocService.search(
					ragQuery,
					undefined,
					RAG_FAQ_THRESHOLD,
				);
			}

			// Si la búsqueda con contexto no retorna resultados y el ragQuery fue enriquecido,
			// reintentar con solo el texto del usuario. Esto cubre preguntas FAQ/generales en
			// sesiones donde lastRagDocTitle/lastBotMessage diluyeron el embedding.
			if (ragResults.length === 0 && ragQuery !== normalizedText) {
				console.log(
					`[RAG] Retrying with plain normalized text: "${normalizedText}"`,
				);
				ragResults = await this.ragDocService.search(
					normalizedText,
					undefined,
					RAG_FAQ_THRESHOLD,
				);
			}

			// Fallback FAQ-only con umbral relajado (0.38): seguro aquí porque el intent
			// classifier ya descartó que sea búsqueda de producto. Cubre variaciones de
			// vocabulario no capturadas por las paráfrasis (ej: "transportadoras" ≈ "mensajería").
			if (ragResults.length === 0) {
				console.log(
					`[RAG] Retrying FAQ-only search with relaxed threshold: "${normalizedText}"`,
				);
				ragResults = await this.ragDocService.searchFaqs(normalizedText);
			}

			// Si la búsqueda semántica no retorna resultados, intentar fallback por título.
			// Cubre documentos cuyo contenido está en otro idioma (ej: ficha técnica en inglés).
			if (ragResults.length === 0) {
				const titleKeywords = this.extractProductTitleKeywords(text);
				if (titleKeywords.length > 0) {
					ragResults = await this.ragDocService.searchByTitle(titleKeywords);
				}
			}

			// Guard anti-falso-positivo: si el cliente nombró un producto ESPECÍFICO
			// (palabra de familia + un calificador distintivo, ej. "aceite de RICINO"),
			// descartar cualquier documento RAG cuyo título NO contenga ese calificador.
			// La similitud coseno puede traer la ficha/FAQ de OTRO producto de la misma
			// familia por encima del umbral (ej. "ricino" → ficha de "romero", o "castor"
			// → FAQ "cera de arena"), lo que produce una respuesta segura pero EQUIVOCADA.
			// Sin documento, el modelo responde con conocimiento general, que es lo correcto
			// cuando no tenemos ficha del producto pedido.
			if (ragResults.length > 0) {
				const userWords = normalizeText(text).split(/\s+/);
				const userNamesProduct = userWords.some(w =>
					PRODUCT_FAMILY_WORDS.has(w),
				);
				const userQualifiers = userWords.filter(
					w => w.length > 3 && !PRODUCT_FAMILY_WORDS.has(w),
				);
				if (userNamesProduct && userQualifiers.length > 0) {
					const titleNorm = normalizeText(ragResults[0].title);
					const titleHasQualifier = userQualifiers.some(w =>
						titleNorm.includes(w),
					);
					if (!titleHasQualifier) {
						console.log(
							`[RAG] Discarding unrelated doc "${ragResults[0].title}" — user named a specific product (${userQualifiers.join(', ')}) not present in the doc title`,
						);
						ragResults = [];
					}
				}
			}

			// Cuando la búsqueda con contexto devuelve un DATASHEET pero el mensaje actual no
			// menciona palabras específicas del título de ese documento, es probable que el
			// resultado sea un falso positivo por contaminación del ragQuery con el contexto
			// del producto anterior (ej: sesión sobre aceite de ricino → cliente pregunta
			// "¿dónde están ubicados?" → RAG devuelve la ficha del ricino).
			// En ese caso buscar FAQs con el texto limpio y preferirlas si tienen mayor score.
			if (
				ragResults.length > 0 &&
				ragResults[0].type === 'datasheet' &&
				ragQuery !== normalizedText
			) {
				const datasheetTitleNorm = normalizeText(ragResults[0].title);
				const titleSpecificWords = datasheetTitleNorm
					.split(/\s+/)
					.filter(w => w.length > 3 && !PRODUCT_FAMILY_WORDS.has(w));
				const userTextNorm = normalizeText(text);
				const userRelatedToDatasheet = titleSpecificWords.some(w =>
					userTextNorm.includes(w),
				);
				if (!userRelatedToDatasheet) {
					try {
						const faqOverride =
							await this.ragDocService.searchFaqs(normalizedText);
						if (faqOverride.length > 0) {
							// When the datasheet is context-polluted and user isn't asking about
							// that product, always prefer any FAQ over the datasheet (don't compare
							// scores — a low-score FAQ is still more relevant than an unrelated datasheet).
							console.log(
								`[RAG] Context-polluted datasheet replaced by FAQ: "${faqOverride[0].title}" (score: ${faqOverride[0].score.toFixed(3)})`,
							);
							ragResults = faqOverride;
						} else {
							// No FAQ found — clear the polluted result so model doesn't hallucinate
							console.log(
								`[RAG] Context-polluted datasheet cleared; no FAQ found for "${normalizedText}"`,
							);
							ragResults = [];
						}
					} catch {
						ragResults = [];
					}
				}
			}

			// Filtro de dominancia FAQ: si la consulta empata con varias FAQ hermanas
			// (ej. "necesito hacer velas" → arena, gel, molde…), preguntar para aclarar
			// en vez de adivinar una variante. No setear lastRagDocTitle ni hacer el DB
			// lookup, para no contaminar el contexto del siguiente turno.
			const faqOptions = this.detectAmbiguousFaqOptions(ragResults);
			if (faqOptions) {
				console.log(
					`[RAG] Close FAQ matches for "${text}" → letting model answer-or-clarify among: ${faqOptions.join(' | ')}`,
				);
				// En vez de FORZAR una pregunta de aclaración, le damos al modelo el contenido
				// de las FAQ candidatas y dejamos que él decida: si la pregunta mapea claramente
				// a una, la responde; si es genuinamente ambigua, pide que precisen. Esto evita
				// pedir aclaraciones innecesarias en preguntas específicas (ej. "¿cuántas velas
				// con 1 kilo?") sin perder la aclaración en consultas vagas (ej. "necesito hacer velas").
				const ambiguousFaqContext = this.ragDocService.formatContext(
					ragResults.filter(r => r.type === 'faq').slice(0, 3),
				);
				return this.openai
					.generateReply({
						awaitingReceipt: ctx.session.pendingPurchaseFlow?.step === 'awaiting_receipt',
						userMessage: text,
						intent: 'general_question',
						faqClarificationOptions: faqOptions,
						ragContext: ambiguousFaqContext,
						lastBotMessage: session.lastBotMessage,
						conversationHistory: session.conversationHistory,
					})
					.catch(
						() =>
							'¿Me cuenta un poco más sobre lo que necesita para orientarle mejor?',
					);
			}

			if (ragResults.length > 0) {
				const isFaqResult = ragResults[0].type === 'faq';
				// Para FAQ con ganador claro, usar SOLO la FAQ top: evita que el modelo
				// mezcle varias FAQ distintas. Las datasheets mantienen el top-K.
				const contextResults = isFaqResult ? [ragResults[0]] : ragResults;
				ragContext = this.ragDocService.formatContext(contextResults);
				if (isFaqResult && /horario/i.test(ragContext)) {
					ragContext += `\n\n${calendarNote(countryInfo?.isoCode === 'EC' ? 'EC' : 'CO')}`;
				}
				ragType = ragResults[0].type as 'faq' | 'datasheet';
				// Detectar si es la primera vez que el bot usa esta ficha en la conversación
				ragBaseTitle =
					(ragResults[0] as { title?: string }).title?.replace(
						/ \[\d+\/\d+\]$/,
						'',
					) ?? '';
				// Verificar si el producto ya fue mencionado en el último mensaje del bot.
				// Cubre el caso donde el primer turno no encontró RAG (sin datos), pero el bot
				// respondió con conocimiento general mencionando el nombre del producto. En ese
				// caso lastRagDocTitle quedó vacío, pero el producto ya es conocido en la conv.
				const alreadyMentionedInLastMessage =
					Boolean(ragBaseTitle) &&
					Boolean(session.lastBotMessage) &&
					ragBaseTitle
						.split(/\s+/)
						.filter(w => w.length > 4)
						.some(w =>
							session.lastBotMessage!.toLowerCase().includes(w.toLowerCase()),
						);
				isFirstRagMention =
					Boolean(ragBaseTitle) &&
					ragBaseTitle !== session.lastRagDocTitle &&
					!alreadyMentionedInLastMessage;
				if (ragBaseTitle) session.lastRagDocTitle = ragBaseTitle;

				// Para resultados FAQ: forzar la plantilla sin preguntas de cierre (isFirstRagMention=false
				// activa "PROHIBIDO ABSOLUTO: No añadas ninguna pregunta al final"), y limpiar la lista
				// de productos obsoleta para que un "Sí" posterior no dispare productos no relacionados.
				if (ragResults[0].type === 'faq') {
					isFirstRagMention = false;
					if (!session.cart?.length) {
						session.lastProductList = undefined;
					}
				}
			}
		} catch (err) {
			console.error('[RAG] Error searching documents:', err);
		}

		// Limpiar el título del documento RAG (ej: "F.T. ACEITE ESENCIAL... MFM", "...MMTRR") para
		// obtener un nombre de producto usable en la búsqueda de BD.
		// El regex acepta hasta 10 letras para cubrir brand codes largos como "MMTRR" (5 letras).
		const cleanRagProductName = ragBaseTitle
			.replace(/^F\.T\.\s*/i, '')
			.replace(/\s+[A-Z]{2,10}$/, '')
			.trim();
		const ragProductToSearch = cleanRagProductName || ragBaseTitle;

		// Cuando RAG identifica un producto (DATASHEET), buscarlo también en la base de
		// datos para poblar session.lastProductList y session.selectedProduct. Esto permite
		// que en el siguiente turno ("Sí", "2 de 20 ml", etc.) el bot conozca las variantes
		// y stock disponibles sin necesidad de hacer otra búsqueda.
		// PROHIBIDO para FAQ: el título de una FAQ es una PREGUNTA temática (ej. "¿Qué tipo
		// de moldes debo usar?"), no un producto. Buscarlo en BD contamina la sesión con
		// productos incidentales (ej. moldes) que el cliente no pidió, y un mensaje vago
		// posterior ("dame una lista") terminaría mostrando ese producto. Las FAQ no fijan
		// producto seleccionado.
		if (
			ragType !== 'faq' &&
			ragContext &&
			ragBaseTitle &&
			session.lastSearchQuery !== ragProductToSearch
		) {
			try {
				const dbResult = await this.productSearchService.buildProductReply(
					normalizeText(ragProductToSearch),
					countryInfo,
					ragProductToSearch,
				);
				if (dbResult.products.length > 0) {
					session.lastProductList = dbResult.products;
					session.remainingProductList = dbResult.remainingProducts;
					session.awaitingMoreProducts = dbResult.remainingProducts.length > 0;
					session.lastSearchQuery = ragProductToSearch;
					if (countryInfo) session.lastCountryInfo = countryInfo;
					if (dbResult.products.length === 1) {
						session.selectedProduct = dbResult.products[0].name;
					}
					// Detectar si el producto buscado está sin stock o no aparece entre los resultados.
					// Se guarda en sesión para que el handler de "Sí" lo informe al cliente.
					if (dbResult.outOfStockProductName) {
						session.outOfStockRagProductName = dbResult.outOfStockProductName;
					} else {
						const reqWords = normalizeText(ragProductToSearch)
							.split(/\s+/)
							.filter(w => w.length > 4);
						const exactInList =
							reqWords.length > 0 &&
							dbResult.products.some(p => {
								const pNorm = normalizeText(p.name);
								return reqWords.every(w => pNorm.includes(w));
							});
						session.outOfStockRagProductName = exactInList
							? undefined
							: ragProductToSearch;
					}
					console.log(
						`[RAG] DB product lookup for "${ragProductToSearch}": found ${dbResult.products.length} product(s)` +
							(session.outOfStockRagProductName
								? ` (not available: ${session.outOfStockRagProductName})`
								: ''),
					);
				}
			} catch (err) {
				console.error('[RAG] Error looking up product in DB:', err);
			}
		}

		// Si no hubo ficha/FAQ (ragContext vacío) pero el cliente nombró un producto/ingrediente
		// (palabra de familia: aceite, cera, etc.), permitir responder con conocimiento general
		// en vez de disculparse por falta de información.
		const userNamesProduct = normalizeText(text)
			.split(/\s+/)
			.some(w => PRODUCT_FAMILY_WORDS.has(w));
		const isProductInfoQuestion = !ragContext && userNamesProduct;

		const reply = await this.openai
			.generateReply({
				awaitingReceipt: ctx.session.pendingPurchaseFlow?.step === 'awaiting_receipt',
				userMessage: text,
				intent: 'general_question',
				isFirstInteraction,
				knownCustomerName: ctx.knownCustomerName,
				askNameAndCity: ctx.awaitingNameAndCity,
				ragContext,
				ragType,
				lastBotMessage: session.lastBotMessage,
				isFirstRagMention,
				isProductInfoQuestion,
				conversationHistory: session.conversationHistory,
			})
			.catch(throwAiUnavailable);

		// La dirección va siempre completa: el modelo la resumía en "Barranquilla"
		const address = /^Dirección: (.+)$/m.exec(ragContext ?? '')?.[1];
		const compact = (s: string) => normalizeText(s).replace(/[^a-z0-9]/g, '');
		if (
			ctx.aiFaqTopic === 'store_location' &&
			address &&
			!compact(reply).includes(compact(address.split(',').slice(0, 2).join(''))) &&
			// "¿Hacen envíos a Cartagena?" también llega con este tema y no pide la dirección
			/ubicad|encuentra|estamos en|sede|tienda fisica|direccion/.test(normalizeText(reply))
		) {
			return `${stripClosingQuestion(reply)}\n\nLa dirección es ${address}`;
		}

		// Sin FAQ ni ficha, Gema respondió con conocimiento general o se disculpó.
		// Se registra para que el panel y el informe muestren lo que la base de
		// respuestas no cubre: es la materia prima para ampliar las FAQ.
		if (!ragContext) {
			this.logService
				.logQuery({
					phoneNumber: ctx.phoneNumber,
					botPhoneNumberId: ctx.botPhoneNumberId,
					rawText: text,
					searchTerms: [],
					productFound: false,
					suggestionsShown: false,
					replyText: reply,
					countryPrefix: null,
					queryType: 'general_question',
				})
				.catch(err =>
					console.error('[WhatsApp Agent] Error saving question log:', err),
				);
		}

		return reply;
	};

	private handleIntentProductFollowup = async (
		ctx: IntentContext,
	): Promise<string> => {
		const {
			session,
			text,
			normalizedText,
			countryInfo,
			aiQuantity,
			aiVariantHint,
		} = ctx;
		const selectedProductEntry = session.lastProductList?.find(
			p => p.name === session.selectedProduct,
		);
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
		// Si el cliente expresa un peso (en variantHint o en el texto), resolver la
		// variante por peso y usar las unidades calculadas como cantidad.
		const requestedMeasureFollowup =
			detectRequestedMeasure(aiVariantHint ?? '') ??
			detectRequestedMeasure(normalizedText);
		const weightResolvedFollowup =
			selectedProductEntry && requestedMeasureFollowup !== null
				? resolveVariantByMeasure(
						selectedProductEntry.variants,
						requestedMeasureFollowup,
					)
				: null;

		const sessionVariant = weightResolvedFollowup
			? weightResolvedFollowup.variant
			: selectedProductEntry && session.selectedVariantName
				? selectedProductEntry.variants.find(
						v => v.name === session.selectedVariantName,
					)
				: selectedProductEntry && aiVariantHint
					? (resolveVariant(
							selectedProductEntry,
							aiVariantHint,
							normalizedText,
						) ?? undefined)
					: undefined;
		if (
			selectedProductEntry &&
			sessionVariant &&
			(weightResolvedFollowup || !session.selectedVariantName)
		) {
			session.selectedVariantName = sessionVariant.name;
		}
		const productForReply =
			selectedProductEntry && sessionVariant
				? { ...selectedProductEntry, variants: [sessionVariant] }
				: selectedProductEntry;
		if (selectedProductEntry) {
			const totalQtyFollowup = (
				sessionVariant ? [sessionVariant] : selectedProductEntry.variants
			).reduce((sum, v) => sum + v.totalQty, 0);
			const bareNumberQtyFollowup = /^\d+$/.test(normalizedText.trim())
				? parseInt(normalizedText.trim(), 10)
				: undefined;
			const effectiveQtyFollowup = weightResolvedFollowup
				? weightResolvedFollowup.units * Math.max(1, aiQuantity ?? 1)
				: (aiQuantity ??
					bareNumberQtyFollowup ??
					(totalQtyFollowup === 1 ? 1 : undefined));

			const cappedQtyFollowup =
				effectiveQtyFollowup !== undefined
					? Math.min(effectiveQtyFollowup, totalQtyFollowup)
					: undefined;
			const requestedQtyFollowup =
				effectiveQtyFollowup !== undefined &&
				cappedQtyFollowup !== undefined &&
				cappedQtyFollowup < effectiveQtyFollowup
					? effectiveQtyFollowup
					: undefined;

			if (cappedQtyFollowup && !requestedQtyFollowup) {
				addToCart(
					session,
					selectedProductEntry,
					cappedQtyFollowup,
					currency,
					sessionVariant,
				);
				const addedVariant =
					sessionVariant ??
					(selectedProductEntry.variants.length === 1
						? selectedProductEntry.variants[0]
						: undefined);
				if (addedVariant) {
					return this.confirmAddedToCart(
						ctx,
						[
							{
								product: selectedProductEntry,
								variant: addedVariant,
								quantity: cappedQtyFollowup,
							},
						],
						currency,
					);
				}
			}
			return this.openai
				.generateReply({
					userMessage: text,
					selectedProduct: productForReply,
					lastBotMessage: session.lastBotMessage,
					quantity: cappedQtyFollowup,
					requestedQuantity: requestedQtyFollowup,
					currency,
				})
				.catch(throwAiUnavailable);
		} else {
			return this.openai
				.generateReply({
					userMessage: text,
					selectedProduct: productForReply,
					lastBotMessage: session.lastBotMessage,
					quantity: aiQuantity,
					currency,
				})
				.catch(throwAiUnavailable);
		}
	};

	/**
	 * El cliente desiste del pedido ("ya no voy a llevar nada"), o quitó lo último
	 * que tenía. Se vacía el pedido y se cierran el pago y la cotización abiertos,
	 * y se le contesta como lo haría una persona (no como un aviso de sistema).
	 * `cartBefore`: el pedido antes del cambio, cuando ya se vació en este turno.
	 */
	private cancelOrder = async (
		ctx: IntentContext,
		cartBefore?: CartItem[],
		/** order_complete también llega aquí con una oferta abierta: nunca cancela el pedido */
		intent: 'cancel_order' | 'order_complete' = 'cancel_order',
	): Promise<string> => {
		const { session } = ctx;
		// "No, mejor no" a "solo me quedan 6, ¿se los incluyo?" rechaza ESA oferta. El NLU
		// lo lee como desistir de todo y se borraba el pedido entero. Con una oferta abierta
		// solo se cancela si dijo que ya no quiere nada; si no es claro, el pedido se queda.
		if (
			!cartBefore &&
			(session.pendingStockConfirmQty !== undefined ||
				session.pendingChoiceQty ||
				session.presentationAsked) &&
			!(
				intent === 'cancel_order' &&
				(await this.openai.cancelsWholeOrder(
					ctx.text,
					session.lastBotMessage ?? '',
				))
			)
		) {
			// Lo que rechazó deja de ser de lo que se habla: "2 ceras apf" después de decir
			// que no a la de palma se tomaba como esa misma, sin preguntar cuál
			if (session.pendingStockConfirmQty !== undefined) {
				session.lastProductList = undefined;
				session.selectedProduct = undefined;
				session.selectedVariantName = undefined;
			}
			session.pendingStockConfirmQty = undefined;
			session.pendingStockInCart = undefined;
			session.pendingChoiceQty = null;
			session.presentationAsked = undefined;
			const paying = session.pendingPurchaseFlow?.step === 'awaiting_receipt';
			const hasOrder =
				(session.cart?.length ?? 0) > 0 ||
				(session.pendingPurchaseFlow?.items?.length ?? 0) > 0;
			if (paying) {
				return `${pickVariant(['Listo, eso no se lo sumo; lo demás queda igual.', 'Claro, sin problema. Lo demás queda como estaba.'])} ${receiptReminder()}`;
			}
			return hasOrder
				? pickVariant([
						'Listo, eso no se lo incluyo; lo demás queda igual. ¿Le ayudo con algo más?',
						'Claro, sin problema. Lo demás queda como estaba. ¿Necesita algo más?',
					])
				: pickVariant([
						'Claro, sin problema. ¿Le ayudo con otra cosa?',
						'Listo, no se preocupe. ¿Busca algo más?',
					]);
		}
		const dropped = cartBefore ?? (session.cart ?? []).map(i => ({ ...i }));
		session.cart = [];
		session.pendingPurchaseFlow = null;
		session.pendingQuoteFlow = null;
		session.pendingChoiceQty = null;
		session.pendingPresentationChoice = null;
		session.pendingStockConfirmQty = undefined;
		session.pendingStockInCart = undefined;
		session.lastQuoteId = undefined;
		session.lastQuoteSerial = undefined;
		session.quotedCart = undefined;
		session.openOrder = undefined;
		session.checkoutAfterAnswer = undefined;
		return this.openai
			.writeOrderChangeReply({
				userMessage: ctx.text,
				changes: describeCartDiff(dropped, []),
				issues: [],
				emptied: true,
				payment: 'qr',
				honorific: session.customerHonorific,
				lastBotMessage: session.lastBotMessage ?? undefined,
			})
			.catch(
				() => 'Entendido, no hay problema. Si más adelante necesita algo, aquí estamos.',
			);
	};

	/**
	 * Mensaje de texto con un pago abierto (QR, link o Nequi ya enviados). Devuelve
	 * null cuando el intent sigue su camino normal (pregunta, búsqueda, asesor…).
	 * - Cambio de medio de pago (slot paymentMethod): se envía ese medio.
	 * - Cambio al pedido: el pago abierto tiene el total viejo, así que se cierra
	 *   y se arma de nuevo con el pedido actualizado.
	 * - Confirmaciones sueltas ("ok", "ya le envío el comprobante"): se recuerda
	 *   el comprobante, en vez de que affirmation retome un producto viejo.
	 */
	private handleWhileAwaitingReceipt = async (
		ctx: IntentContext,
		intent: string,
	): Promise<string | null> => {
		const { session, countryInfo } = ctx;
		const flow = session.pendingPurchaseFlow!;
		const isoCode =
			session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO';
		const currency =
			session.lastCountryInfo?.currency ??
			countryInfo?.currency ??
			flow.currency ??
			'COP';
		const reminder = receiptReminder();

		if (intent === 'purchase_intent') {
			const method = ctx.aiPaymentMethod;
			if (method === 'card' || method === 'nequi') {
				const reply = await this.flowsService.paymentMethodReply(
					flow,
					method,
					isoCode,
					currency,
				);
				if (reply) return reply;
			}
			return `Puede pagar con los datos que le pasé (Ref: ${flow.paymentRef}). ${reminder}`;
		}

		if (intent === 'cancel_order') return this.cancelOrder(ctx);

		// "Sí" a "solo me quedan 4, ¿se las incluyo?" con el pago abierto: es un cambio
		// al pedido, no un "listo, ya pago".
		const acceptsOffer =
			intent === 'affirmation' && session.pendingStockConfirmQty !== undefined;
		if (
			intent === 'edit_cart' ||
			intent === 'multi_product_add' ||
			acceptsOffer
		) {
			this.loadOrderBeingPaid(session);
			const before = this.cartSignature(session.cart);
			const cartBefore = (session.cart ?? []).map(i => ({ ...i }));
			const rawEditReply = acceptsOffer
				? await this.handleIntentAffirmation(ctx)
				: intent === 'edit_cart'
					? await this.handleIntentEditCart(ctx)
					: await this.handleIntentMultiProductAdd(ctx);
			const editReply = ctx.answeredStockOffer
				? withoutStockOffer(rawEditReply)
				: rawEditReply;
			// Sin cambio (quedó una pregunta, como elegir presentación): el pago sigue
			// abierto hasta que responda.
			if (this.cartSignature(session.cart) === before) return editReply;

			// Quitó todo: no hay nada que pagar. Se cierra el pago y se le dice.
			if (!session.cart?.length) return this.cancelOrder(ctx, cartBefore);

			// El QR va con lo que sí cambió; lo que falta por definir se pregunta debajo
			const payment = await this.resendPayment(ctx, cartBefore);
			return [payment, ctx.pendingText].filter(Boolean).join('\n\n');
		}

		if (
			intent === 'affirmation' ||
			intent === 'order_complete' ||
			intent === 'unknown'
		) {
			return `${pickVariant(['Perfecto, quedo pendiente.', 'Listo.', 'Con gusto.'])} ${reminder}`;
		}

		if (intent === 'general_question' || intent === 'smalltalk') {
			const answer =
				intent === 'general_question'
					? await this.handleIntentGeneralQuestion(ctx)
					: await this.handleIntentSmalltalk(ctx);
			// La respuesta se redacta con awaitingReceipt: sin pregunta de cierre ni
			// mención del pago, así el recordatorio va una sola vez y al final.
			return `${answer}\n\n${reminder}`;
		}

		return null;
	};

	/** Rehace el pago abierto con el pedido como quedó y le dice al cliente qué cambió. */
	private resendPayment = async (
		ctx: Pick<
			IntentContext,
			| 'session'
			| 'phoneNumber'
			| 'botPhoneNumberId'
			| 'text'
			| 'countryInfo'
			| 'editIssues'
		>,
		cartBefore: CartItem[],
	): Promise<string> => {
		const { session, countryInfo } = ctx;
		const flow = session.pendingPurchaseFlow!;
		const isoCode =
			session.lastCountryInfo?.isoCode ?? countryInfo?.isoCode ?? 'CO';
		const currency =
			session.lastCountryInfo?.currency ??
			countryInfo?.currency ??
			flow.currency ??
			'COP';
		const cart = session.cart ?? [];
		// Los datos del cliente ya están confirmados: no se le vuelven a pedir.
		// Se rehace el pago con el pedido nuevo, en el mismo medio que tenía
		// (tarjeta o Nequi) o con un QR nuevo, y se le muestra lo que quedó.
		const previousMethod = flow.paymentMethod;
		flow.preferredPaymentMethod =
			previousMethod === 'BOLD' || previousMethod === 'PAYPHONE'
				? 'card'
				: previousMethod === 'NEQUI'
					? 'nequi'
					: undefined;
		flow.items = cart.map(i => ({ ...i }));
		flow.total = flow.items.reduce(
			(sum, i) =>
				sum + (i.unitPrice ? parseFloat(i.unitPrice) * i.quantity : 0),
			0,
		);
		flow.currency = currency;
		flow.paymentLink = undefined;
		// La cotización ya no corresponde al pedido.
		session.lastQuoteId = undefined;
		session.lastQuoteSerial = undefined;

		const lines = flow.items
			.map(i => {
				const name = i.variantName
					? `${i.productName} ${i.variantName}`
					: i.productName;
				const sub = i.unitPrice
					? ` = ${formatPrice(String(parseFloat(i.unitPrice) * i.quantity), currency)}`
					: '';
				return `- ${i.quantity}x ${name}${sub}`;
			})
			.join('\n');
		// La frase la redacta el modelo con los datos de lo que cambió (y lo que
		// no se pudo): con un texto fijo sonaba a aviso de un panel. El pedido, el
		// total y el QR o el link los pone el código debajo.
		const payment: 'qr' | 'card' | 'nequi' | 'transfer_data' =
			flow.preferredPaymentMethod === 'card'
				? 'card'
				: flow.preferredPaymentMethod === 'nequi'
					? 'nequi'
					: isoCode === 'CO'
						? 'qr'
						: 'transfer_data';
		const opening = await this.openai
			.writeOrderChangeReply({
				userMessage: ctx.text,
				changes: describeCartDiff(cartBefore, cart),
				issues: ctx.editIssues ?? [],
				emptied: false,
				payment,
				honorific: session.customerHonorific,
				lastBotMessage: session.lastBotMessage ?? undefined,
			})
			.catch(
				() =>
					'Listo, ya le hice el cambio. Le paso los datos de pago con el total nuevo; por favor use estos y no los anteriores.',
			);
		return this.flowsService.presentPayment({
			flow,
			session,
			phoneNumber: ctx.phoneNumber,
			botPhoneNumberId: ctx.botPhoneNumberId,
			isoCode,
			currency,
			// En Ecuador los datos de transferencia ya traen el pedido: no se repite.
			intro: payment === 'transfer_data' ? opening : `${opening}\n\n${lines}`,
		});
	};

	/** Huella del carrito para saber si un turno lo modificó. */
	private cartSignature = (cart: CartItem[] | undefined): string =>
		JSON.stringify(
			(cart ?? []).map(i => [i.productVariantId ?? i.productId, i.quantity]),
		);

	private handleIntentEditCart = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, text, countryInfo, aiReasoning, aiChanges } = ctx;

		console.log(
			`[WhatsApp Agent] === EDIT_CART HANDLER === reasoning: "${aiReasoning}", changes: ${JSON.stringify(aiChanges)}`,
		);

		const showCartSecondary =
			ctx.secondaryIntent?.intent === 'show_cart'
				? { secondaryQuestion: 'ver el resumen del pedido' }
				: {};
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

		if (aiChanges?.length) {
			await this.restoreRequestedNames(ctx, session.cart ?? [], aiChanges);
			await this.linkSwaps(ctx, session.cart ?? [], aiChanges);
			this.markImpliedRemovals(ctx, session.cart ?? [], aiChanges);
		}

		// Ambigüedad de presentación en una corrección por peso: "que sean 10 kilos"
		// sobre un ítem que se vende por KILO y también en bloque/caja. Si el cliente
		// no especifica la forma y el peso llega al umbral, preguntar en vez de asumir
		// (10 unidades de a kilo ≠ 1 bloque de 10 kilos). Solo el caso 'set' de un
		// único cambio; el resto conserva el comportamiento actual.
		if (aiChanges && aiChanges.length === 1) {
			const ch = aiChanges[0];
			const requestedGrams = ch.weightText
				? detectRequestedWeightGrams(ch.weightText)
				: null;
			const pref = classifyPresentationPreference(
				ch.variant ?? ch.weightText ?? ctx.normalizedText,
			);
			if (
				ch.action === 'set' &&
				!ch.variant &&
				!pref &&
				requestedGrams !== null &&
				requestedGrams >= PRESENTATION_AMBIGUITY_MIN_GRAMS &&
				requestedGrams % 1000 === 0
			) {
				const item = this.resolveCartItem(session.cart ?? [], ch);
				if (item && parseVariantWeightGrams(item.variantName ?? '') === 1000) {
					let productEntry = (session.lastProductList ?? []).find(
						p => normalizeText(p.name) === normalizeText(item.productName),
					);
					// El producto puede no estar en la lista activa (ej. se agregó por peso
					// en un turno anterior): buscarlo en BD para ver todas sus presentaciones.
					if (!productEntry) {
						const search = await this.productSearchService.buildProductReply(
							normalizeText(item.productName),
							countryInfo ?? session.lastCountryInfo ?? null,
							item.productName,
						);
						productEntry =
							search.products.find(
								p => normalizeText(p.name) === normalizeText(item.productName),
							) ?? (search.productFound ? search.products[0] : undefined);
					}
					if (productEntry) {
						const wp = resolveWeightedPresentation(
							productEntry.variants,
							requestedGrams,
						);
						if (wp.mode === 'ambiguous') {
							return this.askPresentationChoice(
								session,
								ctx.phoneNumber,
								ctx.botPhoneNumberId,
								productEntry,
								requestedGrams,
								wp,
								currency,
								'edit',
								item.productVariantId,
							);
						}
						// Sin presentación a granel en stock: si existe en catálogo pero está
						// agotada aquí, informar y ofrecer los kilos sueltos.
						const inStockBulk = productEntry.variants.some(
							v => (parseVariantWeightGrams(v.name) ?? 0) > 1000,
						);
						const kiloV = productEntry.variants.find(
							v => parseVariantWeightGrams(v.name) === 1000,
						);
						if (!inStockBulk && kiloV) {
							const stockIds =
								countryInfo?.stockIds ??
								session.lastCountryInfo?.stockIds ??
								[];
							const full =
								await this.productSearchService.getVariantsWithStock(
									productEntry.productId,
									stockIds,
								);
							const catalogBulk = full
								.filter(v => (parseVariantWeightGrams(v.name) ?? 0) > 1000)
								.sort(
									(a, b) =>
										(parseVariantWeightGrams(b.name) ?? 0) -
										(parseVariantWeightGrams(a.name) ?? 0),
								)[0];
							if (catalogBulk) {
								return this.offerKiloForUnavailableBulk(
									session,
									ctx.phoneNumber,
									ctx.botPhoneNumberId,
									productEntry,
									requestedGrams,
									kiloV,
									catalogBulk.name,
									currency,
									'edit',
									item.productVariantId,
									undefined,
									ctx.isFirstInteraction,
								);
							}
						}
					}
				}
			}
		}

		// Sin cambios estructurados del NLU → pedir aclaración honesta, nunca adivinar
		if (!aiChanges || aiChanges.length === 0) {
			return this.openai
				.generateReply({
					userMessage: text,
					intent: 'edit_cart',
					cart: session.cart,
					currency,
					editOutcomeNotes: [
						'No se pudo determinar qué cambio quiere hacer el cliente. NO confirmes ninguna actualización: pregunta amablemente qué desea cambiar de su pedido.',
					],
					...showCartSecondary,
				})
				.catch(() => '¿Qué desea cambiar de su pedido?');
		}

		// Respuesta a "solo me quedan 16, ¿se las incluyo?" que el NLU leyó como
		// agregar el producto: sin un número en el mensaje, la cantidad es la que se
		// ofreció, no la que adivinó el NLU (con "sí, déjeme esas" llegó a poner 1).
		// Si dice otra cifra ("sí, pero solo 10") vale esa. Y como ese producto no
		// está en el pedido, un "cambiar cantidad" del NLU se trata como agregarlo:
		// si no, la búsqueda por nombre caía en otro ítem parecido (otra fragancia).
		let answeredStockOffer = false;
		const pendingStock = session.pendingStockConfirmQty;
		const offered = aiChanges.length === 1 ? aiChanges[0] : undefined;
		const offeredInCart =
			!!session.selectedProduct &&
			(session.cart ?? []).some(i => i.productName === session.selectedProduct);
		if (
			pendingStock !== undefined &&
			session.selectedProduct &&
			offered?.product &&
			(offered.action === 'new' ||
				((offered.action === 'set' || offered.action === 'increase') &&
					!offeredInCart)) &&
			matchesRequestedProduct(offered.product, session.selectedProduct)
		) {
			const statedQty = statesQuantityBesidesSelection(ctx.normalizedText, []);
			aiChanges[0] = {
				...offered,
				action: 'new',
				cartIndex: undefined,
				quantity: statedQty ? (offered.quantity ?? pendingStock) : pendingStock,
				weightText: statedQty ? offered.weightText : undefined,
				variant: session.selectedVariantName ?? offered.variant,
			};
			session.pendingStockConfirmQty = undefined;
			session.pendingStockInCart = undefined;
			answeredStockOffer = true;
			ctx.answeredStockOffer = true;
		}

		// La oferta era sobre algo que ya lleva ("solo me quedan 7 más, ¿se las sumo?").
		const pendingInCart = session.pendingStockInCart;
		if (
			pendingStock !== undefined &&
			pendingInCart &&
			!answeredStockOffer &&
			offered &&
			(offered.action === 'new' ||
				offered.action === 'set' ||
				offered.action === 'increase')
		) {
			const cart = session.cart ?? [];
			const item = cart.find(i => i.productVariantId === pendingInCart.variantId);
			const target =
				offered.action === 'new'
					? this.findBestCartItemMatch(cart, offered.product, undefined, true)
					: this.resolveCartItem(cart, offered);
			if (item && target === item) {
				const states = statesQuantityBesidesSelection(ctx.normalizedText, []);
				const left = pendingStock - pendingInCart.quantity;
				const base = {
					...offered,
					cartIndex: cart.indexOf(item) + 1,
					product: cartItemLabel(item),
				};
				if (!states) {
					aiChanges[0] = {
						...base,
						action: 'set',
						quantity: pendingStock,
						weightText: undefined,
						variant: undefined,
					};
				} else if (pendingInCart.mode === 'set') {
					aiChanges[0] = { ...base, action: 'set' };
				} else if ((offered.quantity ?? 0) <= left) {
					// "Solo 5" a "me quedan 7 más": son 5 más, no 5 en total
					aiChanges[0] = { ...base, action: 'increase' };
				}
				session.pendingStockConfirmQty = undefined;
				session.pendingStockInCart = undefined;
				answeredStockOffer = true;
				ctx.answeredStockOffer = true;
			}
		}

		// Snapshot de cantidades ANTES de aplicar, para poder revertir cambios de
		// arrastre (ítems que el NLU tocó pero el mensaje actual no menciona).
		const cartSnapshot = (session.cart ?? []).map(i => ({
			item: i,
			qty: i.quantity,
		}));
		const orderBefore = (session.cart ?? []).map(i => ({ ...i }));

		// Aplicar todos los cambios en orden, acumulando el resultado real de cada uno
		const results: CartChangeResult[] = [];
		for (const change of aiChanges) {
			try {
				results.push(
					await this.applyCartChange(
						session,
						change,
						currency,
						countryInfo,
						ctx.normalizedText,
					),
				);
			} catch (err) {
				if (err instanceof AiUnavailableError) throw err;
				console.error('[WhatsApp Agent] Error applying cart change:', err);
				results.push({
					change,
					status: 'no_op',
					note: 'error interno al aplicar el cambio',
				});
			}
		}

		// Recuperación de cambios que requieren búsqueda en BD: adds fuera de la
		// lista activa, cambios de presentación y arrastres del NLU detectados
		for (const result of results) {
			if (result.status !== 'needs_search') continue;
			try {
				if (result.mentionMismatch) {
					this.reinterpretMismatchedChange(result, results, session, ctx);
					if (result.status === 'needs_search' && !result.mentionMismatch) {
						await this.recoverNewProductAdd(
							result,
							session,
							currency,
							countryInfo,
							ctx.normalizedText,
						);
					}
				} else if (result.change.replaces) {
					await this.applySwap(result, results, session, currency, countryInfo, ctx.normalizedText);
				} else if (result.variantSwitch) {
					await this.recoverVariantSwitch(
						result,
						session,
						currency,
						countryInfo,
					);
					if (result.unknownVariant) {
						await this.switchToSibling(result, results, session, currency, countryInfo);
					}
				} else {
					await this.recoverNewProductAdd(
						result,
						session,
						currency,
						countryInfo,
						ctx.normalizedText,
					);
				}
			} catch (err) {
				if (err instanceof AiUnavailableError) throw err;
				console.error('[WhatsApp Agent] Error recovering cart change:', err);
				result.status = 'no_op';
				result.note = 'error interno al aplicar el cambio';
			}
		}

		// Más de una cosa sin resolver: se le cuentan todas. Preguntando solo por la
		// primera, las demás se perdían sin que el cliente lo supiera.
		const unresolved = results.flatMap(r => {
			if (r.change.action !== 'new' || !isFailedAdd(r)) return pendingFromResult(r);
			if (this.isSpuriousFailure(r, results, ctx)) return [];
			const name = r.change.product!;
			return r.status === 'no_op'
				? [{ kind: 'soldOut' as const, name: spokenName(name) }]
				: [{ kind: 'notFound' as const, hint: name }];
		});
		// Con uno solo sin resolver también: si algo más sí entró, se dice qué, y lo que
		// falta queda pendiente para no cobrar sin eso.
		if (unresolved.length > 1 || (unresolved.length === 1 && results.some(r => r.status === 'applied'))) {
			return this.reportOrder(ctx, {
				before: orderBefore,
				pending: unresolved,
				notes: results.flatMap(r => {
					const name = spokenName(r.itemLabel ?? r.change.product ?? '');
					if (r.noMoreStock) {
						return [noMoreOf(session, r.itemLabel ?? name, r.oldQuantity ?? 0)];
					}
					if (r.status === 'not_found') return [`En su pedido no va ${name}.`];
					const isSilent =
						r.status !== 'no_op' ||
						isFailedAdd(r) ||
						pendingFromResult(r).length > 0 ||
						/sin cambios/.test(r.note ?? '');
					return isSilent ? [] : [`${capitalized(name)} quedó como estaba.`];
				}),
				currency,
			});
		}

		// Pidió MÁS de lo disponible: NO se agregó; informar y preguntar si quiere lo que
		// hay (un "sí" lo agrega vía pendingStockConfirmQty). Solo si fue el único cambio.
		// Ya respondió a "solo me quedan 16, ¿se las incluyo?": que el modelo no
		// vuelva a ofrecerlas por lo que ve en el historial.
		if (answeredStockOffer && results[0]?.status === 'applied') {
			const done = `el cliente decidió llevar ${results[0].newQuantity ?? aiChanges[0].quantity}: respondió a tu pregunta anterior y no queda nada pendiente. Confirma solo lo que le sumaste; NO digas cuántas había ni cuántas quedan, y NO vuelvas a preguntar si se las incluye`;
			results[0].note = results[0].note ? `${results[0].note}; ${done}` : done;
		}
		const ssResult = results.find(r => r.stockShortage);
		// Con otros cambios en el mismo mensaje no se puede preguntar "¿le dejo
		// esas?" por uno solo (el "sí" siguiente no se ataría a ese producto): se le
		// deja lo disponible y se le avisa, igual que al agregar varios productos.
		const shortageCount = results.filter(r => r.stockShortage).length;
		// Si algo más queda por preguntar (cuál opción, qué presentación), esa es la
		// pregunta del mensaje: un "sí" no se sabría a cuál de las dos responde.
		const openQuestion =
			results.length > 1
				? results.find(
						r => r.productChoice || r.presentationChoice || r.bulkUnavailable,
					)
				: undefined;
		if (results.length > 1 && shortageCount === 1 && !openQuestion) {
			// Uno solo corto de stock: los demás cambios se aplican y por ese se
			// pregunta al final; el "sí" lo agrega vía pendingStockConfirmQty.
			offerPartialStock(session, results.find(r => r.stockShortage)!.stockShortage!);
		} else if (results.length > 1) {
			for (const r of results) {
				const ss = r.stockShortage;
				if (!ss) continue;
				const prior = (session.cart ?? []).find(
					i => i.productVariantId === ss.variant.variantId,
				)?.quantity;
				addToCart(session, ss.product, ss.available, currency, ss.variant);
				r.status = 'applied';
				r.oldQuantity = prior;
				r.newQuantity = (session.cart ?? []).find(
					i => i.productVariantId === ss.variant.variantId,
				)?.quantity;
				r.capped = true;
				r.requestedQuantity = ss.requested;
				r.availableStock = ss.available;
				r.itemLabel = [ss.product.name, ss.variant.name].filter(Boolean).join(' ');
				r.stockShortage = undefined;
			}
		}
		if (results.length === 1 && ssResult?.stockShortage) {
			const ss = ssResult.stockShortage;
			const facts = shortageFacts(ss);
			offerPartialStock(session, ss);
			await saveSession(ctx.botPhoneNumberId, ctx.phoneNumber, session);
			return this.openai
				.generateReply({
					userMessage: text,
					selectedProduct: { ...ss.product, variants: [ss.variant] },
					requestedQuantity: ss.requested,
					stockOnlyAvailable: facts.units,
					stockInCart: ss.inCart,
					stockIsExtra: !!facts.more,
					isFirstInteraction: ctx.isFirstInteraction,
					knownCustomerName: ctx.knownCustomerName,
					conversationHistory: session.conversationHistory,
				})
				.catch(
					() =>
						`De ${ss.product.name} solo me ${facts.verb} ${facts.amount}${facts.more}. ¿Se ${facts.pronoun} incluyo?`,
				);
		}

		// Ya lleva todo lo que hay y no pidió nada más: una frase, sin repetir el pedido
		if (results.length === 1 && results[0].noMoreStock) {
			return this.replyNoMoreStock(ctx, results[0]);
		}

		// Presentación a granel agotada al agregar: ofrecer los kilos (si fue el único cambio).
		const buResult = results.find(r => r.bulkUnavailable);
		if (results.length === 1 && buResult?.bulkUnavailable) {
			const bu = buResult.bulkUnavailable;
			return this.offerKiloForUnavailableBulk(
				session,
				ctx.phoneNumber,
				ctx.botPhoneNumberId,
				bu.product,
				bu.requestedGrams,
				bu.kiloVariant,
				bu.bulkName,
				currency,
				'add',
				undefined,
				undefined,
				ctx.isFirstInteraction,
			);
		}

		// Varios productos o presentaciones posibles al agregar: si fue la única
		// instrucción, mostrar las opciones
		const choiceResult = results.find(r => r.productChoice);
		if (results.length === 1 && choiceResult?.productChoice) {
			return this.askProductChoice(
				session,
				ctx,
				choiceResult.productChoice,
				currency,
			);
		}

		// Peso ambiguo al agregar (kilos sueltos vs bloque/caja): si fue la única
		// instrucción, preguntar en vez de asumir.
		const pcResult = results.find(r => r.presentationChoice);
		if (results.length === 1 && pcResult?.presentationChoice) {
			const wp = resolveWeightedPresentation(
				pcResult.presentationChoice.product.variants,
				pcResult.presentationChoice.requestedGrams,
			);
			if (wp.mode === 'ambiguous') {
				return this.askPresentationChoice(
					session,
					ctx.phoneNumber,
					ctx.botPhoneNumberId,
					pcResult.presentationChoice.product,
					pcResult.presentationChoice.requestedGrams,
					wp,
					currency,
					'add',
				);
			}
		}

		// El cliente pidió un producto nuevo que NO está disponible (agotado / no
		// encontrado). Es la información saliente: informarla y NADA más (sin volcar el
		// pedido). Antes, revertimos cualquier cambio de ARRASTRE que el NLU haya
		// aplicado sobre ítems que el mensaje actual no menciona (ej. re-tocar la white
		// cuando el cliente solo pidió un termómetro).
		const failedNewAdd = results.find(
			r =>
				r.change.action === 'new' &&
				r.change.product &&
				(r.status === 'needs_search' ||
					(r.status === 'no_op' && r.availableStock !== undefined)),
		);
		if (failedNewAdd?.change.product) {
			const textWords = significantTextWords(ctx.normalizedText);
			for (const r of results) {
				if (
					r.status === 'applied' &&
					r.item &&
					!itemMentionedInText(textWords, r.itemLabel ?? cartItemLabel(r.item))
				) {
					const snap = cartSnapshot.find(s => s.item === r.item);
					if (r.removed) {
						if (!session.cart?.includes(r.item)) session.cart?.push(r.item);
						r.item.quantity = snap?.qty ?? r.item.quantity;
					} else if (snap) {
						r.item.quantity = snap.qty;
					}
					r.status = 'no_op';
					r.note = 'cambio de arrastre descartado (el cliente no lo mencionó)';
					console.log(
						`[WhatsApp Agent] edit_cart: reverted phantom change on "${r.itemLabel}" (message didn't mention it)`,
					);
				}
			}
			const stillApplied = results.filter(r => r.status === 'applied').length;
			const othersPending = results.some(
				r =>
					r !== failedNewAdd &&
					(r.stockShortage ||
						r.noMoreStock ||
						r.productChoice ||
						r.presentationChoice ||
						r.bulkUnavailable),
			);
			if (stillApplied === 0 && !othersPending) {
				// Redirigir a la búsqueda: informa que no está disponible y, si existen
				// productos del MISMO TIPO con stock (buildSuggestions ya filtra por tipo:
				// otra mecha, otra cera...), los ofrece como alternativas. Si no hay del
				// mismo tipo, la respuesta es solo la aclaración de agotado. Además deja
				// las sugerencias en lastProductList para que "dame la 2" funcione.
				console.log(
					`[WhatsApp Agent] edit_cart: product "${failedNewAdd.change.product}" unavailable and nothing else changed → redirecting to search for same-type alternatives`,
				);
				return this.handleIntentSearchProduct({
					...ctx,
					aiSearchQuery: failedNewAdd.change.product,
					askedToAdd: failedNewAdd.change.product,
				});
			}
		}
		const appliedCount = results.filter(r => r.status === 'applied').length;

		// Reconciliación anti-contradicción: si un "new" quedó como no-encontrado/sin-stock
		// PERO ese producto SÍ está en el carrito (lo agregó otro cambio, o ya estaba), es un
		// duplicado espurio del NLU. Se descarta esa nota para no decir a la vez "agregué X"
		// y "no encontré X".
		const reconciledResults = results.filter(r => {
			if (this.isSpuriousFailure(r, results, ctx)) {
				console.log(
					`[WhatsApp Agent] edit_cart: dropping spurious "not found" for "${r.change.product}" (matching item already in cart)`,
				);
				return false;
			}
			return true;
		});

		// Lo que quedó por preguntar o no se pudo sumar por existencias lo escribe el
		// código debajo. El modelo no lo ve: con las dos cosas juntas confirmaba como
		// agregado lo que apenas se estaba ofreciendo, o lo decía dos veces.
		const stockQuestion = openQuestion
			? undefined
			: reconciledResults.find(r => r.stockShortage)?.stockShortage;
		const noMore = reconciledResults.filter(r => r.noMoreStock);
		const isBelow = (r: CartChangeResult) =>
			r === openQuestion || !!r.stockShortage || !!r.noMoreStock;
		const allNotes = reconciledResults.map(r => this.describeCartChangeResult(r));
		const editOutcomeNotes = reconciledResults
			.filter(r => !isBelow(r))
			.map(r => this.describeCartChangeResult(r));
		const somethingToConfirm = editOutcomeNotes.length > 0;
		const hasBelow = !!openQuestion || !!stockQuestion || noMore.length > 0;
		if (hasBelow) {
			editOutcomeNotes.push(
				'Debajo de tu mensaje va otra pregunta aparte: NO termines con ninguna pregunta',
			);
		}
		ctx.editIssues = reconciledResults.flatMap(changeIssue);
		console.log(
			`[WhatsApp Agent] edit_cart results: ${JSON.stringify(allNotes)}`,
		);

		// Generar respuesta basada en el resultado real de cada cambio
		// Con una pregunta abierta aparte, el modelo solo ve lo que sí cambió: si lee el
		// mensaje completo confirma también lo que falta por elegir, e inventa su precio.
		const doneOnly = reconciledResults
			.filter(r => !isBelow(r))
			.map(r => {
				const name = spokenName(r.itemLabel ?? r.change.product ?? '');
				if (r.status !== 'applied') return `agrégueme ${name}`;
				return r.removed
					? `quíteme ${name}`
					: r.oldQuantity === undefined
						? `agrégueme ${spokenAmountOf(r.itemLabel ?? r.change.product ?? '', r.newQuantity ?? 1)}`
						: `déjeme ${spokenAmountOf(r.itemLabel ?? r.change.product ?? '', r.newQuantity ?? 1)}`;
			})
			.join(' y ');
		// "Que sean 5" fija un total; lo demás suma a lo que ya llevaba. "Sí, pero solo 5" a
		// "me quedan 7 más" también suma, aunque el NLU dé el total
		const fixedTotals = new Set(
			reconciledResults
				.filter(
					r =>
						r.status === 'applied' &&
						r.change.action === 'set' &&
						!ctx.answeredStockOffer,
				)
				.flatMap(r =>
					(session.cart ?? [])
						.filter(i => i === r.item || cartItemLabel(i) === r.itemLabel)
						.map(i => i.productVariantId ?? i.productId),
				),
		);
		const changesMade = orderChanges(orderBefore, session.cart ?? [], fixedTotals);
		// Lo que cambió lo dice el código, mirando el pedido. El modelo solo explica lo que
		// no se pudo: con las dos cosas juntas confirmaba cambios que no se habían hecho.
		const byCode =
			this.confirmsByCode(ctx) && !reconciledResults.some(r => r.capped);
		const rawReply = !somethingToConfirm ? '' : byCode
			? await this.changesAndIssuesText({
					text,
					changes: changesMade,
					issues: reconciledResults
						.filter(r => !isBelow(r) && r.status !== 'applied')
						.map(r => this.describeCartChangeResult(r)),
					session,
					currency,
					asksBelow: hasBelow,
				})
			: await this.openai
			.generateReply({
				userMessage: hasBelow && doneOnly ? doneOnly : text,
				intent: 'edit_cart',
				cart: session.cart,
				currency,
				editOutcomeNotes,
				// Primer mensaje (ej. "dame un bloque de tr" como primer mensaje): saludo de
				// apertura + pedir nombre/ciudad si el cliente es nuevo.
				isFirstInteraction: ctx.isFirstInteraction,
				knownCustomerName: ctx.knownCustomerName,
				askNameAndCity: ctx.awaitingNameAndCity,
				// Pasar el historial para que el modelo VEA cómo confirmó los cambios en
				// turnos anteriores y NO repita siempre la misma fórmula ("Perfecto. Le
				// agregué... Así queda su pedido:").
				conversationHistory: session.conversationHistory,
				...showCartSecondary,
			})
			.catch(() =>
				appliedCount > 0
					? 'Listo, ya le hice el cambio. ¿Le agrego algo más?'
					: 'Disculpe, no me quedó claro el cambio. ¿Qué le modifico?',
			);

		// Sin problemas de existencias en las notas, hablar de ellas es inventado
		const changesReply = byCode || notesHaveIssue(editOutcomeNotes)
			? rawReply
			: withoutStockOffer(rawReply);
		const editReply = hasBelow
			? [
					byCode ? changesReply : stripClosingQuestion(changesReply),
					...noMore.map(r =>
						noMoreOf(session, r.itemLabel ?? r.change.product ?? '', r.oldQuantity ?? 0),
					),
					openQuestion
						? await this.askOpenQuestion(ctx, openQuestion, currency)
						: stockQuestion
							? stockQuestionText(stockQuestion)
							: orderClosing(lastReplyOf(session)),
				]
					.filter(Boolean)
					.join('\n\n')
			: changesReply;
		if (openQuestion || stockQuestion) {
			return editReply;
		}

		return editReply;
	};

	/** El NLU sacó dos cambios de una mención y este sobra: el producto ya está en el pedido. */
	private isSpuriousFailure = (
		r: CartChangeResult,
		results: CartChangeResult[],
		{ session, normalizedText }: IntentContext,
	): boolean => {
		if (!isFailedAdd(r)) return false;
		const product = r.change.product!;
		const cart = session.cart ?? [];
		// Match LAXO: "cortador metalico" vs "Cortador Ondulado Acero Inoxidable". Basta con
		// que coincidan las palabras principales para no contradecir el resumen
		const inCart = cart.some(i => scoreNameMatch(product, cartItemLabel(i)) >= 0.5);
		const others = results
			.filter(o => o !== r)
			.map(o => o.itemLabel ?? o.change.product ?? '');
		// "Una de unicornio" comparte "cera" con otra, pero es otro producto: callarlo dejaba
		// al cliente creyendo que se le entendió
		const namesOther = unsaidNameWords(
			product,
			normalizeText([...others, ...cart.map(cartItemLabel)].join(' ')).split(/\s+/),
		).some(w =>
			normalizedText
				.split(/[^a-z0-9]+/)
				.some(s => s.length > 2 && fuzzyWordMatch(s, w)),
		);
		return inCart && !namesOther && isDuplicateMention(normalizedText, product, others);
	};

	/** Lo que cambió, por código, y lo que no se pudo, explicado por el modelo. */
	private changesAndIssuesText = async (input: {
		text: string;
		changes: OrderChange[];
		issues: string[];
		session: UserSession;
		currency: string;
		/** Debajo va otra pregunta: ni cierre ni pregunta aquí */
		asksBelow: boolean;
	}): Promise<string> => {
		const { text, changes, issues, session, currency, asksBelow } = input;
		const unclear = 'Disculpe, no me quedó claro el cambio. ¿Qué le modifico?';
		const written = issues.length
			? await this.openai
					.explainNotChanged({ userMessage: text, editOutcomeNotes: issues })
					.catch(() => unclear)
			: '';
		const explained = claimsChange(written) ? unclear : written;
		const issueText = asksBelow ? stripClosingQuestion(explained) : explained;
		if (changes.length === 0) return issueText || (asksBelow ? '' : unclear);
		const recent = lastReplyOf(session);
		return confirmChangesText({
			changes,
			cart: session.cart ?? [],
			currency,
			recent,
			below: [
				issueText,
				asksBelow || issueText.trim().endsWith('?') ? '' : orderClosing(recent),
			],
		});
	};

	/** Le dice que ya lleva todas las unidades que hay. No cambió nada: sin lista ni "Hecho". */
	private replyNoMoreStock = (ctx: IntentContext, result: CartChangeResult): string =>
		`${noMoreOf(ctx.session, result.itemLabel ?? 'ese producto', result.oldQuantity ?? 0)} ${orderClosing(lastReplyOf(ctx.session))}`;

	/**
	 * La pregunta que queda abierta cuando un mensaje trae varios cambios y uno
	 * necesita que el cliente elija. Deja el pendiente igual que si lo hubiera pedido
	 * solo, para que su respuesta se resuelva por el mismo camino. El texto lo arma el
	 * código: con las opciones en una nota, el modelo se saltaba alguna.
	 */
	private askOpenQuestion = async (
		ctx: IntentContext,
		result: CartChangeResult,
		currency: string,
	): Promise<string> => {
		const { session, phoneNumber, botPhoneNumberId } = ctx;
		if (result.productChoice) {
			const choice = result.productChoice;
			session.lastProductList = choice.options;
			session.selectedProduct = undefined;
			session.selectedVariantName = undefined;
			session.pendingChoiceQty = {
				quantity: choice.quantity,
				measure: choice.measure,
				variantIds: choice.options.map(o => o.variants[0].variantId),
			};
			await saveSession(botPhoneNumberId, phoneNumber, session);
			const lines = choice.options.map((o, i) => {
				const v = o.variants[0];
				const price = v.price ? ` – ${formatPrice(v.price, currency)}` : '';
				return `${i + 1}. *${o.name}* ${v.name}${price}`;
			});
			return `De ${choice.hint} tengo estas:\n\n${lines.join('\n')}\n\n¿Cuál prefiere?`;
		}
		if (result.presentationChoice) {
			const { product, requestedGrams } = result.presentationChoice;
			const wp = resolveWeightedPresentation(product.variants, requestedGrams);
			if (wp.mode === 'ambiguous') {
				return this.askPresentationChoice(
					session,
					phoneNumber,
					botPhoneNumberId,
					product,
					requestedGrams,
					wp,
					currency,
					'add',
				);
			}
		}
		const bu = result.bulkUnavailable;
		if (!bu) return '¿Me confirma por favor cómo lo quiere?';
		return this.offerKiloForUnavailableBulk(
			session,
			phoneNumber,
			botPhoneNumberId,
			bu.product,
			bu.requestedGrams,
			bu.kiloVariant,
			bu.bulkName,
			currency,
			'add',
		);
	};

	/**
	 * Corrige los cambios en que el NLU recortó el nombre que dijo el cliente o apuntó
	 * a otro producto del pedido ("cera de palma para moldes" sobre la de vaso).
	 */
	private restoreRequestedNames = async (
		ctx: IntentContext,
		cart: CartItem[],
		changes: CartChange[],
	): Promise<void> => {
		const items = changes.map(c =>
			c.action === 'new' ? undefined : this.resolveCartItem(cart, c),
		);
		this.readSwaps(ctx, cart, changes, items);
		// Lo que se cambia por otro sigue ocupando su mención en el mensaje
		const replaced = changes.flatMap(c => (c.replaces ? [c.replaces] : []));
		const names = await this.productSearchService.completeProductNames(
			[
				...changes.map((c, i) => ({
				target: items[i] ? cartItemLabel(items[i]!) : (c.product ?? ''),
				quantity: c.quantity,
				measureText: c.weightText,
				fixable:
					!!c.product &&
					(c.action === 'new' ||
						((c.action === 'set' || c.action === 'increase') &&
							(c.quantity !== undefined || !!c.weightText))),
				adds: !!c.product && (c.action === 'new' || c.action === 'increase'),
				})),
				...replaced.map(item => ({
					target: cartItemLabel(item),
					fixable: false,
					adds: false,
				})),
			],
			listText(ctx.text),
			ctx.countryInfo ?? ctx.session.lastCountryInfo ?? null,
			ctx.session,
		);
		names.slice(0, changes.length).forEach(({ name, askWhich, measure, amount }, i) => {
			if (lostAmount(amount, changes[i].quantity, changes[i].weightText ?? changes[i].variant)) {
				changes[i] = {
					...changes[i],
					quantity: undefined,
					variant: undefined,
					weightText: amount,
				};
			}
			// "30 fragancias de vainilla de 20 ml": el NLU a veces omite la presentación
			if (measure && !changes[i].weightText && !changes[i].variant) {
				changes[i] =
					changes[i].quantity === undefined
						? { ...changes[i], weightText: measure }
						: { ...changes[i], variant: measure };
			}
			if (!name) return;
			const c = changes[i];
			// Lo que sale del pedido no puede ser lo que entra en su lugar
			const leaves = [...replaced, ...items.filter((_, k) => changes[k].action === 'remove')];
			if (c.action === 'new' && leaves.some(l => l?.productName === name)) return;
			if (askWhich) {
				changes[i] = {
					...c,
					action: 'new',
					cartIndex: undefined,
					product: name,
					askWhich,
				};
				return;
			}
			const other =
				c.action === 'new'
					? undefined
					: cart.find(it => allHintWordsMatch(name, cartItemLabel(it)));
			changes[i] = other
				? {
						...c,
						cartIndex: cart.indexOf(other) + 1,
						product: cartItemLabel(other),
					}
				: { ...c, action: 'new', cartIndex: undefined, product: name };
		});
	};

	/**
	 * El NLU expresa "cambie X por Y" de varias formas: un cambio de X con el nombre de Y, o
	 * un cambio vacío de X y aparte Y nuevo. Aquí se vuelven una sola: Y nuevo que reemplaza
	 * a X. La de quitar X y agregar Y la resuelve `linkSwaps`, ya con los nombres corregidos.
	 */
	private readSwaps = (
		ctx: IntentContext,
		cart: CartItem[],
		changes: CartChange[],
		items: Array<CartItem | undefined>,
	): void => {
		const said = ctx.normalizedText.split(/[^a-z0-9]+/).filter(Boolean);
		const isSaid = (w: string) => said.some(s => fuzzyWordMatch(s, w));
		for (let i = 0; i < changes.length; i++) {
			const c = changes[i];
			const item = items[i];
			if (!item || c.action !== 'set') continue;
			const own = unsaidNameWords(item.productName, []);
			const rejected = productMentions(ctx.normalizedText, item.productName).some(
				m => isRejectedMention(m) && own.some(w => m.words.some(s => fuzzyWordMatch(s, w))),
			);
			const isOther =
				!!c.product &&
				unsaidNameWords(c.product, normalizeText(cartItemLabel(item)).split(/[^a-z0-9]+/)).some(isSaid) &&
				!cart.some(o => o !== item && allHintWordsMatch(c.product!, cartItemLabel(o)));
			// "10 kilos de cera de moldes" apuntando a la de vaso es otro producto que se
			// agrega, no un cambio: ahí la cantidad la dijo para ese producto
			if (isOther && (rejected || !statesAmountOf(ctx.normalizedText, c.product!))) {
				changes[i] = { ...c, action: 'new', cartIndex: undefined, replaces: item };
				items[i] = undefined;
				const dup = changes.findIndex((o, k) => o.action === 'remove' && items[k] === item);
				if (dup >= 0) {
					changes.splice(dup, 1);
					items.splice(dup, 1);
					if (dup <= i) i--;
				}
				continue;
			}
			const isEmpty = c.quantity === undefined && !c.weightText && !c.variant;
			const family = normalizeText(item.productName).split(/\s+/)[0];
			const hasOther = changes.some(
				o => o.action === 'new' && normalizeText(o.product ?? '').startsWith(family),
			);
			if (hasOther && (rejected || isEmpty)) {
				changes[i] = { action: 'remove', cartIndex: cart.indexOf(item) + 1, product: item.productName };
			}
		}
	};

	/** "Solo voy a llevar el mango": lo que quita no lo nombra, pero nombra todo lo que deja. */
	private markImpliedRemovals = (
		ctx: IntentContext,
		cart: CartItem[],
		changes: CartChange[],
	): void => {
		if (!changes.length || changes.some(c => c.action !== 'remove')) return;
		const words = significantTextWords(ctx.normalizedText);
		const removed = changes.map(c => this.resolveCartItem(cart, c));
		const kept = cart.filter(i => !removed.includes(i));
		const said = ctx.normalizedText.split(/[^a-z0-9]+/).filter(Boolean);
		// "Deje solo la cera de vaso": "cera" no cuenta como nombrar la de soya
		const isNamed = (i: CartItem) =>
			unsaidNameWords(i.productName, []).some(w => said.some(s => fuzzyWordMatch(s, w)));
		if (
			kept.length > 0 &&
			kept.every(i => itemMentionedInText(words, cartItemLabel(i))) &&
			removed.every(i => i && !isNamed(i))
		) {
			changes.forEach(c => (c.implied = true));
		}
	};

	/**
	 * Completa los cambios de un producto por otro: une "quitar X" con "agregar Y" si el
	 * cliente quiere Y en lugar de X, y le da a Y la cantidad y el tamaño de X si no dijo
	 * otros (el NLU ponía 1).
	 */
	private linkSwaps = async (
		ctx: IntentContext,
		cart: CartItem[],
		changes: CartChange[],
	): Promise<void> => {
		const country = ctx.countryInfo ?? ctx.session.lastCountryInfo ?? null;
		const removes = changes.filter(c => c.action === 'remove');
		const adds = changes.filter(c => c.action === 'new' && c.product && !c.replaces);
		const target = removes.length === 1 ? this.resolveCartItem(cart, removes[0]) : undefined;
		if (target && adds.length === 1) {
			const [add] = adds;
			const family = normalizeText(target.productName).split(/\s+/)[0];
			const sameFamily =
				normalizeText(add.product!).startsWith(family) ||
				!!(await this.productSearchService.findSiblingProduct(
					target.productName,
					add.product!,
					country,
				));
			if (
				sameFamily &&
				(await this.openai.isSwap(ctx.text, spokenName(target.productName), spokenName(add.product!)))
			) {
				add.replaces = target;
				changes.splice(changes.indexOf(removes[0]), 1);
			}
		}
		const onlyChange = changes.length === 1;
		const saidNumbers = withoutMeasures(ctx.normalizedText).split(/\s+/);
		for (const c of changes) {
			if (!c.replaces) continue;
			// Con un solo cambio, el número del mensaje es de ese cambio ("... pero solo 1")
			const isStated =
				statesAmountOf(ctx.normalizedText, c.product ?? '') ||
				(onlyChange && c.quantity !== undefined && saidNumbers.includes(String(c.quantity)));
			if (isStated) continue;
			const sibling = await this.productSearchService.findSiblingProduct(
				c.replaces.productName,
				c.product ?? '',
				country,
			);
			const size = c.replaces.variantName;
			const hasSize = !!sibling?.products.every(p => p.variants.some(v => v.name === size));
			c.quantity = c.replaces.quantity;
			c.weightText = undefined;
			// "Por vainilla de 100 g": el tamaño sí lo dijo
			const saidSize =
				!!c.variant && ctx.normalizedText.replace(/\s/g, '').includes(normalizeText(c.variant).replace(/\s/g, ''));
			if (!saidSize) c.variant = hasSize ? size : undefined;
		}
	};

	/**
	 * Aplica un cambio del NLU al carrito y devuelve el resultado real.
	 * Los casos esperables (ítem no encontrado, sin stock, peso no múltiplo)
	 * no lanzan: viajan en status/note para que la respuesta los refleje.
	 */
	private applyCartChange = async (
		session: UserSession,
		change: CartChange,
		currency: string,
		countryInfo: CountryContext | null,
		normalizedText: string,
	): Promise<CartChangeResult> => {
		const cart = session.cart ?? [];
		const stockIds =
			countryInfo?.stockIds ?? session.lastCountryInfo?.stockIds ?? [];

		// ── new: producto que no está en el carrito ──
		if (change.action === 'new') {
			if (change.askWhich || change.replaces) return { change, status: 'needs_search' };
			// Identidad estricta: solo es "el mismo producto" si TODAS las palabras
			// del hint coinciden (evita que "aceite de coco" matchee otro aceite)
			const sameProduct = this.findBestCartItemMatch(
				cart,
				change.product,
				undefined,
				true,
			);
			// Otra presentación de algo que ya lleva ("2 de vainilla de 100 g" con la de
			// 20 ml en el pedido) se agrega aparte, no reemplaza la que tenía
			const existing =
				sameProduct && change.variant && !this.variantMatchesItem(change.variant, sameProduct)
					? cart.find(
							i =>
								allHintWordsMatch(change.product!, cartItemLabel(i)) &&
								this.variantMatchesItem(change.variant!, i),
						)
					: sameProduct;
			if (existing) {
				// Mal etiquetado por el modelo: ya está en el carrito. "new" es una orden
				// de AGREGAR ("agrégame otra fragancia de avena"), así que las unidades se
				// suman (increase). Antes se fijaba la cantidad (set) y "agrégame 1 más"
				// sobre 1 quedaba en 1: "ya estaba en esa cantidad". Un peso ("2 kilos")
				// sí se fija: el cliente dice cuánto quiere en total. El arrastre de un
				// ítem de otro turno lo frena la guarda de mención de applyCartChange.
				// Pero agregar nunca baja lo que ya lleva: "súmele otro kilo" sobre 6 son 7.
				const total = change.weightText
					? this.weightToUnits(change.weightText, existing).units
					: undefined;
				const fixesTotal =
					!!change.weightText &&
					(total === undefined || total > existing.quantity);
				const redirected: CartChange = {
					...change,
					action: fixesTotal ? 'set' : 'increase',
					cartIndex: cart.indexOf(existing) + 1,
				};
				return this.applyCartChange(
					session,
					redirected,
					currency,
					countryInfo,
					normalizedText,
				);
			}
			return this.applyNewFromActiveList(
				session,
				change,
				currency,
				stockIds,
				normalizedText,
			);
		}

		// ── set / increase / decrease / remove: resolver el ítem del carrito ──
		const item = this.resolveCartItem(cart, change);
		if (!item) {
			// El NLU a veces etiqueta como set/increase un producto que NO está en
			// el carrito (típico al iniciar con el carrito vacío: "necesito 4 kilos
			// de X" → set sobre un cartIndex inexistente). La única lectura válida es
			// agregarlo como nuevo. decrease/remove SÍ deben quedar como not_found:
			// no se puede quitar lo que no está en el pedido.
			if (
				(change.action === 'set' || change.action === 'increase') &&
				change.product
			) {
				console.log(
					`[WhatsApp Agent] Cart: ${change.action} target "${change.product}" not in cart → reinterpreting as new add`,
				);
				return this.applyCartChange(
					session,
					{ ...change, action: 'new', cartIndex: undefined },
					currency,
					countryInfo,
					normalizedText,
				);
			}
			return { change, status: 'not_found' };
		}
		const itemLabel = cartItemLabel(item);

		// GUARDA anti-arrastre del NLU: si el mensaje actual nombra productos
		// explícitamente pero NINGUNA palabra del ítem resuelto aparece en él,
		// el modelo apuntó a un ítem de un turno anterior (ej: cliente pide
		// "2 aceites de coco" y el modelo manda set sobre el termómetro).
		// No mutar; el handler intenta interpretar el producto realmente pedido.
		const textWords = significantTextWords(normalizedText);
		if (
			!change.implied &&
			!itemMentionedInText(textWords, itemLabel) &&
			textNamesAnyProduct(
				textWords,
				buildProductVocab(cart, session.lastProductList),
			)
		) {
			console.log(
				`[WhatsApp Agent] Cart: mention mismatch — change targets "${itemLabel}" but message names other products ("${normalizedText}")`,
			);
			return {
				change,
				status: 'needs_search',
				mentionMismatch: true,
				item,
				itemLabel,
				requestedQuantity: change.quantity,
			};
		}

		if (change.action === 'remove') {
			cart.splice(cart.indexOf(item), 1);
			console.log(`[WhatsApp Agent] Cart: removed ${itemLabel}`);
			return {
				change,
				status: 'applied',
				item,
				itemLabel,
				oldQuantity: item.quantity,
				removed: true,
			};
		}

		// Cambio de presentación → lo resuelve el handler con búsqueda en BD
		// (buscar antes de borrar, para no perder el ítem si la variante no existe)
		if (change.variant && !this.variantMatchesItem(change.variant, item)) {
			// Sumar otra presentación no es cambiar la que ya lleva
			if (change.action === 'increase') {
				return this.applyCartChange(
					session,
					{
						...change,
						action: 'new',
						cartIndex: undefined,
						product: item.productName,
					},
					currency,
					countryInfo,
					normalizedText,
				);
			}
			return {
				change,
				status: 'needs_search',
				variantSwitch: true,
				item,
				itemLabel,
				oldQuantity: item.quantity,
				requestedQuantity: change.quantity ?? item.quantity,
			};
		}

		// Cantidad expresada en peso → convertir a unidades según la presentación
		let amount = change.quantity;
		if (change.weightText) {
			const conversion = this.weightToUnits(change.weightText, item);
			// "Solo 2 kilos" sobre una caja de 10 kg: no calza con la presentación del
			// carrito, pero puede calzar con otra del mismo producto (2 × 1 kg). Lo
			// resuelve el cambio de presentación, que busca antes de tocar el carrito
			if (conversion.mismatch && change.action === 'set') {
				return {
					change,
					status: 'needs_search',
					variantSwitch: true,
					item,
					itemLabel,
					oldQuantity: item.quantity,
				};
			}
			if (conversion.error) {
				return {
					change,
					status: 'no_op',
					item,
					itemLabel,
					note: conversion.error,
				};
			}
			amount = conversion.units;
		}

		const old = item.quantity;

		if (change.action === 'decrease') {
			const delta = amount ?? 1;
			const newQty = old - delta;
			if (newQty <= 0) {
				cart.splice(cart.indexOf(item), 1);
				console.log(
					`[WhatsApp Agent] Cart: decrease removed ${itemLabel} (${old} - ${delta} ≤ 0)`,
				);
				return {
					change,
					status: 'applied',
					item,
					itemLabel,
					oldQuantity: old,
					removed: true,
				};
			}
			item.quantity = newQty;
			console.log(
				`[WhatsApp Agent] Cart: decrease ${itemLabel} ${old} - ${delta} → ${newQty}`,
			);
			return {
				change,
				status: 'applied',
				item,
				itemLabel,
				oldQuantity: old,
				newQuantity: newQty,
			};
		}

		// ── set / increase ──
		const target = change.action === 'set' ? amount : old + (amount ?? 1);
		if (target === undefined) {
			return {
				change,
				status: 'no_op',
				item,
				itemLabel,
				note: 'no se especificó la cantidad',
			};
		}

		// 'set' a la MISMA cantidad = sin cambios reales. Frecuente cuando el NLU
		// re-emite un ítem ya presente (arrastre). No lo anunciamos como si se hubiera
		// modificado (evita "le sumé/agregué X" cuando nada cambió).
		if (change.action === 'set' && target === old) {
			return {
				change,
				status: 'no_op',
				item,
				itemLabel,
				note: 'ya estaba en esa cantidad, sin cambios',
			};
		}

		// Validar contra stock disponible (mismo criterio que el resto de adds)
		if (item.stockItemId && target > old) {
			const available = await this.productSearchService.getAvailableStock(
				item.stockItemId,
				stockIds,
			);
			// Ya lleva todo lo que hay: no cambia nada y no se confirma nada
			if (available <= old) {
				console.log(
					`[WhatsApp Agent] Cart: ${change.action} ${itemLabel} not applied, no more stock (${old} in cart, stock ${available}, requested ${target})`,
				);
				return {
					change,
					status: 'no_op',
					item,
					itemLabel,
					oldQuantity: old,
					noMoreStock: true,
				};
			}
			// Alcanza solo para una parte: se pregunta, igual que con un producto nuevo
			if (target > available) {
				const variant = {
					variantId: item.productVariantId ?? '',
					stockItemId: item.stockItemId,
					name: item.variantName ?? '',
					totalQty: available,
					price: item.unitPrice,
				};
				return {
					change,
					status: 'no_op',
					item,
					itemLabel,
					stockShortage: {
						product: {
							productId: item.productId,
							name: item.productName,
							variants: [variant],
						},
						variant,
						requested: target,
						available,
						inCart: old,
						mode: change.action === 'set' ? 'set' : 'increase',
					},
				};
			}
		}

		item.quantity = target;
		console.log(
			`[WhatsApp Agent] Cart: ${change.action} ${itemLabel} ${old} → ${target}`,
		);
		return {
			change,
			status: 'applied',
			item,
			itemLabel,
			oldQuantity: old,
			newQuantity: target,
		};
	};

	/** Agrega un producto nuevo desde la lista activa. Si no se puede resolver aquí, pide búsqueda en BD (needs_search). */
	private applyNewFromActiveList = async (
		session: UserSession,
		change: CartChange,
		currency: string,
		stockIds: string[],
		normalizedText: string,
	): Promise<CartChangeResult> => {
		if (!change.product) {
			return { change, status: 'no_op', note: 'no se especificó el producto' };
		}
		const fromList = this.productSearchService.resolveFromActiveList(
			session.lastProductList,
			change.product,
			change.weightText ?? change.variant,
		);
		if (!fromList || !fromList.variant.price) {
			return { change, status: 'needs_search' };
		}

		const { product: productEntry, variant } = fromList;
		let units = fromList.units * (change.quantity ?? 1);
		// Eligió una de las opciones que se le mostraron al pedir una cantidad
		// ("2 kg de cera de palma" → "la de vaso"): vale la cantidad de entonces.
		// Se decide por el TEXTO del cliente, no por el NLU, que suele copiar el
		// tamaño de la opción ("1 kg") como si fuera lo pedido. Si el cliente dice
		// ahora una cantidad ("solo 1 kilo", "dame 1 de la de vaso"), gana esa.
		if (session.pendingChoiceQty?.variantIds.includes(variant.variantId)) {
			if (this.statesNewAmount(session, variant, normalizedText)) {
				session.pendingChoiceQty = null;
			} else {
				units = this.takePendingChoiceQty(session, variant) ?? units;
			}
		}
		// Revalidar stock EN VIVO: session.lastProductList persiste en Redis (2h) y su
		// totalQty puede estar desactualizado o ser de otra bodega/país. Nunca agregar
		// confiando solo en el stock cacheado de la lista.
		const liveStock = variant.stockItemId
			? await this.productSearchService.getAvailableStock(
					variant.stockItemId,
					stockIds,
				)
			: 0;
		const capped = Math.min(units, liveStock);
		if (capped <= 0) {
			// Sin stock real → la búsqueda en BD mostrará alternativas o informará que no hay
			return { change, status: 'needs_search' };
		}
		// Pidió MÁS de lo disponible → NO agregar; el handler pregunta si quiere lo que hay.
		if (units > liveStock) {
			return {
				change,
				status: 'no_op',
				stockShortage: {
					product: productEntry,
					variant,
					requested: units,
					available: liveStock,
				},
			};
		}
		addToCart(session, productEntry, capped, currency, variant);
		const itemLabel = [productEntry.name, variant.name]
			.filter(Boolean)
			.join(' ');
		console.log(`[WhatsApp Agent] Cart: new added ${capped}x ${itemLabel}`);
		return {
			change,
			status: 'applied',
			itemLabel,
			newQuantity: capped,
			capped: capped < units,
			requestedQuantity: capped < units ? units : undefined,
			availableStock: capped < units ? liveStock : undefined,
		};
	};

	/**
	 * Reinterpreta un cambio donde el NLU arrastró un ítem de otro turno: el
	 * mensaje nombra un producto distinto al ítem apuntado. Si es la única
	 * instrucción, se convierte en un add del producto que el mensaje sí nombra
	 * (extraído del texto y resuelto por búsqueda en BD); si hay más cambios,
	 * se descarta con nota de aclaración para no adivinar.
	 */
	private reinterpretMismatchedChange = (
		result: CartChangeResult,
		results: CartChangeResult[],
		session: UserSession,
		ctx: IntentContext,
	): void => {
		result.mentionMismatch = false;

		if (results.length > 1) {
			result.status = 'no_op';
			result.note =
				'el cambio apuntaba a un producto que el cliente no mencionó; pregunta exactamente qué desea modificar';
			return;
		}

		// Extraer del mensaje el producto realmente pedido: desde la primera
		// palabra que indica producto (familia o vocabulario conocido) en adelante
		const vocab = buildProductVocab(
			session.cart ?? [],
			session.lastProductList,
		);
		const words = ctx.normalizedText.split(/\s+/);
		const startIdx = words.findIndex(
			w =>
				w.length > 2 &&
				!/^\d+$/.test(w) &&
				!CART_INSTRUCTION_STOPWORDS.has(w) &&
				isProductIndicator(w, vocab),
		);
		if (startIdx === -1) {
			result.status = 'no_op';
			result.note =
				'no se pudo identificar el producto mencionado; pregunta al cliente qué desea modificar';
			return;
		}

		const hint = words.slice(startIdx).join(' ');
		console.log(
			`[WhatsApp Agent] Cart: reinterpreting mismatched change as new "${hint}" (was ${result.change.action} on "${result.itemLabel}")`,
		);
		// Reemplazar el change para que la recuperación por búsqueda en BD (y el
		// redirect a búsqueda si tampoco se encuentra) lo traten como un add normal
		result.change = {
			action: 'new',
			product: hint,
			quantity: result.change.quantity,
			weightText: result.change.weightText,
		};
		result.item = undefined;
		result.itemLabel = undefined;
		// status queda en needs_search → recoverNewProductAdd lo procesa
	};

	/** Recupera un add que la lista activa no resolvió: busca el producto en BD y lo agrega (con stock validado). */
	private recoverNewProductAdd = async (
		result: CartChangeResult,
		session: UserSession,
		currency: string,
		countryInfo: CountryContext | null,
		normalizedText?: string,
	): Promise<void> => {
		const change = result.change;
		if (!change.product) {
			result.status = 'no_op';
			result.note = 'no se especificó el producto';
			return;
		}
		// Snapshot para detectar exactamente qué ítems agrega o cambia la búsqueda
		const cartBefore = new Set(session.cart ?? []);
		const qtyBefore = new Map((session.cart ?? []).map(i => [i, i.quantity]));
		const outcome = await this.productSearchService.processProductListItems(
			[
				{
					productHint: change.product,
					quantity: change.quantity ?? 1,
					variantHint: change.weightText ?? change.variant,
					askWhich: change.askWhich,
				},
			],
			session,
			currency,
			countryInfo,
			'purchase',
			normalizedText,
			true,
			() => true,
		);
		// Menos stock que lo pedido: no se agregó; el handler pregunta si lleva lo que hay
		const shortage = outcome.stockShortages[0];
		if (shortage) {
			const label = [shortage.product.name, shortage.variant.name]
				.filter(Boolean)
				.join(' ');
			if (!matchesRequestedProduct(change.product, label)) {
				result.status = 'needs_search';
				return;
			}
			result.status = 'no_op';
			result.itemLabel = label;
			if (shortage.inCart && shortage.available <= shortage.inCart) {
				result.noMoreStock = true;
			} else {
				result.stockShortage = shortage;
			}
			return;
		}
		// Validar que lo agregado ES lo que pidió el cliente; si la búsqueda
		// devolvió un producto distinto (misma familia, otra variedad), revertir.
		const addedItems = (session.cart ?? []).filter(i => !cartBefore.has(i));
		for (const item of addedItems) {
			if (!matchesRequestedProduct(change.product, cartItemLabel(item))) {
				session.cart?.splice(session.cart.indexOf(item), 1);
				console.log(
					`[WhatsApp Agent] Cart: reverted mismatched add "${cartItemLabel(item)}" (requested "${change.product}")`,
				);
			}
		}
		const validAdded = addedItems.filter(i => session.cart?.includes(i));

		// Peso ambiguo (kilos sueltos vs bloque/caja): no se agregó nada; el handler
		// de edit_cart preguntará al cliente qué presentación prefiere.
		if (validAdded.length === 0 && outcome.presentationChoices.length > 0) {
			const pc = outcome.presentationChoices[0];
			result.presentationChoice = {
				product: pc.product,
				requestedGrams: pc.requestedGrams,
			};
			result.status = 'no_op';
			return;
		}

		// Presentación a granel pedida pero agotada aquí: el handler ofrecerá los kilos.
		if (validAdded.length === 0 && outcome.bulkUnavailable.length > 0) {
			result.bulkUnavailable = outcome.bulkUnavailable[0];
			result.status = 'no_op';
			return;
		}

		// Varios productos o presentaciones posibles: el handler pregunta cuál
		if (
			validAdded.length === 0 &&
			outcome.productChoices.length > 0 &&
			(outcome.productChoices[0].picked ||
				outcome.productChoices[0].options.some(o =>
					// "Arcilla blanca": el color va en la presentación
					matchesRequestedProduct(
						change.product!,
						[o.name, ...o.variants.map(v => v.name)].join(' '),
					),
				))
		) {
			result.productChoice = outcome.productChoices[0];
			result.status = 'no_op';
			result.note = `hay varias opciones de ${change.product}; pregunta cuál quiere`;
			return;
		}

		if (validAdded.length > 0) {
			const addedItem = validAdded[0];
			result.status = 'applied';
			result.itemLabel = cartItemLabel(addedItem);
			result.newQuantity = addedItem.quantity;
			return;
		}
		// La búsqueda solo trajo productos que no corresponden → no encontrado
		if (addedItems.length > 0) {
			result.status = 'needs_search';
			return;
		}
		// addToCart fusionó con un ítem existente (misma variante) en lugar de crear línea
		if (outcome.added > 0) {
			const merged = (session.cart ?? []).find(
				i => qtyBefore.has(i) && qtyBefore.get(i) !== i.quantity,
			);
			if (!merged) {
				result.status = 'no_op';
				result.note = 'ya estaba en esa cantidad, sin cambios';
				return;
			}
			const before = qtyBefore.get(merged)!;
			if (!matchesRequestedProduct(change.product, cartItemLabel(merged))) {
				merged.quantity = before;
				result.status = 'needs_search';
				return;
			}
			result.status = 'applied';
			result.item = merged;
			result.itemLabel = cartItemLabel(merged);
			result.oldQuantity = before;
			result.newQuantity = merged.quantity;
			return;
		}
		// No se agregó: sin stock (con detalle) o no encontrado (queda needs_search)
		const detail = outcome.outOfStockDetails[0];
		if (detail) {
			result.status = 'no_op';
			// availableStock marca el caso sin-stock: si fue la única instrucción,
			// el handler redirige a búsqueda para mostrar alternativas al cliente
			result.availableStock = detail.currentStock ?? 0;
			result.note =
				`"${detail.name}" está sin stock` +
				(detail.alternatives.length > 0
					? `; alternativas disponibles: ${detail.alternatives.map(a => a.name).join(', ')}`
					: '');
		}
	};

	/** "La cera quiero la de soya": lo que parecía otra presentación puede ser otro producto. */
	private switchToSibling = async (
		result: CartChangeResult,
		results: CartChangeResult[],
		session: UserSession,
		currency: string,
		countryInfo: CountryContext | null,
	): Promise<void> => {
		const { item, change, unknownVariant } = result;
		if (!item || !unknownVariant) return;
		if (/\d/.test(unknownVariant) || presentationFormKeyword(unknownVariant)) return;
		const family = item.productName.split(/\s+/)[0];
		const sibling = await this.productSearchService.findSiblingProduct(
			item.productName,
			unknownVariant,
			countryInfo ?? session.lastCountryInfo ?? null,
		);
		const sameSize = !!sibling?.products.every(p =>
			p.variants.some(v => v.name === item.variantName),
		);
		Object.assign(result, {
			change: {
				action: 'new',
				product: sibling?.name ?? `${family} de ${unknownVariant}`,
				quantity: change.weightText ? undefined : (change.quantity ?? item.quantity),
				weightText: change.weightText,
				variant: sameSize ? item.variantName : undefined,
				askWhich: (sibling?.products.length ?? 0) > 1 || undefined,
				replaces: item,
			},
			status: 'needs_search',
			note: undefined,
			variantSwitch: undefined,
			unknownVariant: undefined,
			requestedQuantity: undefined,
			oldQuantity: undefined,
			item: undefined,
			itemLabel: undefined,
		});
		await this.applySwap(result, results, session, currency, countryInfo);
	};

	/**
	 * Cambia un producto del pedido por otro. Busca ANTES de quitar el que lleva: si el nuevo
	 * no existe o está agotado, el pedido no cambia y se le dice.
	 */
	private applySwap = async (
		result: CartChangeResult,
		results: CartChangeResult[],
		session: UserSession,
		currency: string,
		countryInfo: CountryContext | null,
		normalizedText?: string,
	): Promise<void> => {
		const { change } = result;
		const old = change.replaces!;
		const oldQuantity = old.quantity;
		await this.recoverNewProductAdd(
			result,
			session,
			currency,
			countryInfo,
			// Con la cantidad en el texto, "20 ml" se lee como el tamaño de cada una y no como el total
			`${normalizedText ?? ''} ${change.quantity ?? ''} ${change.product} ${change.variant ?? ''}`,
		);
		// Si la búsqueda dio el mismo que se iba a cambiar, no hubo cambio
		const isSame = result.item === old || old.quantity !== oldQuantity;
		if (isSame) {
			old.quantity = oldQuantity;
			result.item = undefined;
			result.status = 'no_op';
		}
		const found =
			result.status === 'applied' ||
			result.stockShortage ||
			result.productChoice ||
			result.presentationChoice ||
			result.bulkUnavailable;
		const idx = session.cart?.indexOf(old) ?? -1;
		if (found) {
			if (idx < 0) return;
			session.cart!.splice(idx, 1);
			console.log(
				`[WhatsApp Agent] Cart: ${cartItemLabel(old)} replaced by "${result.itemLabel ?? change.product}"`,
			);
			results.push({
				change: { action: 'remove', product: old.productName },
				status: 'applied',
				item: old,
				itemLabel: cartItemLabel(old),
				oldQuantity: old.quantity,
				removed: true,
			});
			return;
		}
		// Agotado: el handler busca alternativas; el que llevaba sigue en el pedido
		if (result.availableStock !== undefined || result.noMoreStock) return;
		result.status = 'no_op';
		result.itemLabel = undefined;
		result.note = `no manejamos "${spokenName(change.product ?? '')}". ${spokenName(old.productName)} sigue en el pedido igual que antes; pregunta si la deja o prefiere otra`;
	};

	/**
	 * Cambia la presentación de un ítem del carrito: busca el producto en BD,
	 * resuelve la variante pedida y reemplaza el ítem. Busca ANTES de borrar
	 * para que el carrito quede intacto si la presentación no existe.
	 */
	private recoverVariantSwitch = async (
		result: CartChangeResult,
		session: UserSession,
		currency: string,
		countryInfo: CountryContext | null,
	): Promise<void> => {
		const change = result.change;
		const item = result.item;
		if (!item || (!change.variant && !change.weightText)) {
			result.status = 'no_op';
			result.note = 'no se pudo identificar la presentación pedida';
			return;
		}

		const search = await this.productSearchService.buildProductReply(
			normalizeText(item.productName),
			countryInfo ?? session.lastCountryInfo ?? null,
			item.productName,
		);
		const product =
			search.products.find(
				p => normalizeText(p.name) === normalizeText(item.productName),
			) ?? (search.productFound ? search.products[0] : undefined);
		if (!product) {
			result.status = 'no_op';
			result.note = `no se encontraron otras presentaciones de ${item.productName}`;
			return;
		}

		// Solo una cantidad ("solo 2 kilos"): la presentación que la cubre exacta,
		// con la menor cantidad de unidades
		if (!change.variant && change.weightText) {
			const requested = detectRequestedMeasure(change.weightText);
			const exact = requested
				? product.variants.filter(v => {
						const amount = variantAmountIn(v.name, requested.dimension);
						return amount !== null && amount > 0 && requested.base % amount === 0;
					})
				: [];
			const best =
				requested && exact.length > 0
					? resolveVariantByMeasure(exact, requested)
					: null;
			if (!best?.variant.price) {
				const options = product.variants.map(v => v.name).filter(Boolean);
				result.status = 'no_op';
				result.note =
					`${change.weightText} no calza con ninguna presentación de ${item.productName}` +
					(options.length > 0
						? `; presentaciones disponibles: ${options.join(', ')}`
						: '');
				return;
			}
			result.requestedQuantity = best.units;
			change.variant = best.variant.name;
		}
		const variantText = change.variant as string;

		// Variante pedida: primero por peso o volumen equivalente, luego por nombre
		const wanted = parseVariantMeasure(variantText);
		const wantedNorm = normalizeText(variantText);
		const resolved =
			(wanted !== null
				? product.variants.find(
						v => variantAmountIn(v.name, wanted.dimension) === wanted.base,
					)
				: undefined) ??
			product.variants.find(v => {
				const vn = normalizeText(v.name);
				return (
					vn.length > 0 && (vn.includes(wantedNorm) || wantedNorm.includes(vn))
				);
			});
		if (!resolved?.price) {
			const options = product.variants.map(v => v.name).filter(Boolean);
			result.status = 'no_op';
			result.unknownVariant = variantText;
			result.note =
				`no existe la presentación "${variantText}" de ${item.productName}` +
				(options.length > 0
					? `; presentaciones disponibles: ${options.join(', ')}`
					: '');
			return;
		}

		const targetQty = result.requestedQuantity ?? item.quantity;
		const finalQty = Math.min(targetQty, resolved.totalQty);
		if (finalQty <= 0) {
			result.status = 'no_op';
			result.note = `la presentación ${resolved.name} está sin stock`;
			return;
		}

		const idx = session.cart?.indexOf(item) ?? -1;
		if (idx >= 0) session.cart!.splice(idx, 1);
		addToCart(session, product, finalQty, currency, resolved);

		result.status = 'applied';
		result.itemLabel = [product.name, resolved.name].filter(Boolean).join(' ');
		result.newQuantity = finalQty;
		result.capped = finalQty < targetQty;
		result.requestedQuantity = finalQty < targetQty ? targetQty : undefined;
		result.availableStock =
			finalQty < targetQty ? resolved.totalQty : undefined;
		// Sin "antes/ahora" ambiguo: el modelo leía la presentación anterior como algo
		// que no se pudo agregar y cerraba preguntando por ella
		result.note = `cambio de presentación APLICADO como pidió el cliente: ${cartItemLabel(item)} salió del pedido y lo reemplaza ${result.itemLabel}. No queda nada pendiente de esto`;
		console.log(
			`[WhatsApp Agent] Cart: variant switch ${cartItemLabel(item)} → ${finalQty}x ${result.itemLabel}`,
		);
	};

	/**
	 * Convierte un CartChangeResult en una nota de hechos para el modelo.
	 * Formato telegráfico a propósito: son DATOS para redactar, no frases
	 * para copiar (la redacción natural la pone el modelo).
	 */
	private describeCartChangeResult = (result: CartChangeResult): string => {
		const { change, status } = result;
		const ref = result.itemLabel ?? change.product ?? 'el producto';

		if (status === 'applied') {
			let note: string;
			if (result.removed) {
				note = `QUITADO del pedido: ${ref}`;
			} else if (result.oldQuantity === undefined) {
				note = `AGREGADO: ${result.newQuantity}x ${ref}`;
			} else {
				note = `CANTIDAD de ${ref}: ${result.oldQuantity} → ${result.newQuantity}`;
				if ((result.newQuantity ?? 0) < result.oldQuantity) {
					note += ` (sigue en el pedido con ${result.newQuantity}: di que lo dejaste en esa cantidad, NO que lo quitaste)`;
				}
			}
			if (result.note) note += ` (${result.note})`;
			// "60 ml" quedó como 3 × 20 ml: sin decirlo, el modelo no ve la relación y
			// le decía al cliente que no había presentación de 60 ml
			if (change.weightText && !result.removed && !result.capped) {
				note += `. Es exactamente lo que pidió (${change.weightText}), ya resuelto: no hay nada pendiente`;
			}
			if (result.capped) {
				note += `. STOCK INSUFICIENTE: pidió ${result.requestedQuantity ?? 'más'}, solo hay ${result.availableStock} y se le dejaron ${result.availableStock}. Díselo en UNA frase corta y natural (ej. "De esa solo tenía ${result.availableStock} y se las incluí"). NO repitas la cantidad que pidió (ya la sabe) y NO le pidas más detalles`;
			}
			return note;
		}
		if (status === 'not_found') {
			return `NO ESTÁ EN EL PEDIDO: "${change.product ?? 'ese producto'}" — no digas que lo actualizaste; informa al cliente y pregunta a cuál se refiere`;
		}
		if (status === 'needs_search') {
			return `NO ENCONTRADO: "${change.product ?? 'ese producto'}" — no digas que lo agregaste; informa al cliente y pídele más detalle del producto`;
		}
		if (result.stockShortage) return shortageNote(result.stockShortage);
		if (result.noMoreStock) {
			return `NO SE SUMÓ NADA: ${ref} — el cliente ya lleva en el pedido todo lo que hay (${result.oldQuantity ?? result.item?.quantity ?? 'lo disponible'}) y no quedan más. Díselo en una frase corta. PROHIBIDO decir que le sumaste, agregaste o incluiste algo, y NO muestres el pedido si nada más cambió`;
		}
		if (result.productChoice) {
			return `FALTA ELEGIR: de "${result.productChoice.hint}" hay varias (${choiceNames(result.productChoice)}). No se agregó todavía. SÍ hay: dile que falta escoger cuál`;
		}
		if (result.presentationChoice || result.bulkUnavailable) {
			return `FALTA DEFINIR: ${changeIssue(result).join('')}. PROHIBIDO decir que no hay ese producto`;
		}
		// no_op
		return result.note
			? `NO APLICADO: ${ref} — ${result.note} — no digas que lo actualizaste; explica el motivo al cliente`
			: `NO APLICADO: ${ref} — no se sabe por qué. PROHIBIDO decir que no está disponible o que no lo tienes; pregúntale cómo lo quiere`;
	};

	/** Resuelve el ítem del carrito referenciado por el change: índice del NLU primero, scoring por nombre como respaldo. */
	private resolveCartItem = (
		cart: CartItem[],
		change: CartChange,
	): CartItem | undefined => {
		const byIndex =
			change.cartIndex !== undefined &&
			change.cartIndex >= 1 &&
			change.cartIndex <= cart.length
				? cart[change.cartIndex - 1]
				: undefined;
		if (byIndex) {
			// Protección contra off-by-one del modelo: el nombre dado debe
			// compartir al menos una palabra con el ítem indexado.
			if (
				!change.product ||
				scoreNameMatch(change.product, cartItemLabel(byIndex)) > 0
			) {
				return byIndex;
			}
			console.log(
				`[WhatsApp Agent] Cart: cartIndex ${change.cartIndex} does not match "${change.product}", falling back to name scoring`,
			);
		}
		return this.findBestCartItemMatch(cart, change.product, change.variant);
	};

	/**
	 * Mejor coincidencia por nombre dentro del carrito (score ≥ 0.5).
	 * Con requireAllWords, solo considera ítems donde TODAS las palabras del
	 * hint coinciden (identidad de producto, no solo similitud).
	 */
	private findBestCartItemMatch = (
		cart: CartItem[],
		hint?: string,
		variantHint?: string,
		requireAllWords = false,
	): CartItem | undefined => {
		if (!hint || cart.length === 0) return undefined;
		const fullHint = variantHint ? `${hint} ${variantHint}` : hint;
		let best: CartItem | undefined;
		let bestScore = 0;
		for (const item of cart) {
			const label = cartItemLabel(item);
			if (requireAllWords && !allHintWordsMatch(fullHint, label)) continue;
			const score = scoreNameMatch(fullHint, label);
			if (score > bestScore) {
				bestScore = score;
				best = item;
			}
		}
		return bestScore >= 0.5 ? best : undefined;
	};

	/** true si la presentación pedida corresponde a la variante actual del ítem (por peso o volumen equivalente, o por nombre). */
	private variantMatchesItem = (
		variantHint: string,
		item: CartItem,
	): boolean => {
		const itemVariant = item.variantName ?? '';
		const hintMeasure = parseVariantMeasure(variantHint);
		const itemMeasure = parseVariantMeasure(itemVariant);
		if (hintMeasure !== null && itemMeasure !== null)
			return (
				hintMeasure.dimension === itemMeasure.dimension &&
				hintMeasure.base === itemMeasure.base
			);
		const hintNorm = normalizeText(variantHint);
		const itemNorm = normalizeText(itemVariant);
		if (!itemNorm) return false;
		return itemNorm.includes(hintNorm) || hintNorm.includes(itemNorm);
	};

	/** Convierte una cantidad expresada en peso o volumen a unidades según la presentación del ítem. */
	private weightToUnits = (
		weightText: string,
		item: CartItem,
	): { units?: number; error?: string; mismatch?: boolean } => {
		const requested = detectRequestedMeasure(weightText);
		if (requested === null || requested.base <= 0) {
			return { error: `no se entendió la cantidad "${weightText}"` };
		}
		// El pedido rehecho desde una cotización puede traer el tamaño dentro del
		// nombre ("Parafina … – 1 kg") y no en variantName: sin este respaldo,
		// "súmele otro kilo" se rechazaba como si no se vendiera por peso.
		const itemAmount =
			variantAmountIn(item.variantName ?? '', requested.dimension) ??
			variantAmountIn(cartItemLabel(item), requested.dimension);
		if (itemAmount === null || itemAmount <= 0) {
			const soldBy = requested.dimension === 'mass' ? 'peso' : 'volumen';
			return {
				error: `la presentación de ${cartItemLabel(item)} no se vende por ${soldBy}; pide la cantidad en unidades`,
			};
		}
		if (requested.base % itemAmount !== 0) {
			return {
				mismatch: true,
				error: `${weightText} no es múltiplo de la presentación de ${cartItemLabel(item)} (${itemAmount} ${MEASURE_BASE_LABEL[requested.dimension]} por unidad); propone la cantidad en unidades o la presentación que sí calce`,
			};
		}
		return { units: requested.base / itemAmount };
	};

	/**
	 * Resumen del pedido en formato lista + total ("Listo, aquí está su pedido: ...").
	 * Devuelve '' si el carrito está vacío. Se usa para confirmar lo agregado antes de
	 * aclarar, al final del mensaje, un producto no disponible.
	 */
	private buildCartSummary = (cart: CartItem[], currency: string): string => {
		if (!cart || cart.length === 0) return '';
		const lines = cart
			.map(item => {
				const name = item.variantName
					? `${item.productName} ${item.variantName}`
					: item.productName;
				const total = item.unitPrice
					? formatPrice(
							String(Number(item.unitPrice) * item.quantity),
							item.currency,
						)
					: null;
				return total
					? `- ${item.quantity}x ${name} = ${total}`
					: `- ${item.quantity}x ${name}`;
			})
			.join('\n');
		const grandTotal = cart.reduce(
			(sum, item) =>
				sum + (item.unitPrice ? Number(item.unitPrice) * item.quantity : 0),
			0,
		);
		return `Listo, aquí está su pedido:\n${lines}\n\nTotal: ${formatPrice(String(grandTotal), currency)}`;
	};

	/** Convierte una opción de peso resuelta a PresentationOption serializable. */
	private toPresentationOption = (x: {
		variant: ProductListEntry['variants'][0];
		units: number;
	}): PresentationOption => ({
		variantId: x.variant.variantId,
		stockItemId: x.variant.stockItemId,
		variantName: x.variant.name,
		units: x.units,
		unitPrice: x.variant.price,
		totalQty: x.variant.totalQty,
	});

	/**
	 * Muestra las opciones cuando lo pedido calza con varios productos o
	 * presentaciones, y guarda la cantidad para aplicarla cuando el cliente elija.
	 * Las opciones quedan como lista activa, así "la 2" o "la de soya" las resuelve
	 * la selección normal. La respuesta la redacta el modelo con estos datos; el
	 * texto fijo es solo el respaldo si la llamada falla
	 */
	private askProductChoice = async (
		session: UserSession,
		ctx: IntentContext,
		choice: ProductChoice,
		currency: string,
		/** Lo que sí se agregó en este mismo mensaje, para confirmarlo antes de preguntar */
		addedItems: CartItem[] = [],
	): Promise<string> => {
		session.lastProductList = choice.options;
		session.pendingChoiceQty = {
			quantity: choice.quantity,
			measure: choice.measure,
			variantIds: choice.options.map(o => o.variants[0].variantId),
		};
		await saveSession(ctx.botPhoneNumberId, ctx.phoneNumber, session);
		console.log(
			`[WhatsApp Agent] Asking product choice for "${choice.hint}" (${choice.options.length} options, qty ${choice.quantity}${choice.measure ? `, ${choice.measure.base} ${MEASURE_BASE_LABEL[choice.measure.dimension]}` : ''})`,
		);

		// Solo lo que sí entró en este mensaje: con notas de "agregado" el modelo
		// confirma, y sin ellas no tiene nada que confirmar
		const notes = addedItems.map(item => {
			const name = item.variantName
				? `${item.productName} ${item.variantName}`
				: item.productName;
			return `AGREGADO: ${item.quantity}x ${name}`;
		});
		const choiceNote =
			(choice.reason ??
				`Lo que pidió ("${choice.hint}") coincide con varias opciones y no dijo cuál.`) +
			(notes.length > 0
				? ` Primero confirma lo AGREGADO en una frase corta y natural, en primera persona (ej. "Le sumé la fragancia de avena de 20 ml."; PROHIBIDO la voz pasiva como "Se ha agregado"). Luego introduce las opciones nombrando el producto por el que preguntas (ej. "De ${choice.hint} tenemos dos:"), para que se entienda que la pregunta es por otro producto.`
				: '');

		const fallback = () => {
			const lines = choice.options.map((o, i) => {
				const v = o.variants[0];
				const price = v.price ? ` – ${formatPrice(v.price, currency)}` : '';
				return `${i + 1}. *${o.name}* ${v.name}${price}`;
			});
			const ask =
				choice.quantity > 1
					? `¿Cuál prefiere para las ${choice.quantity} unidades?`
					: '¿Cuál prefiere?';
			return `Tenemos estas opciones:\n\n${lines.join('\n')}\n\n${ask}`;
		};

		if (addedItems.length > 0 && this.confirmsByCode(ctx)) {
			const done = changeSentence(
				addedItems.map(item => ({ kind: 'add' as const, item, quantity: item.quantity })),
				session.cart ?? [],
				lastReplyOf(session),
			);
			return `${done}\n\n${fallback().replace('Tenemos estas opciones:', `De ${choiceSubject(choice.options, choice.hint)} tengo estas:`)}`;
		}
		const reply = await this.openai
			.generateReply({
				userMessage: ctx.text,
				products: choice.options,
				currency,
				editOutcomeNotes: notes.length > 0 ? notes : undefined,
				choiceNote,
				isFirstInteraction: ctx.isFirstInteraction,
				knownCustomerName: ctx.knownCustomerName,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
			})
			.catch(fallback);
		return notes.length > 0
			? withChoiceHeader(reply, choice.options, currency, choice.hint)
			: reply;
	};

	/**
	 * Responde si existe la presentación por la que pregunta el cliente ("¿no
	 * tienes de 10 kg?"). Si la hay, se le ofrece para que la elija; si no, se le
	 * dice y se le muestran las que sí hay. Nada se agrega al pedido. Devuelve
	 * null cuando el flujo normal ya lo resuelve o no hay nada que ofrecer
	 */
	private answerPresentationQuestion = async (
		ctx: IntentContext,
		products: ProductListEntry[],
		measure: Measure,
		currency: string,
		/** Lo que se le mostró en el turno anterior y con qué búsqueda */
		previous: { list?: ProductListEntry[]; searchQuery?: string },
	): Promise<string | null> => {
		const { session, aiSearchQuery, aiVariantHint, normalizedText } = ctx;

		// "¿No tienes de 10 kg?" sin nombrar producto habla de lo que se le acaba de
		// mostrar. El NLU completa el producto desde el historial y a veces lo
		// recorta ("cera" en vez de "cera apf") o elige uno solo de los mostrados
		// Basta una palabra del producto en el mensaje para tomarlo como nombrado: el
		// NLU puede completarlo ("parafina china") y no por eso viene del contexto
		const namedInMessage =
			!!aiSearchQuery &&
			normalizeText(aiSearchQuery)
				.split(/\s+/)
				.some(w => w.length > 2 && allHintWordsMatch(w, normalizedText));
		const fromContext =
			!namedInMessage && (previous.list?.length ?? 0) > 0
				? previous.list!.filter(
						(p, i, all) => all.findIndex(o => o.productId === p.productId) === i,
					)
				: null;
		const matching = aiSearchQuery
			? products.filter(p => allHintWordsMatch(aiSearchQuery, p.name))
			: [];
		const candidates =
			fromContext ?? (matching.length > 0 ? matching : [products[0]]);
		// Del contexto, el nombre sale de lo mostrado y no del NLU, que lo recorta.
		// La búsqueda anterior se conserva para la siguiente pregunta del mismo tipo
		let hint: string;
		if (fromContext) {
			hint =
				previous.searchQuery ??
				(fromContext.length === 1
					? fromContext[0].name
					: 'los productos que se le acaban de mostrar');
			session.lastSearchQuery = previous.searchQuery;
		} else {
			hint = aiSearchQuery ?? candidates[0].name;
		}
		const subject =
			hint === 'los productos que se le acaban de mostrar' ? hint : `"${hint}"`;

		// Todas las presentaciones de cada producto, no solo las que se mostraron
		const stockIds =
			ctx.countryInfo?.stockIds ?? session.lastCountryInfo?.stockIds ?? [];
		const full: ProductListEntry[] = await Promise.all(
			candidates.map(async p => ({
				...p,
				variants: await this.productSearchService.getVariantsWithStock(
					p.productId,
					stockIds,
				),
			})),
		);

		const form = presentationFormKeyword(aiVariantHint ?? normalizedText);
		const hasSize = (name: string) =>
			variantAmountIn(name, measure.dimension) === measure.base;
		const sizeLabel = formatMeasureAmount(measure).replace(/^1 litros$/, '1 litro');

		// Si antes pidió "dos ceras" y ahora pregunta por la de 10 kg, al elegir
		// siguen siendo dos
		const pending = session.pendingChoiceQty;
		const quantity =
			ctx.aiQuantity ?? (pending && !pending.measure ? pending.quantity : 1);

		const sameSize = full.flatMap(p =>
			p.variants
				.filter(v => v.totalQty > 0 && v.price !== null && hasSize(v.name))
				.map(v => ({ ...p, variants: [v] })),
		);
		// "Bloque de 10 kg": si ninguna de ese tamaño se llama bloque, el tamaño manda
		const sameForm = form
			? sameSize.filter(o => variantHasForm(o.variants[0].name, form))
			: sameSize;
		const available = sameForm.length > 0 ? sameForm : sameSize;
		const label =
			form && sameForm.length > 0 ? `${form} de ${sizeLabel}` : sizeLabel;

		if (available.length > 0) {
			console.log(
				`[WhatsApp Agent] Presentation question: ${label} of "${hint}" → available (${available.length})`,
			);
			return this.askProductChoice(
				session,
				ctx,
				{
					hint,
					quantity,
					options: available.slice(0, 8),
					reason: `El cliente preguntó si hay presentación de ${label} de ${subject}: SÍ la hay. Empieza respondiéndole que sí.`,
				},
				currency,
			);
		}

		const inCatalog = full.some(p => p.variants.some(v => hasSize(v.name)));

		// Un solo producto nombrado, bloque o caja agotado y hay kilo: el flujo de
		// pedido ya dice que no está y ofrece armarlo de a kilo
		if (
			!fromContext &&
			full.length === 1 &&
			inCatalog &&
			measure.dimension === 'mass' &&
			measure.base >= PRESENTATION_AMBIGUITY_MIN_GRAMS &&
			full[0].variants.some(
				v => v.totalQty > 0 && parseVariantWeightGrams(v.name) === 1000,
			)
		) {
			return null;
		}

		const others = this.productSearchService.buildProductChoice(
			hint,
			quantity,
			full.map(p => ({
				...p,
				variants: p.variants.filter(v => v.price !== null),
			})),
		);
		if (others.options.length === 0) return null;

		console.log(
			`[WhatsApp Agent] Presentation question: ${label} of "${hint}" → ${inCatalog ? 'out of stock' : 'not in catalog'}`,
		);
		return this.askProductChoice(
			session,
			ctx,
			{
				...others,
				reason:
					`El cliente preguntó si hay presentación de ${label} de ${subject}: ` +
					(inCatalog
						? 'esa presentación no la tenemos disponible en este momento. '
						: 'no manejamos esa presentación. ') +
					'Díselo claro en la primera frase y luego ofrécele las que sí hay.',
			},
			currency,
		);
	};

	/**
	 * Confirma lo que se acaba de agregar con el pedido completo, igual que al
	 * agregar directo ("Le sumé… Su pedido queda así:"). La sesión ya debe tener
	 * el carrito actualizado
	 */
	private confirmAddedToCart = (
		ctx: IntentContext,
		added: AddedEntry[],
		currency: string,
		extra: Partial<OpenAIContext> = {},
	): Promise<string> => {
		const { session } = ctx;
		if (this.confirmsByCode(ctx, extra)) {
			return Promise.resolve(
				confirmChangesText({
					changes: this.addedChanges(session.cart ?? [], added),
					cart: session.cart ?? [],
					currency,
					recent: lastReplyOf(session),
				}),
			);
		}
		const notes = added.map(({ product, variant, quantity }) => {
			const label = variant.name ? `${product.name} ${variant.name}` : product.name;
			const lineTotal = variant.price
				? ` = ${formatPrice(String(Number(variant.price) * quantity), currency)}`
				: '';
			return `AGREGADO: ${quantity}x ${label}${lineTotal}`;
		});
		const fallback = () => {
			const cart = session.cart ?? [];
			const lines = cart.map(item => {
				const name = item.variantName
					? `${item.productName} ${item.variantName}`
					: item.productName;
				const total = item.unitPrice
					? ` = ${formatPrice(String(Number(item.unitPrice) * item.quantity), item.currency)}`
					: '';
				return `- ${item.quantity}x ${name}${total}`;
			});
			const total = cart.reduce(
				(sum, item) =>
					sum + (item.unitPrice ? Number(item.unitPrice) * item.quantity : 0),
				0,
			);
			return `Listo. Su pedido queda así:\n\n${lines.join('\n')}\n\nTotal: ${formatPrice(String(total), currency)}\n\n¿Le agrego algo más?`;
		};
		return this.openai
			.generateReply({
				userMessage: ctx.text,
				intent: 'edit_cart',
				cart: session.cart,
				currency,
				editOutcomeNotes: notes,
				isFirstInteraction: ctx.isFirstInteraction,
				knownCustomerName: ctx.knownCustomerName,
				askNameAndCity: ctx.awaitingNameAndCity,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
				...extra,
			})
			.catch(fallback);
	};

	/**
	 * Los cambios al pedido los confirma el código. El modelo solo redacta cuando el mensaje
	 * lleva algo más: el saludo, pedir el nombre o responder otra pregunta.
	 */
	private confirmsByCode = (
		ctx: IntentContext,
		extra: Partial<OpenAIContext> = {},
	): boolean =>
		!ctx.isFirstInteraction &&
		!ctx.awaitingNameAndCity &&
		(!extra.secondaryQuestion || ctx.secondaryIntent?.intent === 'show_cart');

	/** Lo que se acaba de agregar, distinguiendo lo nuevo de lo que ya llevaba. */
	private addedChanges = (cart: CartItem[], added: AddedEntry[]): OrderChange[] => {
		const before = cart.map(i => ({ ...i }));
		for (const { product, variant, quantity } of added) {
			const old = before.find(
				i => (i.productVariantId ?? i.productId) === (variant.variantId ?? product.productId),
			);
			if (old) old.quantity -= quantity;
		}
		return orderChanges(before.filter(i => i.quantity > 0), cart);
	};

	/**
	 * true si al elegir una de las opciones el cliente dijo también cuánto quiere.
	 * Una medida cuenta como cantidad, salvo que sirva para elegir: coincide con
	 * la opción elegida y las opciones tienen tamaños distintos ("la de 20 ml"
	 * entre 100 g y 20 ml). Con opciones del mismo tamaño ("1 kg" y "1 kg"),
	 * "solo 1 kilo" es la cantidad. Un número suelto también cuenta, salvo el
	 * artículo ("una de vaso", no "solo una") y la referencia a la opción ("la 2").
	 */
	private statesNewAmount = (
		session: UserSession,
		variant: ProductListEntry['variants'][0],
		normalizedText: string,
	): boolean => {
		const measure = detectRequestedMeasure(normalizedText);
		if (measure) {
			const offered = (session.lastProductList ?? [])
				.flatMap(p => p.variants)
				.filter(v =>
					session.pendingChoiceQty?.variantIds.includes(v.variantId),
				);
			const sizes = new Set(
				offered.map(v => variantAmountIn(v.name, measure.dimension)),
			);
			const selectsBySize =
				variantAmountIn(variant.name, measure.dimension) === measure.base &&
				sizes.size > 1;
			if (!selectsBySize) return true;
		}
		const noMeasures = withoutMeasures(normalizedText);
		// "solo una" sí es cantidad; "una de vaso" es el artículo
		if (
			/\b(solo|nomas|nada mas|apenas|unicamente)\s+(un|una|uno)\b/.test(
				noMeasures,
			)
		) {
			return true;
		}
		const rest = noMeasures.replace(/\b(un|una|uno)\b/g, ' ');
		return statesQuantityBesidesSelection(rest, []);
	};

	/** La cantidad pedida antes de mostrar opciones, si lo elegido es una de ellas. Se usa una sola vez */
	private takePendingChoiceQty = (
		session: UserSession,
		variant: ProductListEntry['variants'][0] | undefined,
	): number | undefined => {
		const pending = session.pendingChoiceQty;
		if (!pending || !variant) return undefined;
		if (!pending.variantIds.includes(variant.variantId)) {
			if (!pending.byVariant) session.pendingChoiceQty = null;
			return undefined;
		}
		// Con opciones de varios productos quedan las demás: puede elegir otra después
		const variantIds = pending.variantIds.filter(id => id !== variant.variantId);
		session.pendingChoiceQty =
			pending.byVariant && variantIds.length > 0 ? { ...pending, variantIds } : null;
		const { quantity, measure } = pending.byVariant?.[variant.variantId] ?? pending;

		// "4 kilos" y eligió la de 1 kg: 4 unidades
		if (measure) {
			const amount = variantAmountIn(variant.name, measure.dimension);
			if (amount && measure.base % amount === 0) return measure.base / amount;
		}
		return quantity;
	};

	/**
	 * Guarda en sesión una elección de presentación pendiente (kilos sueltos vs
	 * bloque/caja) y devuelve la pregunta al cliente. La respuesta del cliente se
	 * resuelve en el siguiente turno vía resolvePendingPresentationChoice.
	 */
	private askPresentationChoice = async (
		session: UserSession,
		phoneNumber: string,
		botPhoneNumberId: string,
		product: ProductListEntry,
		requestedGrams: number,
		ambiguous: Extract<WeightedPresentationResult, { mode: 'ambiguous' }>,
		currency: string,
		mode: 'add' | 'edit',
		cartItemVariantId?: string,
	): Promise<string> => {
		const choice: PendingPresentationChoice = {
			productId: product.productId,
			productName: product.name,
			requestedGrams,
			currency,
			kilo: this.toPresentationOption(ambiguous.kilo),
			bulk: ambiguous.bulk.map(b => this.toPresentationOption(b)),
			mode,
			cartItemVariantId,
		};
		session.pendingPresentationChoice = choice;
		await saveSession(botPhoneNumberId, phoneNumber, session);

		const kg = requestedGrams / 1000;
		const kgLabel = kg % 1 === 0 ? `${kg}` : kg.toFixed(1);
		const lineFor = (opt: PresentationOption, forma: string): string => {
			const total = opt.unitPrice
				? formatPrice(String(Number(opt.unitPrice) * opt.units), currency)
				: null;
			return `- ${forma}: ${opt.units} x ${opt.variantName}${total ? ` = ${total}` : ''}`;
		};
		const lines = [
			lineFor(choice.kilo, 'en kilos sueltos'),
			// La forma sale del nombre: una presentación grande no es un bloque
			// si el catálogo no la llama así
			...choice.bulk.map(b =>
				lineFor(
					b,
					variantHasForm(b.variantName, 'caja')
						? 'en caja'
						: variantHasForm(b.variantName, 'bloque')
							? 'en bloque'
							: `en presentación de ${b.variantName}`,
				),
			),
		].join('\n');
		return (
			`Para ${kgLabel} kilos de ${product.name} tiene dos formas de llevarlo:\n${lines}\n\n` +
			`¿Cómo lo prefiere?`
		);
	};

	/**
	 * La presentación a granel (bloque/caja) que pidió el cliente existe en catálogo
	 * pero está AGOTADA en su país. Guarda un pendiente con solo la opción por kilo y
	 * ofrece esa alternativa (un "sí" la confirma en el siguiente turno).
	 */
	private offerKiloForUnavailableBulk = async (
		session: UserSession,
		phoneNumber: string,
		botPhoneNumberId: string,
		product: ProductListEntry,
		requestedGrams: number,
		kiloVariant: ProductListEntry['variants'][0],
		bulkName: string,
		currency: string,
		mode: 'add' | 'edit',
		cartItemVariantId?: string,
		/** Ítems ya agregados a confirmar (lista+total) antes de la aclaración (multi/quote). */
		confirmCart?: CartItem[],
		/** true si es el primer mensaje de la conversación (para el saludo de apertura). */
		isFirstTurn?: boolean,
	): Promise<string> => {
		const units = Math.max(1, Math.round(requestedGrams / 1000));
		const cappedUnits = Math.min(units, kiloVariant.totalQty);
		const bulkGrams = parseVariantWeightGrams(bulkName);
		const bulkLabel = /bloque/i.test(bulkName)
			? `bloque${bulkGrams ? ` de ${bulkGrams / 1000} kilos` : ''}`
			: /caja/i.test(bulkName)
				? bulkName.toLowerCase()
				: `presentación ${bulkName}`;

		if (cappedUnits <= 0) {
			// Ni bloque ni kilo disponibles: nada que ofrecer.
			session.pendingPresentationChoice = null;
			await saveSession(botPhoneNumberId, phoneNumber, session);
			return this.openai
				.generateReply({
					userMessage: 'sin stock',
					knownCustomerName:
						session.knownCustomerName ?? session.collectedCustomerName,
					lastBotMessage: session.lastBotMessage,
					editOutcomeNotes: [
						`NO hay ${bulkLabel} ni presentación por kilo de "${product.name}" disponible ahora. Dilo de forma natural y breve (nombre corto del producto, sin lista) y ofrece ayudar con otra base.`,
					],
				})
				.catch(
					() =>
						`Por ahora no tengo disponible esa presentación de ese producto. ¿Le ayudo con otra base?`,
				);
		}

		session.pendingPresentationChoice = {
			productId: product.productId,
			productName: product.name,
			requestedGrams,
			currency,
			kilo: this.toPresentationOption({
				variant: kiloVariant,
				units: cappedUnits,
			}),
			bulk: [],
			mode,
			cartItemVariantId,
			bulkUnavailable: true,
			unavailableBulkName: bulkName,
		};
		await saveSession(botPhoneNumberId, phoneNumber, session);

		return this.openai
			.generateReply({
				userMessage: 'presentacion no disponible',
				knownCustomerName:
					session.knownCustomerName ?? session.collectedCustomerName,
				isFirstInteraction: isFirstTurn,
				currency,
				lastBotMessage: session.lastBotMessage,
				conversationHistory: session.conversationHistory,
				cart: confirmCart && confirmCart.length > 0 ? confirmCart : undefined,
				bulkUnavailable: {
					productName: product.name,
					bulkLabel,
					kiloUnits: cappedUnits,
					kiloUnitPrice: kiloVariant.price,
				},
			})
			.catch(() => {
				const total = kiloVariant.price
					? ` (${formatPrice(String(Number(kiloVariant.price) * cappedUnits), currency)})`
					: '';
				const summary =
					confirmCart && confirmCart.length > 0
						? `${this.buildCartSummary(confirmCart, currency)}\n\n`
						: '';
				return `${summary}Esa base no la tenemos en ${bulkLabel} por ahora; sí la manejamos de a kilo. ¿Le agrego ${cappedUnits}${total}?`;
			});
	};

	/**
	 * Interceptor de la elección de presentación pendiente: si el cliente responde
	 * a la pregunta "kilos sueltos vs bloque/caja", resuelve, agrega/reemplaza en el
	 * carrito y confirma. Si la respuesta no expresa una preferencia clara, limpia el
	 * pendiente y devuelve null para que el mensaje se procese con el flujo normal.
	 */
	resolvePendingPresentationChoice = async (
		session: UserSession,
		phoneNumber: string,
		botPhoneNumberId: string,
		text: string,
		normalizedText: string,
		countryInfo: CountryContext | null,
	): Promise<string | null> => {
		const paying = session.pendingPurchaseFlow?.step === 'awaiting_receipt';
		if (paying) this.loadOrderBeingPaid(session);
		const cartBefore = (session.cart ?? []).map(i => ({ ...i }));
		const reply = await this.applyPresentationChoice(
			session,
			phoneNumber,
			botPhoneNumberId,
			text,
			normalizedText,
			countryInfo,
		);
		if (
			paying &&
			reply !== null &&
			this.cartSignature(session.cart) !== this.cartSignature(cartBefore)
		) {
			return this.resendPayment(
				{ session, phoneNumber, botPhoneNumberId, text, countryInfo },
				cartBefore,
			);
		}
		return reply;
	};

	private applyPresentationChoice = async (
		session: UserSession,
		phoneNumber: string,
		botPhoneNumberId: string,
		text: string,
		normalizedText: string,
		countryInfo: CountryContext | null,
	): Promise<string | null> => {
		const choice = session.pendingPresentationChoice;
		if (!choice) return null;

		const pref = classifyPresentationPreference(normalizedText);
		let chosen: PresentationOption | undefined;
		if (pref === 'unit') {
			chosen = choice.kilo;
		} else if (pref === 'bulk' && choice.bulk.length > 0) {
			// Casar por nombre de variante (ej. dice "caja" → variante con "caja"); si no, la primera (mayor: bloque)
			const byName = choice.bulk.find(b =>
				normalizeText(b.variantName)
					.split(/\s+/)
					.some(w => w.length > 2 && normalizedText.includes(w)),
			);
			chosen = byName ?? choice.bulk[0];
		} else if (choice.bulk.length > 0) {
			// Respuesta por peso ("el de 10 kilos", "la de 5") → opción a granel cuyo
			// gramaje por unidad coincide con lo que menciona el cliente.
			const g = detectRequestedWeightGrams(normalizedText);
			if (g !== null) {
				chosen = choice.bulk.find(
					b => parseVariantWeightGrams(b.variantName) === g,
				);
			}
		}

		// Bloque/caja agotado: solo se ofreció la opción por kilo. Un "sí" la confirma;
		// un "no" la descarta.
		if (!chosen && choice.bulkUnavailable) {
			const affirm =
				/\b(si|sii+|claro|dale|listo|bueno|buenas?|ok|oka|okay|okey|de una|hagale|hagalo|dele|perfecto|va|vale|correcto|exacto|asi es|de acuerdo|obvio|sip|sipi|porfa|por favor|melo|dejemelo|dejelas?|dejelos?)\b/.test(
					normalizedText,
				);
			const negate =
				/\b(no|nel|nop|nope|mejor no|ninguno|ninguna|asi no|nada)\b/.test(
					normalizedText,
				);
			// Un "no" corto rechaza los kilos; "ya no voy a llevar nada" lo decide el NLU
			const isShort = normalizedText.split(/\s+/).filter(Boolean).length <= 4;
			if (negate && !affirm && isShort) {
				session.pendingPresentationChoice = null;
				await saveSession(botPhoneNumberId, phoneNumber, session);
				return 'Listo, lo dejo así. ¿Le ayudo con algo más?';
			}
			if (affirm) chosen = choice.kilo;
		}

		// Sin preferencia clara → no consumir; limpiar y dejar que el NLU maneje el mensaje.
		if (!chosen) {
			session.pendingPresentationChoice = null;
			session.presentationAsked = true;
			await saveSession(botPhoneNumberId, phoneNumber, session);
			return null;
		}

		session.pendingPresentationChoice = null;
		const currency = choice.currency;
		const orderBefore = (session.cart ?? []).map(i => ({ ...i }));

		// mode 'edit': quitar el ítem previo (la presentación anterior) antes de agregar la nueva
		if (choice.mode === 'edit' && choice.cartItemVariantId) {
			const idx = (session.cart ?? []).findIndex(
				i => i.productVariantId === choice.cartItemVariantId,
			);
			if (idx >= 0) session.cart!.splice(idx, 1);
		}

		const cappedUnits = Math.min(chosen.units, chosen.totalQty);
		const stockExceeded = cappedUnits < chosen.units;
		const productEntry: ProductListEntry = {
			productId: choice.productId,
			name: choice.productName,
			variants: [
				{
					variantId: chosen.variantId,
					stockItemId: chosen.stockItemId,
					name: chosen.variantName,
					totalQty: chosen.totalQty,
					price: chosen.unitPrice,
				},
			],
		};
		if (cappedUnits > 0) {
			addToCart(session, productEntry, cappedUnits, currency, productEntry.variants[0]);
			session.selectedProduct = choice.productName;
			session.selectedVariantName = chosen.variantName;
		}
		await saveSession(botPhoneNumberId, phoneNumber, session);

		if (cappedUnits <= 0) {
			return this.openai
				.generateReply({
					userMessage: text,
					intent: 'edit_cart',
					cart: session.cart,
					currency,
					editOutcomeNotes: [
						`NO se pudo agregar ${choice.productName}: sin stock. Dilo natural y breve, sin listar el pedido.`,
					],
					conversationHistory: session.conversationHistory,
				})
				.catch(
					() =>
						'Ese producto no tiene stock disponible en este momento. ¿Le ayudo con otra base?',
				);
		}

		// Igual que al agregar un producto: confirmar y mostrar el pedido de forma
		// NATURAL y VARIADA (vía modelo, no plantilla fija), reflejando lo agregado.
		if (!stockExceeded && !session.awaitingNameAndCity) {
			const changes = orderChanges(orderBefore, session.cart ?? []);
			return confirmChangesText({
				// Cambiar de kilos a caja deja el producto en lo nuevo: no es quitar y agregar
				changes:
					choice.mode === 'edit'
						? changes
								.filter(c => c.kind !== 'remove')
								.map(c => ({ ...c, kind: 'set' as const }))
						: changes,
				cart: session.cart ?? [],
				currency,
				recent: lastReplyOf(session),
			});
		}
		const addedLabel = `${choice.productName} ${chosen.variantName}`.trim();
		const addedNote =
			`AGREGADO: ${cappedUnits}x ${addedLabel}` +
			(chosen.unitPrice
				? ` = ${formatPrice(String(Number(chosen.unitPrice) * cappedUnits), currency)}`
				: '') +
			(stockExceeded
				? `. STOCK: solo había ${cappedUnits} y esas le dejaste — menciónalo sin repetir la cantidad que pidió`
				: '');
		return this.openai
			.generateReply({
				userMessage: text,
				intent: 'edit_cart',
				cart: session.cart,
				currency,
				editOutcomeNotes: [addedNote],
				conversationHistory: session.conversationHistory,
			})
			.catch(() => {
				const summary = this.buildCartSummary(session.cart ?? [], currency);
				return `${summary}\n\n¿Necesita algo más?`;
			});
	};

	private handleIntentShowCart = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, text, countryInfo } = ctx;
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
		const reply = await this.openai
			.generateReply({
				userMessage: text,
				intent: 'show_cart',
				cart: session.cart,
				currency,
				knownCustomerName: session.knownCustomerName,
				hasShownCartByName: session.hasShownCartByName,
			})
			.catch(() => 'No tiene productos en su pedido todavía.');
		if (session.knownCustomerName && !session.hasShownCartByName) {
			session.hasShownCartByName = true;
		}
		return reply;
	};

	private handleIntentRequestQuote = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, phoneNumber, text, countryInfo, aiSearchQuery } = ctx;
		// "Cotízame cera apf": a veces el NLU trae el producto en searchQuery y no
		// en productList. Sin esto respondía "¿Qué le gustaría cotizar?"
		const aiProductList =
			ctx.aiProductList && ctx.aiProductList.length > 0
				? ctx.aiProductList
				: aiSearchQuery
					? [
							{
								productHint: aiSearchQuery,
								quantity: ctx.aiQuantity ?? 1,
								variantHint: ctx.aiVariantHint,
							},
						]
					: undefined;

		let outOfStockFromList: string[] = [];
		let outOfStockDetailsFromList: Array<{
			name: string;
			currentStock: number;
			alternatives: Array<{ name: string; stock: number }>;
		}> = [];
		// Solo procesar aiProductList cuando el carrito está vacío (caso "cotízame 7 mechas"
		// en un solo mensaje). Si el carrito ya tiene ítems, el cliente está pidiendo cotizar
		// lo que ya armó ("me regalas la cotización"); en ese caso NO se debe re-parsear ni
		// agregar productos: el NLU puede alucinar una productList desde el historial y un
		// match difuso terminaría agregando un producto que el cliente nunca pidió.
		const cartHasItems = (session.cart?.length ?? 0) > 0;
		if (aiProductList && aiProductList.length > 0 && !cartHasItems) {
			const currency =
				session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
			const listResult =
				await this.productSearchService.processProductListItems(
					aiProductList,
					session,
					currency,
					countryInfo,
					'quote',
					ctx.normalizedText,
				);
			outOfStockFromList = listResult.outOfStock;
			outOfStockDetailsFromList = listResult.outOfStockDetails;
			console.log(
				`[WhatsApp Agent] Processed product list for quote: ${session.cart?.length ?? 0} items added to cart`,
			);
			const unresolved: PendingItem[] = [
				...listResult.productChoices.flatMap(productChoice => pendingFromResult({ productChoice })),
				...listResult.presentationChoices.flatMap(pc => pendingFromResult({ presentationChoice: pc })),
				...listResult.bulkUnavailable.flatMap(bu => pendingFromResult({ bulkUnavailable: bu })),
				...listResult.outOfStockDetails
					.filter(d => d.currentStock === 0)
					.map(d => ({ kind: 'soldOut' as const, name: spokenName(d.name) })),
				...listResult.notFound.map(hint => ({ kind: 'notFound' as const, hint })),
			];
			ctx.orderNote = listResult.conversions.map(conversionNote).join(' ') || undefined;
			if (
				unresolved.length > 1 ||
				(unresolved.length === 1 && aiProductList.length > 1) ||
				listResult.notFound.length > 0
			) {
				return this.reportOrder(ctx, {
					goal: 'request_quote',
					before: [],
					pending: unresolved,
					notes: listResult.conversions.map(conversionNote),
					currency,
				});
			}
			// Presentación a granel agotada aquí: en un solo mensaje (vía modelo, variado)
			// confirmar lo agregado y aclarar el no disponible + ofrecer kilos, antes de cotizar.
			if (listResult.bulkUnavailable.length > 0) {
				const bu = listResult.bulkUnavailable[0];
				return this.offerKiloForUnavailableBulk(
					session,
					phoneNumber,
					ctx.botPhoneNumberId,
					bu.product,
					bu.requestedGrams,
					bu.kiloVariant,
					bu.bulkName,
					currency,
					'add',
					undefined,
					session.cart,
					ctx.isFirstInteraction,
				);
			}

			// Peso ambiguo (kilos sueltos vs bloque/caja): preguntar antes de armar la
			// cotización. Los ítems no ambiguos ya quedaron en el carrito; al resolver la
			// presentación el cliente puede volver a pedir la cotización.
			if (listResult.presentationChoices.length > 0) {
				const choice = listResult.presentationChoices[0];
				return this.askPresentationChoice(
					session,
					phoneNumber,
					ctx.botPhoneNumberId,
					choice.product,
					choice.requestedGrams,
					choice.ambiguous,
					currency,
					'add',
				);
			}

			// Varios productos o presentaciones posibles: preguntar antes de cotizar
			if (listResult.productChoices.length > 0) {
				return this.askProductChoice(
					session,
					ctx,
					listResult.productChoices[0],
					currency,
					session.cart ?? [],
				);
			}
		} else if (aiProductList && aiProductList.length > 0 && cartHasItems) {
			console.log(
				`[WhatsApp Agent] Skipped aiProductList for quote (cart already has ${session.cart?.length} items) to avoid phantom additions`,
			);
		}

		// Solo aplica al caso en que efectivamente se procesó la lista (carrito vacío).
		const isSingleProductFromList =
			!cartHasItems &&
			aiProductList !== undefined &&
			aiProductList.length === 1;

		if (!session.cart || session.cart.length === 0) {
			if (outOfStockFromList.length > 0) {
				return this.openai
					.generateReply({
						userMessage: text,
						outOfStockProductName: outOfStockFromList[0],
						products: undefined,
					})
					.catch(
						() =>
							`Lo sentimos, "${outOfStockFromList[0]}" no está disponible en este momento. ¿Le puedo ayudar con otra cosa?`,
					);
			}
			return '¿Qué le gustaría cotizar?';
		} else if (isSingleProductFromList) {
			const currency =
				session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
			const lastCartItem = session.cart[session.cart.length - 1];
			const foundInList = session.lastProductList?.find(
				p => p.name === lastCartItem?.productName,
			);
			const foundVariant = foundInList?.variants.find(
				v => v.name === lastCartItem?.variantName,
			);
			const productForReply: OpenAIProduct =
				foundInList && foundVariant
					? { ...foundInList, variants: [foundVariant] }
					: (foundInList ?? {
							name: lastCartItem?.productName ?? '',
							description: undefined,
							variants: lastCartItem?.variantName
								? [
										{
											name: lastCartItem.variantName,
											price: lastCartItem.unitPrice ?? '0',
											totalQty: lastCartItem.quantity,
										},
									]
								: [],
						});
			await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
			return this.openai
				.generateReply({
					userMessage: text,
					selectedProduct: productForReply,
					quantity: lastCartItem?.quantity,
					currency,
				})
				.catch(
					() =>
						`Listo, agregué ${lastCartItem?.productName ?? 'el producto'} a su pedido. ¿Necesita algo más?`,
				);
		} else {
			const reply = await this.startCheckout(ctx, 'quote', session.cart);
			const warned = outOfStockDetailsFromList
				.filter(d => d.currentStock > 0)
				.map(d => `De ${spokenName(d.name)} solo me quedan ${d.currentStock}.`);
			const notes = [ctx.orderNote, ...warned].filter(Boolean).join(' ');
			return notes ? `${notes}\n\n${reply}` : reply;
		}
	};

	private handleIntentMultiProductAdd = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, phoneNumber, countryInfo, aiProductList, aiChanges } = ctx;
		// Para decirle al modelo solo lo que cambió en ESTE mensaje: si recibe todo
		// el pedido como agregado, confirma de nuevo lo que ya estaba ("le sumé otra
		// fragancia de avena" cuando el cliente solo pidió parafina).
		const cartSnapshot = (session.cart ?? []).map(i => ({ ...i }));

		// El NLU es inconsistente con el formato de multi_product_add: a veces pone los
		// productos en `productList`, y otras en `changes` (formato edit_cart) con
		// action "new". Normalizamos ambos a una sola lista para procesarla igual.
		let productList = aiProductList;
		if ((!productList || productList.length === 0) && aiChanges?.length) {
			const fromChanges = aiChanges
				.filter(c => c.action === 'new' && c.product)
				.map(c => ({
					productHint: c.product as string,
					quantity: c.quantity ?? 1,
					variantHint: c.weightText ?? c.variant,
				}));
			if (fromChanges.length > 0) {
				console.log(
					`[WhatsApp Agent] multi_product_add: derived productList from changes: ${JSON.stringify(fromChanges)}`,
				);
				productList = fromChanges;
			}
		}

		if (!productList || productList.length === 0) {
			// El NLU clasificó multi_product_add pero no devolvió ni productList ni
			// changes utilizables (error ocasional del modelo). En vez de fallar,
			// tratamos el mensaje como una búsqueda normal: handleIntentSearchProduct
			// detecta el peso del texto y agrega el producto cuando corresponde.
			console.log(
				'[WhatsApp Agent] multi_product_add without products → falling back to search',
			);
			return this.handleIntentSearchProduct(ctx);
		}
		const currency =
			session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';
		// Para confirmar solo lo que se agregó en este mensaje, no lo que ya había
		const cartBefore = new Set(session.cart ?? []);
		// El NLU a veces recorta el nombre ("cera de palma" por "cera de palma para moldes")
		const fullNames = await this.productSearchService.completeProductNames(
			productList.map(p => ({
				target: p.productHint,
				quantity: p.quantity,
				measureText:
					p.variantHint && detectRequestedMeasure(p.variantHint) && p.quantity === 1
						? p.variantHint
						: undefined,
				fixable: true,
				adds: true,
			})),
			listText(ctx.text),
			countryInfo ?? session.lastCountryInfo ?? null,
			session,
		);
		productList = productList.map((p, i) => ({
			...p,
			productHint: fullNames[i].name ?? p.productHint,
			variantHint: lostAmount(fullNames[i].amount, p.quantity, p.variantHint)
				? fullNames[i].amount
				: (p.variantHint ?? fullNames[i].measure),
			askWhich: fullNames[i].askWhich,
		}));
		const saidWords = ctx.normalizedText.split(/\s+/);
		const result = await this.productSearchService.processProductListItems(
			productList,
			session,
			currency,
			countryInfo,
			'purchase',
			ctx.normalizedText,
			true,
			// Solo suma si el cliente lo nombró ahora: el NLU a veces repite en la lista
			// algo que ya está en el pedido, y sumarlo lo duplicaría.
			hint =>
				normalizeText(hint)
					.split(/\s+/)
					.filter(
						w =>
							w.length > 2 &&
							!/\d/.test(w) &&
							!PRODUCT_FAMILY_WORDS.has(w) &&
							!PRODUCT_FAMILY_WORDS.has(stemTerm(w)),
					)
					.some(w => saidWords.some(s => fuzzyWordMatch(s, w))),
		);
		const unresolved: PendingItem[] = [
			...result.stockShortages
				.filter(ss => !(ss.inCart && ss.available <= ss.inCart))
				.flatMap(stockShortage => pendingFromResult({ stockShortage })),
			...result.productChoices.flatMap(productChoice => pendingFromResult({ productChoice })),
			...result.presentationChoices.flatMap(pc => pendingFromResult({ presentationChoice: pc })),
			...result.bulkUnavailable.flatMap(bu => pendingFromResult({ bulkUnavailable: bu })),
			...result.outOfStock.map(name => ({ kind: 'soldOut' as const, name: spokenName(name) })),
			...result.notFound.map(hint => ({ kind: 'notFound' as const, hint })),
		];
		ctx.orderNote = result.conversions.map(conversionNote).join(' ') || undefined;
		const goal = checkoutGoal(ctx.secondaryIntent?.intent);
		if (
			unresolved.length > 1 ||
			(unresolved.length === 1 && productList.length > 1) ||
			result.notFound.length > 0 ||
			// "2 de coco y 1 de jojoba, para pagar": si solo se dice lo agotado, no se cobra lo demás
			(goal && unresolved.length > 0) ||
			(result.conversions.length > 0 && !(goal && unresolved.length === 0))
		) {
			return this.reportOrder(ctx, {
				goal,
				before: cartSnapshot,
				pending: unresolved,
				notes: [
					...result.conversions.map(conversionNote),
					...result.stockShortages
						.filter(ss => ss.inCart && ss.available <= ss.inCart)
						.map(ss => noMoreOf(session, shortageFacts(ss).label, ss.inCart ?? 0)),
				],
				currency,
			});
		}
		// Lo que ya lleva completo no es una oferta: no queda nada más que sumarle
		const noMore = result.stockShortages.filter(
			ss => ss.inCart && ss.available <= ss.inCart,
		);
		result.stockShortages = result.stockShortages.filter(
			ss => !noMore.includes(ss),
		);
		console.log(
			`[WhatsApp Agent] multi_product_add: added=${result.added}, outOfStock=${result.outOfStock.join(',')}, presentationChoices=${result.presentationChoices.length}, bulkUnavailable=${result.bulkUnavailable.length}, stockShortages=${result.stockShortages.length}`,
		);
		// Poco stock de un producto: no se le agrega lo que hay sin preguntar (quien
		// pide 20 puede necesitar justo 20). Solo se pregunta por UNO: si hay varios,
		// o si este turno ya termina en otra pregunta (presentación, opciones), un "sí"
		// no se sabría a qué responde; ahí se agrega lo disponible y se avisa.
		let stockQuestion: (typeof result.stockShortages)[0] | undefined;
		const endsInOtherQuestion =
			result.bulkUnavailable.length > 0 ||
			result.presentationChoices.length > 0 ||
			result.productChoices.length > 0;
		if (result.stockShortages.length === 1 && !endsInOtherQuestion) {
			stockQuestion = result.stockShortages[0];
			offerPartialStock(session, stockQuestion);
		} else {
			for (const ss of result.stockShortages) {
				addToCart(session, ss.product, ss.available, currency, ss.variant);
				result.added++;
				result.outOfStockDetails.push({
					name: [ss.product.name, ss.variant.name].filter(Boolean).join(' '),
					currentStock: ss.available,
					requested: ss.requested,
					alternatives: [],
				});
			}
		}
		const addedThisTurn = (session.cart ?? []).some(item => {
			const key = item.productVariantId ?? item.productId;
			const before = cartSnapshot.find(
				b => (b.productVariantId ?? b.productId) === key,
			);
			return !before || before.quantity !== item.quantity;
		});
		// Solo pidió el producto corto de stock: misma pregunta que cuando lo pide solo
		if (
			stockQuestion &&
			!addedThisTurn &&
			result.outOfStock.length === 0 &&
			noMore.length === 0
		) {
			const ss = stockQuestion;
			const facts = shortageFacts(ss);
			await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
			return this.openai
				.generateReply({
					userMessage: ctx.text,
					selectedProduct: { ...ss.product, variants: [ss.variant] },
					requestedQuantity: ss.requested,
					stockOnlyAvailable: facts.units,
					stockInCart: ss.inCart,
					stockIsExtra: !!facts.more,
					isFirstInteraction: ctx.isFirstInteraction,
					knownCustomerName: ctx.knownCustomerName,
					conversationHistory: session.conversationHistory,
				})
				.catch(
					() =>
						`De ${ss.product.name} solo me ${facts.verb} ${facts.amount}${facts.more}. ¿Se ${facts.pronoun} incluyo?`,
				);
		}
		if (
			noMore.length === 1 &&
			!addedThisTurn &&
			!stockQuestion &&
			!endsInOtherQuestion &&
			productList.length === 1
		) {
			return this.replyNoMoreStock(ctx, {
				change: { action: 'new' },
				status: 'no_op',
				itemLabel: shortageFacts(noMore[0]).label,
				oldQuantity: noMore[0].inCart,
			});
		}
		const pendingResults: CartChangeResult[] = [
			...(stockQuestion ? [{ stockShortage: stockQuestion }] : []),
			...noMore.map(ss => ({
				noMoreStock: true,
				oldQuantity: ss.inCart,
				itemLabel: shortageFacts(ss).label,
			})),
			...result.productChoices.map(productChoice => ({ productChoice })),
			...result.presentationChoices.map(pc => ({ presentationChoice: pc })),
			...result.bulkUnavailable.map(bulkUnavailable => ({ bulkUnavailable })),
		].map(r => ({ ...r, change: { action: 'new' as const }, status: 'no_op' as const }));
		ctx.editIssues = [
			...result.outOfStockDetails.map(d =>
				d.currentStock > 0
					? `${d.name}: solo quedaban ${d.currentStock}, esas se le dejaron`
					: `${d.name}: agotado, no se pudo agregar`,
			),
			...pendingResults.flatMap(changeIssue),
		];

		// Presentación a granel (bloque/caja) pedida pero agotada aquí. En un solo mensaje
		// (vía modelo, variado): confirma lo que SÍ quedó en el pedido y al final aclara el
		// no disponible ofreciendo los kilos.
		if (result.bulkUnavailable.length > 0) {
			const bu = result.bulkUnavailable[0];
			return this.offerKiloForUnavailableBulk(
				session,
				phoneNumber,
				ctx.botPhoneNumberId,
				bu.product,
				bu.requestedGrams,
				bu.kiloVariant,
				bu.bulkName,
				currency,
				'add',
				undefined,
				session.cart,
				ctx.isFirstInteraction,
			);
		}

		// Ítem con peso ambiguo (kilos sueltos vs bloque/caja): preguntar antes de asumir.
		// Los demás ítems ya quedaron en el carrito; se listan como preámbulo.
		if (result.presentationChoices.length > 0) {
			const choice = result.presentationChoices[0];
			const question = await this.askPresentationChoice(
				session,
				phoneNumber,
				ctx.botPhoneNumberId,
				choice.product,
				choice.requestedGrams,
				choice.ambiguous,
				currency,
				'add',
			);
			if (session.cart && session.cart.length > 0) {
				const changes = orderChanges(cartSnapshot, session.cart);
				return changes.length > 0
					? confirmChangesText({
							changes,
							cart: session.cart,
							currency,
							recent: lastReplyOf(session),
							below: [question],
						})
					: question;
			}
			return question;
		}

		// Varios productos o presentaciones posibles: preguntar cuál. Lo demás ya
		// quedó en el carrito y se lista antes de la pregunta
		if (result.productChoices.length > 0) {
			return this.askProductChoice(
				session,
				ctx,
				result.productChoices[0],
				currency,
				(session.cart ?? []).filter(item => !cartBefore.has(item)),
			);
		}

		if (!session.cart || session.cart.length === 0) {
			// No se agregó nada, pero la presentación pedida (bloque/caja) existe y está
			// agotada: informar con la alternativa en vez de decir "no encontré".
			if (result.outOfStockDetails.length > 0) {
				const lines = result.outOfStockDetails
					.map(p => {
						const alt =
							p.alternatives.length > 0
								? `; sí disponible en: ${p.alternatives.map(a => `${a.name} (${a.stock})`).join(', ')}`
								: '';
						return `- ${p.name} (no disponible${alt})`;
					})
					.join('\n');
				return `Sobre lo que pidió:\n${lines}\n\n¿Le dejo la presentación disponible?`;
			}
			return '¿Qué producto le anoto?';
		}
		// Notas para el modelo: lo agregado (para confirmar y detectar "con gusto") + avisos
		// de sin-stock. Se responde por el mismo formato edit_cart (saludo de primer mensaje,
		// resumen con lista + total, cierre variado / nombre+ciudad) para ser consistentes
		// con el resto de flujos de "agregar".
		const editOutcomeNotes: string[] = session.cart.flatMap(item => {
			const name = item.variantName
				? `${item.productName} ${item.variantName}`
				: item.productName;
			const key = item.productVariantId ?? item.productId;
			const before = cartSnapshot.find(
				b => (b.productVariantId ?? b.productId) === key,
			);
			if (before && before.quantity === item.quantity) return [];
			if (before) {
				return [`CANTIDAD de ${name}: ${before.quantity} → ${item.quantity}`];
			}
			const total = item.unitPrice
				? ` = ${formatPrice(String(Number(item.unitPrice) * item.quantity), item.currency)}`
				: '';
			return [`AGREGADO: ${item.quantity}x ${name}${total}`];
		});
		if (result.outOfStockDetails.length > 0) {
			for (const p of result.outOfStockDetails) {
				if (p.currentStock === 0) {
					const alt =
						p.alternatives.length > 0
							? `; sí disponible en: ${p.alternatives.map(a => `${a.name} (${a.stock})`).join(', ')}`
							: '';
					editOutcomeNotes.push(
						`NO DISPONIBLE (no se agregó): ${p.name}${alt} — infórmalo al cliente`,
					);
				} else {
					editOutcomeNotes.push(
						`STOCK INSUFICIENTE de ${p.name}: pidió ${p.requested ?? 'más'}, solo había ${p.currentStock} y se le incluyeron ${p.currentStock}. Díselo en UNA frase corta y natural (ej. "De esa solo tenía ${p.currentStock} y se las incluí"). NO repitas la cantidad que pidió (ya la sabe) y NO le pidas más detalles`,
					);
				}
			}
		}
		// Igual que en edit_cart: lo pendiente por existencias va debajo, por código
		const below = [
			...noMore.map(ss => noMoreOf(session, shortageFacts(ss).label, ss.inCart ?? 0)),
			...(stockQuestion ? [stockQuestionText(stockQuestion)] : []),
		];
		await saveSession(ctx.botPhoneNumberId, phoneNumber, session);
		if (below.length > 0 && !stockQuestion) below.push(orderClosing(lastReplyOf(session)));
		if (below.length > 0 && editOutcomeNotes.length === 0) {
			return below.join('\n\n');
		}
		const changesMade = orderChanges(cartSnapshot, session.cart);
		if (
			this.confirmsByCode(ctx) &&
			!result.outOfStockDetails.some(p => p.currentStock > 0)
		) {
			const done = await this.changesAndIssuesText({
				text: ctx.text,
				changes: changesMade,
				issues: editOutcomeNotes.filter(n => n.startsWith('NO DISPONIBLE')),
				session,
				currency,
				asksBelow: below.length > 0,
			});
			return [done, ...below].filter(Boolean).join('\n\n');
		}
		const doneOnly = [
			...session.cart.flatMap(i => {
				const key = i.productVariantId ?? i.productId;
				const before = cartSnapshot.find(
					b => (b.productVariantId ?? b.productId) === key,
				)?.quantity;
				if (before === i.quantity) return [];
				return [
					`${before === undefined ? 'agrégueme' : 'déjeme'} ${spokenAmountOf(cartItemLabel(i), i.quantity)}`,
				];
			}),
			...result.outOfStockDetails.map(p => `agrégueme ${spokenName(p.name)}`),
		].join(' y ');
		if (below.length > 0) {
			editOutcomeNotes.push(
				'Debajo de tu mensaje va otra pregunta aparte: NO termines con ninguna pregunta',
			);
		}
		const multiReply = await this.openai
			.generateReply({
				userMessage: below.length > 0 && doneOnly ? doneOnly : ctx.text,
				intent: 'edit_cart',
				cart: session.cart,
				currency,
				editOutcomeNotes,
				isFirstInteraction: ctx.isFirstInteraction,
				knownCustomerName: ctx.knownCustomerName,
				askNameAndCity: ctx.awaitingNameAndCity,
				conversationHistory: session.conversationHistory,
			})
			.catch(() => {
				const summary = this.buildCartSummary(session.cart ?? [], currency);
				return (
					summary +
					(ctx.awaitingNameAndCity
						? '\n\nPor cierto, ¿me regala por favor su nombre y desde qué ciudad nos escribe?'
						: '\n\n¿Necesita algo más?')
				);
			});
		const multiText = notesHaveIssue(editOutcomeNotes)
			? multiReply
			: withoutStockOffer(multiReply);
		return below.length > 0
			? [stripClosingQuestion(multiText), ...below].join('\n\n')
			: multiText;
	};

	private handleIntentPurchaseIntent = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session, phoneNumber, botPhoneNumberId, countryInfo } = ctx;
		const localPhone = stripCallingCode(phoneNumber);
		const cartItems = session.cart ?? [];
		const hasQuote = !!session.lastQuoteId && !!session.lastQuoteSerial;
		const hasCartItems = cartItems.length > 0;

		if (!hasCartItems && !hasQuote) {
			return '¿Qué productos desea adquirir? Con gusto le ayudo.';
		} else if (
			hasQuote &&
			(!hasCartItems ||
				this.cartSignature(cartItems) === this.cartSignature(session.quotedCart))
		) {
			const currency =
				session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'COP';
			// Compra desde cotización: el medio de pago por defecto es el QR de
			// transferencia (el link de tarjeta solo si el cliente lo pide, en
			// awaiting_receipt). presentQuotePurchasePayment carga los datos de la
			// cotización (incluido personId) y muestra el pago SIN repetir el resumen.
			session.pendingPurchaseFlow = {
				preferredPaymentMethod: ctx.aiPaymentMethod ?? session.givenData?.paymentMethod,
				step: 'awaiting_receipt',
				purchaseFromQuote: true,
				quoteId: session.lastQuoteId,
				quoteSerial: session.lastQuoteSerial,
				currency,
			};
			return await this.flowsService.presentQuotePurchasePayment(
				session,
				phoneNumber,
				botPhoneNumberId,
				countryInfo,
			);
		} else {
			const currency =
				session.lastCountryInfo?.currency ?? countryInfo?.currency ?? 'USD';

			const stockIds =
				session.lastCountryInfo?.stockIds ?? countryInfo?.stockIds ?? [];
			const { purchasableItems, blockedItems } =
				await this.productSearchService.filterCartItemsByStock(
					cartItems,
					stockIds,
				);

			if (purchasableItems.length === 0) {
				return 'Ninguno de los productos en su pedido tiene stock suficiente para procesar la compra en este momento. Si quiere, puedo generarle una cotización.';
			} else if (blockedItems.length > 0) {
				const blockedItemsContext = await Promise.all(
					blockedItems.map(async blocked => {
						const availableStock = blocked.stockItemId
							? await this.productSearchService.getAvailableStock(
									blocked.stockItemId,
									stockIds,
								)
							: 0;
						const productEntry = session.lastProductList?.find(
							p => p.productId === blocked.productId,
						);
						const alternatives = productEntry
							? productEntry.variants
									.filter(
										v =>
											v.variantId !== blocked.productVariantId &&
											v.totalQty > 0,
									)
									.map(v => ({
										variantId: v.variantId,
										name: v.name || '',
										stock: v.totalQty,
										unitPrice: v.price,
									}))
							: [];
						return { item: blocked, availableStock, alternatives };
					}),
				);

				session.pendingPurchaseFlow = {
					preferredPaymentMethod: ctx.aiPaymentMethod ?? session.givenData?.paymentMethod,
					step: 'awaiting_out_of_stock_resolution',
					purchaseFromQuote: false,
					items: purchasableItems,
					currency,
					collectedData: { phoneNumber: localPhone },
					blockedItemsContext,
				};

				return buildOutOfStockResolutionMessage(blockedItemsContext);
			} else {
				return this.startCheckout(ctx, 'purchase', purchasableItems);
			}
		}
	};

	private handleIntentFarewell = async (
		ctx: IntentContext,
	): Promise<string> => {
		const { session } = ctx;
		const afterPurchase =
			Boolean(session.lastPurchaseAt) &&
			!session.cart?.length &&
			!session.pendingPurchaseFlow &&
			!session.pendingQuoteFlow;
		return this.openai
			.generateReply({
				userMessage: ctx.text,
				intent: 'farewell',
				lastBotMessage: ctx.session.lastBotMessage ?? undefined,
				conversationHistory: ctx.session.conversationHistory,
				afterPurchase,
			})
			.catch(() =>
				afterPurchase
					? '¡Con gusto! Un placer atenderle 🙌'
					: 'Con gusto 😊 Cuando necesite algo más, aquí estaré.',
			);
	};

	private handleIntentNameCollected = async (
		ctx: IntentContext,
	): Promise<string> => {
		return this.openai
			.generateReply({
				userMessage: ctx.text,
				intent: 'name_collected',
				isFirstInteraction: false,
				knownCustomerName: ctx.knownCustomerName,
				// Carrito: si ya venía armando un pedido, el cierre debe ser sobre el pedido.
				cart: ctx.session.cart,
				// Producto que estaba consultando (para ofrecérselo tras dar sus datos):
				// solo si el carrito está vacío (aún no ha agregado nada).
				pendingOfferProduct:
					!ctx.session.cart?.length && ctx.session.lastProductList?.length
						? ctx.session.lastProductList[0].name
						: undefined,
				currency:
					ctx.session.lastCountryInfo?.currency ??
					ctx.countryInfo?.currency ??
					'COP',
				conversationHistory: ctx.session.conversationHistory,
			})
			.catch(
				() =>
					`Perfecto, ${ctx.knownCustomerName ?? 'con gusto'} ¿En qué le puedo ayudar?`,
			);
	};

	/**
	 * Resuelve el contexto de la intención secundaria (multi-intent).
	 * Si la intención secundaria tiene un searchQuery, realiza una búsqueda RAG ligera.
	 * Devuelve la pregunta y el contexto RAG (si existe) para inyectarlos en generateReply.
	 */
	private resolveSecondaryContext = async (
		secondaryIntent: import('../openai.service').NLUIntent | undefined,
		userText: string,
	): Promise<{ secondaryQuestion?: string; ragContext?: string }> => {
		if (!secondaryIntent?.searchQuery) return {};

		const question = secondaryIntent.searchQuery;

		// Backstop anti-alucinación: el clasificador a veces fabrica una "pregunta
		// secundaria" tomando términos del historial (no del mensaje actual). Si
		// ningún término significativo del searchQuery aparece en el mensaje actual
		// del cliente, descartamos la secundaria para no responder algo que el
		// cliente nunca preguntó (ej. "¿cuál me recomiendas?" generando una
		// supuesta pregunta sobre "fragancia" vista antes en el historial).
		const normalizedUserText = normalizeText(userText);
		const queryTokens = normalizeText(question)
			.split(/\s+/)
			.filter(w => w.length > 3);
		const groundedInMessage =
			queryTokens.length > 0 &&
			queryTokens.some(w => normalizedUserText.includes(w));
		if (!groundedInMessage) {
			console.log(
				`[NLU] Dropping ungrounded secondary question "${question}" — not present in user message: "${userText}"`,
			);
			return {};
		}

		try {
			const ragResults = await this.ragDocService.search(
				question,
				undefined,
				0.5,
			);
			if (ragResults.length > 0) {
				return {
					secondaryQuestion: question,
					ragContext: this.ragDocService.formatContext(ragResults),
				};
			}
		} catch {
			// RAG failure is non-critical for secondary intent
		}
		return { secondaryQuestion: question };
	};
}
