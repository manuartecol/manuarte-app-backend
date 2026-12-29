// Saludo con que el modelo abre su primer mensaje: "Buenas tardes, Sr. Carlos, con gusto."
const GREETING =
	/^[¡\s]*(hola(?:,?\s+buen[oa]s\s+(?:d[ií]as|tardes|noches))?|buen[oa]s(?:\s+(?:d[ií]as|tardes|noches))?)(?![a-záéíóúñ])/i;
const HONORIFIC = /^[,\s]*(Sra?\.\s+[A-ZÁÉÍÓÚÑ][\wáéíóúñÁÉÍÓÚÑ]*)/;
// Solo la muletilla suelta: "con gusto le comunico" es parte de la respuesta
const WITH_PLEASURE = /^[,.!\s]*con (?:mucho )?gusto\s*(?=[.,!:\n]|$)/i;
const OWN_INTRODUCTION =
	/(?:^|(?<=[.!?\n]\s*))(?:le habla|(?:yo )?soy|me llamo|mi nombre es) Gema\b[^.!?\n]*[.!?]?\s*/i;
// Frases con que sigue el pedido: se enlazan con coma ("Con gusto, su pedido queda así")
const ORDER_OPENING = /^(?:su|este es su|así|sería|entonces|le)\s/i;

/**
 * Presenta a Gema en el primer mensaje que recibe un cliente: "Buenas tardes,
 * Sr. Carlos, soy Gema, de Manuarte. …". La escribe el código, con el texto
 * aprobado, porque el modelo la recortaba a un "Soy Gema." sin saludo o la omitía.
 */
export const introduceGema = (reply: string, timeGreeting: string): string => {
	let rest = reply.trim();
	const take = (pattern: RegExp): string | undefined => {
		const match = rest.match(pattern);
		if (!match) return undefined;
		rest = rest.slice(match[0].length);
		return (match[1] ?? match[0]).trim();
	};

	// El modelo a veces copia el saludo del cliente, aunque sea de otra hora
	const greeting = /^hola$/i.test(take(GREETING) ?? '') ? 'Hola' : timeGreeting;
	const honorific = take(HONORIFIC);
	const isPleased = take(WITH_PLEASURE) !== undefined;
	rest = rest.replace(/^[\s,.!:👋😊]+/u, '').replace(OWN_INTRODUCTION, '').trim();

	const opening = `${greeting}, ${honorific ? `${honorific}, ` : ''}soy Gema, de Manuarte.`;
	if (!isPleased) return rest ? `${opening} ${upperFirst(rest)}` : opening;
	return ORDER_OPENING.test(rest)
		? `${opening} Con gusto, ${rest.charAt(0).toLowerCase()}${rest.slice(1)}`
		: `${opening} Con gusto. ${upperFirst(rest)}`.trim();
};

const upperFirst = (text: string): string =>
	text.charAt(0).toUpperCase() + text.slice(1);
