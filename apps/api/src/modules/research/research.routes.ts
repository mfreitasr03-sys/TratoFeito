import express, { Router } from 'express';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, clientIp } from '../../shared/http.js';
import {
  archiveProject,
  createProject,
  createTarget,
  deleteProject,
  deleteTarget,
  getProjectById,
  getTargetById,
  listProjects,
  listTargets,
  updateProject,
  updateTarget,
  type ResearchContext,
} from './research.service.js';

/**
 * F-5 Fase 2 — projetos e alvos sob /api/research/* (D1), papéis D2.
 * O parser JSON de 64 KiB roda depois de authenticate+requireStore para preservar
 * a ordem 401 -> 403 -> 404 -> validação; por isso este router é montado antes do
 * parser global de 1 MiB em app.ts. Agentes/pedidos/anotações são Fases 3/4.
 */
export const researchRouter = Router();

const json64KiB = express.json({ limit: '64kb' });

function ctx(req: express.Request): ResearchContext {
  return {
    storeId: req.store!.id,
    userId: req.user!.id,
    ip: clientIp(req),
  };
}

researchRouter.get(
  '/research/projects',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json(await listProjects(ctx(req), req.query));
  }),
);

researchRouter.post(
  '/research/projects',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.status(201).json({ project: await createProject(ctx(req), req.body) });
  }),
);

researchRouter.get(
  '/research/projects/:projectId',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json({ project: await getProjectById(ctx(req), req.params.projectId) });
  }),
);

researchRouter.patch(
  '/research/projects/:projectId',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.json({ project: await updateProject(ctx(req), req.params.projectId, req.body) });
  }),
);

researchRouter.post(
  '/research/projects/:projectId/archive',
  authenticate,
  requireStore('owner'),
  json64KiB,
  ah(async (req, res) => {
    res.json({ project: await archiveProject(ctx(req), req.params.projectId, req.body) });
  }),
);

researchRouter.delete(
  '/research/projects/:projectId',
  authenticate,
  requireStore('owner'),
  json64KiB,
  ah(async (req, res) => {
    await deleteProject(ctx(req), req.params.projectId, req.body);
    res.status(204).send();
  }),
);

researchRouter.get(
  '/research/projects/:projectId/targets',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json(await listTargets(ctx(req), req.params.projectId, req.query));
  }),
);

researchRouter.post(
  '/research/projects/:projectId/targets',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.status(201).json({ target: await createTarget(ctx(req), req.params.projectId, req.body) });
  }),
);

researchRouter.get(
  '/research/projects/:projectId/targets/:targetId',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json({ target: await getTargetById(ctx(req), req.params.projectId, req.params.targetId) });
  }),
);

researchRouter.patch(
  '/research/projects/:projectId/targets/:targetId',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.json({
      target: await updateTarget(ctx(req), req.params.projectId, req.params.targetId, req.body),
    });
  }),
);

researchRouter.delete(
  '/research/projects/:projectId/targets/:targetId',
  authenticate,
  requireStore('owner'),
  json64KiB,
  ah(async (req, res) => {
    await deleteTarget(ctx(req), req.params.projectId, req.params.targetId, req.body);
    res.status(204).send();
  }),
);
