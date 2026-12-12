import express, { Router } from 'express';
import { authenticate, requireStore } from '../../shared/auth.js';
import { notFound } from '../../shared/errors.js';
import { ah, clientIp } from '../../shared/http.js';
import {
  archiveAgent,
  archiveProject,
  createAgent,
  createProject,
  createTarget,
  deleteProject,
  deleteTarget,
  getAgentById,
  getProjectById,
  getTargetById,
  listAgents,
  listAgentTools,
  listProjects,
  listTargets,
  pauseAgent,
  resumeAgent,
  updateAgent,
  updateProject,
  updateTarget,
  type ResearchContext,
} from './research.service.js';

/**
 * F-5 Fases 2/3 — projetos, alvos, agentes e catálogo sob /api/research/* (D1), papéis D2.
 * O parser JSON de 64 KiB roda depois de authenticate+requireStore para preservar
 * a ordem 401 -> 403 -> 404 -> validação; por isso este router é montado antes do
 * parser global de 1 MiB em app.ts. Pedidos/anotações são a Fase 4.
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
  '/research/agent-tools',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json(listAgentTools(req.query));
  }),
);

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


researchRouter.get(
  '/research/projects/:projectId/agents',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json(await listAgents(ctx(req), req.params.projectId, req.query));
  }),
);

researchRouter.post(
  '/research/projects/:projectId/agents',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.status(201).json({ agent: await createAgent(ctx(req), req.params.projectId, req.body) });
  }),
);

researchRouter.get(
  '/research/projects/:projectId/agents/:agentId',
  authenticate,
  requireStore('seller'),
  ah(async (req, res) => {
    res.json({ agent: await getAgentById(ctx(req), req.params.projectId, req.params.agentId) });
  }),
);

researchRouter.patch(
  '/research/projects/:projectId/agents/:agentId',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.json({
      agent: await updateAgent(ctx(req), req.params.projectId, req.params.agentId, req.body),
    });
  }),
);

researchRouter.post(
  '/research/projects/:projectId/agents/:agentId/pause',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.json({
      agent: await pauseAgent(ctx(req), req.params.projectId, req.params.agentId, req.body),
    });
  }),
);

researchRouter.post(
  '/research/projects/:projectId/agents/:agentId/resume',
  authenticate,
  requireStore('manager'),
  json64KiB,
  ah(async (req, res) => {
    res.json({
      agent: await resumeAgent(ctx(req), req.params.projectId, req.params.agentId, req.body),
    });
  }),
);

researchRouter.post(
  '/research/projects/:projectId/agents/:agentId/archive',
  authenticate,
  requireStore('owner'),
  json64KiB,
  ah(async (req, res) => {
    res.json({
      agent: await archiveAgent(ctx(req), req.params.projectId, req.params.agentId, req.body),
    });
  }),
);

// Prefixo B1 desconhecido (incl. pedidos/anotações da Fase 4) não cai no parser
// global de 1 MiB: guardas de loja/papel e 404, sem revelar recurso.
researchRouter.all(
  '/research',
  authenticate,
  requireStore('seller'),
  ah(async () => {
    throw notFound();
  }),
);

researchRouter.all(
  '/research/*',
  authenticate,
  requireStore('seller'),
  ah(async () => {
    throw notFound();
  }),
);
