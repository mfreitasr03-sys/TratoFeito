import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './leads.service.js';

export const leadsRouter = Router();
leadsRouter.use('/crm', authenticate, requireStore('seller'));

const actor = (req: any): svc.Actor => ({ id: req.user.id, role: req.store.role });

const listQuery = z.object({
  stage: z.enum(svc.STAGES).optional(),
  source: z.enum(svc.SOURCES).optional(),
  assignedTo: z.string().optional(),
  vehicleId: z.string().uuid().optional(),
  q: z.string().max(80).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

leadsRouter.get('/crm/leads', ah(async (req, res) => {
  res.json({ leads: await svc.list(req.store!.id, actor(req), parse(listQuery, req.query)) });
}));

leadsRouter.post('/crm/leads', ah(async (req, res) => {
  res.status(201).json(await svc.createManual(req.store!.id, actor(req), parse(svc.manualLeadSchema, req.body)));
}));

leadsRouter.get('/crm/pipeline', ah(async (req, res) => {
  res.json({ columns: await svc.pipeline(req.store!.id, actor(req)) });
}));

leadsRouter.get('/crm/leads/:id', ah(async (req, res) => {
  res.json(await svc.get(req.store!.id, String(req.params.id), actor(req)));
}));

leadsRouter.post('/crm/leads/:id/stage', ah(async (req, res) => {
  res.json(await svc.move(req.store!.id, actor(req), String(req.params.id), parse(svc.moveSchema, req.body)));
}));

leadsRouter.post('/crm/leads/:id/assign', ah(async (req, res) => {
  const { userId } = parse(z.object({ userId: z.string().uuid().nullable() }), req.body);
  res.json(await svc.assign(req.store!.id, actor(req), String(req.params.id), userId));
}));

leadsRouter.post('/crm/leads/:id/activities', ah(async (req, res) => {
  res.status(201).json(await svc.addActivity(req.store!.id, actor(req), String(req.params.id), parse(svc.activitySchema, req.body)));
}));

leadsRouter.get('/crm/leads/:id/ai/classification', ah(async (req, res) => {
  res.json(await svc.classify(req.store!.id, actor(req), String(req.params.id)));
}));
