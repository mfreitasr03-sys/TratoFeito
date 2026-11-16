import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requirePlatformAdmin } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './admin.service.js';

// Somente administrador da plataforma. Não há rota de mercado para lojistas neste PR.
export const marketAdminRouter = Router();
marketAdminRouter.use('/admin/market', authenticate, requirePlatformAdmin);

marketAdminRouter.get('/admin/market/sources', ah(async (_req, res) => { res.json(await svc.listSources()); }));
marketAdminRouter.patch('/admin/market/sources/:id', ah(async (req, res) => {
  res.json({ source: await svc.updateSource(req.user!.id, String(req.params.id), parse(svc.sourceUpdateSchema, req.body)) });
}));
marketAdminRouter.post('/admin/market/sources/:id/run', ah(async (req, res) => { res.status(202).json(await svc.triggerRun(req.user!.id, String(req.params.id))); }));
marketAdminRouter.get('/admin/market/runs', ah(async (req, res) => {
  const q = parse(z.object({ sourceId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
  res.json(await svc.listRuns(q.sourceId, q.limit));
}));

marketAdminRouter.get('/admin/market/settings', ah(async (_req, res) => { res.json(await svc.readSettings()); }));
marketAdminRouter.patch('/admin/market/settings', ah(async (req, res) => { res.json(await svc.updateSettings(req.user!.id, req.body)); }));
marketAdminRouter.post('/admin/market/aggregate', ah(async (req, res) => { res.status(202).json(await svc.triggerAggregate(req.user!.id)); }));
