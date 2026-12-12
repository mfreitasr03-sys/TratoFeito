/**
 * Fundação RLS do B1 (F-1–F-4 + migration 019): suíte negativa real, sem mocks.
 *
 * Roda contra o banco descartável da suíte (global-setup aplica as migrations, inclusive a 019)
 * conectando como os papéis reais da fundação — trf_app (runtime) e trf_migrator (dono
 * não-superusuário). O pool legado dos testes (superusuário do banco descartável) só semeia o
 * legado, define senhas temporárias dos papéis e lê o catálogo; nunca é sujeito de RLS.
 *
 * Cobre o Adendo de Precisão §2: T1 (isolamento nas 5 tabelas, com controles positivos),
 * T2a/T2b (sem contexto: trf_app e dono sob FORCE), T4/T6 promovidos, T7 (higiene do pool),
 * T8 (mutação de policy/FORCE faz a afirmação falhar), T9 (guarda estática) e o catálogo F-4.
 * Achado do F-0: após SET LOCAL, a conexão reutilizada devolve '' em current_setting; a policy
 * usa NULLIF para zero uniforme — o T7 afirma 0 linhas, não o erro 22P02.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import pg from 'pg';
import { pool, poolAppConfigured, withTenant, withTenantOnPool } from '../src/db/pool.js';
import { api } from './helpers.js';

const TABLES = ['projects', 'project_targets', 'project_agents', 'agent_requests', 'agent_annotations'] as const;

function roleUrl(role: string, password: string): string {
  const u = new URL(process.env.DATABASE_URL as string);
  u.username = role;
  u.password = password;
  return u.toString();
}

const appPool = new pg.Pool({ connectionString: roleUrl('trf_app', 'rls-test-app'), max: 4 });
const migratorPool = new pg.Pool({ connectionString: roleUrl('trf_migrator', 'rls-test-migrator'), max: 2 });

interface TenantSeed {
  storeId: string;
  userId: string;
  projectId: string;
  targetId: string;
  agentId: string;
  requestId: string;
  annotationId: string;
}
let A: TenantSeed;
let B: TenantSeed;

const plan = (projectId: string) =>
  JSON.stringify([{ seq: 1, tool: 'radar.indicator', input_ref: `project:${projectId}` }]);

async function seedTenant(label: string): Promise<TenantSeed> {
  const userId = crypto.randomUUID();
  const companyId = crypto.randomUUID();
  const storeId = crypto.randomUUID();
  const suffix = crypto.randomUUID().slice(0, 8);
  await pool.query(
    `INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, 'x')`,
    [userId, `rls-${label}-${suffix}@teste.dev`, `RLS ${label}`],
  );
  await pool.query(`INSERT INTO companies (id, name, created_by) VALUES ($1, $2, $3)`, [
    companyId, `RLS Co ${label} ${suffix}`, userId,
  ]);
  await pool.query(
    `INSERT INTO stores (id, company_id, name, slug) VALUES ($1, $2, $3, $4)`,
    [storeId, companyId, `Loja ${label}`, `loja-rls-${label}-${suffix}`],
  );
  const ids = await withTenantOnPool(migratorPool, storeId, userId, async (c) => {
    const project = await c.query(
      `INSERT INTO projects (store_id, name, status, created_by) VALUES ($1, $2, 'active', $3) RETURNING id`,
      [storeId, `Projeto ${label}`, userId],
    );
    const projectId = project.rows[0].id as string;
    const target = await c.query(
      `INSERT INTO project_targets (store_id, project_id, created_by, name, category, brand_key, model_key, features)
       VALUES ($1, $2, $3, $4, 'car', 'toyota', 'corolla', ARRAY['abs','airbag']) RETURNING id`,
      [storeId, projectId, userId, `Alvo ${label}`],
    );
    const agent = await c.query(
      `INSERT INTO project_agents (store_id, project_id, status, objective, tools, created_by)
       VALUES ($1, $2, 'active', 'pesquisar mercado', '["radar.indicator"]', $3) RETURNING id`,
      [storeId, projectId, userId],
    );
    const agentId = agent.rows[0].id as string;
    const request = await c.query(
      `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
       VALUES ($1, $2, $3, $4, '[]', $5, $6) RETURNING id`,
      [storeId, projectId, agentId, plan(projectId), `rls-${label}-${suffix}`, userId],
    );
    const requestId = request.rows[0].id as string;
    const annotation = await c.query(
      `INSERT INTO agent_annotations (store_id, project_id, agent_id, request_id, kind, payload, created_by)
       VALUES ($1, $2, $3, $4, 'note', '{"text":"seed"}', $5) RETURNING id`,
      [storeId, projectId, agentId, requestId, userId],
    );
    return {
      projectId,
      targetId: target.rows[0].id as string,
      agentId,
      requestId,
      annotationId: annotation.rows[0].id as string,
    };
  });
  return { storeId, userId, ...ids };
}

const asApp = <T>(t: TenantSeed, fn: (c: pg.PoolClient) => Promise<T>) =>
  withTenantOnPool(appPool, t.storeId, t.userId, fn);
const asMigrator = <T>(t: TenantSeed, fn: (c: pg.PoolClient) => Promise<T>) =>
  withTenantOnPool(migratorPool, t.storeId, t.userId, fn);

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ code });
}

/** Executa em transação como trf_app no contexto de A e desfaz (validações sem poluir o seed). */
async function inAppTxRollback(fn: (c: pg.PoolClient) => Promise<void>) {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.current_store_id', $1, true)", [A.storeId]);
    await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

beforeAll(async () => {
  // Senhas temporárias dos papéis no banco descartável (provisionamento de CI/dev, §2.8).
  await pool.query(`ALTER ROLE trf_app PASSWORD 'rls-test-app'`);
  await pool.query(`ALTER ROLE trf_migrator PASSWORD 'rls-test-migrator'`);
  // O provisionamento S0.2 instala trigger de auditoria de escrita nas tabelas auditadas
  // (inclusive audit_events) gravando em test_write_audit; sem este grant no banco descartável,
  // o INSERT legítimo de trf_app em audit_events morreria no trigger de teste, não na policy.
  await pool.query(
    `DO $$ BEGIN
       IF to_regclass('public.test_write_audit') IS NOT NULL THEN
         GRANT INSERT ON public.test_write_audit TO trf_app;
         GRANT USAGE ON SEQUENCE public.test_write_audit_seq_seq TO trf_app;
       END IF;
     END $$`,
  );
  A = await seedTenant('a');
  B = await seedTenant('b');
}, 60_000);

afterAll(async () => {
  await appPool.end();
  await migratorPool.end();
});

describe('F-1 — papéis, pools e health', () => {
  it('papéis da fundação existem sem privilégio de bypass/DDL', async () => {
    const { rows } = await pool.query(
      `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
       FROM pg_roles WHERE rolname IN ('trf_app', 'trf_migrator') ORDER BY rolname`,
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({
        rolsuper: false, rolbypassrls: false, rolcreaterole: false,
        rolcreatedb: false, rolreplication: false, rolcanlogin: true,
      });
    }
  });

  it('health declara quais pools testa', async () => {
    const res = await api().get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.pools.pool).toBe('ok');
    expect(['ok', 'fallback']).toContain(res.body.pools.poolApp);
  });

  it('withTenant sem DATABASE_URL_APP recusa (fail-closed, sem cair no pool dono)', async () => {
    if (poolAppConfigured) return; // ambiente com credencial configurada: nada a recusar
    await expect(withTenant(A.storeId, A.userId, async () => 1)).rejects.toThrow(/DATABASE_URL_APP/);
  });

  it('withTenant valida UUID antes de setar contexto', async () => {
    await expect(withTenantOnPool(appPool, 'nao-e-uuid', A.userId, async () => 1))
      .rejects.toThrow(/UUID/);
  });
});

describe('T1 — isolamento nas 5 tabelas (seed de B existe; controles positivos)', () => {
  const idOf = (t: TenantSeed, table: string) =>
    ({
      projects: t.projectId,
      project_targets: t.targetId,
      project_agents: t.agentId,
      agent_requests: t.requestId,
      agent_annotations: t.annotationId,
    })[table];

  it('SELECT: contexto A vê A e não vê B; contexto B vê B', async () => {
    for (const table of TABLES) {
      const seenByA = await asApp(A, async (c) =>
        (await c.query(`SELECT id FROM ${table} WHERE id IN ($1, $2)`, [idOf(A, table), idOf(B, table)])).rows,
      );
      expect(seenByA.map((r) => r.id)).toEqual([idOf(A, table)]);
      const seenByB = await asApp(B, async (c) =>
        (await c.query(`SELECT id FROM ${table} WHERE id = $1`, [idOf(B, table)])).rows,
      );
      expect(seenByB).toHaveLength(1);
    }
  });

  it('UPDATE/DELETE mirando B sob contexto A afetam 0 (ou são negados por grant)', async () => {
    await asApp(A, async (c) => {
      expect((await c.query(`UPDATE projects SET name = 'x' WHERE id = $1`, [B.projectId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE project_targets SET name = 'x' WHERE id = $1`, [B.targetId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE project_agents SET objective = 'x' WHERE id = $1`, [B.agentId])).rowCount).toBe(0);
      expect((await c.query(`UPDATE agent_requests SET status = 'withdrawn' WHERE id = $1`, [B.requestId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM projects WHERE id = $1`, [B.projectId])).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM project_targets WHERE id = $1`, [B.targetId])).rowCount).toBe(0);
    });
    // Sem grant de DELETE/UPDATE: negação por privilégio, não por policy.
    await expectCode(asApp(A, (c) => c.query(`DELETE FROM project_agents WHERE id = $1`, [B.agentId])), '42501');
    await expectCode(asApp(A, (c) => c.query(`DELETE FROM agent_requests WHERE id = $1`, [B.requestId])), '42501');
    await expectCode(asApp(A, (c) => c.query(`UPDATE agent_annotations SET payload = '{}' WHERE id = $1`, [B.annotationId])), '42501');
    await expectCode(asApp(A, (c) => c.query(`DELETE FROM agent_annotations WHERE id = $1`, [B.annotationId])), '42501');
  });

  it('INSERT cross-store sob contexto A falha (WITH CHECK / backstop)', async () => {
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO projects (store_id, name, created_by) VALUES ($1, 'invasao', $2)`, [B.storeId, A.userId],
    )), '42501');
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO project_targets (store_id, project_id, created_by, name, brand_key, model_key)
       VALUES ($1, $2, $3, 'invasao', 'fiat', 'uno')`, [B.storeId, B.projectId, A.userId],
    )), '42501');
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO project_agents (store_id, project_id, objective, created_by)
       VALUES ($1, $2, 'invasao', $3)`, [B.storeId, B.projectId, A.userId],
    )), '42501');
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
       VALUES ($1, $2, $3, $4, '[]', 'invasao', $5)`,
      [B.storeId, B.projectId, B.agentId, plan(B.projectId), A.userId],
    )), '42501');
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO agent_annotations (store_id, project_id, agent_id, request_id, kind, created_by)
       VALUES ($1, $2, $3, $4, 'note', $5)`,
      [B.storeId, B.projectId, B.agentId, B.requestId, A.userId],
    )), '42501');
  });
});

describe('T2a/T2b — sem contexto, ninguém vê nada (fail-closed)', () => {
  it('T2a: trf_app sem contexto vê 0 nas 5 tabelas', async () => {
    const client = await appPool.connect();
    try {
      const ids: Record<string, [string, string]> = {
        projects: [A.projectId, B.projectId],
        project_targets: [A.targetId, B.targetId],
        project_agents: [A.agentId, B.agentId],
        agent_requests: [A.requestId, B.requestId],
        agent_annotations: [A.annotationId, B.annotationId],
      };
      for (const table of TABLES) {
        const { rows } = await client.query(
          `SELECT count(*)::int AS n FROM ${table} WHERE id IN ($1, $2)`, ids[table],
        );
        expect(rows[0].n).toBe(0);
      }
    } finally {
      client.release();
    }
  });

  it('T2b: dono não-superusuário sob FORCE sem contexto vê 0; com contexto A, só A', async () => {
    const client = await migratorPool.connect();
    try {
      for (const table of TABLES) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0].n).toBe(0);
      }
    } finally {
      client.release();
    }
    const seen = await asMigrator(A, async (c) =>
      (await c.query(`SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId])).rows,
    );
    expect(seen.map((r) => r.id)).toEqual([A.projectId]);
  });

  it('contexto com UUID estranho vê 0 (não erro)', async () => {
    const stranger = crypto.randomUUID();
    const rows = await withTenantOnPool(appPool, stranger, A.userId, async (c) =>
      (await c.query(`SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId])).rows,
    );
    expect(rows).toHaveLength(0);
  });
});

describe('T7 — higiene do pool (max 1, mesma conexão)', () => {
  it('contexto morre no COMMIT e no ROLLBACK; segunda transação só vê seu tenant', async () => {
    const single = new pg.Pool({ connectionString: roleUrl('trf_app', 'rls-test-app'), max: 1 });
    try {
      const seenA = await withTenantOnPool(single, A.storeId, A.userId, async (c) => {
        const ctx = await c.query(`SELECT current_setting('app.current_store_id', true) AS s`);
        expect(ctx.rows[0].s).toBe(A.storeId);
        return (await c.query(`SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId])).rows;
      });
      expect(seenA.map((r) => r.id)).toEqual([A.projectId]);

      // Entre transações, na mesma conexão: setting NULL ou '' (achado F-0) e 0 linhas (NULLIF).
      const between = await single.connect();
      try {
        const ctx = await between.query(`SELECT current_setting('app.current_store_id', true) AS s`);
        expect([null, '']).toContain(ctx.rows[0].s);
        const { rows } = await between.query(
          `SELECT count(*)::int AS n FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId],
        );
        expect(rows[0].n).toBe(0);
      } finally {
        between.release();
      }

      await expect(withTenantOnPool(single, A.storeId, A.userId, async () => {
        throw new Error('falha simulada');
      })).rejects.toThrow('falha simulada');

      const seenB = await withTenantOnPool(single, B.storeId, B.userId, async (c) =>
        (await c.query(`SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId])).rows,
      );
      expect(seenB.map((r) => r.id)).toEqual([B.projectId]);
    } finally {
      await single.end();
    }
  });
});

describe('T8 — mutação de policy/FORCE faz a afirmação de isolamento falhar', () => {
  it('sem FORCE, o dono enxerga B (a suíte reprovaria); restaurado, volta a isolar', async () => {
    await pool.query(`ALTER TABLE projects NO FORCE ROW LEVEL SECURITY`);
    try {
      const client = await migratorPool.connect();
      try {
        const { rows } = await client.query(
          `SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId],
        );
        // Mutação detectável: sem FORCE o dono vê os dois tenants — T2b falharia aqui.
        expect(rows).toHaveLength(2);
      } finally {
        client.release();
      }
    } finally {
      await pool.query(`ALTER TABLE projects FORCE ROW LEVEL SECURITY`);
    }
    const client = await migratorPool.connect();
    try {
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId],
      );
      expect(rows[0].n).toBe(0);
    } finally {
      client.release();
    }
  });

  it('policy permissiva mutada expõe B para trf_app; policy original restaura o isolamento', async () => {
    await pool.query(`DROP POLICY projects_tenant_isolation ON projects`);
    await pool.query(`CREATE POLICY projects_tenant_isolation ON projects USING (true) WITH CHECK (true)`);
    try {
      const seen = await asApp(A, async (c) =>
        (await c.query(`SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId])).rows,
      );
      expect(seen).toHaveLength(2); // mutação detectável por T1
    } finally {
      await pool.query(`DROP POLICY projects_tenant_isolation ON projects`);
      await pool.query(
        `CREATE POLICY projects_tenant_isolation ON projects
         USING (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)
         WITH CHECK (store_id = NULLIF(current_setting('app.current_store_id', true), '')::uuid)`,
      );
    }
    const seen = await asApp(A, async (c) =>
      (await c.query(`SELECT id FROM projects WHERE id IN ($1, $2)`, [A.projectId, B.projectId])).rows,
    );
    expect(seen.map((r) => r.id)).toEqual([A.projectId]);
  });
});

describe('T4/T6 — trf_app sem DDL, sem fila, sem leitura de auditoria', () => {
  it('DDL negado; jobs e audit_events ilegíveis; INSERT em audit_events permitido', async () => {
    const client = await appPool.connect();
    try {
      await expectCode(client.query(`CREATE TABLE rls_hack (id int)`), '42501');
      await expectCode(client.query(`SELECT * FROM jobs LIMIT 1`), '42501');
      await expectCode(client.query(`SELECT * FROM audit_events LIMIT 1`), '42501');
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO audit_events (actor_id, store_id, action, entity_type, entity_id)
         VALUES ($1, $2, 'test.rls_foundation', 'project', $3)`,
        [A.userId, A.storeId, A.projectId],
      );
      await client.query('ROLLBACK');
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('row_security=off não desvia; session_replication_role não pode ser setado (Q4)', async () => {
    const client = await appPool.connect();
    try {
      await client.query(`SET row_security = off`);
      await expectCode(client.query(`SELECT * FROM projects LIMIT 1`), '42501');
      await client.query(`RESET row_security`);
      await expectCode(client.query(`SET session_replication_role = replica`), '42501');
      const { rows } = await client.query(`SELECT current_setting('server_version_num')::int AS v`);
      if (rows[0].v >= 150000) {
        const priv = await client.query(
          `SELECT has_parameter_privilege('trf_app', 'session_replication_role', 'SET') AS ok`,
        );
        expect(priv.rows[0].ok).toBe(false);
      }
      // PG14: inspeção de ACL de parâmetro N/A por versão; a prova comportamental acima vale.
    } finally {
      client.release(true);
    }
  });
});

describe('append-only de agent_annotations (Q4)', () => {
  it('trf_app: UPDATE/DELETE/TRUNCATE negados; INSERT/SELECT com contexto funcionam', async () => {
    await expectCode(asApp(A, (c) => c.query(`UPDATE agent_annotations SET payload = '{}'`)), '42501');
    await expectCode(asApp(A, (c) => c.query(`DELETE FROM agent_annotations`)), '42501');
    const client = await appPool.connect();
    try {
      await expectCode(client.query(`TRUNCATE agent_annotations`), '42501');
    } finally {
      client.release();
    }
    await inAppTxRollback(async (c) => {
      const ins = await c.query(
        `INSERT INTO agent_annotations (store_id, project_id, agent_id, request_id, kind, payload, created_by)
         VALUES ($1, $2, $3, $4, 'note', '{"text":"ok"}', $5) RETURNING id`,
        [A.storeId, A.projectId, A.agentId, A.requestId, A.userId],
      );
      expect(ins.rows).toHaveLength(1);
    });
  });

  it('dono sob contexto: trigger barra UPDATE e TRUNCATE (incondicional)', async () => {
    await expectCode(asMigrator(A, (c) => c.query(
      `UPDATE agent_annotations SET payload = '{}' WHERE id = $1`, [A.annotationId],
    )), '42501');
    const client = await migratorPool.connect();
    try {
      await expectCode(client.query(`TRUNCATE agent_annotations`), '42501');
    } finally {
      client.release();
    }
  });
});

describe('fingerprint, normalização e validações do desenho (B-2)', () => {
  it('fingerprint SHA-256 de 64 hex, recalculado pelo trigger', async () => {
    const { rows } = await pool.query(
      `SELECT fingerprint FROM project_targets WHERE id = $1`, [A.targetId],
    );
    expect(rows[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    await inAppTxRollback(async (c) => {
      const ins = await c.query(
        `INSERT INTO project_targets (store_id, project_id, created_by, name, brand_key, model_key, fingerprint)
         VALUES ($1, $2, $3, 'forjado', 'fiat', 'uno', $4) RETURNING fingerprint`,
        [A.storeId, A.projectId, A.userId, '0'.repeat(64)],
      );
      expect(ins.rows[0].fingerprint).not.toBe('0'.repeat(64));
      expect(ins.rows[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  it('duplicado lógico rejeitado em INSERT e UPDATE (name/enabled/extra fora da identidade)', async () => {
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO project_targets (store_id, project_id, created_by, name, category, brand_key, model_key, features, enabled, extra)
       VALUES ($1, $2, $3, 'outro nome', 'car', 'toyota', 'corolla', ARRAY['abs','airbag'], false, '{"x":1}')`,
      [A.storeId, A.projectId, A.userId],
    )), '23505');
    await inAppTxRollback(async (c) => {
      const other = await c.query(
        `INSERT INTO project_targets (store_id, project_id, created_by, name, category, brand_key, model_key, features)
         VALUES ($1, $2, $3, 'outro', 'car', 'toyota', 'hilux', ARRAY['abs','airbag']) RETURNING id`,
        [A.storeId, A.projectId, A.userId],
      );
      await expectCode(c.query(
        `UPDATE project_targets SET model_key = 'corolla' WHERE id = $1`, [other.rows[0].id],
      ), '23505');
    });
  });

  it('CHECKs de normalização e faixas rejeitam valores não canônicos', async () => {
    const badTarget = (sql: string, params: unknown[]) =>
      expectCode(asApp(A, (c) => c.query(sql, params)), '23514');
    const base = `INSERT INTO project_targets (store_id, project_id, created_by, name, brand_key, model_key`;
    await badTarget(`${base}) VALUES ($1, $2, $3, 'x', ' Toyota ', 'corolla')`, [A.storeId, A.projectId, A.userId]);
    await badTarget(`${base}, features) VALUES ($1, $2, $3, 'x', 'fiat', 'uno', ARRAY['b','a'])`, [A.storeId, A.projectId, A.userId]);
    await badTarget(`${base}, features) VALUES ($1, $2, $3, 'x', 'fiat', 'uno', ARRAY['a','a'])`, [A.storeId, A.projectId, A.userId]);
    await badTarget(`${base}, state) VALUES ($1, $2, $3, 'x', 'fiat', 'uno', 'sp')`, [A.storeId, A.projectId, A.userId]);
    await badTarget(`${base}, price_min_cents, price_max_cents) VALUES ($1, $2, $3, 'x', 'fiat', 'uno', 200, 100)`, [A.storeId, A.projectId, A.userId]);
    await badTarget(`${base}, category) VALUES ($1, $2, $3, 'x', 'fiat', 'uno', 'truck')`, [A.storeId, A.projectId, A.userId]);
  });

  it('plan referência: vazio, payload, seq com lacuna e input_ref inválido rejeitados', async () => {
    const insertRequest = (planJson: string, key: string) => asApp(A, (c) => c.query(
      `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
       VALUES ($1, $2, $3, $4, '[]', $5, $6)`,
      [A.storeId, A.projectId, A.agentId, planJson, key, A.userId],
    ));
    await expectCode(insertRequest('[]', 'bad-empty'), '23514');
    await expectCode(insertRequest(
      JSON.stringify([{ seq: 1, tool: 'radar.indicator', input_ref: `project:${A.projectId}`, payload: { x: 1 } }]),
      'bad-payload',
    ), '23514');
    await expectCode(insertRequest(
      JSON.stringify([{ seq: 2, tool: 'radar.indicator', input_ref: `project:${A.projectId}` }]),
      'bad-seq',
    ), '23514');
    await expectCode(insertRequest(
      JSON.stringify([{ seq: 1, tool: 'radar.indicator', input_ref: `lead:${A.projectId}` }]),
      'bad-ref',
    ), '23514');
    // tools [] permitido (D6); nome fora do formato, não.
    await inAppTxRollback(async (c) => {
      await c.query(
        `INSERT INTO project_agents (store_id, project_id, objective, tools, created_by)
         VALUES ($1, $2, 'sem ferramentas', '[]', $3)`, [A.storeId, A.projectId, A.userId],
      );
    });
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO project_agents (store_id, project_id, objective, tools, created_by)
       VALUES ($1, $2, 'x', '["Radar"]', $3)`, [A.storeId, A.projectId, A.userId],
    )), '23514');
  });

  it('target_snapshot: estrutura exigida; elemento completo aceito', async () => {
    const snapshotEl = {
      target_id: A.targetId, name: 'Alvo', enabled: true,
      category: 'car', brand_key: 'toyota', model_key: 'corolla', version_key: null,
      model_year_min: null, model_year_max: null, price_min_cents: null, price_max_cents: null,
      mileage_min: null, mileage_max: null, fuel: null, transmission: null, state: null,
      city: null, seller_type: null, features: ['abs', 'airbag'],
    };
    await inAppTxRollback(async (c) => {
      await c.query(
        `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
         VALUES ($1, $2, $3, $4, $5, 'snap-ok', $6)`,
        [A.storeId, A.projectId, A.agentId, plan(A.projectId), JSON.stringify([snapshotEl]), A.userId],
      );
    });
    const incomplete = { ...snapshotEl } as Record<string, unknown>;
    delete incomplete.enabled;
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
       VALUES ($1, $2, $3, $4, $5, 'snap-bad', $6)`,
      [A.storeId, A.projectId, A.agentId, plan(A.projectId), JSON.stringify([incomplete]), A.userId],
    )), '23514');
  });

  it('status do pedido: transições fechadas; plan imutável; anotação em terminal recusada', async () => {
    await expectCode(asApp(A, (c) => c.query(
      `UPDATE agent_requests SET status = 'rejected' WHERE id = $1`, [A.requestId],
    )), '23514');
    await expectCode(asApp(A, (c) => c.query(
      `UPDATE agent_requests SET plan = $2 WHERE id = $1`,
      [A.requestId, JSON.stringify([{ seq: 1, tool: 'radar.compare', input_ref: `target:${A.targetId}` }])],
    )), '23514');
    await inAppTxRollback(async (c) => {
      const req = await c.query(
        `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
         VALUES ($1, $2, $3, $4, '[]', 'withdrawn-1', $5) RETURNING id`,
        [A.storeId, A.projectId, A.agentId, plan(A.projectId), A.userId],
      );
      await c.query(`UPDATE agent_requests SET status = 'withdrawn' WHERE id = $1`, [req.rows[0].id]);
      await expectCode(c.query(
        `INSERT INTO agent_annotations (store_id, project_id, agent_id, request_id, kind, created_by)
         VALUES ($1, $2, $3, $4, 'note', $5)`,
        [A.storeId, A.projectId, A.agentId, req.rows[0].id, A.userId],
      ), '23514');
    });
  });

  it('idempotency_key única por loja', async () => {
    const { rows } = await pool.query(
      `SELECT idempotency_key FROM agent_requests WHERE id = $1`, [A.requestId],
    );
    await expectCode(asApp(A, (c) => c.query(
      `INSERT INTO agent_requests (store_id, project_id, agent_id, plan, target_snapshot, idempotency_key, requested_by)
       VALUES ($1, $2, $3, $4, '[]', $5, $6)`,
      [A.storeId, A.projectId, A.agentId, plan(A.projectId), rows[0].idempotency_key, A.userId],
    )), '23505');
  });

  it('exclusão de projeto com dependentes bloqueada (RESTRICT); projeto vazio exclui', async () => {
    await expectCode(asApp(A, (c) => c.query(`DELETE FROM projects WHERE id = $1`, [A.projectId])), '23503');
    await inAppTxRollback(async (c) => {
      const empty = await c.query(
        `INSERT INTO projects (store_id, name, created_by) VALUES ($1, 'vazio', $2) RETURNING id`,
        [A.storeId, A.userId],
      );
      const del = await c.query(`DELETE FROM projects WHERE id = $1`, [empty.rows[0].id]);
      expect(del.rowCount).toBe(1);
    });
  });
});

describe('F-4 — catálogo: RLS, FORCE, policies, dono e grants', () => {
  it('5 tabelas com RLS+FORCE, dono trf_migrator e uma policy fail-closed cada', async () => {
    const { rows } = await pool.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity, pg_get_userbyid(relowner) AS owner
       FROM pg_class WHERE relname = ANY($1) AND relkind = 'r'`,
      [[...TABLES]],
    );
    expect(rows).toHaveLength(5);
    for (const r of rows) {
      expect(r.relrowsecurity).toBe(true);
      expect(r.relforcerowsecurity).toBe(true);
      expect(r.owner).toBe('trf_migrator');
    }
    const policies = await pool.query(
      `SELECT tablename, policyname, qual, with_check FROM pg_policies WHERE tablename = ANY($1)`,
      [[...TABLES]],
    );
    expect(policies.rows).toHaveLength(5);
    for (const p of policies.rows) {
      expect(p.qual).toContain('NULLIF');
      expect(p.qual).toContain('app.current_store_id');
      expect(p.with_check).toContain('NULLIF');
    }
  });

  it('matriz de grants de trf_app por tabela; audit_events só INSERT; schema sem CREATE', async () => {
    const priv = async (table: string, p: string) =>
      (await pool.query(`SELECT has_table_privilege('trf_app', $1, $2) AS ok`, [table, p])).rows[0].ok as boolean;
    for (const t of ['projects', 'project_targets']) {
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect(await priv(t, p)).toBe(true);
    }
    for (const t of ['project_agents', 'agent_requests']) {
      for (const p of ['SELECT', 'INSERT', 'UPDATE']) expect(await priv(t, p)).toBe(true);
      expect(await priv(t, 'DELETE')).toBe(false);
    }
    expect(await priv('agent_annotations', 'SELECT')).toBe(true);
    expect(await priv('agent_annotations', 'INSERT')).toBe(true);
    for (const p of ['UPDATE', 'DELETE', 'TRUNCATE']) {
      expect(await priv('agent_annotations', p)).toBe(false);
    }
    expect(await priv('audit_events', 'INSERT')).toBe(true);
    expect(await priv('audit_events', 'SELECT')).toBe(false);
    expect(await priv('jobs', 'SELECT')).toBe(false);
    const schema = await pool.query(
      `SELECT has_schema_privilege('trf_app', 'public', 'CREATE') AS can_create,
              has_schema_privilege('trf_app', 'public', 'USAGE') AS can_use,
              has_schema_privilege('trf_migrator', 'public', 'USAGE') AS migrator_can_use`,
    );
    expect(schema.rows[0]).toEqual({ can_create: false, can_use: true, migrator_can_use: true });
  });

  it('pgcrypto presente e digest SHA-256 funcional', async () => {
    const { rows } = await pool.query(
      `SELECT encode(digest(convert_to('fundacao', 'UTF8'), 'sha256'), 'hex') AS h`,
    );
    expect(rows[0].h).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('F-4/T9 — guarda estática', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const stripSql = (sql: string) =>
    sql.replace(/--[^\n]*/g, '').replace(/\$\$[\s\S]*?\$\$/g, '$$ $$');
  const forbidden = /\b(BEGIN|COMMIT|ROLLBACK|VACUUM)\b|CONCURRENTLY/i;

  it('019 up/down sem controle transacional, CONCURRENTLY ou VACUUM (fora de corpos PL/pgSQL)', () => {
    for (const file of ['019_b1_rls_foundation.sql', '019_b1_rls_foundation.down.sql']) {
      const sql = fs.readFileSync(path.join(here, '..', 'src', 'db', 'migrations', file), 'utf8');
      expect(stripSql(sql)).not.toMatch(forbidden);
    }
    // Controle negativo da própria guarda: ela detecta o que promete detectar.
    expect(stripSql('BEGIN; CREATE TABLE x (id int); COMMIT;')).toMatch(forbidden);
    expect(stripSql('CREATE INDEX CONCURRENTLY i ON x (id);')).toMatch(forbidden);
  });

  it('sem SECURITY DEFINER, BYPASSRLS ou row_security=off em src/migrations (fora de comentários)', () => {
    const roots = [path.join(here, '..', 'src')];
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|sql)$/.test(entry.name)) files.push(full);
      }
    };
    roots.forEach(walk);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8')
        .replace(/--[^\n]*/g, '')
        .replace(/\/\/[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '');
      expect(text, file).not.toMatch(/SECURITY\s+DEFINER/i);
      expect(text, file).not.toMatch(/\bBYPASSRLS\b/i);
      expect(text, file).not.toMatch(/row_security\s*=\s*off/i);
    }
  });
});
