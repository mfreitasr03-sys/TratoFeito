/**
 * F-5 Fase 4 — pedidos manuais e anotações append-only via HTTP real.
 *
 * DATABASE_URL_APP aponta para trf_app no banco descartável: as rotas
 * exercitam withTenant/RLS de verdade. Pedido é intenção registrada, sem
 * execução, job, custo ou crédito.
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
  ownerA = await register('Dono A pedidos');
  managerA = await register('Gerente A pedidos');
  sellerA = await register('Vendedor A pedidos');
  ownerB = await register('Dono B pedidos');
  storeA = await makeStore(ownerA);
  storeB = await makeStore(ownerB);
  await addMember(storeA, managerA.id, 'manager');
  await addMember(storeA, sellerA.id, 'seller');
}, 60_000);

async function createProject(active = true) {
  const res = await api()
    .post('/api/research/projects')
    .set(auth(managerA, storeA))
    .send({ name: `Projeto pedidos ${uniq('p')}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const project = res.body.project;
  if (active) {
    const patched = await api()
      .patch(`/api/research/projects/${project.id}`)
      .set(auth(managerA, storeA))
      .send({ status: 'active' });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    return patched.body.project;
  }
  return project;
}

async function createTarget(projectId: string, over: Record<string, unknown> = {}) {
  const res = await api()
    .post(`/api/research/projects/${projectId}/targets`)
    .set(auth(managerA, storeA))
    .send({
      name: `Alvo ${uniq('t')}`,
      category: 'car',
      brandKey: 'Toyota',
      modelKey: `Corolla-${uniq('m')}`,
      city: 'São Paulo',
      ...over,
    });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.target;
}

async function createAgent(
  projectId: string,
  tools: string[] = ['radar.indicator'],
  active = true,
) {
  const res = await api()
    .post(`/api/research/projects/${projectId}/agents`)
    .set(auth(managerA, storeA))
    .send({ objective: `Objetivo ${uniq('a')}`, tools });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const agent = res.body.agent;
  if (active) {
    const resumed = await api()
      .post(`/api/research/projects/${projectId}/agents/${agent.id}/resume`)
      .set(auth(managerA, storeA))
      .send({});
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    return resumed.body.agent;
  }
  return agent;
}

const requestsPath = (projectId: string, agentId: string) =>
  `/api/research/projects/${projectId}/agents/${agentId}/requests`;

function planFor(projectId: string, tool = 'radar.indicator') {
  return [{ seq: 1, tool, inputRef: `project:${projectId}` }];
}

async function createRequest(
  projectId: string,
  agentId: string,
  body: Record<string, unknown> = {},
  session: Session = managerA,
  storeId: string = storeA,
) {
  return api()
    .post(requestsPath(projectId, agentId))
    .set(auth(session, storeId))
    .send({
      idempotencyKey: `pedido-${crypto.randomUUID()}`,
      plan: planFor(projectId),
      ...body,
    });
}

async function auditEvents(entityId: string) {
  const { rows } = await pool.query(
    `SELECT action, actor_id, store_id, entity_type, entity_id, data
       FROM audit_events WHERE entity_id = $1 ORDER BY created_at, ctid`,
    [entityId],
  );
  return rows;
}

describe('F-5 Fase 4 — criação de pedido, snapshot e auditoria', () => {
  it('cria requested com snapshot de todos os alvos, papéis D2 e evento transacional', async () => {
    const project = await createProject();
    const enabled = await createTarget(project.id, { priceMinCents: 1500000, modelYearMin: 2020 });
    const disabled = await createTarget(project.id, { enabled: false });
    const agent = await createAgent(project.id, ['radar.indicator', 'credits.read']);
    const path = requestsPath(project.id, agent.id);

    expect((await api().post(path).send({})).status).toBe(401);
    expect((await createRequest(project.id, agent.id, {}, sellerA)).status).toBe(403);
    expect((await createRequest(project.id, agent.id, {}, ownerB, storeA)).status).toBe(403);

    const key = `pedido-${crypto.randomUUID()}`;
    const res = await createRequest(project.id, agent.id, {
      idempotencyKey: key,
      plan: [
        { seq: 1, tool: 'radar.indicator', inputRef: `target:${enabled.id}` },
        { seq: 2, tool: 'credits.read', inputRef: `project:${project.id}` },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const request = res.body.request;
    expect(request).toMatchObject({
      storeId: storeA,
      projectId: project.id,
      agentId: agent.id,
      status: 'requested',
      trigger: 'manual',
      idempotencyKey: key,
      requestedBy: managerA.id,
      plan: [
        { seq: 1, tool: 'radar.indicator', inputRef: `target:${enabled.id}` },
        { seq: 2, tool: 'credits.read', inputRef: `project:${project.id}` },
      ],
    });
    expect(request.targetSnapshot).toHaveLength(2);
    expect(request.targetSnapshot).toEqual(expect.arrayContaining([
      expect.objectContaining({
        targetId: enabled.id, enabled: true, brandKey: 'toyota', city: 'são paulo',
        priceMinCents: 1500000, modelYearMin: 2020,
      }),
      expect.objectContaining({ targetId: disabled.id, enabled: false }),
    ]));

    // Editar o alvo depois não altera o snapshot imutável.
    const patched = await api()
      .patch(`/api/research/projects/${project.id}/targets/${enabled.id}`)
      .set(auth(managerA, storeA))
      .send({ city: 'Campinas' });
    expect(patched.status).toBe(200);
    const read = await api().get(`${path}/${request.id}`).set(auth(sellerA, storeA));
    expect(read.status).toBe(200);
    expect(read.body.request.targetSnapshot.find(
      (t: { targetId: string }) => t.targetId === enabled.id,
    ).city).toBe('são paulo');

    const list = await api().get(`${path}?status=requested`).set(auth(sellerA, storeA));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ total: 1, page: 1 });
    expect((await api().get(`${path}?status=nope`).set(auth(sellerA, storeA))).status).toBe(400);

    const events = await auditEvents(request.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'agent.request_created',
      actor_id: managerA.id,
      store_id: storeA,
      entity_type: 'agent_request',
      data: {
        projectId: project.id,
        agentId: agent.id,
        stepCount: 2,
        tools: ['radar.indicator', 'credits.read'],
        targetCount: 2,
      },
    });
  });

  it('formato inválido é 400 sem criar pedido: plano, seq, catálogo, inputRef, corpo fechado', async () => {
    const project = await createProject();
    const agent = await createAgent(project.id);
    const invalid: Record<string, unknown>[] = [
      { plan: [] },
      { plan: [{ seq: 2, tool: 'radar.indicator', inputRef: `project:${project.id}` }] },
      {
        plan: [
          { seq: 1, tool: 'radar.indicator', inputRef: `project:${project.id}` },
          { seq: 1, tool: 'radar.indicator', inputRef: `project:${project.id}` },
        ],
      },
      { plan: [{ seq: 1, tool: 'fora.do.catalogo', inputRef: `project:${project.id}` }] },
      { plan: [{ seq: 1, tool: 'radar.indicator', inputRef: 'target:nao-uuid' }] },
      { plan: [{ seq: 1, tool: 'radar.indicator', inputRef: `lead:${crypto.randomUUID()}` }] },
      {
        plan: [{
          seq: 1, tool: 'radar.indicator', inputRef: `project:${project.id}`, payload: { x: 1 },
        }],
      },
      { idempotencyKey: 'curta' },
      { idempotencyKey: 'com espaço no meio' },
      { trigger: 'scheduled' },
      { status: 'recorded' },
      { storeId: storeA },
      { requestedBy: managerA.id },
    ];
    for (const body of invalid) {
      const res = await createRequest(project.id, agent.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    const { rows } = await pool.query(
      'SELECT id FROM agent_requests WHERE agent_id = $1',
      [agent.id],
    );
    expect(rows).toHaveLength(0);
  });
});

describe('F-5 Fase 4 — rejeição de negócio persistida (D4)', () => {
  it('motivos fechados persistem rejected 422 com ator sistema; GET não promete reasonCode', async () => {
    // Projeto draft.
    const draftProject = await createProject(false);
    const draftAgent = await createAgent(draftProject.id);
    let res = await createRequest(draftProject.id, draftAgent.id);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.error).toMatchObject({
      code: 'request_rejected',
      details: { reasonCode: 'project_not_active' },
    });
    expect(res.body.request.status).toBe('rejected');
    const rejectedId = res.body.request.id;
    const read = await api()
      .get(`${requestsPath(draftProject.id, draftAgent.id)}/${rejectedId}`)
      .set(auth(sellerA, storeA));
    expect(read.status).toBe(200);
    expect(read.body.request.status).toBe('rejected');
    expect(read.body.request).not.toHaveProperty('reasonCode');
    const events = await auditEvents(rejectedId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'agent.request_rejected',
      actor_id: null,
      data: expect.objectContaining({
        requestedBy: managerA.id,
        reasonCode: 'project_not_active',
      }),
    });

    // Agente draft sob projeto ativo.
    const project = await createProject();
    const agentDraft = await createAgent(project.id, ['radar.indicator'], false);
    res = await createRequest(project.id, agentDraft.id);
    expect(res.status).toBe(422);
    expect(res.body.error.details.reasonCode).toBe('agent_not_active');

    // Ferramenta do catálogo fora das tools do agente.
    const agent = await createAgent(project.id, ['radar.indicator']);
    res = await createRequest(project.id, agent.id, {
      plan: planFor(project.id, 'credits.read'),
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details.reasonCode).toBe('tool_not_enabled');

    // Referência bem formada fora da cadeia (outro projeto e alvo inexistente).
    const other = await createProject();
    res = await createRequest(project.id, agent.id, {
      plan: [{ seq: 1, tool: 'radar.indicator', inputRef: `project:${other.id}` }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details.reasonCode).toBe('reference_not_available');
    res = await createRequest(project.id, agent.id, {
      plan: [{ seq: 1, tool: 'radar.indicator', inputRef: `target:${crypto.randomUUID()}` }],
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details.reasonCode).toBe('reference_not_available');

    // Agente arquivado e projeto arquivado.
    const archivedAgent = await createAgent(project.id);
    await api()
      .post(`/api/research/projects/${project.id}/agents/${archivedAgent.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    res = await createRequest(project.id, archivedAgent.id);
    expect(res.status).toBe(422);
    expect(res.body.error.details.reasonCode).toBe('agent_archived');

    await api()
      .post(`/api/research/projects/${project.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    res = await createRequest(project.id, agent.id);
    expect(res.status).toBe(422);
    expect(res.body.error.details.reasonCode).toBe('project_archived');
  });
});

describe('F-5 Fase 4 — idempotência e replay', () => {
  it('mesma chave+conteúdo é 200 sem novo evento; conteúdo diferente é 409', async () => {
    const project = await createProject();
    const agent = await createAgent(project.id);
    const key = `pedido-${crypto.randomUUID()}`;
    const first = await createRequest(project.id, agent.id, { idempotencyKey: key });
    expect(first.status).toBe(201);

    const replay = await createRequest(project.id, agent.id, { idempotencyKey: key });
    expect(replay.status).toBe(200);
    expect(replay.body.request.id).toBe(first.body.request.id);
    expect(await auditEvents(first.body.request.id)).toHaveLength(1);

    const conflictRes = await createRequest(project.id, agent.id, {
      idempotencyKey: key,
      plan: [
        { seq: 1, tool: 'radar.indicator', inputRef: `project:${project.id}` },
        { seq: 2, tool: 'radar.indicator', inputRef: `project:${project.id}` },
      ],
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe('idempotency_conflict');

    // Mesma chave sob outro agente da mesma loja também conflita.
    const otherAgent = await createAgent(project.id);
    const crossAgent = await createRequest(project.id, otherAgent.id, { idempotencyKey: key });
    expect(crossAgent.status).toBe(409);
    expect(crossAgent.body.error.code).toBe('idempotency_conflict');

    // Replay de rejeitado retorna o mesmo rejected, sem novo evento.
    const draftProject = await createProject(false);
    const draftAgent = await createAgent(draftProject.id);
    const rejectedKey = `pedido-${crypto.randomUUID()}`;
    const rejected = await createRequest(
      draftProject.id, draftAgent.id, { idempotencyKey: rejectedKey },
    );
    expect(rejected.status).toBe(422);
    const rejectedReplay = await createRequest(
      draftProject.id, draftAgent.id, { idempotencyKey: rejectedKey },
    );
    expect(rejectedReplay.status).toBe(200);
    expect(rejectedReplay.body.request.id).toBe(rejected.body.request.id);
    expect(rejectedReplay.body.request.status).toBe('rejected');
    expect(await auditEvents(rejected.body.request.id)).toHaveLength(1);

    // Concorrência com a mesma chave: um cria, o outro faz replay.
    const raceKey = `pedido-${crypto.randomUUID()}`;
    const [a, b] = await Promise.all([
      createRequest(project.id, agent.id, { idempotencyKey: raceKey }),
      createRequest(project.id, agent.id, { idempotencyKey: raceKey }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.request.id).toBe(b.body.request.id);

    // Corrida da mesma chave entre projetos distintos: um cria, o outro conflita.
    const otherProject = await createProject();
    const otherAgent2 = await createAgent(otherProject.id);
    const crossKey = `pedido-${crypto.randomUUID()}`;
    const [c, d] = await Promise.all([
      createRequest(project.id, agent.id, { idempotencyKey: crossKey }),
      createRequest(otherProject.id, otherAgent2.id, { idempotencyKey: crossKey }),
    ]);
    expect([c.status, d.status].sort()).toEqual([201, 409]);
  });
});

describe('F-5 Fase 4 — transições record/withdraw', () => {
  it('requested -> recorded -> withdrawn, repetições sem evento, incompatíveis 409', async () => {
    const project = await createProject();
    const agent = await createAgent(project.id);
    const created = await createRequest(project.id, agent.id);
    const path = `${requestsPath(project.id, agent.id)}/${created.body.request.id}`;

    expect((await api().post(`${path}/record`).set(auth(sellerA, storeA)).send({})).status)
      .toBe(403);
    const recorded = await api().post(`${path}/record`).set(auth(managerA, storeA)).send({});
    expect(recorded.status).toBe(200);
    expect(recorded.body.request.status).toBe('recorded');
    const recordedAgain = await api().post(`${path}/record`).set(auth(managerA, storeA)).send({});
    expect(recordedAgain.status).toBe(200);
    expect(recordedAgain.body.request.updatedAt).toBe(recorded.body.request.updatedAt);

    const withdrawn = await api().post(`${path}/withdraw`).set(auth(managerA, storeA)).send({});
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.request.status).toBe('withdrawn');
    expect((await api().post(`${path}/withdraw`).set(auth(managerA, storeA)).send({})).status)
      .toBe(200);
    expect((await api().post(`${path}/record`).set(auth(managerA, storeA)).send({})).status)
      .toBe(409);

    const events = await auditEvents(created.body.request.id);
    expect(events.map((e: { action: string }) => e.action)).toEqual([
      'agent.request_created',
      'agent.request_recorded',
      'agent.request_withdrawn',
    ]);
    expect(events[2].data).toMatchObject({
      fromStatus: 'recorded', toStatus: 'withdrawn', reasonCode: 'manual',
    });

    // Rejected não registra nem retira.
    const draftProject = await createProject(false);
    const draftAgent = await createAgent(draftProject.id);
    const rejected = await createRequest(draftProject.id, draftAgent.id);
    const rejectedPath = `${requestsPath(draftProject.id, draftAgent.id)}/${rejected.body.request.id}`;
    expect((await api().post(`${rejectedPath}/record`).set(auth(managerA, storeA)).send({})).status)
      .toBe(409);
    expect((await api().post(`${rejectedPath}/withdraw`).set(auth(managerA, storeA)).send({})).status)
      .toBe(409);
  });
});

describe('F-5 Fase 4 — anotações append-only (D7)', () => {
  async function setup() {
    const project = await createProject();
    const target = await createTarget(project.id);
    const agent = await createAgent(project.id);
    const created = await createRequest(project.id, agent.id);
    expect(created.status).toBe(201);
    return { project, target, agent, request: created.body.request };
  }

  it('note e reference na cadeia, lista/detalhe, papéis e auditoria sem texto', async () => {
    const { project, target, agent, request } = await setup();
    const path = `${requestsPath(project.id, agent.id)}/${request.id}/annotations`;

    expect((await api().post(path).set(auth(sellerA, storeA))
      .send({ kind: 'note', text: 'Seller não anota' })).status).toBe(403);

    const note = await api().post(path).set(auth(managerA, storeA))
      .send({ kind: 'note', text: '  Contexto para revisão manual.  ' });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    expect(note.body.annotation).toMatchObject({
      storeId: storeA,
      projectId: project.id,
      agentId: agent.id,
      requestId: request.id,
      kind: 'note',
      source: 'manual',
      payload: { text: 'Contexto para revisão manual.' },
      createdBy: managerA.id,
    });

    const reference = await api().post(path).set(auth(managerA, storeA))
      .send({
        kind: 'reference',
        referenceType: 'target',
        referenceId: target.id,
        label: 'Alvo principal',
      });
    expect(reference.status, JSON.stringify(reference.body)).toBe(201);
    expect(reference.body.annotation.payload).toEqual({
      referenceType: 'target',
      referenceId: target.id,
      label: 'Alvo principal',
    });

    for (const [referenceType, referenceId] of [
      ['project', project.id],
      ['agent', agent.id],
      ['request', request.id],
    ] as const) {
      const res = await api().post(path).set(auth(managerA, storeA))
        .send({ kind: 'reference', referenceType, referenceId });
      expect(res.status, referenceType).toBe(201);
      expect(res.body.annotation.payload).toEqual({ referenceType, referenceId });
    }

    const list = await api().get(`${path}?kind=note`).set(auth(sellerA, storeA));
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(1);
    const detail = await api()
      .get(`${path}/${note.body.annotation.id}`)
      .set(auth(sellerA, storeA));
    expect(detail.status).toBe(200);
    expect(detail.body.annotation.id).toBe(note.body.annotation.id);

    const events = await auditEvents(note.body.annotation.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'agent.annotation_recorded',
      actor_id: managerA.id,
      entity_type: 'agent_annotation',
      data: {
        projectId: project.id, agentId: agent.id, requestId: request.id, kind: 'note',
      },
    });
    expect(JSON.stringify(events[0].data)).not.toContain('Contexto');
  });

  it('referência fora da cadeia é 404; PII e payload fora do schema são 400', async () => {
    const { project, agent, request } = await setup();
    const other = await setup();
    const path = `${requestsPath(project.id, agent.id)}/${request.id}/annotations`;

    for (const body of [
      { kind: 'reference', referenceType: 'project', referenceId: other.project.id },
      { kind: 'reference', referenceType: 'target', referenceId: other.target.id },
      { kind: 'reference', referenceType: 'agent', referenceId: other.agent.id },
      { kind: 'reference', referenceType: 'request', referenceId: other.request.id },
      { kind: 'reference', referenceType: 'target', referenceId: crypto.randomUUID() },
    ]) {
      const res = await api().post(path).set(auth(managerA, storeA)).send(body);
      expect(res.status, JSON.stringify(body)).toBe(404);
    }

    for (const body of [
      { kind: 'note', text: 'falar com maria@exemplo.com' },
      { kind: 'note', text: 'CPF 123.456.789-09 do cliente' },
      { kind: 'note', text: 'ligar (11) 98765-4321 amanhã' },
      { kind: 'note', text: 'documento 12345678909' },
      { kind: 'note', text: 'x'.repeat(2001) },
      { kind: 'note', text: 'ok', source: 'agent' },
      { kind: 'note', text: 'ok', payload: { text: 'ok' } },
      { kind: 'reference', referenceType: 'lead', referenceId: crypto.randomUUID() },
      { kind: 'reference', referenceType: 'target', referenceId: 'nao-uuid' },
      { kind: 'outro', text: 'ok' },
      { kind: 'note', text: '€'.repeat(2000) },
    ]) {
      const res = await api().post(path).set(auth(managerA, storeA)).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }

    const { rows } = await pool.query(
      'SELECT id FROM agent_annotations WHERE request_id = $1',
      [request.id],
    );
    expect(rows).toHaveLength(0);
  });

  it('pedido encerrado e pais arquivados bloqueiam anotação com 409; sem PATCH/DELETE', async () => {
    const { project, agent, request } = await setup();
    const path = `${requestsPath(project.id, agent.id)}/${request.id}/annotations`;

    const note = await api().post(path).set(auth(managerA, storeA))
      .send({ kind: 'note', text: 'Antes de retirar.' });
    expect(note.status).toBe(201);
    expect((await api().patch(`${path}/${note.body.annotation.id}`)
      .set(auth(managerA, storeA)).send({ text: 'editar' })).status).toBe(404);
    expect((await api().delete(`${path}/${note.body.annotation.id}`)
      .set(auth(ownerA, storeA))).status).toBe(404);

    await api()
      .post(`${requestsPath(project.id, agent.id)}/${request.id}/withdraw`)
      .set(auth(managerA, storeA))
      .send({});
    expect((await api().post(path).set(auth(managerA, storeA))
      .send({ kind: 'note', text: 'Tarde demais.' })).status).toBe(409);
    // Histórico continua legível.
    expect((await api().get(path).set(auth(sellerA, storeA))).status).toBe(200);

    // Arquivar o agente retira o pedido aberto e bloqueia anotação.
    const second = await setup();
    await api()
      .post(`/api/research/projects/${second.project.id}/agents/${second.agent.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    const secondPath = `${requestsPath(second.project.id, second.agent.id)}/${second.request.id}/annotations`;
    expect((await api().post(secondPath).set(auth(managerA, storeA))
      .send({ kind: 'note', text: 'Agente arquivado.' })).status).toBe(409);
  });
});

describe('F-5 Fase 4 — isolamento cross-store e cadeia pai', () => {
  it('outra loja e pai errado respondem 404; ID malformado também', async () => {
    const project = await createProject();
    const agent = await createAgent(project.id);
    const created = await createRequest(project.id, agent.id);
    const request = created.body.request;
    const path = requestsPath(project.id, agent.id);

    const note = await api()
      .post(`${path}/${request.id}/annotations`)
      .set(auth(managerA, storeA))
      .send({ kind: 'note', text: 'Nota da loja A.' });
    expect(note.status).toBe(201);

    // Loja B com o próprio contexto não enxerga nada da loja A.
    for (const res of [
      await api().get(path).set(auth(ownerB, storeB)),
      await api().get(`${path}/${request.id}`).set(auth(ownerB, storeB)),
      await createRequest(project.id, agent.id, {}, ownerB, storeB),
      await api().post(`${path}/${request.id}/record`).set(auth(ownerB, storeB)).send({}),
      await api().get(`${path}/${request.id}/annotations`).set(auth(ownerB, storeB)),
      await api().get(`${path}/${request.id}/annotations/${note.body.annotation.id}`)
        .set(auth(ownerB, storeB)),
    ]) {
      expect(res.status).toBe(404);
    }

    // Pai errado na mesma loja.
    const otherProject = await createProject();
    const otherAgent = await createAgent(otherProject.id);
    expect((await api()
      .get(`${requestsPath(otherProject.id, agent.id)}/${request.id}`)
      .set(auth(sellerA, storeA))).status).toBe(404);
    expect((await api()
      .get(`${requestsPath(project.id, otherAgent.id)}/${request.id}`)
      .set(auth(sellerA, storeA))).status).toBe(404);
    expect((await api()
      .get(`${path}/nao-uuid`)
      .set(auth(sellerA, storeA))).status).toBe(404);
    expect((await api()
      .get(`${path}/${request.id}/annotations/nao-uuid`)
      .set(auth(sellerA, storeA))).status).toBe(404);
  });

  it('corpo acima de 64 KiB é 413 e falha de auditoria desfaz pedido e anotação', async () => {
    const project = await createProject();
    const agent = await createAgent(project.id);
    const path = requestsPath(project.id, agent.id);
    const big = JSON.stringify({
      idempotencyKey: `pedido-${crypto.randomUUID()}`,
      plan: planFor(project.id),
      padding: 'x'.repeat(70_000),
    });
    const tooLarge = await api().post(path).set(auth(managerA, storeA))
      .set('Content-Type', 'application/json').send(big);
    expect(tooLarge.status).toBe(413);

    const key = `pedido-${crypto.randomUUID()}`;
    await pool.query('REVOKE INSERT ON audit_events FROM trf_app');
    try {
      const res = await createRequest(project.id, agent.id, { idempotencyKey: key });
      expect(res.status).toBe(503); // Fase 5: grant de auditoria revogado (42501) é indisponibilidade B1, não 500
    } finally {
      await pool.query('GRANT INSERT ON audit_events TO trf_app');
    }
    const { rows } = await pool.query(
      'SELECT id FROM agent_requests WHERE store_id = $1 AND idempotency_key = $2',
      [storeA, key],
    );
    expect(rows).toHaveLength(0);

    const created = await createRequest(project.id, agent.id);
    expect(created.status).toBe(201);
    await pool.query('REVOKE INSERT ON audit_events FROM trf_app');
    try {
      const res = await api()
        .post(`${path}/${created.body.request.id}/annotations`)
        .set(auth(managerA, storeA))
        .send({ kind: 'note', text: 'Sem auditoria, sem anotação.' });
      expect(res.status).toBe(503); // Fase 5: grant de auditoria revogado (42501) é indisponibilidade B1, não 500
    } finally {
      await pool.query('GRANT INSERT ON audit_events TO trf_app');
    }
    const annotations = await pool.query(
      'SELECT id FROM agent_annotations WHERE request_id = $1',
      [created.body.request.id],
    );
    expect(annotations.rows).toHaveLength(0);
  });
});
