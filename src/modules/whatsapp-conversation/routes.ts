import { Router } from 'express';
import { WhatsAppMessageLogModel } from '../whatsapp-agent/logging/message-log.model';
import { WhatsAppConversationService } from './service';
import { WhatsAppConversationController } from './controller';
import { authorize } from '../../middlewares/authorize';
import { WhatsAppConversationPermissions } from '../permission/enums';

const router = Router();

const conversationService = new WhatsAppConversationService(
	WhatsAppMessageLogModel,
);
const conversationController = new WhatsAppConversationController(
	conversationService,
);

// Las rutas fijas van antes de `/:botPhoneNumberId/:phoneNumber` para no
// confundirse con sus parámetros.
router.get(
	'/stats',
	authorize(WhatsAppConversationPermissions.WHATSAPP_CONVERSATION_READ),
	conversationController.getStats,
);
router.get(
	'/unanswered-questions',
	authorize(WhatsAppConversationPermissions.WHATSAPP_CONVERSATION_READ),
	conversationController.getUnansweredQuestions,
);
router.get(
	'/failed-deliveries',
	authorize(WhatsAppConversationPermissions.WHATSAPP_CONVERSATION_READ),
	conversationController.getFailedDeliveries,
);
router.get(
	'/',
	authorize(WhatsAppConversationPermissions.WHATSAPP_CONVERSATION_READ),
	conversationController.getConversations,
);
router.get(
	'/:botPhoneNumberId/:phoneNumber',
	authorize(WhatsAppConversationPermissions.WHATSAPP_CONVERSATION_READ),
	conversationController.getMessages,
);

export default router;
