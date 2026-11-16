import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './billing.service.js';
import * as stripeSvc from './stripe.service.js';

export const billingRouter = Router();

// Catálogo público de planos (preços vêm do banco, configurados pelo administrador).
billingRouter.get('/plans', ah(async (_req, res) => {
  res.json({ plans: await svc.listActivePlans() });
}));

billingRouter.use('/billing', authenticate, requireStore('manager'));

billingRouter.get('/billing/subscription', ah(async (req, res) => {
  res.json(await svc.usage(req.store!.id));
}));

billingRouter.post('/billing/subscribe', requireStore('owner'), ah(async (req, res) => {
  const { planId } = parse(z.object({ planId: z.string().uuid() }), req.body);
  const out = await svc.subscribe(req.store!.id, planId, req.user!.id);
  res.status(201).json(out);
}));

billingRouter.post('/billing/checkout', requireStore('owner'), ah(async (req, res) => {
  const { planId } = parse(z.object({ planId: z.string().uuid() }), req.body);
  res.status(201).json(await stripeSvc.createCheckout(req.store!.id, planId, req.user!.id));
}));

billingRouter.post('/billing/portal', requireStore('owner'), ah(async (req, res) => {
  res.status(201).json(await stripeSvc.createPortal(req.store!.id, req.user!.id));
}));

billingRouter.post('/billing/cancel', requireStore('owner'), ah(async (req, res) => {
  await svc.cancel(req.store!.id, req.user!.id);
  res.status(204).end();
}));

billingRouter.get('/billing/payments', ah(async (req, res) => {
  res.json({ payments: await svc.listPayments(req.store!.id) });
}));
