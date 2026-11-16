import { Router } from 'express';
import { authenticate, requirePlatformAdmin, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as admin from './admin.service.js';
import * as svc from './credits.service.js';
import { policySchema } from './policy.js';

export const creditsRouter = Router();

// Loja: carteira, política vigente e extrato (leitura; qualquer membro). Não há rota para a loja debitar ou creditar a si mesma.
creditsRouter.get('/credits', authenticate, requireStore('seller'), ah(async (req, res) => { res.json(await svc.getWallet(req.store!.id)); }));

// Plataforma: tudo configurável aqui. Nada de preço ou limite fica no código.
creditsRouter.use('/admin/credits', authenticate, requirePlatformAdmin);
creditsRouter.get('/admin/credits/policy', ah(async (_req, res) => { res.json(await admin.readPolicy()); }));
creditsRouter.patch('/admin/credits/policy', ah(async (req, res) => { await admin.updatePolicy(req.user!.id, parse(policySchema, req.body)); res.json(await admin.readPolicy()); }));
creditsRouter.put('/admin/credits/actions/:code', ah(async (req, res) => { res.json(await admin.updateAction(req.user!.id, String(req.params.code), parse(admin.actionSchema, req.body))); }));
creditsRouter.get('/admin/credits/plan-grants', ah(async (_req, res) => { res.json(await admin.listPlanGrants()); }));
creditsRouter.put('/admin/credits/plan-grants/:planId', ah(async (req, res) => {
  res.json(await admin.setPlanGrant(req.user!.id, String(req.params.planId), parse(admin.planGrantSchema, req.body).credits));
}));
creditsRouter.delete('/admin/credits/plan-grants/:planId', ah(async (req, res) => { await admin.setPlanGrant(req.user!.id, String(req.params.planId), null); res.status(204).end(); }));
creditsRouter.post('/admin/credits/adjust', ah(async (req, res) => { res.status(201).json(await admin.adjust(req.user!.id, parse(admin.adjustSchema, req.body))); }));
creditsRouter.get('/admin/credits/usage', ah(async (req, res) => { res.json(await admin.usage(parse(admin.usageQuerySchema, req.query))); }));
creditsRouter.post('/admin/credits/run-grants', ah(async (req, res) => { res.json(await admin.runGrantsNow(req.user!.id)); }));
