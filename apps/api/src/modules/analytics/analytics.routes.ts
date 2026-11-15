import { Router } from 'express';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './analytics.service.js';

export const analyticsRouter = Router();
analyticsRouter.use('/crm', authenticate, requireStore('seller'));
const actor = (req: any) => ({ id: req.user.id, role: req.store.role });

analyticsRouter.get('/crm/dashboard', ah(async (req, res) => { res.json(await svc.dashboard(req.store!.id, actor(req), parse(svc.rangeSchema, req.query))); }));
analyticsRouter.get('/crm/indicators', ah(async (req, res) => { res.json(await svc.indicators(req.store!.id, actor(req), parse(svc.rangeSchema, req.query))); }));
analyticsRouter.get('/crm/reports', ah(async (req, res) => { res.json(await svc.report(req.store!.id, actor(req), parse(svc.reportSchema, req.query))); }));
analyticsRouter.get('/crm/reports/export.csv', ah(async (req, res) => {
  const out = await svc.report(req.store!.id, actor(req), parse(svc.reportSchema, req.query));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="relatorio-leads.csv"');
  res.send(svc.toCsv(out.rows));
}));
analyticsRouter.get('/crm/matches', requireStore('manager'), ah(async (req, res) => { res.json(await svc.matches(req.store!.id)); }));
