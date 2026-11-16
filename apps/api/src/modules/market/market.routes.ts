import { Router } from 'express';
import { z } from 'zod';
import { authenticate, optionalAuth } from '../../shared/auth.js';
import { ah, clientIp, parse } from '../../shared/http.js';
import { requireVerifiedEmail } from '../auth/verification.service.js';
import * as svc from './market.service.js';

export const marketRouter = Router();
marketRouter.use('/market', optionalAuth);

marketRouter.get('/market/vehicles', ah(async (req, res) => {
  res.json(await svc.search(parse(svc.searchSchema, req.query), req.user?.id));
}));
marketRouter.get('/market/facets', ah(async (_req, res) => { res.json(await svc.facets()); }));

marketRouter.get('/market/feed', ah(async (req, res) => {
  const q = parse(z.object({
    mode: z.enum(['feed', 'swipe']).default('feed'),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    category: z.enum(['car', 'motorcycle']).optional(),
  }), req.query);
  res.json(await svc.feed(req.user?.id, q));
}));

marketRouter.get('/market/compare', ah(async (req, res) => {
  const ids = parse(z.string().min(1), req.query.ids).split(',').map((s) => s.trim());
  parse(z.array(z.string().uuid()), ids);
  res.json(await svc.compare(ids));
}));

marketRouter.get('/market/vehicles/:id', ah(async (req, res) => { res.json(await svc.detail(String(req.params.id), req.user?.id)); }));
marketRouter.get('/market/vehicles/:id/similar', ah(async (req, res) => { res.json(await svc.similar(String(req.params.id))); }));
marketRouter.post('/market/vehicles/:id/share', ah(async (req, res) => {
  await svc.share(req.user?.id, String(req.params.id));
  res.status(204).end();
}));
marketRouter.post('/market/vehicles/:id/contact', authenticate, requireVerifiedEmail, ah(async (req, res) => {
  res.status(201).json(await svc.requestContact(req.user!.id, String(req.params.id), parse(svc.contactSchema, req.body ?? {}), clientIp(req)));
}));

marketRouter.get('/market/stores', ah(async (req, res) => {
  res.json({ stores: await svc.listStores(typeof req.query.q === 'string' ? req.query.q : undefined) });
}));
marketRouter.get('/market/stores/:slug', ah(async (req, res) => { res.json(await svc.storeProfile(String(req.params.slug), req.user?.id)); }));

marketRouter.post('/market/reports', authenticate, ah(async (req, res) => {
  await svc.reportListing(req.user!.id, parse(svc.reportSchema, req.body));
  res.status(201).json({ ok: true });
}));
