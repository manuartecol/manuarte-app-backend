import { Router } from 'express';
import { WhatsAppAgentService } from './service';
import { WhatsAppAgentController } from './controller';
import { verifyMetaSignature } from '../../middlewares/verifyMetaSignature';

const router = Router();

const whatsAppAgentService = new WhatsAppAgentService();
const whatsAppAgentController = new WhatsAppAgentController(
	whatsAppAgentService,
);

router.get('/webhook', whatsAppAgentController.verifyWebhook);
router.post(
	'/webhook',
	verifyMetaSignature,
	whatsAppAgentController.receiveMessage,
);

export default router;
