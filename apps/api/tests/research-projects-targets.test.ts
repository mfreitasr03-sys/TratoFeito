/**
 * F-5 Fase 2 — projetos e alvos B1 via HTTP real.
 *
 * A suíte principal configura DATABASE_URL_APP para o papel trf_app do banco
 * descartável (vitest.config.ts + global-setup), portanto estas rotas exercitam
 * withTenant/RLS de verdade, não o pool legado.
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
  ownerA = await register('Dono A');
  managerA = await register('Gerente A');
  sellerA = await register('Vendedor A');
  ownerB = await register('Dono B');
  storeA = await makeStore(ownerA);
  storeB = await makeStore(ownerB);
  await addMember(storeA, managerA.id, 'manager');
  await addMember(storeA, sellerA.id, 'seller');
}, 60_000);

async function createProject(session: Session = managerA, storeId: string = storeA, body: Record<string, unknown> = {}) {
  const res = await api()
    .post('/api/research/projects')
    .set(auth(session, storeId))
    .send({ name: `Projeto ${uniq('p')}`, ...body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.project;
}

function targetBody(over: Record<string, unknown> = {}) {
  return {
    name: `Alvo ${uniq('t')}`,
    category: 'car',
    brandKey: `brand-${uniq('b')}`,
    modelKey: `model-${uniq('m')}`,
    ...over,
  };
}

async function createTarget(projectId: string, over: Record<string, unknown> = {}, session: Session = managerA) {
  const res = await api()
    .post(`/api/research/projects/${projectId}/targets`)
    .set(auth(session, storeA))
    .send(targetBody(over));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.target;
}

async function auditEvents(entityId: string) {
  const { rows } = await pool.query(
    `SELECT action, actor_id, store_id, entity_type, entity_id, data
       FROM audit_events WHERE entity_id = $1 ORDER BY created_at, ctid`,
    [entityId],
  );
  return rows;
}

describe('F-5 Fase 2 — projetos: papéis, ordem de erro e ciclo de vida', () => {
  it('401 -> 403 -> validação; seller lê, manager cria, corpo fechado rejeita atribuição', async () => {
    expect((await api().get('/api/research/projects')).status).toBe(401);
    expect((await api().get('/api/research/projects').set(auth(sellerA))).status).toBe(403);
    expect((await api().post('/api/research/projects').set(auth(sellerA, storeA)).send({ name: 'X' })).status).toBe(403);

    const forged = await api()
      .post('/api/research/projects')
      .set(auth(managerA, storeA))
      .send({ name: 'Forjado', storeId: storeB, createdBy: ownerB.id, status: 'active' });
    expect(forged.status).toBe(400);
    expect(forged.body.error.code).toBe('validation_error');

    const project = await createProject(managerA, storeA, { name: '  SUVs seminovos  ', description: '  regional  ' });
    expect(project).toMatchObject({
      storeId: storeA,
      name: 'SUVs seminovos',
      description: 'regional',
      status: 'draft',
      createdBy: managerA.id,
    });

    const read = await api().get(`/api/research/projects/${project.id}`).set(auth(sellerA, storeA));
    expect(read.status).toBe(200);
    expect(read.body.project.id).toBe(project.id);

    const list = await api()
      .get('/api/research/projects?status=draft&page=1&pageSize=1')
      .set(auth(sellerA, storeA));
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ page: 1, pageSize: 1 });
    expect(list.body.items).toHaveLength(1);
    expect((await api().get('/api/research/projects?status=nope').set(auth(sellerA, storeA))).status).toBe(400);
    expect((await api().get('/api/research/projects?unknown=1').set(auth(sellerA, storeA))).status).toBe(400);

    const events = await auditEvents(project.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'project.created',
      actor_id: managerA.id,
      store_id: storeA,
      entity_type: 'project',
      data: { status: 'draft' },
    });
  });

  it('transições do contrato, PATCH sem mudança sem evento e arquivamento terminal/idempotente', async () => {
    const project = await createProject();

    expect((await api().patch(`/api/research/projects/${project.id}`).set(auth(managerA, storeA)).send({ status: 'paused' })).status).toBe(409);
    expect((await api().patch(`/api/research/projects/${project.id}`).set(auth(managerA, storeA)).send({})).status).toBe(400);
    expect((await api().patch(`/api/research/projects/${project.id}`).set(auth(managerA, storeA)).send({ status: 'archived' })).status).toBe(400);

    const noop = await api()
      .patch(`/api/research/projects/${project.id}`)
      .set(auth(managerA, storeA))
      .send({ name: ` ${project.name} `, status: 'draft' });
    expect(noop.status).toBe(200);
    expect(noop.body.project.updatedAt).toBe(project.updatedAt);
    expect(await auditEvents(project.id)).toHaveLength(1);

    for (const status of ['active', 'paused', 'active', 'draft', 'active']) {
      const res = await api()
        .patch(`/api/research/projects/${project.id}`)
        .set(auth(managerA, storeA))
        .send({ status });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.project.status).toBe(status);
    }

    expect((await api().post(`/api/research/projects/${project.id}/archive`).set(auth(managerA, storeA)).send({})).status).toBe(403);
    const archived = await api()
      .post(`/api/research/projects/${project.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    expect(archived.status).toBe(200);
    expect(archived.body.project.status).toBe('archived');

    const repeated = await api()
      .post(`/api/research/projects/${project.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    expect(repeated.status).toBe(200);
    expect(repeated.body.project.updatedAt).toBe(archived.body.project.updatedAt);

    expect((await api().patch(`/api/research/projects/${project.id}`).set(auth(managerA, storeA)).send({ name: 'Novo' })).status).toBe(409);
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody())).status).toBe(409);

    const actions = (await auditEvents(project.id)).map((e) => e.action);
    expect(actions.filter((a) => a === 'project.archived')).toHaveLength(1);
    expect(actions.filter((a) => a === 'project.updated')).toHaveLength(5);
  });

  it('arquivar retira pedidos abertos seedados, preserva fechados e audita antes do projeto', async () => {
    const project = await createProject(ownerA);
    const agent = await pool.query(
      `INSERT INTO project_agents (store_id, project_id, objective, tools, limits, created_by)
       VALUES ($1, $2, 'objetivo de teste', '[]'::jsonb, '{}'::jsonb, $3) RETURNING id`,
      [storeA, project.id, ownerA.id],
    );
    const agentId = agent.rows[0].id as string;
    const requestIds: Record<string, string> = {};
    for (const status of ['requested', 'recorded', 'withdrawn', 'rejected']) {
      const inserted = await pool.query(
        `INSERT INTO agent_requests (
           store_id, project_id, agent_id, status, trigger, plan, target_snapshot,
           idempotency_key, requested_by
         ) VALUES ($1, $2, $3, $4, 'manual', $5::jsonb, '[]'::jsonb, $6, $7)
         RETURNING id`,
        [
          storeA,
          project.id,
          agentId,
          status,
          JSON.stringify([{ seq: 1, tool: 'radar.indicator', input_ref: `project:${project.id}` }]),
          `archive-${status}-${crypto.randomUUID()}`,
          ownerA.id,
        ],
      );
      requestIds[status] = inserted.rows[0].id;
    }

    const archived = await api()
      .post(`/api/research/projects/${project.id}/archive`)
      .set(auth(ownerA, storeA))
      .send({});
    expect(archived.status).toBe(200);

    const { rows } = await pool.query(
      'SELECT id, status FROM agent_requests WHERE project_id = $1',
      [project.id],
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
        data: {
          projectId: project.id,
          agentId,
          fromStatus: status,
          toStatus: 'withdrawn',
          reasonCode: 'project_archived',
        },
      });
    }
    const projectEvents = await auditEvents(project.id);
    expect(projectEvents.at(-1)).toMatchObject({
      action: 'project.archived',
      data: { fromStatus: 'draft', withdrawnRequestCount: 2 },
    });

    // Com agente dependente, nem arquivado pode ser excluído.
    expect((await api().delete(`/api/research/projects/${project.id}`).set(auth(ownerA, storeA))).status).toBe(409);
  });

  it('exclusão só de projeto vazio; arquivado vazio pode excluir; dependente bloqueia', async () => {
    const withTarget = await createProject(ownerA);
    await createTarget(withTarget.id, {}, ownerA);
    expect((await api().delete(`/api/research/projects/${withTarget.id}`).set(auth(managerA, storeA))).status).toBe(403);
    expect((await api().delete(`/api/research/projects/${withTarget.id}`).set(auth(ownerA, storeA))).status).toBe(409);

    const empty = await createProject(ownerA);
    await api().post(`/api/research/projects/${empty.id}/archive`).set(auth(ownerA, storeA)).send({});
    expect((await api().delete(`/api/research/projects/${empty.id}`).set(auth(ownerA, storeA))).status).toBe(204);
    expect((await api().get(`/api/research/projects/${empty.id}`).set(auth(ownerA, storeA))).status).toBe(404);
    expect((await auditEvents(empty.id)).at(-1)).toMatchObject({
      action: 'project.deleted',
      data: { fromStatus: 'archived' },
    });
  });
});

describe('F-5 Fase 2 — isolamento cross-store e pai errado', () => {
  it('owner de outra loja recebe 404 em leitura/escrita; papel insuficiente recebe 403 antes', async () => {
    const project = await createProject(ownerA);
    const target = await createTarget(project.id, {}, ownerA);
    const otherProject = await createProject(ownerA);

    const attempts = [
      api().get(`/api/research/projects/${project.id}`).set(auth(ownerB, storeB)),
      api().patch(`/api/research/projects/${project.id}`).set(auth(ownerB, storeB)).send({ name: 'Invadido' }),
      api().post(`/api/research/projects/${project.id}/archive`).set(auth(ownerB, storeB)).send({}),
      api().delete(`/api/research/projects/${project.id}`).set(auth(ownerB, storeB)),
      api().get(`/api/research/projects/${project.id}/targets`).set(auth(ownerB, storeB)),
      api().post(`/api/research/projects/${project.id}/targets`).set(auth(ownerB, storeB)).send(targetBody()),
      api().get(`/api/research/projects/${project.id}/targets/${target.id}`).set(auth(ownerB, storeB)),
      api().patch(`/api/research/projects/${project.id}/targets/${target.id}`).set(auth(ownerB, storeB)).send({ name: 'Invadido' }),
      api().delete(`/api/research/projects/${project.id}/targets/${target.id}`).set(auth(ownerB, storeB)),
      // Filho existente sob outro pai da mesma loja.
      api().get(`/api/research/projects/${otherProject.id}/targets/${target.id}`).set(auth(ownerA, storeA)),
      api().patch(`/api/research/projects/${otherProject.id}/targets/${target.id}`).set(auth(ownerA, storeA)).send({ name: 'Pai errado' }),
      // ID malformado é 404, não 400.
      api().get('/api/research/projects/nao-e-uuid').set(auth(ownerA, storeA)),
      api().get(`/api/research/projects/${project.id}/targets/nao-e-uuid`).set(auth(ownerA, storeA)),
    ];
    for (const attempt of attempts) {
      const res = await attempt;
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }

    // Papel é avaliado antes da existência: seller não aprende se o projeto existe.
    expect((await api().post(`/api/research/projects/${project.id}/archive`).set(auth(sellerA, storeA)).send({})).status).toBe(403);
    expect((await api().delete(`/api/research/projects/${project.id}/targets/${target.id}`).set(auth(managerA, storeA))).status).toBe(403);

    const intact = await api().get(`/api/research/projects/${project.id}`).set(auth(ownerA, storeA));
    expect(intact.body.project.name).toBe(project.name);
    expect(intact.body.project.status).toBe('draft');
  });
});

describe('F-5 Fase 2 — alvos: canonicalização, dedup, extra e limites', () => {
  it('canonicaliza fiel aos CHECKs, deriva brand/model e rejeita duplicado lógico', async () => {
    const project = await createProject();
    const brandKey = ` Toyota-${uniq('b')} `;
    const target = await createTarget(project.id, {
      brandKey,
      modelKey: ' Corolla Cross ',
      versionKey: ' XRX ',
      city: ' São Paulo ',
      state: 'SP',
      transmission: 'automated',
      sellerType: 'dealer',
      features: [' Teto-Solar ', 'ar-condicionado', 'teto-solar'],
      extra: { origem: { canal: 'manual' }, prioridade: 1 },
    });
    expect(target.brandKey).toBe(brandKey.trim().toLowerCase());
    expect(target.brand).toBe(target.brandKey);
    expect(target.modelKey).toBe('corolla cross');
    expect(target.model).toBe('corolla cross');
    expect(target.versionKey).toBe('xrx');
    expect(target.city).toBe('são paulo');
    expect(target.transmission).toBe('automated');
    expect(target.sellerType).toBe('dealer');
    expect(target.features).toEqual(['ar-condicionado', 'teto-solar']);
    expect(target).not.toHaveProperty('fingerprint');

    const duplicate = await api()
      .post(`/api/research/projects/${project.id}/targets`)
      .set(auth(managerA, storeA))
      .send(targetBody({
        name: 'Outro nome, mesma identidade',
        brandKey: target.brandKey.toUpperCase(),
        modelKey: 'COROLLA CROSS',
        versionKey: 'XRX',
        city: 'SÃO PAULO',
        state: 'SP',
        transmission: 'automated',
        sellerType: 'dealer',
        features: ['teto-solar', 'ar-condicionado'],
        enabled: false,
        extra: { diferente: true },
      }));
    expect(duplicate.status).toBe(409);

    // Acentos são preservados: sem acento é outra identidade.
    const unaccented = await createTarget(project.id, {
      brandKey: target.brandKey,
      modelKey: target.modelKey,
      versionKey: 'xrx',
      city: 'sao paulo',
      state: 'SP',
      transmission: 'automated',
      sellerType: 'dealer',
      features: ['ar-condicionado', 'teto-solar'],
    });
    expect(unaccented.city).toBe('sao paulo');

    // Vocabulário antigo/divergente não entra: sellerType=store e brand no corpo.
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody({ sellerType: 'store' }))).status).toBe(400);
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody({ brand: 'Toyota' }))).status).toBe(400);
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody({ state: 'XX' }))).status).toBe(400);
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody({ modelYearMin: 2024, modelYearMax: 2020 }))).status).toBe(400);

    const events = await auditEvents(target.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'project.target_created',
      actor_id: managerA.id,
      store_id: storeA,
      entity_type: 'project_target',
      data: { projectId: project.id, enabled: true },
    });
  });

  it('extra respeita 8 KiB, 64 chaves recursivas e profundidade 2', async () => {
    const project = await createProject();
    const tooDeep = await api()
      .post(`/api/research/projects/${project.id}/targets`)
      .set(auth(managerA, storeA))
      .send(targetBody({ extra: { a: { b: { c: 1 } } } }));
    expect(tooDeep.status).toBe(400);

    const manyKeys = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i]));
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody({ extra: manyKeys }))).status).toBe(400);
    expect((await api().post(`/api/research/projects/${project.id}/targets`).set(auth(managerA, storeA)).send(targetBody({ extra: { texto: 'x'.repeat(9000) } }))).status).toBe(400);

    const ok = await createTarget(project.id, { extra: { a: { b: 1 }, lista: [1, 2] } });
    expect(ok.extra).toEqual({ a: { b: 1 }, lista: [1, 2] });
  });

  it('PATCH mescla e valida faixa/duplicidade; sem mudança não audita; DELETE só owner', async () => {
    const project = await createProject();
    const first = await createTarget(project.id, { modelYearMin: 2020, modelYearMax: 2024 });
    const second = await createTarget(project.id);

    const noop = await api()
      .patch(`/api/research/projects/${project.id}/targets/${first.id}`)
      .set(auth(managerA, storeA))
      .send({ brandKey: first.brandKey.toUpperCase(), extra: {} });
    expect(noop.status).toBe(200);
    expect(noop.body.target.updatedAt).toBe(first.updatedAt);
    expect(await auditEvents(first.id)).toHaveLength(1);

    expect((await api().patch(`/api/research/projects/${project.id}/targets/${first.id}`).set(auth(managerA, storeA)).send({ modelYearMin: 2025 })).status).toBe(400);
    expect((await api().patch(`/api/research/projects/${project.id}/targets/${second.id}`).set(auth(managerA, storeA)).send({
      category: first.category,
      brandKey: first.brandKey,
      modelKey: first.modelKey,
      modelYearMin: 2020,
      modelYearMax: 2024,
    })).status).toBe(409);

    const updated = await api()
      .patch(`/api/research/projects/${project.id}/targets/${first.id}`)
      .set(auth(managerA, storeA))
      .send({ enabled: false, city: ' Campinas ' });
    expect(updated.status).toBe(200);
    expect(updated.body.target).toMatchObject({ enabled: false, city: 'campinas' });
    expect((await auditEvents(first.id)).at(-1)).toMatchObject({
      action: 'project.target_updated',
      data: { projectId: project.id, changedFields: ['city', 'enabled'] },
    });

    const enabledList = await api()
      .get(`/api/research/projects/${project.id}/targets?enabled=true`)
      .set(auth(sellerA, storeA));
    expect(enabledList.body.items.map((t: { id: string }) => t.id)).toEqual([second.id]);
    expect((await api().get(`/api/research/projects/${project.id}/targets?enabled=sim`).set(auth(sellerA, storeA))).status).toBe(400);

    expect((await api().delete(`/api/research/projects/${project.id}/targets/${first.id}`).set(auth(managerA, storeA))).status).toBe(403);
    expect((await api().delete(`/api/research/projects/${project.id}/targets/${first.id}`).set(auth(ownerA, storeA))).status).toBe(204);
    expect((await auditEvents(first.id)).at(-1)).toMatchObject({
      action: 'project.target_deleted',
      data: { projectId: project.id },
    });
  });

  it('projeto com 100 alvos recusa o 101º com 409', async () => {
    const project = await createProject(ownerA);
    await pool.query(
      `INSERT INTO project_targets (
         store_id, project_id, created_by, name, category, brand_key, model_key, brand, model, fingerprint
       )
       SELECT $1, $2, $3, 'alvo ' || g, 'car', 'brand-cap', 'model-' || g,
              'brand-cap', 'model-' || g, repeat('0', 64)
         FROM generate_series(1, 100) AS g`,
      [storeA, project.id, ownerA.id],
    );
    const res = await api()
      .post(`/api/research/projects/${project.id}/targets`)
      .set(auth(ownerA, storeA))
      .send(targetBody());
    expect(res.status).toBe(409);
  });
});

describe('F-5 Fase 2 — corpo 64 KiB e atomicidade da auditoria', () => {
  it('corpo acima de 64 KiB é 413 depois de 401/403', async () => {
    const body = JSON.stringify({ name: 'x'.repeat(70_000) });
    expect((await api().post('/api/research/projects').set('Content-Type', 'application/json').send(body)).status).toBe(401);
    expect((await api().post('/api/research/projects').set(auth(sellerA, storeA)).set('Content-Type', 'application/json').send(body)).status).toBe(403);
    const res = await api()
      .post('/api/research/projects')
      .set(auth(managerA, storeA))
      .set('Content-Type', 'application/json')
      .send(body);
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('payload_too_large');
  });

  it('falha ao gravar auditoria desfaz a criação inteira', async () => {
    const name = `Rollback ${uniq('r')}`;
    await pool.query('REVOKE INSERT ON audit_events FROM trf_app');
    try {
      const res = await api()
        .post('/api/research/projects')
        .set(auth(managerA, storeA))
        .send({ name });
      expect(res.status).toBe(503); // Fase 5: grant de auditoria revogado (42501) é indisponibilidade B1, não 500
    } finally {
      await pool.query('GRANT INSERT ON audit_events TO trf_app');
    }
    const { rows } = await pool.query('SELECT id FROM projects WHERE store_id = $1 AND name = $2', [storeA, name]);
    expect(rows).toHaveLength(0);
  });
});
