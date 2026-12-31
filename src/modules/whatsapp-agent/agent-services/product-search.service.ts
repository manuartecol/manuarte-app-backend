import { Op } from 'sequelize';
import { sequelize } from '../../../config/database';
import { ProductModel } from '../../product/model';
import { ProductVariantModel } from '../../product-variant/model';
import { StockItemModel } from '../../stock-item/model';
import { WhatsAppLogService } from '../logging/log.service';
import type { OpenAIService } from '../openai.service';
import {
	AiUnavailableError,
	formatPrice,
	normalizeText,
	stemTerm,
	SYNONYMS,
	SYNONYM_REPLACEMENTS,
} from '../utils';
import { MAX_PRODUCT_RESULTS } from '../constants';
import {
	CartItem,
	ProductChoice,
	ProductListEntry,
	UserSession,
} from '../types';
import {
	detectRequestedWeightGrams,
	resolveVariantByWeight,
	fuzzyWordMatch,
	productMentions,
	isRejectedMention,
	namesFamily,
	type ProductMention,
	asksForMoreOfSame,
	measureAfterMention,
	measureBeforeMention,
	productWordsOf,
	unsaidNameWords,
	mentionHasAmount,
	detectRequestedMeasure,
	parseVariantMeasure,
	resolveVariantByMeasure,
	resolveVariant,
	allHintWordsMatch,
	classifyPresentationPreference,
	resolveWeightedPresentation,
	WeightedPresentationResult,
	parseVariantWeightGrams,
	presentationFormKeyword,
	variantHasForm,
	variantAmountIn,
	formatMeasureAmount,
	Measure,
	PRESENTATION_AMBIGUITY_MIN_GRAMS,
	saysUnits,
} from '../helpers/product-helpers';
import { addToCart } from '../helpers/cart-helpers';

/**
 * Precios que el cliente deja a propósito en lo que no vende: 0 en cualquier
 * moneda, o menos de $100 pesos (casi siempre $1). En USD $1 sí es un precio
 * real, por eso el umbral solo aplica a COP. Lo correcto es desactivar la
 * presentación en la bodega; esto evita que Gema la ofrezca mientras tanto
 */
const OFFERABLE_PRICE = {
	[Op.and]: [
		{ price: { [Op.gt]: 0 } },
		{
			[Op.or]: [{ currency: { [Op.ne]: 'COP' } }, { price: { [Op.gte]: 100 } }],
		},
	],
};

// Tokens de peso/medida que describen la PRESENTACIÓN (variante), no el producto.
// Se excluyen de los términos OBLIGATORIOS de la búsqueda por nombre (ver buildProductReply).
const MEASURE_TOKEN =
	/^(kilos?|kgs?|gramos?|grs?|ml|mililitros?|litros?|lts?|cc|onzas?|oz)$/i;

// Palabras de FORMA/presentación (bloque, caja…). Como anotamos variantes con
// "(BLOQUE)", "CAJA…", buscar estos términos en NOMBRES DE VARIANTE haría que
// "bloque" matcheara TODAS las bases → ruido. Son presentación (se resuelven por
// variantHint), no atributos que identifican el producto: se excluyen del match
// por variante (NO del match por nombre: hay productos como "Caja Glan Colores").
const FORM_TOKEN = /^(bloque|bloques|caja|cajas|bulto|bultos|paca|pacas)$/i;

export class ProductSearchService {
	constructor(
		private logService: WhatsAppLogService,
		private openai: Pick<OpenAIService, 'pickCatalogMatches'>,
	) {}

	filterCartItemsByStock = async (
		cartItems: CartItem[],
		stockIds: string[],
	): Promise<{ purchasableItems: CartItem[]; blockedItems: CartItem[] }> => {
		const purchasableItems: CartItem[] = [];
		const blockedItems: CartItem[] = [];

		for (const item of cartItems) {
			if (!item.stockItemId) {
				purchasableItems.push(item);
				continue;
			}
			try {
				const stockItem = await StockItemModel.findOne({
					where: {
						id: item.stockItemId,
						active: true,
						...(stockIds.length > 0 ? { stockId: { [Op.in]: stockIds } } : {}),
					},
					attributes: ['quantity'],
				});
				if (!stockItem || Number(stockItem.get('quantity')) < item.quantity) {
					blockedItems.push(item);
				} else {
					purchasableItems.push(item);
				}
			} catch {
				// En caso de error al consultar stock, incluir el ítem
				purchasableItems.push(item);
			}
		}

		return { purchasableItems, blockedItems };
	};

	/**
	 * Devuelve TODAS las variantes activas de un producto con su stock en las bodegas
	 * dadas, INCLUIDAS las agotadas (totalQty 0). Se usa para detectar cuando la
	 * presentación que pidió el cliente (ej. bloque) existe en el catálogo pero está
	 * agotada en su país, y así informarlo en vez de sustituirla en silencio.
	 */
	getVariantsWithStock = async (
		productId: string,
		stockIds: string[],
	): Promise<
		Array<{
			variantId: string;
			stockItemId: string | null;
			name: string;
			totalQty: number;
			price: string | null;
		}>
	> => {
		const stockItemWhere =
			stockIds.length > 0
				? { stockId: { [Op.in]: stockIds }, active: true, ...OFFERABLE_PRICE }
				: { active: true, ...OFFERABLE_PRICE };
		try {
			const product = await ProductModel.findByPk(productId, {
				attributes: ['id'],
				include: [
					{
						model: ProductVariantModel,
						as: 'productVariants',
						attributes: ['id', 'name'],
						include: [
							{
								model: StockItemModel,
								as: 'stockItems',
								attributes: ['id', 'quantity', 'price'],
								where: stockItemWhere,
								required: false,
							},
						],
					},
				],
			});
			type V = {
				id: string;
				name: string;
				stockItems: { id: string; quantity: number; price: string }[];
			};
			const variants = (product?.get('productVariants') as V[] | undefined) ?? [];
			return variants.map(v => ({
				variantId: v.id,
				stockItemId: v.stockItems[0]?.id ?? null,
				name: v.name,
				totalQty: v.stockItems.reduce((s, si) => s + Number(si.quantity), 0),
				price: v.stockItems[0]?.price ?? null,
			}));
		} catch (error) {
			console.error('[WhatsApp Agent] Error in getVariantsWithStock:', error);
			return [];
		}
	};

	/** Devuelve el stock disponible actual de un stockItem (0 si no existe). */
	getAvailableStock = async (
		stockItemId: string,
		stockIds: string[],
	): Promise<number> => {
		try {
			const si = await StockItemModel.findOne({
				where: {
					id: stockItemId,
					active: true,
					...(stockIds.length > 0 ? { stockId: { [Op.in]: stockIds } } : {}),
				},
				attributes: ['quantity'],
			});
			return si ? Number(si.get('quantity')) : 0;
		} catch {
			return 0;
		}
	};

	/**
	 * Resuelve un producto contra la lista activa de la conversación: cuando el
	 * bot acaba de mostrar opciones, "la blanca" se refiere a una de ellas, no a
	 * una búsqueda nueva en BD. Identidad estricta (todas las palabras del hint
	 * deben coincidir) y pool de variantes entre entradas hermanas (las listas de
	 * sugerencias vienen aplanadas: una entrada por variante).
	 * Retorna null si nada coincide → el caller decide (p. ej. búsqueda en BD).
	 */
	resolveFromActiveList = (
		list: ProductListEntry[] | undefined,
		productHint: string,
		variantHint?: string,
	): {
		product: ProductListEntry;
		variant: ProductListEntry['variants'][0];
		units: number;
	} | null => {
		if (!list?.length || !productHint) return null;
		const matched = list.filter(e => allHintWordsMatch(productHint, e.name));
		if (matched.length === 0) return null;
		// "La palma" con la de vaso y la APF en la lista: no se elige por el cliente,
		// la búsqueda vuelve a mostrar las opciones
		if (new Set(matched.map(e => e.productId)).size > 1) return null;

		const pool = matched.flatMap(e =>
			e.variants.map(v => ({ entry: e, variant: v })),
		);
		const inStock = pool.filter(p => p.variant.totalQty > 0);
		const candidates = inStock.length > 0 ? inStock : pool;
		if (candidates.length === 0) return null;

		if (variantHint) {
			// Peso o volumen ("2 kilos", "1 litro") → variante cuya medida calce y
			// unidades necesarias
			const measure = detectRequestedMeasure(variantHint);
			if (measure !== null) {
				const byWeight = resolveVariantByMeasure(
					candidates.map(c => c.variant),
					measure,
				);
				if (byWeight) {
					const pair = candidates.find(c => c.variant === byWeight.variant);
					if (pair) {
						return {
							product: pair.entry,
							variant: byWeight.variant,
							units: byWeight.units,
						};
					}
				}
			}
			// Presentación como texto ("20 ml")
			const normalizedHint = normalizeText(variantHint);
			const byName = candidates.find(c => {
				const vn = normalizeText(c.variant.name ?? '');
				return (
					vn.length > 0 &&
					(vn.includes(normalizedHint) || normalizedHint.includes(vn))
				);
			});
			if (byName) {
				return { product: byName.entry, variant: byName.variant, units: 1 };
			}
			// La presentación pedida no está entre las opciones mostradas →
			// dejar que la búsqueda en BD resuelva (puede haber otras)
			return null;
		}

		// Con varias presentaciones y sin decir cuál no se elige por el cliente: la
		// búsqueda se las vuelve a mostrar
		if (candidates.length > 1) return null;
		return {
			product: candidates[0].entry,
			variant: candidates[0].variant,
			units: 1,
		};
	};

	// Una opción por presentación con existencias, hasta 8 para no saturar el mensaje.
	// Con peso o volumen pedido solo se ofrecen las presentaciones que lo cubren
	// exacto; si ninguna lo cubre, se muestran todas y se dice por qué
	buildProductChoice = (
		hint: string,
		quantity: number,
		products: ProductListEntry[],
		measure?: Measure | null,
	): ProductChoice => {
		const all = products.flatMap(p =>
			p.variants
				.filter(v => v.totalQty > 0)
				.map(v => ({ ...p, variants: [v] })),
		);
		const fits = measure
			? all.filter(o => {
					const amount = variantAmountIn(
						o.variants[0].name,
						measure.dimension,
					);
					return amount !== null && amount > 0 && measure.base % amount === 0;
				})
			: all;
		const options = (fits.length > 0 ? fits : all).slice(0, 8);
		return {
			hint,
			quantity,
			measure: measure && fits.length > 0 ? measure : undefined,
			reason:
				measure && fits.length === 0
					? `El cliente pidió ${formatMeasureAmount(measure)} de "${hint}" y ninguna presentación suma esa cantidad exacta. Díselo en una frase y ofrécele lo que hay.`
					: undefined,
			noExactMeasure: measure && fits.length === 0 ? measure : undefined,
			options,
		};
	};

	/**
	 * Procesa una lista de productos y los agrega al carrito de la sesión.
	 * Usado en request_quote y en los handlers de awaiting_confirmation.
	 * Cada ítem se resuelve primero contra la lista activa de la conversación y,
	 * si no está ahí, con búsqueda en BD.
	 * @returns objecto con número de productos agregados, lista de productos sin stock
	 *          y detalles de sin-stock con alternativas disponibles
	 */
	processProductListItems = async (
		items: Array<{
			productHint: string;
			quantity: number;
			variantHint?: string;
			/** Calza con varios productos: no resolver con la lista que quedó de antes */
			askWhich?: boolean;
		}>,
		session: UserSession,
		currency: string,
		countryInfo: {
			currency: string;
			stockIds: string[];
			shopId: string;
			isoCode: string;
		} | null,
		mode: 'quote' | 'purchase' = 'purchase',
		/** Texto normalizado del cliente, para saber si dijo las unidades aparte de la medida. */
		customerText?: string,
		/** Si hay menos stock que lo pedido, no agregar lo disponible: el caller pregunta. */
		askOnShortage = false,
		/** Productos ya en el pedido cuyas unidades se SUMAN a las que hay ("agrégueme 2
		 * de avena" con 3 de avena son 5). Sin esto se fija la cantidad pedida. */
		addsToCart?: (hint: string) => boolean,
	): Promise<{
		added: number;
		outOfStock: string[];
		outOfStockDetails: Array<{
			name: string;
			currentStock: number;
			/** Cuántas unidades pidió, cuando se agregó menos por falta de stock. */
			requested?: number;
			alternatives: Array<{ name: string; stock: number }>;
		}>;
		/** Ítems cuyo peso es ambiguo entre kilos sueltos y bloque/caja: el caller debe preguntar. */
		presentationChoices: Array<{
			product: ProductListEntry;
			requestedGrams: number;
			ambiguous: Extract<WeightedPresentationResult, { mode: 'ambiguous' }>;
		}>;
		/** Ítems cuya presentación a granel (bloque/caja) existe pero está agotada aquí: ofrecer kilos. */
		bulkUnavailable: Array<{
			product: ProductListEntry;
			bulkName: string;
			requestedGrams: number;
			kiloVariant: ProductListEntry['variants'][0];
		}>;
		/** Ítems con varios productos o presentaciones posibles: el caller pregunta cuál. */
		productChoices: ProductChoice[];
		/** Con askOnShortage: ítems con stock menor a lo pedido, que NO se agregaron. */
		stockShortages: Array<{
			product: ProductListEntry;
			variant: ProductListEntry['variants'][0];
			requested: number;
			available: number;
			inCart?: number;
			mode?: 'increase' | 'set';
		}>;
		/** Lo que no está en el catálogo: hay que decírselo, no callarlo */
		notFound: string[];
		/** Lo que se armó con varios envases pequeños ("100 ml" → 5 de 20 ml) */
		conversions: Array<{ name: string; asked: string; units: number; size: string }>;
	}> => {
		let added = 0;
		const notFound: string[] = [];
		const conversions: Array<{ name: string; asked: string; units: number; size: string }> = [];
		const outOfStock: string[] = [];
		const outOfStockDetails: Array<{
			name: string;
			currentStock: number;
			/** Cuántas unidades pidió, cuando se agregó menos por falta de stock. */
			requested?: number;
			alternatives: Array<{ name: string; stock: number }>;
		}> = [];
		const presentationChoices: Array<{
			product: ProductListEntry;
			requestedGrams: number;
			ambiguous: Extract<WeightedPresentationResult, { mode: 'ambiguous' }>;
		}> = [];
		const bulkUnavailable: Array<{
			product: ProductListEntry;
			bulkName: string;
			requestedGrams: number;
			kiloVariant: ProductListEntry['variants'][0];
		}> = [];
		const productChoices: ProductChoice[] = [];
		const choiceFrom = this.buildProductChoice;
		const stockShortages: Array<{
			product: ProductListEntry;
			variant: ProductListEntry['variants'][0];
			requested: number;
			available: number;
			inCart?: number;
			mode?: 'increase' | 'set';
		}> = [];
		// "20 fragancias de 20 ml": la medida es el tamaño de cada frasco y el 20 de
		// adelante son las unidades. Sin esto, la medida se tomaba como el total
		// pedido (20 ml = 1 frasco). Solo cuenta si el número aparece en el texto
		// FUERA de la medida, para no multiplicar "4 kilos" (el NLU repite el 4 en
		// quantity) ni convertir "500 gramos" en 500 unidades.
		const unitsFromMeasure = (measureUnits: number, qty: number): number =>
			measureUnits === 1 &&
			qty > 1 &&
			saysUnits(customerText ?? '', qty)
				? qty
				: measureUnits;

		const pushOutOfStock = (
			hint: string,
			allVariants: Array<{ variantId: string; name: string; totalQty: number }>,
			chosenVariantId?: string,
			chosenStock = 0,
			requested?: number,
		) => {
			outOfStock.push(hint);
			const alternatives = allVariants
				.filter(v => v.variantId !== chosenVariantId && v.totalQty > 0)
				.map(v => ({ name: v.name, stock: v.totalQty }));
			outOfStockDetails.push({
				name: hint,
				currentStock: chosenStock,
				requested,
				alternatives,
			});
		};

		let currentHint = '';
		// Agrega una variante resuelta al carrito, gestionando stock y avisos de sin-stock.
		const addResolved = (
			product: ProductListEntry,
			variant: ProductListEntry['variants'][0],
			unitsAsked: number,
			/** La cantidad salió de un peso o volumen ("5 kilos"): es el total que quiere */
			isTotal = false,
		) => {
			const stock = variant.totalQty;
			const inCart = session.cart?.find(
				i => i.productVariantId === variant.variantId,
			)?.quantity;
			// Un total ("5 kilos") se fija, pero agregar nunca puede bajar lo que ya lleva
			const sums =
				inCart !== undefined &&
				(!isTotal || unitsAsked <= inCart) &&
				!!addsToCart?.(currentHint);
			const unitsRequested = sums ? inCart + unitsAsked : unitsAsked;
			const realName = [product.name, variant.name]
				.filter(Boolean)
				.join(' ')
				.trim();
			if (mode === 'purchase' && stock === 0) {
				pushOutOfStock(realName, product.variants, variant.variantId, stock);
				return;
			}
			if (mode === 'purchase' && askOnShortage && stock < unitsRequested) {
				stockShortages.push({
					product,
					variant,
					requested: unitsRequested,
					available: stock,
					...(inCart !== undefined
						? { inCart, mode: sums ? ('increase' as const) : ('set' as const) }
						: {}),
				});
				return;
			}
			const cartQty =
				mode === 'quote' ? unitsRequested : Math.min(unitsRequested, stock);
			const size = parseVariantMeasure(variant.name);
			if (isTotal && unitsAsked > 2 && size && size.base < 1000) {
				conversions.push({
					name: product.name,
					asked: formatMeasureAmount({ ...size, base: size.base * unitsAsked }),
					units: unitsAsked,
					size: variant.name,
				});
			}
			addToCart(session, product, cartQty, currency, variant);
			added++;
			if (stock < unitsRequested) {
				pushOutOfStock(
					realName,
					product.variants,
					variant.variantId,
					stock,
					unitsRequested,
				);
			}
		};

		for (const item of items) {
			currentHint = item.productHint;
			try {
				const qtyRequested = Math.max(1, item.quantity || 1);

				// 1) Resolver contra la lista activa de la conversación: si el bot
				//    acaba de mostrar opciones, el hint se refiere a una de ellas.
				const fromList = this.resolveFromActiveList(
					item.askWhich ? undefined : session.lastProductList,
					item.productHint,
					item.variantHint,
				);
				if (fromList) {
					// Revalidar stock EN VIVO: la lista activa persiste en Redis (2h) y su
					// totalQty puede estar desactualizado o ser de otra bodega/país. En compra,
					// si no hay stock real, NO agregar desde la lista: caer a la búsqueda en BD.
					const activeStockIds =
						countryInfo?.stockIds ?? session.lastCountryInfo?.stockIds ?? [];
					const liveStock = fromList.variant.stockItemId
						? await this.getAvailableStock(
								fromList.variant.stockItemId,
								activeStockIds,
							)
						: 0;
					if (mode === 'purchase' && liveStock <= 0) {
						console.log(
							`[WhatsApp Agent] Active-list item "${item.productHint}" (${fromList.product.name} – ${fromList.variant.name}) has no live stock → falling back to DB search`,
						);
					} else {
						console.log(
							`[WhatsApp Agent] Product list item "${item.productHint}" resolved from active list: ${fromList.product.name} – ${fromList.variant.name}`,
						);
						addResolved(
							fromList.product,
							{ ...fromList.variant, totalQty: liveStock },
							fromList.units * qtyRequested,
							fromList.units > 1,
						);
						continue;
					}
				}

				// 2) Búsqueda en BD
				const result = await this.buildProductReply(
					normalizeText(item.productHint),
					countryInfo ?? session.lastCountryInfo ?? null,
					item.productHint,
				);
				if (!result.productFound || result.products.length === 0) {
					console.log(
						`[WhatsApp Agent] Product list item not found: "${item.productHint}"`,
					);
					if (result.outOfStockProductName) {
						outOfStock.push(result.outOfStockProductName);
						outOfStockDetails.push({
							name: result.outOfStockProductName,
							currentStock: 0,
							alternatives: [],
						});
					} else {
						notFound.push(item.productHint);
					}
					continue;
				}
				// "Dos ceras APF" calza con la de palma y con la de soya: no se elige por
				// el cliente, se le pregunta. Solo cuentan los productos que tienen todas
				// las palabras de lo pedido, no los parecidos que trae la búsqueda
				let matching = result.products.filter(p =>
					allHintWordsMatch(item.productHint, p.name),
				);
				// Con peso o volumen pedido, solo cuentan los productos que lo pueden
				// cumplir: "7 kilos de parafina" calza por nombre con la granulada (kg) y
				// con la líquida (lt), pero solo la granulada se vende por kilo. Sin esto
				// se preguntaba "¿cuál?" con una sola opción.
				const listMeasure = item.variantHint
					? detectRequestedMeasure(item.variantHint)
					: null;
				if (matching.length > 1 && listMeasure) {
					const fitting = matching.filter(p =>
						p.variants.some(v => {
							const amount = variantAmountIn(v.name, listMeasure.dimension);
							return (
								v.totalQty > 0 &&
								amount !== null &&
								amount > 0 &&
								listMeasure.base % amount === 0
							);
						}),
					);
					if (fitting.length === 1) matching = fitting;
				}
				if (result.picked) {
					productChoices.push({
						...choiceFrom(item.productHint, qtyRequested, result.products, listMeasure),
						picked: true,
					});
					continue;
				}
				// Ninguno tiene todas las palabras y hay varios: tampoco se toma el primero
				if (matching.length === 0 && result.products.length > 1) {
					matching = result.products;
				}
				if (matching.length > 1) {
					productChoices.push(
						choiceFrom(
							item.productHint,
							qtyRequested,
							matching,
							listMeasure,
						),
					);
					continue;
				}
				const product = matching[0] ?? result.products[0];
				const qty = qtyRequested;

				if (item.variantHint) {
					// 0) Forma nombrada ("bloque"/"caja") y presentaciones a granel agotadas.
					const stockIds =
						countryInfo?.stockIds ?? session.lastCountryInfo?.stockIds ?? [];
					const prefForm = classifyPresentationPreference(item.variantHint);
					const hintGrams = detectRequestedWeightGrams(item.variantHint);
					const formKeyword =
						prefForm === 'bulk'
							? normalizeText(item.variantHint).match(
									/(bloque|caja|bulto|paca)/,
								)?.[1]
							: undefined;

					// 0a) Forma nombrada SIN peso ("un bloque", "una caja"): si una variante
					//     EN STOCK la nombra literalmente, ESA es la presentación pedida. Qué
					//     significa "bloque" depende del producto (cera de soya: "1 KILO
					//     (BLOQUE)"; bases de glicerina: "10 KILOS (BLOQUE)"), así que el
					//     nombre manda antes que cualquier heurística de peso.
					//     (product.variants solo trae variantes con stock.)
					if (formKeyword && hintGrams === null) {
						const byFormName = [...product.variants]
							.filter(v => normalizeText(v.name).includes(formKeyword))
							.sort((a, b) => b.totalQty - a.totalQty)[0];
						if (byFormName) {
							addResolved(product, byFormName, qtyRequested);
							continue;
						}
					}

					// 0b) Presentación a granel (bloque/caja) pedida pero AGOTADA en el país
					//     del cliente: informar y ofrecer la alternativa, en vez de sustituir
					//     en silencio por la presentación por kilo.
					const wantsBulk =
						prefForm === 'bulk' ||
						(hintGrams !== null &&
							hintGrams >= PRESENTATION_AMBIGUITY_MIN_GRAMS);
					// Con una forma nombrada solo cuentan las presentaciones que la llevan en
					// el nombre; sin ella, lo grande es cualquier presentación de más de 1 kg
					const form = presentationFormKeyword(item.variantHint);
					const isBulkVariant = (name: string) =>
						form
							? variantHasForm(name, form)
							: (parseVariantWeightGrams(name) ?? 0) > 1000;
					const inStockBulk = product.variants.some(v =>
						isBulkVariant(v.name),
					);
					if (wantsBulk && !inStockBulk) {
						const full = await this.getVariantsWithStock(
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
						// Preferir la presentación que calza con lo pedido: peso exacto si el
						// cliente dio peso; si nombró la forma, la MÁS PEQUEÑA que la nombra
						// (no la más grande del catálogo: "bloque" no significa "40 kilos").
						const catalogBulk =
							(hintGrams !== null
								? bulks.find(
										v => parseVariantWeightGrams(v.name) === hintGrams,
									)
								: undefined) ??
							(formKeyword
								? [...bulks]
										.reverse()
										.find(v => normalizeText(v.name).includes(formKeyword))
								: undefined) ??
							bulks[0];
						if (catalogBulk) {
							// La presentación a granel existe en catálogo pero está agotada aquí.
							const kiloVariant = product.variants.find(
								v => parseVariantWeightGrams(v.name) === 1000,
							);
							if (kiloVariant) {
								// Hay presentación por kilo → ofrecerla (mensaje natural en el caller).
								const bulkGrams =
									parseVariantWeightGrams(catalogBulk.name) ?? 10000;
								// "10 kilos" sin nombrar la caja y no alcanzan los kilos sueltos: lo
								// que importa es cuántos kilos quedan, no que falte una caja que el
								// cliente no pidió.
								const kilos =
									hintGrams !== null && !form && hintGrams % 1000 === 0
										? hintGrams / 1000
										: null;
								if (
									askOnShortage &&
									mode === 'purchase' &&
									kilos !== null &&
									kiloVariant.totalQty > 0 &&
									kilos > kiloVariant.totalQty &&
									!presentationFormKeyword(customerText)
								) {
									addResolved(product, kiloVariant, kilos, true);
									continue;
								}
								bulkUnavailable.push({
									product,
									bulkName: catalogBulk.name,
									requestedGrams: hintGrams ?? bulkGrams * qtyRequested,
									kiloVariant,
								});
								continue;
							}
							// Sin kilo tampoco: agotado de verdad, reportar con alternativas (las que haya).
							const realName = `${product.name} ${catalogBulk.name}`.trim();
							pushOutOfStock(
								realName,
								product.variants.map(v => ({
									variantId: v.variantId,
									name: `${product.name} ${v.name}`.trim(),
									totalQty: v.totalQty,
								})),
								catalogBulk.variantId,
								0,
							);
							continue;
						}
						// Pidió "bloque" o "caja" y ninguna presentación se llama así: no se
						// asume cuál es, se le muestran las que hay
						if (form && hintGrams === null) {
							productChoices.push(
								choiceFrom(item.productHint, qtyRequested, [product]),
							);
							continue;
						}
						// Sin presentación a granel en catálogo (producto solo por kilo):
						// continúa con la resolución normal (agrega kilos).
					}

					// El tamaño/presentación/peso viene como texto libre en variantHint
					// (ej: "5 kilos", "20 ml", "bloque", "caja de 10 kilos").
					// 1) Si el hint expresa un PESO (ej: "4 kilos"), resolver por peso PRIMERO.
					//    Esto cubre el caso en que el producto se vende por kilo (variante "KILO")
					//    y el cliente pide "4 kilos": son 4 unidades, no 1. resolveVariant no
					//    puede inferir el multiplicador (devuelve la variante única tal cual).
					// El volumen ("2 litros", "500 ml") se resuelve igual, sin la política
					// de kilos sueltos frente a bloque, que es solo de peso
					const requestedMeasure = detectRequestedMeasure(item.variantHint);
					if (requestedMeasure?.dimension === 'volume') {
						const byVolume = resolveVariantByMeasure(
							product.variants,
							requestedMeasure,
						);
						if (byVolume) {
							addResolved(
								product,
								byVolume.variant,
								unitsFromMeasure(byVolume.units, qty),
								byVolume.units > 1,
							);
							continue;
						}
					}
					const requestedGrams = detectRequestedWeightGrams(item.variantHint);
					if (requestedGrams !== null) {
						// Presentación dual (KILO + bloque/caja): respeta la preferencia
						// explícita del cliente y, si el peso es ambiguo (≥ umbral) sin
						// preferencia, lo expone para que el caller pregunte (no se asume).
						const pref = classifyPresentationPreference(item.variantHint);
						const wp = resolveWeightedPresentation(
							product.variants,
							requestedGrams,
							pref,
							form,
						);
						if (wp.mode === 'ambiguous') {
							presentationChoices.push({
								product,
								requestedGrams,
								ambiguous: wp,
							});
							continue;
						}
						const byWeight =
							wp.mode === 'resolved'
								? { variant: wp.variant, units: wp.units }
								: resolveVariantByWeight(product.variants, requestedGrams);
						if (byWeight) {
							// El peso YA expresa la cantidad total ("4 kilos" → 4 unidades de KILO).
							// NO multiplicar por qty: el NLU suele repetir el mismo número en
							// quantity y en el peso ("4 kilos" → quantity:4 + variantHint:"4 kilos"),
							// lo que daría 16 (4×4). Mismo criterio que la búsqueda directa.
							addResolved(
								product,
								byWeight.variant,
								unitsFromMeasure(byWeight.units, qty),
								byWeight.units > 1,
							);
							continue;
						}
					}
					// Peso o volumen que ninguna presentación cubre exacto ("medio litro"
					// con solo 1 lt): no se redondea, se le muestran las que hay
					if (requestedMeasure !== null) {
						productChoices.push(
							choiceFrom(item.productHint, qty, [product], requestedMeasure),
						);
						continue;
					}
					// 2) Sin peso (ej: "20 ml", "bloque") o peso sin match: match directo de la
					//    presentación contra el texto libre de las variantes en BD.
					const resolved = resolveVariant(
						product,
						item.variantHint,
						normalizeText(item.productHint),
						true,
					);
					if (resolved) {
						addResolved(product, resolved, qty);
					} else {
						// "Azul" y no hay azul: se le muestran las que hay, no se elige otra
						productChoices.push(choiceFrom(item.productHint, qty, [product]));
					}
				} else if (product.variants.length === 1) {
					addResolved(product, product.variants[0], qty);
				} else {
					// Varias presentaciones sin decir cuál: se pregunta, igual que en la
					// búsqueda directa. Antes se tomaba la más barata, y un precio de relleno
					// ($1) hacía que ganara la caja de 10 kg
					const inStock = product.variants.filter(v => v.totalQty > 0);
					if (inStock.length === 1) {
						addResolved(product, inStock[0], qty);
					} else if (inStock.length > 1) {
						productChoices.push(choiceFrom(item.productHint, qty, [product]));
					}
				}
			} catch (err) {
				console.error(
					`[WhatsApp Agent] Error processing product list item: "${item.productHint}"`,
					err,
				);
				if (err instanceof AiUnavailableError) throw err;
				throw new AiUnavailableError('search', err);
			}
		}
		return {
			added,
			outOfStock,
			outOfStockDetails,
			presentationChoices,
			bulkUnavailable,
			productChoices,
			stockShortages,
			notFound,
			conversions,
		};
	};

	/**
	 * Devuelve, por cada producto que extrajo el NLU, el nombre completo que dijo el
	 * cliente cuando el NLU lo recortó o apuntó a otro parecido: "cera de palma para
	 * moldes" llegaba como "cera de palma" y se sumaba a la de vaso. Solo corrige si
	 * el catálogo tiene un producto con TODAS esas palabras; si no, undefined.
	 */
	completeProductNames = async (
		entries: Array<{
			/** Producto al que apunta el cambio: el del pedido o el que nombró el NLU */
			target: string;
			quantity?: number;
			measureText?: string;
			/** false: solo ocupa su mención (p. ej. un producto que se quita) */
			fixable: boolean;
			/** El cambio agrega producto: si lo dicho calza con varios, hay que preguntar */
			adds: boolean;
		}>,
		normalizedText: string,
		countryInfo: { currency: string; stockIds: string[] } | null,
		session: UserSession,
	): Promise<
		Array<{
			name?: string;
			/** `name` calza con varios productos y el cliente no dijo cuál */
			askWhich?: boolean;
			/** La medida que dijo junto al producto ("20 ml") */
			measure?: string;
			/** El peso o volumen que pidió ("2 kilos de ...") */
			amount?: string;
		}>
	> => {
		const out: Array<{
			name?: string;
			askWhich?: boolean;
			measure?: string;
			amount?: string;
		}> = entries.map(() => ({}));
		const catalogNames = async (phrase: string): Promise<string[]> => {
			const found = await this.buildProductReply(phrase, countryInfo, phrase, undefined, true);
			return [
				...new Set(
					[
						...found.products.map(p => p.name),
						...(found.outOfStockProductName ? [found.outOfStockProductName] : []),
					].filter(n => allHintWordsMatch(phrase, n)),
				),
			];
		};
		const covers = (target: string, words: string[]) => {
			const tw = normalizeText(target).split(/\s+/);
			return words.filter(w => !tw.some(t => fuzzyWordMatch(t, w)));
		};
		// Primero cada producto ocupa la mención que lo nombra bien; así las que sobran
		// son las que el NLU recortó o confundió.
		const claimed = new Set<number>();
		const settled = entries.map(e => {
			// La que más palabras suyas tiene: en "glicerina blanca, arcilla blanca" la
			// arcilla no es la primera "blanca"
			const [own] = productMentions(normalizedText, e.target)
				.filter(
					m =>
						!claimed.has(m.start) &&
						!(e.adds && isRejectedMention(m)) &&
						covers(e.target, m.words).length === 0,
				)
				.sort((a, b) => b.words.length - a.words.length || a.start - b.start);
			if (own) claimed.add(own.start);
			return own;
		});
		// "Quiero la de soya, no la de palma": lo que distingue al producto va suelto, sin
		// "cera" al lado. Son las palabras del NLU que el cliente dijo fuera de otra mención.
		const tokens = normalizedText.split(/[^a-z0-9]+/).filter(w => w.length > 2);
		const looseWords = (target: string, words: string[]): string[] => {
			const named = new Set([
				...words,
				...settled.flatMap((m, i) => (m && !entries[i].adds ? m.words : [])),
			]);
			return unsaidNameWords(target, [...named]).filter(w =>
				tokens.some(t => fuzzyWordMatch(t, w)),
			);
		};
		const byLooseWords = async (
			target: string,
			mention: ProductMention | undefined,
		): Promise<string | undefined> => {
			const said = mention ? productWordsOf(mention) : [];
			const loose = looseWords(target, said);
			const family = normalizeText(target).split(/\s+/)[0];
			const tries: string[][] = [];
			if (mention && !namesFamily(mention)) {
				// "La cera apf... quiero la de soya": el tipo lo dijo en la otra mención
				const others = productMentions(normalizedText, target)
					.filter(m => m.start !== mention.start && namesFamily(m) && !isRejectedMention(m))
					.map(productWordsOf);
				tries.push(...others.map(o => [...o, ...said]), [family, ...said]);
			}
			if (loose.length > 0) tries.push([family, ...said, ...loose], [family, ...loose]);
			// "Arcilla blanca" no se puede volver "arcilla": lo que dijo no se le quita
			const kept = unsaidNameWords(target, []).filter(w =>
				(mention?.words ?? tokens).some(t => fuzzyWordMatch(t, w)),
			);
			for (const words of tries.map(t => [...new Set(t)])) {
				const phrase = words.join(' ');
				if (covers(phrase, kept).length > 0) continue;
				const names = await catalogNames(phrase);
				if (names.length > 0) return names.length === 1 ? names[0] : phrase;
			}
			return undefined;
		};
		for (const [idx, e] of entries.entries()) {
			const own = settled[idx];
			if (!own || !e.adds) continue;
			out[idx].measure = measureAfterMention(own);
			out[idx].amount = measureBeforeMention(own);
			// "2 ceras apf": el NLU lo vuelve el nombre completo de una de ellas (la que ya
			// estaba en el pedido o la última que se ofreció). Si lo dicho calza con varias
			// y no se está hablando de una en concreto, se pregunta cuál.
			const words = productWordsOf(own);
			const phrase = words.join(' ');
			if (!phrase) continue;
			// "La cera apf... quiero la de soya": entre las dos menciones ya dijo cuál
			if (!namesFamily(own)) {
				const joined = await byLooseWords(e.target, own);
				if (joined && (await catalogNames(joined)).length === 1) {
					out[idx].name = joined;
					continue;
				}
			}
			const cartNames = (session.cart ?? [])
				.map(i => i.productName)
				.filter(n => allHintWordsMatch(phrase, n));
			const known = [
				e.target,
				...cartNames,
				...(session.lastProductList ?? [])
					.map(p => p.name)
					.filter(n => allHintWordsMatch(phrase, n)),
			];
			if (
				!known.some(n => unsaidNameWords(n, words).length > 0) ||
				(cartNames.length > 0 && asksForMoreOfSame(own)) ||
				this.isAboutShownProduct(session, phrase, cartNames.length > 0)
			) {
				continue;
			}
			const chosen = await byLooseWords(e.target, own);
			const options = await catalogNames(chosen ?? phrase);
			if (options.length === 0) continue;
			if (options.length === 1) {
				// El NLU inventa nombres ("cera de soya para moldes"): vale el del catálogo
				if (chosen || !allHintWordsMatch(e.target, options[0])) out[idx].name = options[0];
				continue;
			}
			if (chosen) {
				out[idx].name = chosen;
				out[idx].askWhich = true;
				continue;
			}
			out[idx].name = words.length === own.words.length ? own.text : phrase;
			out[idx].askWhich = true;
			console.log(
				`[WhatsApp Agent] "${out[idx].name}" matches several products, not assuming "${e.target}"`,
			);
		}
		for (const [idx, e] of entries.entries()) {
			if (settled[idx] || !e.fixable) continue;
			const free = productMentions(normalizedText, e.target).filter(
				m => !claimed.has(m.start) && !(e.adds && isRejectedMention(m)),
			);
			const chosen = e.adds
				? await byLooseWords(e.target, free.length === 1 ? free[0] : undefined)
				: undefined;
			if (chosen) {
				out[idx].name = chosen;
				if (free.length === 1) claimed.add(free[0].start);
				console.log(
					`[WhatsApp Agent] Product name completed from the message: "${e.target}" → "${chosen}"`,
				);
				continue;
			}
			const byAmount = free.filter(m =>
				mentionHasAmount(m.before, e.quantity, e.measureText),
			);
			const mention =
				free.length === 1
					? free[0]
					: byAmount.length === 1
						? byAmount[0]
						: undefined;
			if (!mention) continue;
			// De la frase completa hacia atrás: "cera de palma para moldes urgente"
			for (let end = mention.words.length; end >= 1; end--) {
				const words = mention.words.slice(0, end);
				if (covers(e.target, words).length === 0) break;
				const phrase = words.join(' ');
				const names = await catalogNames(phrase);
				if (names.length === 0) continue;
				out[idx].name = names.length === 1 ? names[0] : phrase;
				if (e.adds) {
					out[idx].measure = measureAfterMention(mention);
					out[idx].amount = measureBeforeMention(mention);
				}
				claimed.add(mention.start);
				console.log(
					`[WhatsApp Agent] Product name completed from the message: "${e.target}" → "${out[idx].name}"`,
				);
				break;
			}
			// Sin nombre mejor, la mención sigue siendo de este producto si lo nombra
			// entero ("avena dulce" para la avena): que no la tome otro cambio.
			if (
				!out[idx].name &&
				covers(
					mention.words.join(' '),
					normalizeText(e.target)
						.split(/\s+/)
						.filter(w => w.length > 3 && !/\d/.test(w) && w !== 'para'),
				).length === 0
			) {
				claimed.add(mention.start);
			}
		}
		return out;
	};

	/**
	 * "La cera quiero la de soya" llega como otra presentación de la de palma. Si el detalle
	 * es de otro producto de la misma familia, devuelve cómo buscarlo.
	 */
	findSiblingProduct = async (
		productName: string,
		detail: string,
		countryInfo: { currency: string; stockIds: string[] } | null,
	): Promise<{ name: string; products: ProductListEntry[] } | null> => {
		const words = normalizeText(detail)
			.split(/[^a-z0-9]+/)
			.filter(w => w.length > 2 && !/\d/.test(w));
		if (words.length === 0) return null;
		const family = normalizeText(productName).split(/\s+/)[0];
		const phrase = [...new Set([family, ...words])].join(' ');
		const found = await this.buildProductReply(phrase, countryInfo, phrase, undefined, true);
		const products = found.products.filter(
			p => p.name !== productName && allHintWordsMatch(phrase, p.name),
		);
		if (products.length === 0) return null;
		return { name: products.length === 1 ? products[0].name : phrase, products };
	};

	/**
	 * true si el cliente habla de un producto que se le acaba de mostrar ("la de soya"
	 * tras dos opciones): ahí el nombre corto basta. La lista de la sesión dura más que
	 * la pregunta, así que con el resumen del pedido de por medio ya no cuenta.
	 */
	private isAboutShownProduct = (
		session: UserSession,
		phrase: string,
		inCart: boolean,
	): boolean => {
		const shown = (session.lastProductList ?? []).filter(p =>
			allHintWordsMatch(phrase, p.name),
		).length;
		const last = session.lastBotMessage ?? '';
		const asked =
			/^\s*\d+[.)]\s/m.test(last) ||
			session.pendingStockConfirmQty !== undefined ||
			!!session.pendingChoiceQty ||
			!!session.pendingPresentationChoice;
		if (asked) return shown === 1;
		return shown > 0 && !inCart && !!last && !/^\s*\**total\b/im.test(last);
	};

	buildProductReply = async (
		normalizedText: string,
		countryInfo: { currency: string; stockIds: string[] } | null,
		aiSearchQuery?: string,
		// Contexto del cliente (jabón/vela): cuando una categoría tiene productos "para
		// jabon" y "para velas" (ej. colorantes), prioriza los que calzan con lo que el
		// cliente está haciendo. Solo reordena (los demás quedan en remainingProducts).
		craftContext?: 'jabon' | 'vela',
		/** Solo los que tienen todas las palabras, sin buscar parecidos */
		exactOnly = false,
	): Promise<{
		replyText: string;
		searchTerms: string[];
		productFound: boolean;
		suggestionsShown: boolean;
		products: ProductListEntry[];
		remainingProducts: ProductListEntry[];
		outOfStockProductName?: string;
		/** Ninguno tenía todas las palabras: son los que el modelo reconoció como lo pedido */
		picked?: boolean;
	}> => {
		const stopWords = [
			// intención
			'producto',
			'productos',
			'articulo',
			'articulos',
			'precio',
			'tienes',
			'tienen',
			'hay',
			'busco',
			'buscando',
			'buscar',
			'buscas',
			'quiero',
			'necesito',
			'cuesta',
			'vale',
			'disponible',
			'stock',
			'venden',
			'vende',
			'interesa',
			'vendes',
			// verbos comunes
			'estoy',
			'estas',
			'tiene',
			'tengo',
			// artículos y preposiciones
			'el',
			'la',
			'los',
			'las',
			'un',
			'una',
			'unos',
			'unas',
			'de',
			'del',
			'al',
			'por',
			'para',
			'con',
			'sin',
			'en',
			'que',
			// conectores y filler words
			'favor',
			'tambien',
			'mas',
			'si',
			'no',
			'me',
			'puedo',
			'porfavor',
			'gracias',
			'hola',
			'buen',
			'buenos',
			'buenas',
			'dias',
			'tardes',
			'noches',
			'como',
			'esta',
			'ese',
			'esa',
			'este',
			'esto',
			'eso',
			'esos',
			'esas',
			'aquellos',
			'aquellas',
			'sus',
			'les',
			'nos',
		];

		// If AI provided a clean search query, use it directly (skip stopword filtering)
		const baseText = aiSearchQuery
			? normalizeText(aiSearchQuery)
			: normalizedText;

		const searchTerms = aiSearchQuery
			? baseText
					.split(' ')
					.filter(
						w => w.length > 1 && !stopWords.includes(w) && !/^\d+$/.test(w),
					)
			: normalizedText
					.split(' ')
					.filter(
						w => w.length > 2 && !stopWords.includes(w) && !/^\d+$/.test(w),
					);

		const expandedTerms = [
			...new Set(
				searchTerms.flatMap(t => [t, ...(SYNONYMS[stemTerm(t)] ?? [])]),
			),
		];

		if (searchTerms.length === 0) {
			return {
				replyText: '¿Qué producto busca? Dígame el nombre y le ayudo. 😊',
				searchTerms: [],
				productFound: false,
				suggestionsShown: false,
				products: [],
				remainingProducts: [],
			};
		}

		try {
			const stockItemWhere =
				countryInfo && countryInfo.stockIds.length > 0
					? {
							stockId: { [Op.in]: countryInfo.stockIds },
							active: true,
							...OFFERABLE_PRICE,
						}
					: { active: true, ...OFFERABLE_PRICE };

			const variantInclude = {
				model: ProductVariantModel,
				as: 'productVariants',
				attributes: ['name', 'id'],
				include: [
					{
						model: StockItemModel,
						as: 'stockItems',
						attributes: ['id', 'quantity', 'price'],
						where: stockItemWhere,
						required: false,
					},
				],
			};

			// Búsqueda AND: todos los términos deben aparecer en el nombre.
			// EXCEPCIÓN: los tokens de peso/medida (kilo, gramos, ml, etc.) describen la
			// PRESENTACIÓN/variante, no el producto, y el peso se resuelve aparte por variante.
			// Si se exigieran en el nombre, una frase como "cera de palma kilo" desviaría la
			// búsqueda a un producto cuyo NOMBRE contenga "kilo" (ej: "Cera de palma - Caja x
			// 15 kilos", sin stock) en vez del producto real "Cera de Palma / de Vaso". Por eso
			// se excluyen del AND, pero se conservan en searchTerms para el scoring de relevancia.
			const coreSearchTerms = searchTerms.filter(t => !MEASURE_TOKEN.test(t));
			const andSearchTerms =
				coreSearchTerms.length > 0 ? coreSearchTerms : searchTerms;

			// Los términos en SYNONYM_REPLACEMENTS se reemplazan por su equivalente en BD
			// (ej: "esencia" → "fragancia") para evitar falsos positivos por substring.
			const effectiveTermsPerSearch = andSearchTerms.map(t => {
				const stem = stemTerm(t);
				return SYNONYM_REPLACEMENTS[stem] ?? [t];
			});

			// Match también por NOMBRE DE VARIANTE: hay productos cuyo atributo distintivo
			// está en la variante, no en el nombre (ej. "EASY COLOR 20 cc" var. ROSADO,
			// "Pigmento para cera arena" var. ROSADO). Buscamos qué productos tienen una
			// variante que contenga cada término (los tokens de medida ya se excluyeron de
			// andSearchTerms, así "kilo"/"20 gramos" no arrastran cualquier presentación).
			const variantStems = [
				...new Set(
					andSearchTerms
						.filter(t => !FORM_TOKEN.test(t))
						.flatMap(t => SYNONYM_REPLACEMENTS[stemTerm(t)] ?? [t])
						.map(t => stemTerm(t)),
				),
			];
			const productIdsByVariantStem = new Map<string, Set<string>>(
				variantStems.map(s => [s, new Set<string>()]),
			);
			try {
				const variantHitRows = (await ProductVariantModel.findAll({
					attributes: ['productId', 'name'],
					where: {
						[Op.or]: variantStems.map(stem =>
							sequelize.where(
								sequelize.fn(
									'unaccent',
									sequelize.col('ProductVariantModel.name'),
								),
								{ [Op.iLike]: `%${stem}%` },
							),
						),
					},
				})) as Array<{ productId: string; name: string }>;
				for (const row of variantHitRows) {
					const vName = normalizeText(row.name);
					for (const stem of variantStems) {
						if (vName.includes(stem))
							productIdsByVariantStem.get(stem)!.add(String(row.productId));
					}
				}
			} catch (e) {
				console.error('[WhatsApp Agent] variant-name lookup failed:', e);
			}

			let products = await ProductModel.findAll({
				attributes: ['id', 'name', 'description'],
				where: {
					name: { [Op.notILike]: 'flete' },
					[Op.and]: effectiveTermsPerSearch.map(terms => {
						const variantPids = terms.flatMap(term => [
							...(productIdsByVariantStem.get(stemTerm(term)) ?? []),
						]);
						return {
							[Op.or]: [
								...terms.map(term =>
									sequelize.where(
										sequelize.fn(
											'unaccent',
											sequelize.col('ProductModel.name'),
										),
										{ [Op.iLike]: `%${stemTerm(term)}%` },
									),
								),
								// El término calza con una VARIANTE de estos productos
								...(variantPids.length > 0
									? [{ id: { [Op.in]: variantPids } }]
									: []),
							],
						};
					}),
				},
				include: [variantInclude],
				limit: 20,
			});
			const picked = products.length === 0;

			// Ninguno tiene todas las palabras. Mostrar los que tienen cualquiera ofrecía un
			// tensioactivo a quien pidió fragancia de coco: se juntan los de cada palabra y
			// el modelo dice cuáles son de verdad lo que pide. Puede no ser ninguno.
			if (picked && !exactOnly) {
				const perTerm = await Promise.all(
					expandedTerms
						.filter(t => !MEASURE_TOKEN.test(t) && !FORM_TOKEN.test(t))
						.flatMap(t => SYNONYM_REPLACEMENTS[stemTerm(t)] ?? [t])
						.map(term =>
							ProductModel.findAll({
								attributes: ['id', 'name', 'description'],
								where: {
									name: { [Op.notILike]: 'flete' },
									[Op.and]: [
										sequelize.where(
											sequelize.fn('unaccent', sequelize.col('ProductModel.name')),
											{ [Op.iLike]: `%${stemTerm(term)}%` },
										),
									],
								},
								include: [variantInclude],
								limit: 40,
							}),
						),
				);
				const stems = expandedTerms
					.flatMap(t => SYNONYM_REPLACEMENTS[stemTerm(t)] ?? [t])
					.map(stemTerm);
				// "Gel" también aparece dentro de "angelito": solo cuenta al inicio de palabra
				let candidates = [
					...new Map(perTerm.flat().map(p => [String(p.id), p])).values(),
				].filter(p =>
					// Lo que va después de "con" es un ingrediente: quien pide gel de aloe vera
					// no pide la base de glicerina con aloe vera
					normalizeText(p.name)
						.split(/\scon\s/)[0]
						.split(/\s+/)
						.some(w => stems.some(s => w.startsWith(s))),
				);
				// Ninguna palabra está en el catálogo: puede llamarlo por otro nombre
				if (candidates.length === 0) {
					candidates = await ProductModel.findAll({
						attributes: ['id', 'name', 'description'],
						where: { name: { [Op.notILike]: 'flete' } },
						include: [variantInclude],
						order: [['name', 'ASC']],
					});
				}
				const names = await this.openai.pickCatalogMatches(
					aiSearchQuery ?? normalizedText,
					candidates.map(p => p.name),
				);
				products = candidates.filter(p => names.includes(p.name));
				console.log(
					`[WhatsApp Agent] No exact match for "${baseText}": ${candidates.length} candidates, picked ${JSON.stringify(names)}`,
				);
			}

			type StockItem = { id: string; quantity: number; price: string };
			type Variant = { id: string; name: string; stockItems: StockItem[] };

			const currency = countryInfo?.currency ?? 'USD';

			// Scoring: relevancia textual + disponibilidad
			type ScoredProduct = {
				score: number;
				relevanceScore: number;
				productId: string;
				name: string;
				description?: string;
				variants: Array<{
					variantId: string;
					stockItemId: string | null;
					name: string;
					totalQty: number;
					price: string | null;
				}>;
			};
			const scored: ScoredProduct[] = [];
			const outOfStockNames: string[] = [];
			const outOfStockIds: string[] = [];

			for (const p of products) {
				const variants = p.get('productVariants') as Variant[] | undefined;
				const nameLower = normalizeText(p.name);
				const description = (p.get('description') as string | undefined) ?? '';

				const availableVariants = (variants ?? [])
					.map(v => {
						const totalQty = v.stockItems.reduce(
							(sum, si) => sum + Number(si.quantity),
							0,
						);
						const price = v.stockItems[0]?.price ?? null;
						const stockItemId = v.stockItems[0]?.id ?? null;
						return {
							variantId: v.id,
							stockItemId,
							name: v.name,
							totalQty,
							price,
						};
					})
					.filter(v => v.totalQty > 0);

				if (availableVariants.length === 0) {
					outOfStockNames.push(p.name);
					outOfStockIds.push(String(p.id));
					continue;
				}

				// Relevancia textual: cuántos términos coinciden y con qué precisión
				const nameWords = nameLower.split(/\s+/);

				// Word-boundary match: term matches a complete word in the name
				const wordMatchCount = searchTerms.filter(t => {
					const stem = stemTerm(t);
					return nameWords.some(w => w === stem || w.startsWith(stem));
				}).length;

				// Match de palabra EXACTA (w === stem): distingue "tr" (palabra suelta en
				// "…TR PLUS-TRANSPARENTE") de "triple"/"extracto" que solo empiezan/contienen
				// "tr". Desempata abreviaturas cortas hacia el producto correcto.
				const exactWordMatchCount = searchTerms.filter(t => {
					const stem = stemTerm(t);
					return nameWords.some(w => w === stem);
				}).length;

				// Substring-only match: appears in name but NOT as a whole word
				// (e.g. "cera" inside "encerada")
				const substringMatchCount = searchTerms.filter(t => {
					const stem = stemTerm(t);
					const inName = nameLower.includes(stem);
					const isWord = nameWords.some(w => w === stem || w.startsWith(stem));
					return inName && !isWord;
				}).length;

				const descMatchCount = searchTerms.filter(t =>
					normalizeText(description).includes(stemTerm(t)),
				).length;

				// Match por NOMBRE DE VARIANTE (ej. "rosado" → variante ROSADO de Easy Color).
				// Excluye tokens de medida (kilo/gramos) para no premiar cualquier presentación.
				const variantNamesLower = availableVariants.map(v =>
					normalizeText(v.name),
				);
				const variantMatchTerms = searchTerms.filter(
					t => !MEASURE_TOKEN.test(t) && !FORM_TOKEN.test(t),
				);
				const variantMatchCount = variantMatchTerms.filter(t => {
					const stem = stemTerm(t);
					return variantNamesLower.some(vn => vn.includes(stem));
				}).length;

				const exactMatch = nameLower === searchTerms.join(' ') ? 1000 : 0;

				// Product-type bonus: search term is the first word of the product name
				const productTypeBonus = searchTerms.some(t => {
					const stem = stemTerm(t);
					return nameWords[0] === stem || nameWords[0]?.startsWith(stem);
				})
					? 50
					: 0;

				// Lo que sigue a una "/" a veces es otro nombre del mismo producto
				// ("Aceite de Vaselina / Aceite Mineral / Parafina Liquida") y a veces un
				// atributo ("Balanza Gramera / Colores Surtidos", "Cera de Abejas 100%
				// Pura / Natural"). Por eso cada parte suma solo el bono menor de inicio
				// de nombre, no el de tipo de producto: basta para que el filtro de
				// dominancia no descarte el alias ("parafina" muestra la Parafina Liquida)
				// sin que un atributo pase por delante del producto que sí es del tipo.
				// Se divide el nombre original: normalizeText borra la "/".
				const nameAliases = String(p.name)
					.split('/')
					.map(a => normalizeText(a))
					.filter(Boolean);

				const startsWithMatch = searchTerms.some(t => {
					const stem = stemTerm(t);
					return nameAliases.some(a => a.startsWith(stem));
				})
					? 10
					: 0;
				const totalStock = availableVariants.reduce(
					(sum, v) => sum + v.totalQty,
					0,
				);

				// Bonus de contexto: si la categoría trae productos "para jabon" y "para
				// velas", el que calza con lo que el cliente está haciendo sube de tier
				// (los del otro uso bajan y quedan en "remaining" → "tienes más?").
				// Se mira NOMBRE + DESCRIPCIÓN: así un producto de doble uso cuya descripción
				// dice "para velas y jabones" (ej. Easy Color) califica para AMBOS y no queda
				// por debajo de los específicos.
				let craftBonus = 0;
				if (craftContext) {
					const other = craftContext === 'jabon' ? 'vela' : 'jabon';
					const craftText = `${nameLower} ${normalizeText(description)}`;
					if (craftText.includes(craftContext)) craftBonus = 60;
					else if (craftText.includes(other)) craftBonus = -60;
				}

				// Relevance score (primary): determines product ordering tier
				const relevanceScore =
					exactMatch +
					productTypeBonus +
					wordMatchCount * 30 +
					exactWordMatchCount * 20 +
					variantMatchCount * 25 +
					substringMatchCount * 3 +
					descMatchCount * 3 +
					startsWithMatch +
					craftBonus +
					availableVariants.length;

				// Final score: relevance dominates, stock breaks ties within same tier
				const score = relevanceScore * 1000 + totalStock;

				// Si el cliente nombró un atributo que vive en la VARIANTE (color) y NO en el
				// nombre del producto, mostrar solo esa(s) variante(s) — ej. "rosado" → ROSADO,
				// no las 8 opciones de color. Si el color pedido no está en stock, se dejan
				// todas las disponibles (para que pueda elegir otra).
				const colorTerms = variantMatchTerms.filter(t => {
					const stem = stemTerm(t);
					return (
						!nameLower.includes(stem) &&
						variantNamesLower.some(vn => vn.includes(stem))
					);
				});
				let displayVariants = availableVariants;
				if (colorTerms.length > 0) {
					const filtered = availableVariants.filter(v => {
						const vn = normalizeText(v.name);
						return colorTerms.every(t => vn.includes(stemTerm(t)));
					});
					if (filtered.length > 0) displayVariants = filtered;
				}

				scored.push({
					score,
					relevanceScore,
					productId: String(p.id),
					name: p.name,
					description: description || undefined,
					variants: displayVariants,
				});
			}

			scored.sort((a, b) => b.score - a.score);

			if (scored.length === 0 && outOfStockNames.length === 0) {
				return {
					replyText:
						'No me aparece con ese nombre. ¿Me cuenta un poco más de lo que busca?',
					searchTerms,
					productFound: false,
					suggestionsShown: false,
					products: [],
					remainingProducts: [],
				};
			}

			if (scored.length === 0) {
				const outOfStockProductName =
					outOfStockNames.length > 0 ? outOfStockNames[0] : undefined;
				const suggestions = await this.buildSuggestions(
					searchTerms,
					stockItemWhere,
					outOfStockIds.length > 0 ? outOfStockIds : undefined,
					outOfStockNames.length > 0 ? outOfStockNames : undefined,
				);
				return {
					replyText: suggestions.replyText,
					searchTerms,
					productFound: false,
					suggestionsShown: suggestions.products.length > 0,
					products: suggestions.products,
					remainingProducts: suggestions.remainingProducts,
					outOfStockProductName,
				};
			}

			// Group products with same base name that differ only by color suffix.
			// e.g. "Pigmento para cera arena MORADO", "...AMARILLO" → one grouped entry.
			const KNOWN_COLORS = new Set([
				'morado',
				'amarillo',
				'rosado',
				'naranja',
				'verde',
				'magenta',
				'rojo',
				'azul',
				'negro',
				'blanco',
				'violeta',
				'lila',
				'turquesa',
				'dorado',
				'plateado',
				'celeste',
				'beige',
				'coral',
				'marfil',
				'chocolate',
				'cafe',
				'fucsia',
				'gris',
				'rosa',
				'aguamarina',
			]);
			const getBaseName = (name: string): string | null => {
				const words = normalizeText(name).split(/\s+/);
				if (words.length < 2) return null;
				const lastWord = words[words.length - 1];
				if (KNOWN_COLORS.has(lastWord)) return words.slice(0, -1).join(' ');
				return null;
			};

			// Build groups by base name
			const groupMap = new Map<string, ScoredProduct[]>();
			const ungrouped: ScoredProduct[] = [];
			for (const s of scored) {
				const baseName = getBaseName(s.name);
				if (baseName) {
					const group = groupMap.get(baseName) ?? [];
					group.push(s);
					groupMap.set(baseName, group);
				} else {
					ungrouped.push(s);
				}
			}

			// Collapse groups of 3+ into a single representative entry
			const collapsed: ScoredProduct[] = [...ungrouped];
			const groupedRemaining: ScoredProduct[] = [];
			for (const [, group] of groupMap.entries()) {
				if (group.length >= 3) {
					// Take highest scored as representative
					const [representative, ...rest] = group;
					const colorNames = group.map(g => {
						const words = g.name.split(/\s+/);
						return words[words.length - 1];
					});
					const totalGroupStock = group.reduce(
						(sum, g) => sum + g.variants.reduce((s, v) => s + v.totalQty, 0),
						0,
					);
					collapsed.push({
						...representative,
						name: representative.name.split(/\s+/).slice(0, -1).join(' '),
						description: `Disponible en ${group.length} colores: ${colorNames.join(', ')} (${totalGroupStock} unidades en total)`,
						// Keep representative's variants for price reference
					});
					groupedRemaining.push(...rest);
				} else {
					collapsed.push(...group);
				}
			}

			// Re-sort collapsed list by score
			collapsed.sort((a, b) => b.score - a.score);

			// Dominance filter: when the top result's relevance score is ≥ 2× the next,
			// the top result is the clear match and the rest are spurious (e.g. searching
			// "cera de arena" matching "Pigmento para cera arena"). Keep only the top.
			if (
				!picked &&
				collapsed.length >= 2 &&
				collapsed[0].relevanceScore >= 2 * collapsed[1].relevanceScore
			) {
				collapsed.splice(1);
			}

			const displayedScored = collapsed.slice(0, MAX_PRODUCT_RESULTS);
			const remainingScored = [
				...collapsed.slice(MAX_PRODUCT_RESULTS),
				...groupedRemaining,
			];
			const lines = displayedScored.map((s, i) => {
				if (s.variants.length === 1) {
					const v = s.variants[0];
					const priceText = formatPrice(v.price, currency);
					const label = v.name ? `${s.name} ${v.name}` : s.name;
					return `${i + 1}. ${label} – ${priceText}`;
				}
				// Multi-variant: show product name with variant sub-list
				const variantLines = s.variants
					.map(
						v =>
							`   - ${v.name}: ${formatPrice(v.price, currency)}`,
					)
					.join('\n');
				return `${i + 1}. ${s.name}\n${variantLines}`;
			});
			const productList: ProductListEntry[] = displayedScored.map(s => ({
				productId: s.productId,
				name: s.name,
				description: s.description,
				variants: s.variants,
			}));
			const remainingProducts: ProductListEntry[] = remainingScored.map(s => ({
				productId: s.productId,
				name: s.name,
				description: s.description,
				variants: s.variants,
			}));

			const replyText = `Esto es lo que tengo:\n\n${lines.join('\n')}\n\n¿Cuál le interesa?`;
			return {
				replyText,
				searchTerms,
				productFound: true,
				suggestionsShown: false,
				products: productList,
				remainingProducts,
				picked,
			};
		} catch (error) {
			console.error('[WhatsApp Agent] Error searching products:', error);
			this.logService
				.logError({
					context: 'buildProductReply',
					error,
					rawText: normalizedText,
				})
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to save error log:', e),
				);
			// Sin búsqueda no se puede decir si hay o no hay: lo atiende un vendedor
			throw new AiUnavailableError('search', error);
		}
	};

	buildSuggestions = async (
		searchTerms: string[],
		stockItemWhere: object,
		outOfStockProductIds?: string[],
		outOfStockProductNames?: string[],
	): Promise<{
		replyText: string;
		products: ProductListEntry[];
		remainingProducts: ProductListEntry[];
	}> => {
		try {
			// Buscar productos que coincidan con los términos (sin filtro de stock)
			// para obtener sus categorías.
			// Si tenemos IDs directos de productos sin stock, los usamos para lookup preciso.
			const matchingProducts =
				outOfStockProductIds && outOfStockProductIds.length > 0
					? await ProductModel.findAll({
							attributes: ['id', 'name', 'productCategoryId'],
							where: { id: { [Op.in]: outOfStockProductIds } },
						})
					: await ProductModel.findAll({
							attributes: ['id', 'name', 'productCategoryId'],
							where: {
								name: { [Op.notILike]: 'flete' },
								[Op.or]: searchTerms.map(term =>
									sequelize.where(
										sequelize.fn(
											'unaccent',
											sequelize.col('ProductModel.name'),
										),
										{ [Op.iLike]: `%${stemTerm(term)}%` },
									),
								),
							},
							limit: 10,
						});

			if (matchingProducts.length === 0) {
				return {
					replyText:
						'Mmm 🤔 no lo encontré con ese nombre. ¿Puede contarme un poco más o qué tipo de insumo busca?',
					products: [],
					remainingProducts: [],
				};
			}

			const categoryIds = [
				...new Set(
					matchingProducts
						.map(p => p.get('productCategoryId') as string)
						.filter(Boolean),
				),
			];

			type SuggestionVariant = {
				id: string;
				name: string;
				stockItems: { id: string; quantity: number; price: string }[];
			};

			// Buscar todos los productos en esas categorías con stock disponible (sin límite)
			const suggestions = await ProductModel.findAll({
				attributes: ['id', 'name', 'description'],
				where: {
					productCategoryId: { [Op.in]: categoryIds },
					name: { [Op.notILike]: 'flete' },
				},
				include: [
					{
						model: ProductVariantModel,
						as: 'productVariants',
						attributes: ['id', 'name'],
						include: [
							{
								model: StockItemModel,
								as: 'stockItems',
								attributes: ['id', 'quantity', 'price'],
								where: { ...stockItemWhere, quantity: { [Op.gt]: 0 } },
								required: true,
							},
						],
						required: true,
					},
				],
			});

			if (suggestions.length === 0) {
				// Fallback: buscar con el primer término significativo para mostrar
				// productos relacionados del mismo tipo (ej: "cera de arena" sin stock
				// → mostrar otras ceras disponibles).
				const primaryTerm = searchTerms.find(t => t.length > 3);
				if (primaryTerm) {
					const fallbackResults = await ProductModel.findAll({
						attributes: ['id', 'name', 'description'],
						where: {
							name: { [Op.notILike]: 'flete' },
							[Op.or]: [
								sequelize.where(
									sequelize.fn(
										'unaccent',
										sequelize.col('ProductModel.name'),
									),
									{ [Op.iLike]: `%${stemTerm(primaryTerm)}%` },
								),
							],
						},
						include: [
							{
								model: ProductVariantModel,
								as: 'productVariants',
								attributes: ['id', 'name'],
								include: [
									{
										model: StockItemModel,
										as: 'stockItems',
										attributes: ['id', 'quantity', 'price'],
										where: { ...stockItemWhere, quantity: { [Op.gt]: 0 } },
										required: true,
									},
								],
								required: true,
							},
						],
						limit: 20,
					});

					if (fallbackResults.length > 0) {
						type FallbackVariant = {
							id: string;
							name: string;
							stockItems: { id: string; quantity: number; price: string }[];
						};
						const fallbackList: (ProductListEntry & { totalQty: number })[] =
							fallbackResults
								.map(p => {
									const variants = p.get('productVariants') as
										| FallbackVariant[]
										| undefined;
									const availableVariants = (variants ?? []).map(v => ({
										variantId: v.id,
										stockItemId: v.stockItems[0]?.id ?? null,
										name: v.name,
										totalQty: v.stockItems.reduce(
											(sum, si) => sum + Number(si.quantity),
											0,
										),
										price: v.stockItems[0]?.price ?? null,
									}));
									return {
										productId: String(p.id),
										name: p.name,
										description:
											(p.get('description') as string | undefined) ||
											undefined,
										variants: availableVariants,
										totalQty: availableVariants.reduce(
											(s, v) => s + v.totalQty,
											0,
										),
									};
								})
								.sort((a, b) => b.totalQty - a.totalQty);
						return {
							replyText: '',
							products: fallbackList
								.slice(0, MAX_PRODUCT_RESULTS)
								// eslint-disable-next-line @typescript-eslint/no-unused-vars
								.map(({ totalQty: _, ...p }) => p),
							remainingProducts: fallbackList
								.slice(MAX_PRODUCT_RESULTS)
								// eslint-disable-next-line @typescript-eslint/no-unused-vars
								.map(({ totalQty: _, ...p }) => p),
						};
					}
				}

				return {
					replyText:
						'Ese producto no lo tenemos disponible ahora. ¿Puede contarme más sobre lo que necesita? 😊',
					products: [],
					remainingProducts: [],
				};
			}

			// Mapear a ProductListEntry y ordenar por mayor disponibilidad
			const allProducts: (ProductListEntry & { totalQty: number })[] =
				suggestions
					.map(p => {
						const variants = p.get('productVariants') as
							| SuggestionVariant[]
							| undefined;
						const availableVariants = (variants ?? []).map(v => ({
							variantId: v.id,
							stockItemId: v.stockItems[0]?.id ?? null,
							name: v.name,
							totalQty: v.stockItems.reduce(
								(sum, si) => sum + Number(si.quantity),
								0,
							),
							price: v.stockItems[0]?.price ?? null,
						}));
						const totalQty = availableVariants.reduce(
							(sum, v) => sum + v.totalQty,
							0,
						);
						return {
							productId: String(p.id),
							name: p.name,
							description:
								(p.get('description') as string | undefined) || undefined,
							variants: availableVariants,
							totalQty,
						};
					})
					.sort((a, b) => b.totalQty - a.totalQty);

			// Solo sugerir productos del MISMO TIPO que lo pedido. El tipo lo define la
			// primera palabra significativa del nombre del producto agotado ("Mecha de
			// Madera con Soporte Metálico" → "mecha"; "BASE DE GLICERINA..." → "base").
			// Las categorías pueden ser amplias (accesorios: mechas, balanzas, cajas...)
			// y sugerir cosas de otra función confunde. Si nada comparte el tipo, mejor
			// no sugerir nada (devolver vacío: el caller informa "no disponible" a secas).
			const headWordOf = (name: string): string | undefined =>
				normalizeText(name)
					.split(/\s+/)
					.find(w => w.length > 2 && !/^\d+$/.test(w));
			const typeSourceNames =
				outOfStockProductNames ??
				matchingProducts.map(p => String(p.get('name') ?? ''));
			const typeStems = new Set<string>();
			for (const n of typeSourceNames) {
				const head = headWordOf(n);
				if (head) {
					const stem = stemTerm(head);
					typeStems.add(stem);
					// Sinónimos de tipo (mecha↔pabilo, colorante↔pigmento↔mica...)
					for (const syn of SYNONYMS[stem] ?? []) typeStems.add(syn);
				}
			}
			// El tipo se compara cabeza contra cabeza: la PRIMERA palabra del nombre
			// define qué ES el producto ("Pigmento para cera..." es un pigmento, no
			// una cera, aunque "cera" aparezca en el nombre).
			const sameTypeProducts =
				typeStems.size === 0
					? allProducts
					: allProducts.filter(p => {
							const head = headWordOf(p.name);
							if (!head) return false;
							return [...typeStems].some(
								ts => head === ts || head.startsWith(ts) || ts.startsWith(head),
							);
						});
			if (sameTypeProducts.length === 0) {
				console.log(
					`[WhatsApp Agent] Suggestions discarded: none share the product type (${[...typeStems].join(', ')})`,
				);
				return { replyText: '', products: [], remainingProducts: [] };
			}

			// Flatten multi-variant products: each variant becomes its own entry
			type FlatSuggestion = ProductListEntry & { totalQty: number };
			const flatProducts: FlatSuggestion[] = [];
			for (const p of sameTypeProducts) {
				if (p.variants.length === 1) {
					flatProducts.push(p);
				} else {
					for (const v of p.variants) {
						flatProducts.push({ ...p, variants: [v], totalQty: v.totalQty });
					}
				}
			}

			const productList: ProductListEntry[] = flatProducts
				.slice(0, MAX_PRODUCT_RESULTS)
				.map(
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					({ totalQty: _, ...p }) => p,
				);
			const remainingProducts: ProductListEntry[] = flatProducts
				.slice(MAX_PRODUCT_RESULTS)
				.map(
					// eslint-disable-next-line @typescript-eslint/no-unused-vars
					({ totalQty: _, ...p }) => p,
				);

			return { replyText: '', products: productList, remainingProducts };
		} catch (error) {
			console.error('[WhatsApp Agent] Error building suggestions:', error);
			this.logService
				.logError({ context: 'buildSuggestions', error })
				.catch(e =>
					console.error('[WhatsApp Agent] Failed to save error log:', e),
				);
			return {
				replyText:
					'No lo tenemos disponible en este momento. ¿Puedo ayudarte con otro insumo? 😊',
				products: [],
				remainingProducts: [],
			};
		}
	};
}
