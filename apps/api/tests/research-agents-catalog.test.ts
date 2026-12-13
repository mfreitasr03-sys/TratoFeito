/**
 * F-5 Fase 3 — agentes research e catálogo catalog_only via HTTP real.
 *
 * Como na Fase 2, DATABASE_URL_APP aponta para trf_app no banco descartável:
 * as rotas exercitam withTenant/RLS de verdade. Catálogo é estático e não
 * executa ferramenta nem cobra crédito.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { pool } from '../src/db/pool.js';
import { addMember, api, auth, makeStore, register, uniq, type Session } from './helpers.js';

let ownerA: Session;
let managerA: Session;
let sellerA: Session;
let ownerB: Session;
let storeA: string;
let storeB: string;

beforeAll(async () => {
  await pool.query(`ALTER ROLE trf_app PASSWORD 'f5-test-app'`);
  await pool.query(
    `DO $$ BEGIN
       IF to_regclass('public.test_write_audit') IS NOT NULL THEN
         GRANT INSERT ON public.test_write_audit TO trf_app;
         GRANT USAGE ON SEQUENCE public.test_write_audit_seq_seq TO trf_app;
       END IF;
     END $$`,
  );
  ownerA = await register('Dono A agentes');
  managerA = await register('Gerente A agentes');
  sellerA = await register('Vendedor A agentes');
  ownerB = await register('Dono B agentes');
  storeA = await makeStore(ownerA);
  storeB = await makeStore(ownerB);
  await addMember(storeA, managerA.id, 'manager');
  await addMember(storeA, sellerA.id, 'seller');
}, 60_000);

async function createProject(session: Session = managerA, storeId: string = storeA) {
  const res = await api()
    .post('/api/research/projects')
    .set(auth(session, storeId))
    .send({ name: `Projeto agentes ${uniq('p')}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.project;
}

async function createAgent(
  projectId: string,
  body: Record<string, unknown> = {},
  session: Session = managerA,
  storeId: string = storeA,
) {
  const res = await api()
    .post(`/api/research/projects/${projectId}/agents`)
    .set(auth(session, storeId))
    .send({ objective: `Objetivo ${uniq('a')}`, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.agent;
}

async function auditEvents(entityId: string) {
  const { rows } = await pool.query(
    `SELECT action, actor_id, store_id, entity_type, entity_id, data
       FROM audit_events WHERE entity_id = $1 ORDER BY created_at, ctid`,
    [entityId],
  );
  return rows;
}

async function seedRequest(projectId: string, agentId: string, status: string) {
  const inserted = await pool.query(
    `INSERT INTO agent_requests (
       store_id, project_id, agent_id, status, trigger, plan, target_snapshot,
       idempotency_key, requested_by
     ) VALUES ($1, $2, $3, $4, 'manual', $5::jsonb, '[]'::jsonb, $6, $7)
     RETURNING id`,
    [
      storeA,
      projectId,
      agentId,
      status,
      JSON.stringify([{ seq: 1, tool: 'radar.indicator', input_ref: `project:${projectId}` }]),
      `agent-archive-${status}-${crypto.randomUUID()}`,
      ownerA.id,
    ],
  );
  return inserted.rows[0].id as string;
}

describe('F-5 Fase 3 — catálogo AGENT_TOOLS catalog_only', () => {
  it('seller lê as 8 ferramentas na ordem do contrato; 401/403 antes', async () => {
    expect((await api().get('/api/research/agent-tools')).status).toBe(401);
    expect((await api().get('/api/research/agent-tools').set(auth(sellerA))).status).toBe(403);
    expect((await api().get('/api/research/agent-tools').set(auth(ownerB, storeA))).status).toBe(403);

    const res = await api().get('/api/research/agent-tools').set(auth(sellerA, storeA));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        'radar.indicator',
        'radar.compare',
        'radar.deep_analysis',
        'inventory.read',
        'leads.read',
        'leads.classify',
        'chat.assist_read',
        'credits.read',
      ].map((name) => ({ name, mode: 'catalog_only' })),
    });
    expect((await api().get('/api/research/agent-tools?unknown=1').set(auth(sellerA, storeA))).status).toBe(400);
  });
});

describe('F-5 Fase 3 — criação, validação, lista e edição de agentes', () => {
  it('cria draft research com defaults, preserva ordem de tools e audita sem objetivo/limits', async () => {
    const project = await createProject();

    expect((await api()
      .post(`/api/research/projects/${project.id}/agents`)
      .set(auth(sellerA, storeA))
      .send({ objective: 'Seller não cria' })).status).toBe(403);

    const defaults = await createAgent(project.id, { objective: '  Acompanhar segmento  ' });
    expect(defaults).toMatchObject({
      storeId: storeA,
      projectId: project.id,
      type: 'research',
      status: 'draft',
      objective: 'Acompanhar segmento',
      tools: [],
      limits: {},
      createdBy: managerA.id,
    });
    expect(defaults).not.toHaveProperty('enabled');
    expect(defaults).not.toHaveProperty('permissions');

    const configured = await createAgent(project.id, {
      tools: ['credits.read', 'radar.indicator'],
      limits: { requestsPerDay: 20, planStepsPerRequest: 5, annotationsPerRequest: 20 },
    });
    expect(configured.tools).toEqual(['credits.read', 'radar.indicator']);
    expect(configured.limits).toEqual({
      requestsPerDay: 20,
      planStepsPerRequest: 5,
      annotationsPerRequest: 20,
    });

    const read = await api()
      .get(`/api/research/projects/${project.id}/agents/${configured.id}`)
      .set(auth(sellerA, storeA));
    expect(read.status).toBe(200);
    expect(read.body.agent.id).toBe(configured.id);

    const list = await api()
      .get(`/api/research/projects/${project.id}/agents?status=draft&page=1&pageSize=1`)
      .set(auth(sellerA, storeA));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ total: 2, page: 1, pageSize: 1 });
    expect(list.body.items).toHaveLength(1);
    expect((await api()
      .get(`/api/research/projects/${project.id}/agents?status=nope`)
      .set(auth(sellerA, storeA))).status).toBe(400);
    expect((await api()
      .get(`/api/research/projects/${project.id}/agents?page=1000001`)
      .set(auth(sellerA, storeA))).status).toBe(400);
    const farPage = await api()
      .get(`/api/research/projects/${project.id}/agents?page=1000000&pageSize=100`)
      .set(auth(sellerA, storeA));
    expect(farPage.status).toBe(200);
    expect(farPage.body.items).toEqual([]);

    const events = await auditEvents(configured.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'agent.created',
      actor_id: managerA.id,
      store_id: storeA,
      entity_type: 'project_agent',
      data: { projectId: project.id, type: 'research', status: 'draft', toolCount: 2 },
    });
  });

  it('rejeita tipo/status/atribuição no corpo, tools fora do catálogo e limits inválidos', async () => {
    const project = await createProject();
    const invalidBodies: Record<string, unknown>[] = [
      { objective: 'x', type: 'research' },
      { objective: 'x', type: 'sales' },
      { objective: 'x', status: 'active' },
      { objective: 'x', projectId: project.id },
      { objective: 'x', storeId: storeB },
      { objective: 'x', createdBy: ownerB.id },
      { objective: 'x', enabled: true },
      { objective: 'x', permissions: [] },
      { objective: '   ' },
      { objective: 'x'.repeat(2001) },
      { objective: 'x', tools: ['radar.unknown'] },
      { objective: 'x', tools: ['RADAR.INDICATOR'] },
      { objective: 'x', tools: ['radar.indicator', 'radar.indicator'] },
      { objective: 'x', tools: 'radar.indicator' },
      { objective: 'x', limits: { unknown: 1 } },
      { objective: 'x', limits: { requestsPerDay: -1 } },
      { objective: 'x', limits: { requestsPerDay: 10_001 } },
      { objective: 'x', limits: { requestsPerDay: 1.5 } },
      { objective: 'x', limits: { planStepsPerRequest: 0 } },
      { objective: 'x', limits: { planStepsPerRequest: 11 } },
      { objective: 'x', limits: { annotationsPerRequest: 1001 } },
      { objective: 'x', limits: [] },
    ];
    for (const body of invalidBodies) {
      const res = await api()
        .post(`/api/research/projects/${project.id}/agents`)
        .set(auth(managerA, storeA))
        .send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    }

    const boundaries = await createAgent(project.id, {
      tools: [],
      limits: { requestsPerDay: 10_000, planStepsPerRequest: 10, annotationsPerRequest: 1000 },
    });
    expect(boundaries.tools).toEqual([]);
  });

  it('PATCH substitui tools/limits, sem mudança não audita e não move de projeto', async () => {
    const project = await createProject();
    const otherProject = await createProject();
    const agent = await createAgent(project.id, {
      objective: 'Objetivo inicial',
      tools: ['radar.indicator'],
      limits: { requestsPerDay: 20, planStepsPerRequest: 5 },
    });

    const noop = await api()
      .patch(`/api/research/projects/${project.id}/agents/${agent.id}`)
      .set(auth(managerA, storeA))
      .send({
        objective: ' Objetivo inicial ',
        tools: ['radar.indicator'],
        limits: { planStepsPerRequest: 5, requestsPerDay: 20 },
      });
    expect(noop.status).toBe(200);
    expect(noop.body.agent.updatedAt).toBe(agent.updatedAt);
    expect(await auditEvents(agent.id)).toHaveLength(1);

    expect((await api()
      .patch(`/api/research/projects/${project.id}/agents/${agent.id}`)
      .set(auth(sellerA, storeA))
      .send({ objective: 'Seller não edita' })).status).toBe(403);
    expect((await api()
      .patch(`/api/research/projects/${project.id}/agents/${agent.id}`)
      .set(auth(managerA, storeA))
      .send({})).status).toBe(400);
    expect((await api()
      .patch(`/api/research/projects/${project.id}/agents/${agent.id}`)
      .set(auth(managerA, storeA))
      .send({ projectId: otherProject.id })).status).toBe(400);
    expect((await api()
      .patch(`/api/research/projects/${otherProject.id}/agents/${agent.id}`)
      .set(auth(managerA, storeA))
      .send({ objective: 'Pai errado' })).status).toBe(404);

    const updated = await api()
      .patch(`/api/research/projects/${project.id}/agents/${agent.id}`)
      .set(auth(managerA, storeA))
      .send({ tools: [], limits: { annotationsPerRequest: 3 } });
    expect(updated.status).toBe(200);
    expect(updated.body.agent).toMatchObject({
      projectId: project.id,
      tools: [],
      limits: { annotationsPerRequest: 3 },
    });
    expect((await auditEvents(agent.id)).at(-1)).toMatchObject({
      action: 'agent.updated',
      actor_id: managerA.id,
      data: { projectId: project.id, changedFields: ['tools', 'limits'], toolCount: 0 },
    });
  });
});

describe('F-5 Fase 3 — transições e arquivamento', () => {
  it('draft -> active -> paused -> active -> archived, repetições sem evento', async () => {
    const project = await createProject();
    const agent = await createAgent(project.id);
    const base = `/api/research/projects/${project.id}/agents/${agent.id}`;

    expect((await api().post(`${base}/pause`).set(auth(managerA, storeA)).send({})).status).toBe(409);
    expect((await api().post(`${base}/resume`).set(auth(sellerA, storeA)).send({})).status).toBe(403);

    const active = await api().post(`${base}/resume`).set(auth(managerA, storeA)).send({});
    expect(active.status).toBe(200);
    expect(active.body.agent.status).toBe('active');

    const activeAgain = await api().post(`${base}/resume`).set(auth(managerA, storeA)).send({});
    expect(activeAgain.status).toBe(200);
    expect(activeAgain.body.agent.updatedAt).toBe(active.body.agent.updatedAt);

    const paused = await api().post(`${base}/pause`).set(auth(managerA, storeA)).send({});
    expect(paused.status).toBe(200);
    expect(paused.body.agent.status).toBe('paused');
    const pausedAgain = await api().post(`${base}/pause`).set(auth(managerA, storeA)).send({});
    expect(pausedAgain.body.agent.updatedAt).toBe(paused.body.agent.updatedAt);

    const resumed = await api().post(`${base}/resume`).set(auth(managerA, storeA)).send({});
    expect(resumed.body.agent.status).toBe('active');

    expect((await api().post(`${base}/archive`).set(auth(managerA, storeA)).send({})).status).toBe(403);
    const archived = await api().post(`${base}/archive`).set(auth(ownerA, storeA)).send({});
    expect(archived.status).toBe(200);
    expect(archived.body.agent.status).toBe('archived');
    const archivedAgain = await api().post(`${base}/archive`).set(auth(ownerA, storeA)).send({});
    expect(archivedAgain.body.agent.updatedAt).toBe(archived.body.agent.updatedAt);

    expect((await api().patch(base).set(auth(managerA, storeA)).send({ objective: 'Novo' })).status).toBe(409);
    expect((await api().post(`${base}/pause`).set(auth(managerA, storeA)).send({})).status).toBe(409);
    expect((await api().post(`${base}/resume`).set(auth(managerA, storeA)).send({})).status).toBe(409);
    expect((await api().delete(base).set(auth(ownerA, storeA))).status).toBe(404);

    const events = await auditEvents(agent.id);
    expect(events.map((e) => e.action)).toEqual([
      'agent.created',
      'agent.resumed',
      'agent.paused',
      'agent.resumed',
      'agent.archived',
    ]);
    expect(events[1].data).toEqual({ projectId: project.id, fromStatus: 'draft', toStatus: 'active' });
    expect(events[2].data).toEqual({ projectId: project.id, fromStatus: 'active', toStatus: 'paused' });
    expect(events[4].data).toEqual({
      projectId: project.id,
      fromStatus: 'active',
      withdrawnRequestCount: 0,
    });
  });

  it('arquivar agente retira pedidos abertos, preserva fechados e audita na ordem', async () => {
    const project = await createProject(ownerA);
    const agent = await createAgent(project.id, {}, ownerA);
    await api()
      .post(`/api/research/projects/${project.id}/agents/${agent.id}/resume`)
      .set(auth(ownerA, storeA))
      .send({});

    const requestIds: Record<string, string> = {};
    for (const status of ['requested', 'recorded', 'withdrawn', 'rejected']) {
      requestIds[status] = await seedRequest(project.id, agent.id, status);
    }

    const archived = await api()
      .post(`/api/research/projects/${project.id}/agents/${agent.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    expect(archived.status).toBe(200);

    const { rows } = await pool.query(
      'SELECT id, status FROM agent_requests WHERE agent_id = $1',
      [agent.id],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
    expect(byId[requestIds.requested]).toBe('withdrawn');
    expect(byId[requestIds.recorded]).toBe('withdrawn');
    expect(byId[requestIds.withdrawn]).toBe('withdrawn');
    expect(byId[requestIds.rejected]).toBe('rejected');

    for (const status of ['requested', 'recorded']) {
      const events = await auditEvents(requestIds[status]);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'agent.request_withdrawn',
        actor_id: ownerA.id,
        store_id: storeA,
        entity_type: 'agent_request',
        data: {
          projectId: project.id,
          agentId: agent.id,
          fromStatus: status,
          toStatus: 'withdrawn',
          reasonCode: 'agent_archived',
        },
      });
    }
    expect((await auditEvents(agent.id)).at(-1)).toMatchObject({
      action: 'agent.archived',
      data: { projectId: project.id, fromStatus: 'active', withdrawnRequestCount: 2 },
    });
  });

  it('projeto arquivado bloqueia escrita, mas permite concluir arquivamento do agente', async () => {
    const project = await createProject(ownerA);
    const agent = await createAgent(project.id, {}, ownerA);
    await api()
      .post(`/api/research/projects/${project.id}/agents/${agent.id}/resume`)
      .set(auth(ownerA, storeA))
      .send({});
    await api().post(`/api/research/projects/${project.id}/archive`).set(auth(ownerA, storeA)).send({});

    const base = `/api/research/projects/${project.id}/agents/${agent.id}`;
    const read = await api().get(base).set(auth(sellerA, storeA));
    expect(read.status).toBe(200);
    expect(read.body.agent.status).toBe('active');

    expect((await api()
      .post(`/api/research/projects/${project.id}/agents`)
      .set(auth(managerA, storeA))
      .send({ objective: 'Novo agente' })).status).toBe(409);
    expect((await api().patch(base).set(auth(managerA, storeA)).send({ objective: 'Novo' })).status).toBe(409);
    expect((await api().post(`${base}/pause`).set(auth(managerA, storeA)).send({})).status).toBe(409);
    expect((await api().post(`${base}/resume`).set(auth(managerA, storeA)).send({})).status).toBe(409);

    const archived = await api().post(`${base}/archive`).set(auth(ownerA, storeA)).send({});
    expect(archived.status).toBe(200);
    expect(archived.body.agent.status).toBe('archived');
    const repeated = await api().post(`${base}/archive`).set(auth(ownerA, storeA)).send({});
    expect(repeated.body.agent.updatedAt).toBe(archived.body.agent.updatedAt);
    expect((await auditEvents(agent.id)).filter((e) => e.action === 'agent.archived')).toHaveLength(1);
  });
});

describe('F-5 Fase 3 — isolamento cross-store, pai errado e prefixo desconhecido', () => {
  it('owner de outra loja recebe 404; papel insuficiente recebe 403 antes da existência', async () => {
    const project = await createProject(ownerA);
    const agent = await createAgent(project.id, {}, ownerA);
    const otherProject = await createProject(ownerA);
    const base = `/api/research/projects/${project.id}/agents/${agent.id}`;

    const attempts = [
      api().get(`/api/research/projects/${project.id}/agents`).set(auth(ownerB, storeB)),
      api().post(`/api/research/projects/${project.id}/agents`).set(auth(ownerB, storeB)).send({ objective: 'Invadido' }),
      api().get(base).set(auth(ownerB, storeB)),
      api().patch(base).set(auth(ownerB, storeB)).send({ objective: 'Invadido' }),
      api().post(`${base}/pause`).set(auth(ownerB, storeB)).send({}),
      api().post(`${base}/resume`).set(auth(ownerB, storeB)).send({}),
      api().post(`${base}/archive`).set(auth(ownerB, storeB)).send({}),
      api().get(`/api/research/projects/${otherProject.id}/agents/${agent.id}`).set(auth(ownerA, storeA)),
      api().patch(`/api/research/projects/${otherProject.id}/agents/${agent.id}`).set(auth(ownerA, storeA)).send({ objective: 'Pai errado' }),
      api().post(`/api/research/projects/${otherProject.id}/agents/${agent.id}/archive`).set(auth(ownerA, storeA)).send({}),
      api().get('/api/research/projects/nao-e-uuid/agents').set(auth(ownerA, storeA)),
      api().get(`/api/research/projects/${project.id}/agents/nao-e-uuid`).set(auth(ownerA, storeA)),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }

    expect((await api().post(`${base}/archive`).set(auth(sellerA, storeA)).send({})).status).toBe(403);
    expect((await api().post(`${base}/archive`).set(auth(managerA, storeA)).send({})).status).toBe(403);
    expect((await api().post(`${base}/pause`).set(auth(sellerA, storeA)).send({})).status).toBe(403);

    const intact = await api().get(base).set(auth(ownerA, storeA));
    expect(intact.body.agent).toMatchObject({ objective: agent.objective, status: 'draft' });
  });

  it('rota B1 ainda inexistente é 404 atrás das guardas, sem parser global', async () => {
    const project = await createProject(ownerA);
    const agent = await createAgent(project.id, {}, ownerA);
    const future = `/api/research/projects/${project.id}/agents/${agent.id}/execute`;

    expect((await api().post(future).set('Content-Type', 'application/json').send('{')).status).toBe(401);
    expect((await api().post(future).set(auth(sellerA)).set('Content-Type', 'application/json').send('{')).status).toBe(403);
    const res = await api()
      .post(future)
      .set(auth(ownerA, storeA))
      .set('Content-Type', 'application/json')
      .send('{');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });
});

describe('F-5 Fase 3 — corpo 64 KiB e atomicidade da auditoria', () => {
  it('corpo acima de 64 KiB é 413 depois de 401/403', async () => {
    const project = await createProject();
    const body = JSON.stringify({ objective: 'x'.repeat(70_000) });
    const url = `/api/research/projects/${project.id}/agents`;
    expect((await api().post(url).set('Content-Type', 'application/json').send(body)).status).toBe(401);
    expect((await api().post(url).set(auth(sellerA, storeA)).set('Content-Type', 'application/json').send(body)).status).toBe(403);
    const res = await api()
      .post(url)
      .set(auth(managerA, storeA))
      .set('Content-Type', 'application/json')
      .send(body);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('payload_too_large');
  });

  it('falha ao gravar auditoria desfaz a criação do agente', async () => {
    const project = await createProject();
    const objective = `Rollback agente ${uniq('r')}`;
    await pool.query('REVOKE INSERT ON audit_events FROM trf_app');
    try {
      const res = await api()
        .post(`/api/research/projects/${project.id}/agents`)
        .set(auth(managerA, storeA))
        .send({ objective });
      expect(res.status).toBe(503); // Fase 5: grant de auditoria revogado (42501) é indisponibilidade B1, não 500
    } finally {
      await pool.query('GRANT INSERT ON audit_events TO trf_app');
    }
    const { rows } = await pool.query(
      'SELECT id FROM project_agents WHERE store_id = $1 AND objective = $2',
      [storeA, objective],
    );
    expect(rows).toHaveLength(0);
  });
});
