import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env, isProd } from './config/env.js';
import { pool, poolAppHealth } from './db/pool.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { creditsRouter } from './modules/credits/credits.routes.js';
import { marketAdminRouter } from './modules/market-radar/admin.routes.js';
import { radarRouter } from './modules/market-radar/radar.routes.js';
import { researchRouter } from './modules/research/research.routes.js';
import { analyticsRouter } from './modules/analytics/analytics.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { billingRouter } from './modules/billing/billing.routes.js';
import { handleStripeEvent } from './modules/billing/stripe.service.js';
import { gateway } from './shared/payment-gateway.js';
import { chatRouter } from './modules/chat/chat.routes.js';
import { leadsRouter } from './modules/leads/leads.routes.js';
import { marketRouter } from './modules/market/market.routes.js';
import { meRouter } from './modules/me/me.routes.js';
import { storesRouter } from './modules/stores/stores.routes.js';
import { vehiclesRouter } from './modules/vehicles/vehicles.routes.js';
import { errorHandler, notFoundHandler } from './shared/errors.js';
import { logger } from './shared/logger.js';
import { localUploadsRoot } from './shared/storage.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(cors({ origin: env.CORS_ORIGINS.split(',').map((s) => s.trim()), credentials: false }));
  app.use(pinoHttp({ logger, autoLogging: { ignore: (req) => req.url === '/api/health' } }));
  // Webhook do Stripe: precisa do corpo BRUTO para validar a assinatura, por isso vem antes do express.json.
  app.post('/api/webhooks/stripe', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
    const signature = req.headers['stripe-signature'];
    let event;
    try {
      if (!gateway().enabled || typeof signature !== 'string' || !Buffer.isBuffer(req.body)) throw new Error('requisição inválida');
      event = gateway().verifyWebhook(req.body, signature);
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'webhook Stripe rejeitado (assinatura inválida)');
      res.status(400).json({ error: { code: 'invalid_signature', message: 'Assinatura inválida' } });
      return;
    }
    try {
      const result = await handleStripeEvent(event);
      res.json({ received: true, result });
    } catch (e) {
      // 500 faz o Stripe reenviar o evento com backoff.
      logger.error({ err: (e as Error).message, eventId: event.id, type: event.type }, 'falha ao processar webhook Stripe');
      res.status(500).json({ error: { code: 'webhook_failed', message: 'Falha ao processar o evento' } });
    }
  });

  // B1 (F-5 Fase 2): parser próprio de 64 KiB depois das guardas de cada rota;
  // montar antes do parser global preserva 401 -> 403 -> 404 -> validação.
  app.use('/api', researchRouter);

  app.use(express.json({ limit: '1mb' }));

  // Imagens enviadas (driver local). Em produção, o driver S3/CDN substitui este bloco.
  app.use('/uploads', express.static(localUploadsRoot, {
    maxAge: '7d', index: false, dotfiles: 'deny',
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    },
  }));

  // Health declara quais pools testa (gate F-1): o legado (dono) e o de runtime (trf_app).
  // poolApp "fallback" = DATABASE_URL_APP ausente (não consulta o pool; withTenant recusa).
  // Configurada, "ok" exige identidade efetiva trf_app sem bypass/memberships; errada ou
  // inacessível é "error" e degrada o health.
  app.get('/api/health', async (_req, res) => {
    const pools: Record<string, string> = { pool: 'ok', poolApp: 'fallback' };
    try {
      await pool.query('SELECT 1');
    } catch {
      pools.pool = 'error';
    }
    pools.poolApp = await poolAppHealth();
    if (pools.pool === 'error' || pools.poolApp === 'error') {
      res.status(503).json({ status: 'degraded', env: env.NODE_ENV, pools });
      return;
    }
    res.json({ status: 'ok', env: env.NODE_ENV, pools });
  });

  const api = express.Router();
  api.use('/auth', authRouter);
  api.use(billingRouter);
  api.use(marketRouter);
  api.use(meRouter);
  api.use(chatRouter);
  api.use(vehiclesRouter);
  api.use(leadsRouter);
  api.use(analyticsRouter);
  api.use(storesRouter);
  api.use(adminRouter);
  api.use(marketAdminRouter);
  api.use(radarRouter);
  api.use(creditsRouter);
  app.use('/api', api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

export { isProd };
