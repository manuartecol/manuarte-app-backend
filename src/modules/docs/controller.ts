import axios from 'axios';
import { Handler } from 'express';
import { DocsService } from './service';
import { QuoteService } from '../quote/service';
import { BillingService } from '../billing/service';
import { DocsWhatsAppDeliveryService } from './whatsapp-delivery.service';
import { calculateTotals } from './utils';

/**
 * Un fallo de la API de WhatsApp llega como error de axios, con un mensaje en
 * inglés ("Request failed with status code 400") que el panel le mostraría tal
 * cual al vendedor. Se cambia por uno que entienda; el detalle de Meta (status y
 * cuerpo de la respuesta) sigue en el error que registra el errorHandler. Los
 * errores propios, como el de un PDF que no se pudo generar, ya traen su
 * mensaje y pasan sin tocarse.
 */
const toSendError = (error: unknown) => {
	if (axios.isAxiosError(error)) {
		error.message = 'No se pudo enviar el documento por WhatsApp';
	}
	return error;
};

export class DocsController {
	private docsService;
	private quoteService;
	private billingService;
	private deliveryService;

	constructor(
		docsService: DocsService,
		quoteService: QuoteService,
		billingService: BillingService,
		deliveryService: DocsWhatsAppDeliveryService,
	) {
		this.docsService = docsService;
		this.quoteService = quoteService;
		this.billingService = billingService;
		this.deliveryService = deliveryService;
	}

	getQuotePdf: Handler = async (req, res, next) => {
		try {
			const { serialNumber } = req.params;

			const buffer = await this.docsService.generateQuote(serialNumber);

			res.set({
				'Content-Type': 'application/pdf',
				'Content-Disposition': `inline; filename="CTZ-${serialNumber}.pdf"`,
				'Content-Length': buffer.length,
			});

			res.end(buffer);
		} catch (error) {
			next(error);
		}
	};

	sendQuotePdfWhatsApp: Handler = async (req, res, next) => {
		try {
			const { serialNumber } = req.params;

			const result = await this.quoteService.getOne(serialNumber);
			if (result.status !== 200) {
				res.sendStatus(result.status);
				return;
			}

			const quote = result.quote;

			if (!quote.callingCode || !quote.phoneNumber) {
				res.status(400).json({
					message: 'El cliente no tiene número de teléfono registrado',
				});
				return;
			}

			const buffer = await this.docsService.generateQuote(serialNumber);

			// Sin `.catch`: si el envío al cliente falla, el error sube y el
			// vendedor lo ve. La copia a la tienda sí va aparte, porque su fallo no
			// afecta al cliente.
			await this.deliveryService.deliver({
				kind: 'quote',
				countryIsoCode: quote.countryIsoCode,
				recipientPhone: `${quote.callingCode}${quote.phoneNumber}`,
				buffer,
				filename: `CTZ-${serialNumber}.pdf`,
				serialNumber,
				customerName:
					(quote.fullName as string)?.toUpperCase() ?? 'CONSUMIDOR FINAL',
				total: calculateTotals(quote).total,
			});

			res.status(200).json({ message: 'PDF enviado correctamente' });
		} catch (error) {
			next(toSendError(error));
		}
	};

	getBillingPdf: Handler = async (req, res, next) => {
		try {
			const { serialNumber } = req.params;

			const buffer = await this.docsService.generateBilling(serialNumber);

			res.set({
				'Content-Type': 'application/pdf',
				'Content-Disposition': `inline; filename="FCT-${serialNumber}.pdf"`,
				'Content-Length': buffer.length,
			});

			res.end(buffer);
		} catch (error) {
			next(error);
		}
	};

	sendBillingPdfWhatsApp: Handler = async (req, res, next) => {
		try {
			const { serialNumber } = req.params;

			const result = await this.billingService.getOne(serialNumber);
			if (result.status !== 200) {
				res.sendStatus(result.status);
				return;
			}

			const billing = result.billing;

			if (!billing.callingCode || !billing.phoneNumber) {
				res.status(400).json({
					message: 'El cliente no tiene número de teléfono registrado',
				});
				return;
			}

			const buffer = await this.docsService.generateBilling(serialNumber);

			// Sin `.catch`: si el envío al cliente falla, el error sube y el
			// vendedor lo ve. La copia a la tienda sí va aparte, porque su fallo no
			// afecta al cliente.
			await this.deliveryService.deliver({
				kind: 'billing',
				countryIsoCode: billing.countryIsoCode,
				recipientPhone: `${billing.callingCode}${billing.phoneNumber}`,
				buffer,
				filename: `FCT-${serialNumber}.pdf`,
				serialNumber,
				customerName:
					(billing.fullName as string)?.toUpperCase() ?? 'CONSUMIDOR FINAL',
				total: calculateTotals(billing).total,
			});

			res.status(200).json({ message: 'PDF enviado correctamente' });
		} catch (error) {
			next(toSendError(error));
		}
	};
}
