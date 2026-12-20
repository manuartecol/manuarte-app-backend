import { RequestHandler, Router } from 'express';
import { sequelize } from './config/database';
import productRouter from './modules/product/routes';
import productVariantRouter from './modules/product-variant/routes';
import productCategoryRouter from './modules/product-category/routes';
import userRouter from './modules/user/routes';
import customerRouter from './modules/customer/routes';
import dashboardRouter from './modules/dashboard/routes';
import authRouter from './modules/auth/routes';
import quoteRouter from './modules/quote/routes';
import shopRouter from './modules/shop/routes';
import billingRouter from './modules/billing/routes';
import stockItemRouter from './modules/stock-item/routes';
import transactionRouter from './modules/transaction/routes';
import cityRouter from './modules/city/routes';
import cashSessionRouter from './modules/cash-session/routes';
import customerBalanceRouter from './modules/customer-balance/routes';
import whatsAppAgentRouter from './modules/whatsapp-agent/routes';
import docsRouter from './modules/docs/routes';
import whatsAppConversationRouter from './modules/whatsapp-conversation/routes';
import { verifyJWT } from './middlewares/verifyJWT';

const router = Router();

router.get('/', (_req, res) => {
	res.send('Manuarte App - Backend');
});

router.get('/api/v1/ping', async (_req, res) => {
	try {
		await sequelize.authenticate();
		res.status(200).send({
			apiSays: 'Server status is OK!',
			PostgreSays: 'Database connection is OK!',
		});
	} catch (error) {
		console.error(error);
	}
});

// Rutas públicas
router.use('/api/v1/auth', authRouter);
router.use('/api/v1/whatsapp-agent', whatsAppAgentRouter);

router.use(verifyJWT as unknown as RequestHandler);

// Routes that need auth
router.use('/api/v1/dashboard', dashboardRouter);
router.use('/api/v1/products', productRouter);
router.use('/api/v1/product-variants', productVariantRouter);
router.use('/api/v1/product-categories', productCategoryRouter);
router.use('/api/v1/users', userRouter);
router.use('/api/v1/customers', customerRouter);
router.use('/api/v1/quotes', quoteRouter);
router.use('/api/v1/shops', shopRouter);
router.use('/api/v1/billings', billingRouter);
router.use('/api/v1/stock-items', stockItemRouter);
router.use('/api/v1/transactions', transactionRouter);
router.use('/api/v1/cities', cityRouter);
router.use('/api/v1/cash-sessions', cashSessionRouter);
router.use('/api/v1/customer-balance', customerBalanceRouter);
router.use('/api/v1/docs', docsRouter);
router.use('/api/v1/whatsapp-conversations', whatsAppConversationRouter);

export default router;
