import { formatInTimeZone } from 'date-fns-tz';
import { OFFICE_HOURS } from '../constants';

/** Lo que se lee en la imagen o el PDF que envía el cliente al pagar. */
export interface ReceiptReading {
	tipo: 'pago_exitoso' | 'pago_no_completado' | 'otro';
	/** Dinero que recibe la tienda, sin el costo de la transferencia. */
	valor: number | null;
	moneda: 'COP' | 'USD' | null;
	/** YYYY-MM-DD */
	fecha: string | null;
	/** Número que el banco le dio a la operación. */
	referencia: string | null;
}

/** Un pago de anoche se acepta; uno más viejo puede ser de otra compra. */
const MAX_RECEIPT_AGE_MS = 24 * 60 * 60 * 1000;

const dayOf = (date: Date, isoCode: keyof typeof OFFICE_HOURS): string =>
	formatInTimeZone(
		date,
		OFFICE_HOURS[isoCode].timeZone,
		'yyyy-MM-dd',
	);

/**
 * Por qué este comprobante no alcanza para facturar solo, o null si alcanza. Ante la
 * duda lo revisa un vendedor: una factura pagada mueve inventario y banco.
 */
export const receiptProblem = (
	receipt: ReceiptReading,
	expected: { total?: number; currency: string; isoCode: keyof typeof OFFICE_HOURS },
	now = new Date(),
): string | null => {
	if (receipt.tipo !== 'pago_exitoso') return 'payment not completed';
	if (!expected.total || expected.total <= 0) return 'order without total';
	if (receipt.valor == null) return 'amount not readable';
	if (receipt.moneda && receipt.moneda !== expected.currency) {
		return `currency ${receipt.moneda}, expected ${expected.currency}`;
	}
	if (Math.abs(receipt.valor - expected.total) >= 0.01) {
		return `amount ${receipt.valor}, expected ${expected.total}`;
	}
	const today = dayOf(now, expected.isoCode);
	const yesterday = dayOf(new Date(now.getTime() - MAX_RECEIPT_AGE_MS), expected.isoCode);
	// El modelo a veces la copia como está en el papel: 30/12/2026
	const fecha = receipt.fecha?.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$2-$1');
	if (fecha !== today && fecha !== yesterday) {
		return `date ${receipt.fecha ?? 'not readable'}`;
	}
	if (!receipt.referencia?.replace(/[^a-z0-9]/gi, '')) return 'reference not readable';
	return null;
};
