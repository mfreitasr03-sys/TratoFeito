import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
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
