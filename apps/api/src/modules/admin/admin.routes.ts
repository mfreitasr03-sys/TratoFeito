import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requirePlatformAdmin } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import { planSchema } from '../billing/billing.service.js';
import * as svc from './admin.service.js';
import * as jobsHealth from './jobs-health.service.js';

// Camada exclusiva da plataforma: independente de qualquer vínculo de loja.
export const adminRouter = Router();
adminRouter.use('/admin', authenticate, requirePlatformAdmin);

adminRouter.get('/admin/overview', ah(async (_req, res) => { res.json(await svc.overview()); }));

adminRouter.get('/admin/users', ah(async (req, res) => { res.json(await svc.listUsers(parse(svc.pageSchema, req.query))); }));
adminRouter.post('/admin/users/:id/status', ah(async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['active', 'blocked']) }), req.body);
  await svc.setUserStatus(req.user!.id, String(req.params.id), status);
  res.status(204).end();
}));

adminRouter.get('/admin/stores', ah(async (req, res) => { res.json(await svc.listStores(parse(svc.pageSchema, req.query))); }));
adminRouter.post('/admin/stores/:id/status', ah(async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['active', 'suspended']) }), req.body);
  await svc.setStoreStatus(req.user!.id, String(req.params.id), status);
  res.status(204).end();
}));

adminRouter.get('/admin/vehicles', ah(async (req, res) => { res.json(await svc.listVehicles(parse(svc.pageSchema, req.query))); }));
adminRouter.post('/admin/vehicles/:id/moderate', ah(async (req, res) => {
  const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(300) }), req.body);
  await svc.moderateVehicle(req.user!.id, String(req.params.id), reason);
  res.status(204).end();
}));

adminRouter.get('/admin/plans', ah(async (_req, res) => { res.json({ plans: await svc.listPlans() }); }));
adminRouter.post('/admin/plans', ah(async (req, res) => { res.status(201).json({ plan: await svc.createPlan(req.user!.id, parse(planSchema, req.body)) }); }));
adminRouter.patch('/admin/plans/:id', ah(async (req, res) => {
  res.json({ plan: await svc.updatePlan(req.user!.id, String(req.params.id), parse(svc.planUpdateSchema, req.body)) });
}));

adminRouter.get('/admin/subscriptions', ah(async (req, res) => { res.json({ subscriptions: await svc.listSubscriptions(parse(svc.pageSchema, req.query)) }); }));
adminRouter.post('/admin/payments/:id/mark-paid', ah(async (req, res) => {
  await svc.markPaymentPaid(String(req.params.id), req.user!.id);
  res.status(204).end();
}));

adminRouter.get('/admin/reports', ah(async (req, res) => { res.json({ reports: await svc.listReports(typeof req.query.status === 'string' ? req.query.status : undefined) }); }));
adminRouter.post('/admin/reports/:id/resolve', ah(async (req, res) => {
  await svc.resolveReport(req.user!.id, String(req.params.id), parse(svc.resolveSchema, req.body));
  res.status(204).end();
}));

adminRouter.get('/admin/audit', ah(async (req, res) => {
  const f = parse(svc.pageSchema.extend({ action: z.string().max(60).optional(), storeId: z.string().uuid().optional() }), req.query);
  res.json({ events: await svc.listAudit(f) });
}));

// Saúde dos jobs (S0.2, PR 6): observabilidade da reconciliação e da detecção de trabalho não feito.
// Somente leitura sobre jobs, runs e uploads; as ações abaixo mudam só o estado do registro/evidência, por CAS.
adminRouter.get('/admin/jobs/health', ah(async (_req, res) => { res.json(await jobsHealth.getJobsHealth()); }));
adminRouter.patch('/admin/jobs/reconciliations/:jobId', ah(async (req, res) => {
  res.json(await jobsHealth.updateReconciliation(req.user!.id, String(req.params.jobId), parse(jobsHealth.reconciliationUpdateSchema, req.body)));
}));
adminRouter.patch('/admin/jobs/prestart-evidence/:id', ah(async (req, res) => {
  res.json(await jobsHealth.updatePrestartEvidence(req.user!.id, String(req.params.id), parse(jobsHealth.prestartEvidenceUpdateSchema, req.body)));
}));
