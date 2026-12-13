/**
 * F-5 Fase 5 — prontidão G-C: tetos de criação configuráveis, ordem fina de
 * erros formalizada, mapeamento 503 e concorrência (arquivar × anotar,
 * snapshot × escrita de alvo). HTTP real com trf_app/RLS no banco descartável.
 *
 * Os valores de teto usados aqui são só de teste (variáveis de ambiente): os
 * números decididos (P2) entram como configuração no runbook A-HOM/G-C. O
 * rate limit separado leitura/escrita é a decisão P1 (300/60 por 15 min).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { pool } from '../src/db/pool.js';
import { classifyTenantError } from '../src/modules/research/research.service.js';
import { storeUserRateLimit } from '../src/shared/rate-limit.js';
import { HttpError } from '../src/shared/errors.js';
import { addMember, api, auth, makeStore, register, uniq, type Session } from './helpers.js';

let owner: Session;
let manager: Session;
let seller: Session;
let ownerB: Session;
let storeId: string;
let storeB: string;

const CAP_VARS = [
  'RESEARCH_MAX_PROJECTS_PER_STORE',
  'RESEARCH_MAX_AGENTS_PER_PROJECT',
  'RESEARCH_MAX_REQUESTS_PER_AGENT',
  'RESEARCH_MAX_ANNOTATIONS_PER_REQUEST',
] as const;

beforeAll(async () => {
  await pool.query(`ALTER ROLE trf_app PASSWORD 'f5-test-app'`);
  owner = await register('Dono prontidão');
  manager = await register('Gerente prontidão');
  seller = await register('Vendedor prontidão');
  ownerB = await register('Dono B prontidão');
  storeId = await makeStore(owner);
  storeB = await makeStore(ownerB);
  await addMember(storeId, manager.id, 'manager');
  await addMember(storeId, seller.id, 'seller');
}, 60_000);

afterAll(() => {
  for (const name of CAP_VARS) delete process.env[name];
});

async function freshStore() {
  const o = await register('Dono teto');
  const m = await register('Gerente teto');
  const s = await makeStore(o);
  await addMember(s, m.id, 'manager');
  return { owner: o, manager: m, storeId: s };
}

async function createProject(m: Session, s: string, active = true) {
  const res = await api().post('/api/research/projects').set(auth(m, s))
    .send({ name: `Projeto ${uniq('p')}` });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  if (!active) return res.body.project;
  const patched = await api().patch(`/api/research/projects/${res.body.project.id}`)
    .set(auth(m, s)).send({ status: 'active' });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return patched.body.project;
}

async function createAgent(m: Session, s: string, projectId: string) {
  const res = await api().post(`/api/research/projects/${projectId}/agents`)
    .set(auth(m, s)).send({ objective: 'Acompanhar segmento', tools: ['radar.indicator'] });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const resumed = await api()
    .post(`/api/research/projects/${projectId}/agents/${res.body.agent.id}/resume`)
    .set(auth(m, s)).send({});
  expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
  return resumed.body.agent;
}

function requestBody(projectId: string, key = uniq('req-')) {
  return {
    idempotencyKey: key,
    plan: [{ seq: 1, tool: 'radar.indicator', inputRef: `project:${projectId}` }],
  };
}

describe('tetos de criação configuráveis (409 limit_exceeded)', () => {
  it('projetos por loja: fronteira e concorrência não ultrapassam o teto', async () => {
    const f = await freshStore();
    process.env.RESEARCH_MAX_PROJECTS_PER_STORE = '3';
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => api().post('/api/research/projects')
          .set(auth(f.manager, f.storeId)).send({ name: `Concorrente ${uniq('c')}` })),
      );
      const created = results.filter((r) => r.status === 201);
      const limited = results.filter((r) => r.status === 409);
      expect(created).toHaveLength(3);
      expect(limited).toHaveLength(3);
      for (const r of limited) {
        expect(r.body.error.code).toBe('limit_exceeded');
        expect(r.body.error.details).toMatchObject({ limit: 3 });
      }
      const list = await api().get('/api/research/projects?pageSize=100')
        .set(auth(f.manager, f.storeId));
      expect(list.body.total).toBe(3);
    } finally {
      delete process.env.RESEARCH_MAX_PROJECTS_PER_STORE;
    }
    // Sem a variável (decisão de valores pendente), não há teto.
    const after = await api().post('/api/research/projects')
      .set(auth(f.manager, f.storeId)).send({ name: `Sem teto ${uniq('s')}` });
    expect(after.status).toBe(201);
  });

  it('agentes por projeto, pedidos por agente (replay não é barrado) e anotações por pedido', async () => {
    const project = await createProject(manager, storeId);
    process.env.RESEARCH_MAX_AGENTS_PER_PROJECT = '1';
    process.env.RESEARCH_MAX_REQUESTS_PER_AGENT = '1';
    process.env.RESEARCH_MAX_ANNOTATIONS_PER_REQUEST = '1';
    try {
      const agent = await createAgent(manager, storeId, project.id);
      const secondAgent = await api().post(`/api/research/projects/${project.id}/agents`)
        .set(auth(manager, storeId)).send({ objective: 'Segundo agente' });
      expect(secondAgent.status).toBe(409);
      expect(secondAgent.body.error.code).toBe('limit_exceeded');

      const key = uniq('req-');
      const created = await api()
        .post(`/api/research/projects/${project.id}/agents/${agent.id}/requests`)
        .set(auth(manager, storeId)).send(requestBody(project.id, key));
      expect(created.status, JSON.stringify(created.body)).toBe(201);

      // Replay idêntico continua 200 mesmo com o teto atingido.
      const replay = await api()
        .post(`/api/research/projects/${project.id}/agents/${agent.id}/requests`)
        .set(auth(manager, storeId)).send(requestBody(project.id, key));
      expect(replay.status).toBe(200);
      expect(replay.body.request.id).toBe(created.body.request.id);

      const secondRequest = await api()
        .post(`/api/research/projects/${project.id}/agents/${agent.id}/requests`)
        .set(auth(manager, storeId)).send(requestBody(project.id));
      expect(secondRequest.status).toBe(409);
      expect(secondRequest.body.error.code).toBe('limit_exceeded');

      const note = await api()
        .post(`/api/research/projects/${project.id}/agents/${agent.id}/requests/${created.body.request.id}/annotations`)
        .set(auth(manager, storeId)).send({ kind: 'note', text: 'Primeira nota.' });
      expect(note.status, JSON.stringify(note.body)).toBe(201);
      const secondNote = await api()
        .post(`/api/research/projects/${project.id}/agents/${agent.id}/requests/${created.body.request.id}/annotations`)
        .set(auth(manager, storeId)).send({ kind: 'note', text: 'Segunda nota.' });
      expect(secondNote.status).toBe(409);
      expect(secondNote.body.error.code).toBe('limit_exceeded');
    } finally {
      delete process.env.RESEARCH_MAX_AGENTS_PER_PROJECT;
      delete process.env.RESEARCH_MAX_REQUESTS_PER_AGENT;
      delete process.env.RESEARCH_MAX_ANNOTATIONS_PER_REQUEST;
    }
  });
});

describe('concorrência', () => {
  it('arquivar projeto × anotar: um dos dois resultados coerentes, sem 500 nem deadlock', async () => {
    const project = await createProject(manager, storeId);
    const agent = await createAgent(manager, storeId, project.id);
    const created = await api()
      .post(`/api/research/projects/${project.id}/agents/${agent.id}/requests`)
      .set(auth(manager, storeId)).send(requestBody(project.id));
    expect(created.status).toBe(201);
    const requestId = created.body.request.id;

    const [archived, annotated] = await Promise.all([
      api().post(`/api/research/projects/${project.id}/archive`).set(auth(owner, storeId)).send({}),
      api().post(`/api/research/projects/${project.id}/agents/${agent.id}/requests/${requestId}/annotations`)
        .set(auth(manager, storeId)).send({ kind: 'note', text: 'Nota concorrente.' }),
    ]);
    expect(archived.status, JSON.stringify(archived.body)).toBe(200);
    // Ou a anotação entrou antes do arquivamento (201, histórico preservado),
    // ou o arquivamento venceu e ela foi recusada por estado (409).
    expect([201, 409]).toContain(annotated.status);

    const detail = await api()
      .get(`/api/research/projects/${project.id}/agents/${agent.id}/requests/${requestId}`)
      .set(auth(seller, storeId));
    expect(detail.body.request.status).toBe('withdrawn');
    const annotations = await api()
      .get(`/api/research/projects/${project.id}/agents/${agent.id}/requests/${requestId}/annotations`)
      .set(auth(seller, storeId));
    expect(annotations.body.total).toBe(annotated.status === 201 ? 1 : 0);
  });

  it('snapshot × escrita de alvo: snapshot coerente, sem 500', async () => {
    const project = await createProject(manager, storeId);
    const agent = await createAgent(manager, storeId, project.id);
    const targetBody = (model: string) => ({
      name: `Alvo ${model}`, category: 'car', brandKey: 'Toyota', modelKey: model,
    });
    const first = await api().post(`/api/research/projects/${project.id}/targets`)
      .set(auth(manager, storeId)).send(targetBody(`corolla-${uniq('m')}`));
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    const [created, second] = await Promise.all([
      api().post(`/api/research/projects/${project.id}/agents/${agent.id}/requests`)
        .set(auth(manager, storeId)).send(requestBody(project.id)),
      api().post(`/api/research/projects/${project.id}/targets`)
        .set(auth(manager, storeId)).send(targetBody(`hilux-${uniq('m')}`)),
    ]);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    const snapshotIds = created.body.request.targetSnapshot.map(
      (t: { targetId: string }) => t.targetId,
    );
    // Leitura única sob a trava do projeto: o snapshot contém o primeiro alvo e,
    // se o segundo já existia na leitura, também ele — nunca um estado parcial.
    expect(snapshotIds).toContain(first.body.target.id);
    expect(snapshotIds.length).toBeGreaterThanOrEqual(1);
    expect(snapshotIds.length).toBeLessThanOrEqual(2);
    for (const id of snapshotIds) {
      expect([first.body.target.id, second.body.target.id]).toContain(id);
    }
  });
});

describe('ordem fina de erros formalizada (contrato §4)', () => {
  it('401/403 antes de existência; sintaxe/tamanho JSON antes de 404, sem vazar', async () => {
    const missing = '00000000-0000-4000-8000-000000000000';
    // Sem autenticação: 401 mesmo para recurso inexistente.
    expect((await api().get(`/api/research/projects/${missing}`)).status).toBe(401);
    // Papel insuficiente: 403 antes da existência.
    const sellerArchive = await api().post(`/api/research/projects/${missing}/archive`)
      .set(auth(seller, storeId)).send({});
    expect(sellerArchive.status).toBe(403);
    // Owner de outra loja: 404 igual a inexistente.
    const project = await createProject(manager, storeId, false);
    const cross = await api().get(`/api/research/projects/${project.id}`).set(auth(ownerB, storeB));
    expect(cross.status).toBe(404);
    // JSON malformado em rota conhecida de recurso inexistente: 400 de sintaxe
    // (resposta independente do recurso; não revela existência).
    const malformed = await api().patch(`/api/research/projects/${missing}`)
      .set(auth(manager, storeId))
      .set('Content-Type', 'application/json')
      .send('{invalido');
    expect(malformed.status).toBe(400);
    // Corpo acima de 64 KiB: 413 antes de 404, idem.
    const oversized = await api().patch(`/api/research/projects/${missing}`)
      .set(auth(manager, storeId))
      .send({ name: 'x'.repeat(70 * 1024) });
    expect(oversized.status).toBe(413);
  });
});

describe('mapeamento 503 final', () => {
  it('classifica credencial, schema/grants e indisponibilidade; domínio e desconhecido não viram 503', () => {
    expect(classifyTenantError(new Error('withTenant: DATABASE_URL_APP não configurada (credencial trf_app ausente)')))
      .toContain('Credencial');
    expect(classifyTenantError({ code: '28P01' })).toContain('Credencial');
    expect(classifyTenantError({ code: '42P01' })).toContain('Schema ou permissões');
    expect(classifyTenantError({ code: '42501' })).toContain('Schema ou permissões');
    expect(classifyTenantError({ code: '42703' })).toContain('Schema ou permissões');
    expect(classifyTenantError({ code: 'ECONNRESET' })).toContain('indisponível');
    expect(classifyTenantError({ code: '57P03' })).toContain('indisponível');
    expect(classifyTenantError({ code: '08006' })).toContain('indisponível');
    expect(classifyTenantError(new HttpError(409, 'conflito', 'conflict'))).toBeNull();
    expect(classifyTenantError({ code: '23505' })).toBeNull();
    expect(classifyTenantError(new Error('bug qualquer'))).toBeNull();
  });
});

describe('rate limit separado leitura/escrita por loja+usuário (decisão P1)', () => {
  it('leitura excede com 429 em rota real; escrita e outras chaves têm cota própria', async () => {
    const f = await freshStore();
    const other = await freshStore();
    process.env.RESEARCH_RATE_LIMIT_READ_MAX = '2';
    try {
      expect((await api().get('/api/research/projects').set(auth(f.manager, f.storeId))).status)
        .toBe(200);
      expect((await api().get('/api/research/projects').set(auth(f.manager, f.storeId))).status)
        .toBe(200);
      const limited = await api().get('/api/research/projects').set(auth(f.manager, f.storeId));
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('rate_limited');
      // Balde de escrita separado: criar continua possível.
      const created = await api().post('/api/research/projects')
        .set(auth(f.manager, f.storeId)).send({ name: `Projeto ${uniq('rl')}` });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      // Outro usuário na mesma loja e outra loja+usuário: cotas separadas.
      expect((await api().get('/api/research/projects').set(auth(f.owner, f.storeId))).status)
        .toBe(200);
      expect((await api().get('/api/research/projects').set(auth(other.manager, other.storeId))).status)
        .toBe(200);
    } finally {
      delete process.env.RESEARCH_RATE_LIMIT_READ_MAX;
    }
  });

  it('escrita excede com 429 em rota real; leitura segue e ordem é 401→403→429', async () => {
    const f = await freshStore();
    process.env.RESEARCH_RATE_LIMIT_WRITE_MAX = '2';
    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await api().post('/api/research/projects')
          .set(auth(f.manager, f.storeId)).send({ name: `Projeto ${uniq('rl')}` });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
      }
      const limited = await api().post('/api/research/projects')
        .set(auth(f.manager, f.storeId)).send({ name: `Projeto ${uniq('rl')}` });
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('rate_limited');
      // Balde de leitura separado.
      expect((await api().get('/api/research/projects').set(auth(f.manager, f.storeId))).status)
        .toBe(200);
      // Guardas antes do limiter: sem autenticação 401 e papel insuficiente
      // (manager arquivando) 403, mesmo com o balde de escrita esgotado.
      expect((await api().post('/api/research/projects').send({ name: 'Sem auth' })).status)
        .toBe(401);
      const forbidden = await api()
        .post('/api/research/projects/00000000-0000-4000-8000-000000000000/archive')
        .set(auth(f.manager, f.storeId)).send({});
      expect(forbidden.status).toBe(403);
    } finally {
      delete process.env.RESEARCH_RATE_LIMIT_WRITE_MAX;
    }
  });

  it('prefixo desconhecido conta no balde de escrita, mesmo em GET', async () => {
    const f = await freshStore();
    process.env.RESEARCH_RATE_LIMIT_WRITE_MAX = '1';
    try {
      expect((await api().get('/api/research/inexistente').set(auth(f.manager, f.storeId))).status)
        .toBe(404);
      const limited = await api().get('/api/research/inexistente').set(auth(f.manager, f.storeId));
      expect(limited.status).toBe(429);
      expect(limited.body.error.code).toBe('rate_limited');
      // Leitura conhecida não foi consumida pelo prefixo desconhecido.
      expect((await api().get('/api/research/projects').set(auth(f.manager, f.storeId))).status)
        .toBe(200);
    } finally {
      delete process.env.RESEARCH_RATE_LIMIT_WRITE_MAX;
    }
  });

  it('fábrica storeUserRateLimit: outra loja tem cota própria', async () => {
    const app = express();
    app.use((req, _res, next) => {
      (req as express.Request).store = { id: String(req.headers['x-store']), role: 'seller' };
      (req as express.Request).user = {
        id: String(req.headers['x-user']), email: 'a@b.dev', name: 'A', isPlatformAdmin: false,
      };
      next();
    });
    app.use(storeUserRateLimit({ windowMs: 60_000, limit: 2 }));
    app.get('/ping', (_req, res) => res.json({ ok: true }));

    const a = { 'x-store': 'loja-a', 'x-user': 'user-1' };
    expect((await request(app).get('/ping').set(a)).status).toBe(200);
    expect((await request(app).get('/ping').set(a)).status).toBe(200);
    const limited = await request(app).get('/ping').set(a);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('rate_limited');
    // Mesmo usuário em outra loja: cota separada.
    expect((await request(app).get('/ping').set({ 'x-store': 'loja-b', 'x-user': 'user-1' })).status)
      .toBe(200);
  });
});
