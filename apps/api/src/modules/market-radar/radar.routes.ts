import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as alerts from './alerts.service.js';
import * as opps from './opportunities.service.js';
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
