import { Router } from 'express';
import { QuoteModel } from '../quote/model';
import { BillingModel } from '../billing/model';
import { DocsController } from './controller';
import { DocsService } from './service';
import { WhatsAppService } from '../whatsapp/service';
import { WhatsAppLogService } from '../whatsapp-agent/logging/log.service';
import { whatsAppAgentService } from '../whatsapp-agent/service';
import { DocsWhatsAppDeliveryService } from './whatsapp-delivery.service';
import { authorize } from '../../middlewares/authorize';
import { QuotePermissions, BillingPermissions } from '../permission/enums';
import { QuoteService } from '../quote/service';
import { BillingService } from '../billing/service';

const router = Router();

const quoteService = new QuoteService(QuoteModel);
const billingService = new BillingService(BillingModel);
const deliveryService = new DocsWhatsAppDeliveryService(
	new WhatsAppService(),
	new WhatsAppLogService(),
	whatsAppAgentService,
);
const docsService = new DocsService(quoteService, billingService);

const docsController = new DocsController(
	docsService,
	quoteService,
	billingService,
	deliveryService,
);

router.get(
	'/:serialNumber/quote-pdf',
	authorize(QuotePermissions.QUOTE_READ),
	docsController.getQuotePdf,
);
router.post(
	'/:serialNumber/send-quote-pdf',
	authorize(QuotePermissions.QUOTE_READ),
	docsController.sendQuotePdfWhatsApp,
);
router.get(
	'/:serialNumber/billing-pdf',
	authorize(BillingPermissions.BILLING_READ),
	docsController.getBillingPdf,
);
router.post(
	'/:serialNumber/send-billing-pdf',
	authorize(BillingPermissions.BILLING_READ),
	docsController.sendBillingPdfWhatsApp,
);

export default router;
