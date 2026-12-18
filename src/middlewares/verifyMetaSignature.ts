import crypto from 'crypto';
import { IncomingMessage } from 'http';
import { Request, RequestHandler } from 'express';
import { ENV } from '../config/env';
import { WhatsAppLogService } from '../modules/whatsapp-agent/logging/log.service';

/** Cuerpo crudo del request, guardado por `json({ verify })` en app.ts. */
export type RequestWithRawBody = Request & { rawBody?: Buffer };

/**
 * Solo el webhook necesita el cuerpo crudo. Guardarlo en todas las rutas
 * dejaría colgados del request cuerpos ajenos, como los del login.
 */
export const keepRawBodyForWebhook = (
	req: IncomingMessage,
	_res: unknown,
	buf: Buffer,
) => {
	if (req.url?.startsWith('/api/v1/whatsapp-agent/webhook')) {
		(req as RequestWithRawBody).rawBody = buf;
	}
};

const SIGNATURE_PREFIX = 'sha256=';

type RejectReason =
	| 'no_secret'
	| 'missing_signature'
	| 'missing_body'
	| 'invalid_signature';

const REJECT_MESSAGES: Record<RejectReason, string> = {
	no_secret: 'WHATSAPP_APP_SECRET not set',
	missing_signature: 'missing X-Hub-Signature-256 header',
	missing_body: 'missing JSON body',
	invalid_signature: 'signature does not match',
};

/**
 * Un secreto mal puesto hace que se rechacen TODOS los eventos y Gema queda
 * muda. Se registra en whatsapp_error_log para que se vea en el panel, pero
 * como máximo una vez cada 5 minutos por causa: Meta reintenta cada evento y
 * un atacante puede enviar cuantos quiera, así que no se escribe una fila por
 * request.
 */
const ERROR_LOG_INTERVAL_MS = 5 * 60 * 1000;
const lastLoggedAt = new Map<RejectReason, number>();
const logService = new WhatsAppLogService();

const reject = (res: Parameters<RequestHandler>[1], reason: RejectReason) => {
	console.warn(
		`[WhatsApp Webhook] Rejected event: ${REJECT_MESSAGES[reason]}.`,
	);

	const now = Date.now();
	if (now - (lastLoggedAt.get(reason) ?? 0) >= ERROR_LOG_INTERVAL_MS) {
		lastLoggedAt.set(reason, now);
		logService
			.logError({
				context: `webhookSignature:${reason}`,
				error: new Error(
					`Webhook event rejected: ${REJECT_MESSAGES[reason]}`,
				),
			})
			.catch(e =>
				console.error('[WhatsApp Webhook] Failed to save error log:', e),
			);
	}

	res.sendStatus(401);
};

/**
 * Se llama al arrancar el agente. Un webhook que rechaza todo por falta de
 * secreto tiene que verse en el log de arranque, no días después.
 */
export const checkWebhookSignatureConfig = (hasRegisteredLines: boolean) => {
	if (ENV.WHATSAPP_WEBHOOK_SKIP_SIGNATURE) {
		console.warn(
			'[WhatsApp Webhook] ⚠️  Signature check disabled (WHATSAPP_WEBHOOK_SKIP_SIGNATURE=true). ' +
				'Local use only: anyone can post fake events to this webhook.',
		);
		return;
	}
	if (!ENV.WHATSAPP_APP_SECRET && hasRegisteredLines) {
		console.error(
			'[WhatsApp Webhook] WHATSAPP_APP_SECRET not set: every webhook event will be rejected and the agent will not reply.',
		);
	}
};

/**
 * Meta firma cada evento del webhook con el App Secret (HMAC-SHA256 del cuerpo
 * exacto, en `X-Hub-Signature-256`). La URL del webhook es pública, así que sin
 * esta comprobación cualquiera podría hacerse pasar por un cliente y lograr que
 * Gema escriba o cotice a su nombre.
 *
 * Falla cerrado: sin secreto se rechaza todo, en cualquier entorno. La única
 * forma de saltarla es WHATSAPP_WEBHOOK_SKIP_SIGNATURE=true, pensada para el
 * .env local. No depende de NODE_ENV, que nadie garantiza en el despliegue.
 */
export const verifyMetaSignature: RequestHandler = (req, res, next) => {
	if (ENV.WHATSAPP_WEBHOOK_SKIP_SIGNATURE) {
		next();
		return;
	}
	if (!ENV.WHATSAPP_APP_SECRET) {
		reject(res, 'no_secret');
		return;
	}

	const header = req.get('X-Hub-Signature-256') ?? '';
	if (!header.startsWith(SIGNATURE_PREFIX)) {
		reject(res, 'missing_signature');
		return;
	}

	const rawBody = (req as RequestWithRawBody).rawBody;
	if (!rawBody) {
		reject(res, 'missing_body');
		return;
	}

	const received = Buffer.from(header.slice(SIGNATURE_PREFIX.length), 'hex');
	const expected = crypto
		.createHmac('sha256', ENV.WHATSAPP_APP_SECRET)
		.update(rawBody)
		.digest();

	if (
		received.length !== expected.length ||
		!crypto.timingSafeEqual(received, expected)
	) {
		reject(res, 'invalid_signature');
		return;
	}

	next();
};
