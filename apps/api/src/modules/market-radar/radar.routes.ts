import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as alerts from './alerts.service.js';
import * as analysis from './analysis.service.js';
import * as opps from './opportunities.service.js';
import * as stock from './stock.service.js';
import * as svc from './radar.service.js';

/**
 * Radar geral: gratuito para qualquer membro de loja (nenhum crédito é cobrado por visualização).
 * Devolve apenas indicadores AGREGADOS de mercado; não há dado de loja, vendedor ou comprador nestas respostas.
 */
export const radarRouter = Router();
radarRouter.use('/radar', authenticate, requireStore('seller'));

radarRouter.get('/radar/overview', ah(async (req, res) => { res.json(await svc.overview(parse(svc.overviewSchema, req.query))); }));
radarRouter.get('/radar/catalog', ah(async (req, res) => {
  const { category } = parse(z.object({ category: z.enum(['car', 'motorcycle']).optional() }), req.query);
  res.json(await svc.catalog(category));
}));
radarRouter.get('/radar/compare', ah(async (req, res) => { res.json(await svc.compare(parse(svc.compareSchema, req.query))); }));
radarRouter.get('/radar/regions', ah(async (req, res) => { res.json(await svc.regions(parse(svc.regionsSchema, req.query))); }));

radarRouter.get('/radar/opportunities', ah(async (req, res) => { res.json(await opps.opportunities(parse(opps.opportunitiesSchema, req.query))); }));

// Alertas da loja: leitura para qualquer membro; criar/alterar/excluir regras exige gerente ou proprietário.
radarRouter.get('/radar/alert-rules', ah(async (req, res) => { res.json(await alerts.listRules(req.store!.id)); }));
radarRouter.post('/radar/alert-rules', requireStore('manager'), ah(async (req, res) => {
  res.status(201).json(await alerts.createRule(req.store!.id, req.user!.id, parse(alerts.ruleSchema, req.body)));
}));
radarRouter.patch('/radar/alert-rules/:id', requireStore('manager'), ah(async (req, res) => {
  res.json(await alerts.updateRule(req.store!.id, req.user!.id, String(req.params.id), parse(alerts.rulePatchSchema, req.body)));
}));
radarRouter.delete('/radar/alert-rules/:id', requireStore('manager'), ah(async (req, res) => {
  await alerts.deleteRule(req.store!.id, req.user!.id, String(req.params.id)); res.status(204).end();
}));
radarRouter.get('/radar/alerts', ah(async (req, res) => { res.json(await alerts.listAlerts(req.store!.id, parse(alerts.alertsQuerySchema, req.query))); }));
radarRouter.post('/radar/alerts/read-all', ah(async (req, res) => { await alerts.markAllRead(req.store!.id); res.status(204).end(); }));
radarRouter.post('/radar/alerts/:id/read', ah(async (req, res) => { await alerts.markRead(req.store!.id, String(req.params.id)); res.status(204).end(); }));

// Análises aprofundadas: consomem créditos (modo atual definido pelo admin; hoje só registra). Reabrir é grátis.
radarRouter.post('/radar/analyses', ah(async (req, res) => {
  // a chave pode vir no cabeçalho Idempotency-Key ou no corpo (`idempotencyKey`); o cliente web usa o corpo
  const raw = req.header('Idempotency-Key') ?? (typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined);
  const key = raw === undefined ? undefined : parse(analysis.idempotencyKeySchema, raw);
  const out = await analysis.createAnalysis(req.store!.id, req.user!.id, parse(analysis.analysisSchema, req.body), key);
  res.status(out.replayed ? 200 : 201).json(out);
}));
radarRouter.get('/radar/analyses', ah(async (req, res) => { res.json(await analysis.listAnalyses(req.store!.id)); }));
radarRouter.get('/radar/analyses/:id', ah(async (req, res) => { res.json(await analysis.getAnalysis(req.store!.id, String(req.params.id))); }));
radarRouter.get('/radar/analyses/:id/export', ah(async (req, res) => {
  parse(z.object({ format: z.literal('csv').default('csv') }), req.query);
  const { csv, filename } = await analysis.exportAnalysis(req.store!.id, req.user!.id, String(req.params.id));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${filename}"`); res.setHeader('Cache-Control', 'no-store');
  res.send(csv);
}));

// Radar do estoque: o estoque da PRÓPRIA loja contra o mercado agregado. Gratuito.
radarRouter.get('/radar/stock', ah(async (req, res) => { res.json(await stock.stockRadar(req.store!.id, parse(stock.stockSchema, req.query))); }));
