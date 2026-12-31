import type { PendingItem } from './helpers/pending-items';

export interface BufferEntry {
	botPhoneNumberId: string;
	texts: string[];
	timer: ReturnType<typeof setTimeout>;
}

export interface ProductListEntry {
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
}

/**
 * Lo pedido coincide con varios productos, o con un producto de varias
 * presentaciones sin decir cuál: en vez de elegir por el cliente se le muestran
 * las opciones. Cada opción es un producto con una sola presentación, para que
 * elegir por número deje resuelto el producto y la presentación a la vez
 */
/** Peso o volumen pedido, en gramos o mililitros */
export interface RequestedMeasure {
	dimension: 'mass' | 'volume';
	base: number;
}

export interface ProductChoice {
	hint: string;
	quantity: number;
	/** Peso o volumen pedido ("4 kilos"): al elegir, las unidades salen de la presentación elegida */
	measure?: RequestedMeasure;
	/** Por qué se pregunta, para el modelo (p. ej. no hay presentación de medio litro) */
	reason?: string;
	/** Las opciones las escogió el modelo entre las que se parecen: siempre se preguntan */
	picked?: boolean;
	/** Lo que pidió, cuando ninguna presentación suma esa cantidad exacta */
	noExactMeasure?: RequestedMeasure;
	options: ProductListEntry[];
}

export interface CartItem {
	productId: string;
	productVariantId?: string;
	stockItemId?: string | null;
	productName: string;
	variantName?: string;
	quantity: number;
	unitPrice: string | null;
	currency: string;
}

/** Cambio al carrito extraído por el NLU. El modelo razona la instrucción del cliente y la traduce a una de estas acciones. */
export interface CartChange {
	action: 'set' | 'increase' | 'decrease' | 'new' | 'remove';
	/** Índice 1-based del ítem en [carrito actual]; solo acciones sobre ítems existentes */
	cartIndex?: number;
	product?: string;
	/** Cantidad en UNIDADES (exclusivo con weightText) */
	quantity?: number;
	/** Cantidad expresada en PESO, tal como la dijo el cliente ("1 kilo", "500 gramos") */
	weightText?: string;
	/** Cambio de PRESENTACIÓN deseada ("500 g", "2 kilos") — no es cantidad */
	variant?: string;
	/** Lo que dijo el cliente calza con varios productos: hay que preguntarle cuál */
	askWhich?: boolean;
	/** Este producto entra en lugar de ese ítem del pedido ("la de soya, no la de palma") */
	replaces?: CartItem;
	/** No lo nombró, pero lo descartó al decir lo único que lleva ("solo voy a llevar el mango") */
	implied?: boolean;
}

/** Resultado de aplicar un CartChange. Permite que la respuesta al cliente refleje lo que realmente pasó. */
export interface CartChangeResult {
	change: CartChange;
	status: 'applied' | 'not_found' | 'needs_search' | 'no_op';
	/** Ítem del carrito afectado (referencia interna para recuperaciones del handler) */
	item?: CartItem;
	/** Nombre legible del ítem afectado ("Cera de Palma KILO") */
	itemLabel?: string;
	oldQuantity?: number;
	newQuantity?: number;
	/** true si el ítem fue eliminado del carrito */
	removed?: boolean;
	/** true si la cantidad fue limitada por stock disponible */
	capped?: boolean;
	requestedQuantity?: number;
	availableStock?: number;
	/** true si el cambio requiere reemplazar el ítem por otra presentación (lo resuelve el handler) */
	variantSwitch?: boolean;
	/** La presentación que pidió y ese producto no tiene: puede ser otro producto ("la de soya") */
	unknownVariant?: string;
	/** true si el mensaje nombra productos pero ninguno corresponde al ítem resuelto (el NLU arrastró un ítem de otro turno) */
	mentionMismatch?: boolean;
	/** Nota para la respuesta al cliente (ej. peso no múltiplo de la presentación) */
	note?: string;
	/** Peso ambiguo (kilos sueltos vs bloque/caja) detectado al agregar: el handler pregunta */
	presentationChoice?: {
		product: ProductListEntry;
		requestedGrams: number;
	};
	/** Presentación a granel pedida pero agotada aquí: el handler ofrece los kilos */
	bulkUnavailable?: {
		product: ProductListEntry;
		bulkName: string;
		requestedGrams: number;
		kiloVariant: ProductListEntry['variants'][0];
	};
	/** Varios productos o presentaciones posibles al agregar: el handler pregunta cuál */
	productChoice?: ProductChoice;
	/** El cliente pidió MÁS de lo disponible: NO se aplicó el cambio; el handler
	 * informa cuánto hay y pregunta si quiere esa cantidad (un "sí" la agrega). */
	stockShortage?: {
		product: ProductListEntry;
		variant: ProductListEntry['variants'][0];
		requested: number;
		available: number;
		/** Unidades que ya lleva en el pedido (`requested` y `available` son totales) */
		inCart?: number;
		/** Sobre algo que ya lleva: pidió sumar ('increase') o fijar un total ('set') */
		mode?: 'increase' | 'set';
	};
	/** Ya lleva todo lo que hay de este producto: no se le puede sumar más */
	noMoreStock?: boolean;
}

export interface PendingQuoteFlow {
	step:
		| 'awaiting_customer_data'
		| 'awaiting_address'
		| 'awaiting_city_selection'
		| 'awaiting_confirmation';
	collectedData?: {
		fullName?: string;
		dni?: string;
		phoneNumber?: string;
		location?: string;
		cityId?: number;
		cityName?: string;
		customerId?: string;
		personId?: string;
	};
	cityCandidates?: Array<{ id: number; name: string; regionName: string }>;
	outOfStockItems?: string[];
}

export interface PendingPurchaseFlow {
	step:
		| 'awaiting_out_of_stock_resolution'
		| 'awaiting_quote_confirmation'
		| 'awaiting_customer_data'
		| 'awaiting_address'
		| 'awaiting_city_selection'
		| 'awaiting_confirmation'
		| 'awaiting_payment_confirmation'
		| 'awaiting_receipt';
	/** true solo cuando el usuario confirmó explícitamente proceder desde la cotización */
	purchaseFromQuote?: boolean;
	/** ID de la cotización vinculada (para eliminarla al confirmar pago) */
	quoteId?: string;
	/** Serial de la cotización vinculada (para mostrar referencia) */
	quoteSerial?: string;
	collectedData?: {
		fullName?: string;
		dni?: string;
		phoneNumber?: string;
		location?: string;
		cityId?: number;
		cityName?: string;
		customerId?: string;
		personId?: string;
	};
	cityCandidates?: Array<{ id: number; name: string; regionName: string }>;
	/** Ítems del pedido (del carrito o de la cotización) */
	items?: CartItem[];
	/** Total del pedido en la moneda correspondiente */
	total?: number;
	/** Moneda del pedido */
	currency?: string;
	/** Referencia única de pago (UUID) generada al mostrar el link */
	paymentRef?: string;
	/** Link de pago enviado al cliente */
	paymentLink?: string;
	/** Método de pago utilizado (se guarda al confirmar el pago) */
	paymentMethod?: string;
	/** Medio que el cliente pidió al decidir pagar ("¿puedo pagar con tarjeta?").
	 * Al llegar al pago se le envía ese medio en vez del QR. */
	preferredPaymentMethod?: 'card' | 'nequi' | 'transfer';
	/** stockId de la tienda obtenido directamente desde la cotización (para no depender de lastCountryInfo) */
	quoteStockId?: string;
	/** shopId de la tienda obtenido directamente desde la cotización */
	quoteShopId?: string;
	/** Ítems con stock insuficiente pendientes de resolución por el cliente */
	blockedItemsContext?: Array<{
		item: CartItem;
		availableStock: number;
		alternatives: Array<{
			variantId: string;
			name: string;
			stock: number;
			unitPrice: string | null;
		}>;
	}>;
}

/** Campos compartidos entre PendingQuoteFlow y PendingPurchaseFlow usados por handleCommonCollectionSteps */
export interface CollectionFlow {
	step: string;
	collectedData?: {
		fullName?: string;
		dni?: string;
		phoneNumber?: string;
		location?: string;
		cityId?: number;
		cityName?: string;
		customerId?: string;
		personId?: string;
	};
	cityCandidates?: Array<{ id: number; name: string; regionName: string }>;
}

/** Datos del cliente para la cotización o la compra, tal como los escribió. */
export interface GivenData {
	fullName?: string;
	dni?: string;
	phoneNumber?: string;
	location?: string;
	city?: string;
	paymentMethod?: 'card' | 'nequi' | 'transfer';
}

export interface ConversationTurn {
	role: 'user' | 'bot';
	text: string;
	ts: number;
}

/** Una forma concreta de cubrir el peso pedido: N unidades de una presentación. */
export interface PresentationOption {
	variantId: string;
	stockItemId: string | null;
	variantName: string;
	/** Unidades de esta presentación necesarias para cubrir el peso pedido */
	units: number;
	unitPrice: string | null;
	totalQty: number;
}

/**
 * Elección de presentación pendiente: cuando el cliente pide un peso a partir del
 * cual conviene un bloque/caja PERO también podría llevarlo en kilos sueltos
 * (ej. "10 kilos" de una base que se vende por KILO y en bloque de 10 kilos), no
 * asumimos: preguntamos y guardamos aquí las opciones para resolver su respuesta.
 */
export interface PendingPresentationChoice {
	productId: string;
	productName: string;
	/** Peso pedido en gramos (para recalcular unidades según la opción elegida) */
	requestedGrams: number;
	currency: string;
	/** Opción "kilos sueltos" (variante por KILO × N) */
	kilo: PresentationOption;
	/** Opciones a granel (bloque, caja…) que cubren exactamente el peso pedido */
	bulk: PresentationOption[];
	/** 'add' = agregar nuevo al carrito; 'edit' = reemplazar la presentación de un ítem existente */
	mode: 'add' | 'edit';
	/** Variante del ítem del carrito a reemplazar cuando mode === 'edit' */
	cartItemVariantId?: string;
	/** true cuando la presentación a granel pedida existe pero está AGOTADA en el país
	 *  del cliente: solo se ofrece la opción por kilo (bulk vacío) y un "sí" la confirma. */
	bulkUnavailable?: boolean;
	/** Nombre de la presentación a granel agotada (para nombrarla en el mensaje) */
	unavailableBulkName?: string;
}

export interface UserSession {
	lastProductList?: ProductListEntry[];
	remainingProductList?: ProductListEntry[];
	awaitingMoreProducts?: boolean;
	lastSearchQuery?: string;
	lastCountryInfo?: {
		currency: string;
		stockIds: string[];
		shopId: string;
		isoCode: string;
	} | null;
	selectedProduct?: string;
	selectedVariantName?: string;
	lastActivityAt?: number;
	lastBotMessage?: string;
	/** Cómo Gema ya trató al cliente ("Sr. Carlos"), tomado de sus propias
	 * respuestas. Se usa cuando el modelo no está disponible para redactar. */
	customerHonorific?: string;
	cart?: CartItem[];
	pendingQuoteFlow?: PendingQuoteFlow | null;
	pendingPurchaseFlow?: PendingPurchaseFlow | null;
	/** ID de la última cotización creada para este cliente */
	lastQuoteId?: string;
	/** Serial de la última cotización creada para este cliente */
	lastQuoteSerial?: string;
	/** El pedido de esa cotización: si después pide algo más, se suma a esto */
	quotedCart?: CartItem[];
	/** Cantidad capeada al stock cuando fue insuficiente; el siguiente "Sí" la confirma */
	pendingStockConfirmQty?: number;
	/** Lo que pidió sin decir de qué producto ("quiero 2"): vale solo para su respuesta. */
	missingProductRequest?: string;
	/** Se le acaba de preguntar kilos sueltos o caja y no eligió: un "no" rechaza eso, no el pedido. */
	presentationAsked?: boolean;
	/** Cambia con cada oferta por poco stock: distingue una nueva de la anterior aunque ofrezca las mismas unidades. */
	stockOfferSeq?: number;
	/** La oferta de pendingStockConfirmQty es sobre algo que ya lleva: cuántas tenía y
	 * si pidió sumar o fijar un total. La cantidad pendiente es siempre el total. */
	pendingStockInCart?: { variantId?: string; quantity: number; mode: 'increase' | 'set' };
	/** Cantidad pedida antes de mostrar opciones: se aplica cuando el cliente elige una de ellas */
	pendingChoiceQty?: {
		quantity: number;
		measure?: RequestedMeasure;
		variantIds: string[];
		/** Opciones de varios productos a la vez: la cantidad que pidió de cada uno */
		byVariant?: Record<string, { quantity: number; measure?: RequestedMeasure }>;
		/** Una sola opción por producto: "sí, todo eso" las agrega todas */
		isOneEach?: boolean;
	} | null;
	/**
	 * Lo que se le preguntó de una lista y no ha contestado. Si pregunta por otra cosa
	 * antes de elegir, se le recuerda; y antes de cobrar se le vuelve a mostrar una vez.
	 */
	openOrder?: { items: PendingItem[]; isSidetracked: boolean };
	/**
	 * Lo último que se le preguntó es por un producto. Con la compra a medias, un "sí"
	 * contesta eso y no confirma los datos ni el pago.
	 */
	awaitsOrderAnswer?: boolean;
	/** Iba a cotizar o a pagar y se le preguntó por lo que faltaba: al contestar, se sigue con eso */
	checkoutAfterAnswer?: 'request_quote' | 'purchase_intent';
	/** Elección de presentación pendiente (kilos sueltos vs bloque/caja) a resolver en el siguiente turno */
	pendingPresentationChoice?: PendingPresentationChoice | null;
	/** true si Gema nunca le ha respondido a este número (se evalúa una vez por sesión) */
	isFirstEverInteraction?: boolean;
	/** Nombre completo del cliente en BD (cacheado en Redis para evitar query repetido) */
	knownCustomerName?: string;
	/** true después de que Gema se presentó en esta sesión */
	hasIntroducedByName?: boolean;
	/** true después de que el bot ya mencionó al cliente por nombre en el primer show_cart de esta sesión */
	hasShownCartByName?: boolean;
	/** Título base del documento RAG usado en el último turno. Se usa para detectar si el producto ya fue presentado. */
	lastRagDocTitle?: string;
	/** Nombre del producto RAG que no está disponible en stock (pero sí tiene alternativas). Se usa para informar al cliente cuando dice "Sí" en el siguiente turno. */
	outOfStockRagProductName?: string;
	/** Historial de los últimos turnos de conversación (user + bot). Máximo CONVERSATION_HISTORY_MAX_TURNS entradas. */
	conversationHistory?: ConversationTurn[];
	/** true cuando el bot le pidió nombre y ciudad al cliente y aún no los ha recibido */
	awaitingNameAndCity?: boolean;
	/** true después de que el bot ya pidió nombre y ciudad UNA vez en esta sesión.
	 *  Evita repetir la solicitud en cada mensaje si el cliente no la responde
	 *  (los datos se recogen más adelante en el flujo de cotización/compra). */
	askedNameAndCity?: boolean;
	/** Nº de mensajes de frustración/queja del cliente en esta sesión (intent complaint).
	 *  Al alcanzar el umbral, la respuesta ofrece transferir con una persona del equipo. */
	frustrationCount?: number;
	/** Nombre del cliente recogido informalmente en el chat (sin estar en BD) */
	collectedCustomerName?: string;
	/** Ciudad del cliente recogida informalmente en el chat */
	collectedCity?: string;
	/** Datos para el pedido que dio antes de que se los pidieran: no se le vuelven a pedir */
	givenData?: GivenData;
	/** Timestamp de la última compra COMPLETADA (comprobante recibido) en esta sesión.
	 *  Se usa para dar un cierre/saludo acorde a "acaba de comprar" en vez de las frases
	 *  genéricas de "me avisa cualquier cosa". */
	lastPurchaseAt?: number;
}

// ── Payload del webhook de WhatsApp ───────────────────────────────────────
// Solo se declaran los campos que el agente lee. Con Coexistence el mismo
// webhook entrega mensajes de clientes (`messages`) y mensajes que el personal
// escribió desde WhatsApp Business App o WhatsApp Web (`message_echoes`), que
// llegan en un change con `field: 'smb_message_echoes'`.

/** Un mensaje o un echo: comparten forma salvo los campos de edit/revoke. */
export interface WebhookMessage {
	/** Remitente. En un echo es el número del NEGOCIO, no el del cliente. */
	from?: string;
	/** Destinatario. Presente solo en echoes: es el número del CLIENTE. */
	to?: string;
	id?: string;
	timestamp?: string;
	type?: string;
	text?: { body?: string };
	image?: { id?: string; caption?: string };
	document?: { id?: string; caption?: string };
	/** A qué responde el mensaje. Meta no documenta si llega al responder un estado. */
	context?: { id?: string };
	/** El anuncio desde el que escribió. */
	referral?: { source_type?: string; source_id?: string };
	/** Echo de edición: referencia al original y el contenido nuevo. */
	edit?: {
		original_message_id?: string;
		message?: { text?: { body?: string } };
	};
	/** Echo de eliminación. */
	revoke?: { original_message_id?: string };
}

export interface WebhookValue {
	messaging_product?: string;
	metadata?: {
		display_phone_number?: string;
		phone_number_id?: string;
	};
	messages?: WebhookMessage[];
	/** Mensajes del personal (campo `smb_message_echoes`). */
	message_echoes?: WebhookMessage[];
	statuses?: WebhookStatus[];
}

/**
 * Estado de entrega de un mensaje saliente. Meta acepta el envío con un 200 y
 * avisa después, por aquí, si no pudo entregarlo (`failed`), con el motivo en
 * `errors`.
 */
export interface WebhookStatus {
	id?: string;
	status?: 'sent' | 'delivered' | 'read' | 'failed' | string;
	timestamp?: string;
	recipient_id?: string;
	errors?: {
		code?: number;
		title?: string;
		message?: string;
		error_data?: { details?: string };
	}[];
}

export interface WebhookChange {
	/** Discrimina el tipo de evento: 'messages' | 'smb_message_echoes' | … */
	field?: string;
	value?: WebhookValue;
}

export interface CoexistenceWebhookPayload {
	object?: string;
	entry?: Array<{
		id?: string;
		changes?: WebhookChange[];
	}>;
}
