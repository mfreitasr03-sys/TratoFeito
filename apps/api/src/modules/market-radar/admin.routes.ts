import express, { Router } from 'express';
import { z } from 'zod';
import { authenticate, requirePlatformAdmin } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './admin.service.js';
import * as feed from './partner-feed.service.js';
import { getTelemetry } from './telemetry.service.js';

// Somente administrador da plataforma. Não há rota de mercado para lojistas neste PR.
export const marketAdminRouter = Router();
marketAdminRouter.use('/admin/market', authenticate, requirePlatformAdmin);

marketAdminRouter.get('/admin/market/sources', ah(async (_req, res) => { res.json(await svc.listSources()); }));
marketAdminRouter.patch('/admin/market/sources/:id', ah(async (req, res) => {
  res.json({ source: await svc.updateSource(req.user!.id, String(req.params.id), parse(svc.sourceUpdateSchema, req.body)) });
}));
marketAdminRouter.post('/admin/market/sources/:id/run', ah(async (req, res) => { res.status(202).json(await svc.triggerRun(req.user!.id, String(req.params.id))); }));
// Feeds de parceiros: qualquer parceiro, com mapeamento próprio. Envio do arquivo em bytes (CSV), limite de 10 MB.
marketAdminRouter.post('/admin/market/sources', ah(async (req, res) => { res.status(201).json(await feed.createPartnerSource(req.user!.id, parse(feed.createSourceSchema, req.body))); }));
marketAdminRouter.get('/admin/market/sources/:id/feed', ah(async (req, res) => { res.json(await feed.getFeed(String(req.params.id))); }));
marketAdminRouter.put('/admin/market/sources/:id/feed', ah(async (req, res) => { res.json(await feed.saveConfig(req.user!.id, String(req.params.id), req.body)); }));
marketAdminRouter.post('/admin/market/sources/:id/feed/uploads', express.raw({ type: () => true, limit: '10mb' }), ah(async (req, res) => {
  const q = parse(z.object({ filename: z.string().trim().min(1).max(200).default('feed.csv'), asOf: z.string().optional(), dryRun: z.enum(['true', 'false']).default('false') }), req.query);
  const r = await feed.uploadFeed(req.user!.id, String(req.params.id), { bytes: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), filename: q.filename, asOf: q.asOf, dryRun: q.dryRun === 'true' });
  res.status(r.dryRun ? 200 : 202).json(r);
}));
marketAdminRouter.get('/admin/market/runs', ah(async (req, res) => {
  const q = parse(z.object({ sourceId: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
  res.json(await svc.listRuns(q.sourceId, q.limit));
}));

// Telemetria de frescor e coletas (S0): somente leitura. Não é indicador de mercado e nenhum cálculo do Radar lê estes dados.
marketAdminRouter.get('/admin/market/telemetry', ah(async (req, res) => {
  const q = parse(z.object({ sourceId: z.string().uuid().optional(), days: z.coerce.number().int().min(1).max(365).default(30), runs: z.coerce.number().int().min(1).max(100).default(30) }), req.query);
  res.json(await getTelemetry({ sourceId: q.sourceId, snapshotDays: q.days, runs: q.runs }));
}));

marketAdminRouter.get('/admin/market/settings', ah(async (_req, res) => { res.json(await svc.readSettings()); }));
marketAdminRouter.patch('/admin/market/settings', ah(async (req, res) => { res.json(await svc.updateSettings(req.user!.id, req.body)); }));
marketAdminRouter.post('/admin/market/aggregate', ah(async (req, res) => { res.status(202).json(await svc.triggerAggregate(req.user!.id)); }));
