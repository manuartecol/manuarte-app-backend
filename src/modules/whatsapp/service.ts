import axios from 'axios';
import FormData from 'form-data';
import { ENV } from '../../config/env';
import { formatCurrency } from '../docs/utils';

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';

/**
 * El número de documentos y las líneas del agente están en WABA distintos, y
 * un token solo sirve a los números de su propio WABA. Se elige por número.
 */
const tokenFor = (phoneNumberId: string): string =>
	phoneNumberId === ENV.WHATSAPP_DOCS_PHONE_NUMBER_ID
		? ENV.WHATSAPP_DOCS_ACCESS_TOKEN || ENV.WHATSAPP_ACCESS_TOKEN
		: ENV.WHATSAPP_ACCESS_TOKEN;

type SendTemplateParams = {
	customerName: string;
	serialNumber: string;
	total: number;
	docName: string;
	templateName: string;
};

export class WhatsAppService {
	uploadMedia = async (
		buffer: Buffer,
		filename: string,
		phoneNumberId: string = ENV.WHATSAPP_DOCS_PHONE_NUMBER_ID,
		contentType: string = 'application/pdf',
	): Promise<string> => {
		const form = new FormData();
		form.append('file', buffer, {
			filename,
			contentType,
			knownLength: buffer.length,
		});
		form.append('messaging_product', 'whatsapp');

		const response = await axios.post(
			`${GRAPH_API_BASE}/${phoneNumberId}/media`,
			form,
			{
				headers: {
					...form.getHeaders(),
					Authorization: `Bearer ${tokenFor(phoneNumberId)}`,
					'Content-Length': form.getLengthSync(),
				},
				maxBodyLength: Infinity,
			},
		);

		return response.data.id as string;
	};

	/** Descarga un archivo que envió el cliente. Meta da una URL que vence a los minutos. */
	downloadMedia = async (
		mediaId: string,
		phoneNumberId: string,
	): Promise<{ buffer: Buffer; mimeType: string }> => {
		const headers = { Authorization: `Bearer ${tokenFor(phoneNumberId)}` };
		const { data } = await axios.get<{ url: string; mime_type: string }>(
			`${GRAPH_API_BASE}/${mediaId}`,
			{ headers, timeout: 10_000 },
		);
		const file = await axios.get<ArrayBuffer>(data.url, {
			headers,
			responseType: 'arraybuffer',
			timeout: 20_000,
			maxContentLength: 10 * 1024 * 1024,
		});
		return {
			buffer: Buffer.from(file.data),
			mimeType: data.mime_type.split(';')[0].trim(),
		};
	};

	sendDocument = async (
		to: string,
		mediaId: string,
		phoneNumberId: string,
		filename: string,
		caption: string,
	): Promise<string | null> => {
		const response = await axios.post(
			`${GRAPH_API_BASE}/${phoneNumberId}/messages`,
			{
				messaging_product: 'whatsapp',
				recipient_type: 'individual',
				to,
				type: 'document',
				document: {
					id: mediaId,
					filename,
					caption,
				},
			},
			{
				headers: {
					Authorization: `Bearer ${tokenFor(phoneNumberId)}`,
					'Content-Type': 'application/json',
				},
			},
		);

		return response.data?.messages?.[0]?.id ?? null;
	};

	sendImage = async (
		to: string,
		mediaId: string,
		phoneNumberId: string,
		caption?: string,
	): Promise<string | null> => {
		const response = await axios.post(
			`${GRAPH_API_BASE}/${phoneNumberId}/messages`,
			{
				messaging_product: 'whatsapp',
				recipient_type: 'individual',
				to,
				type: 'image',
				image: {
					id: mediaId,
					...(caption ? { caption } : {}),
				},
			},
			{
				headers: {
					Authorization: `Bearer ${tokenFor(phoneNumberId)}`,
					'Content-Type': 'application/json',
				},
			},
		);

		return response.data?.messages?.[0]?.id ?? null;
	};

	sendTemplate = async (
		to: string,
		mediaId: string,
		params: SendTemplateParams,
		phoneNumberId: string = ENV.WHATSAPP_DOCS_PHONE_NUMBER_ID,
	): Promise<string | null> => {
		const { customerName, serialNumber, total, docName, templateName } = params;

		const response = await axios.post(
			`${GRAPH_API_BASE}/${phoneNumberId}/messages`,
			{
				messaging_product: 'whatsapp',
				recipient_type: 'individual',
				to,
				type: 'template',
				template: {
					name: templateName,
					language: { code: 'es_CO' },
					components: [
						{
							type: 'header',
							parameters: [
								{
									type: 'document',
									document: {
										filename: docName,
										id: mediaId,
									},
								},
							],
						},
						{
							type: 'body',
							parameters: [
								{ type: 'text', text: customerName },
								{ type: 'text', text: serialNumber },
								{ type: 'text', text: formatCurrency(total) },
							],
						},
					],
				},
			},
			{
				headers: {
					Authorization: `Bearer ${tokenFor(phoneNumberId)}`,
					'Content-Type': 'application/json',
				},
			},
		);

		return response.data?.messages?.[0]?.id ?? null;
	};
}
