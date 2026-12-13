/**
 * F-5 Fase 1 — identidade efetiva de DATABASE_URL_APP e higiene do callback withTenant.
 * Banco descartável da suíte, papéis reais da fundação (trf_app/trf_migrator).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import pg from 'pg';
import { evaluateAppIdentity, queryAppIdentity, assertAppIdentity } from '../src/db/app-identity.js';
import { pool, poolApp, poolAppConfigured, verifyPoolAppIdentity, withTenantOnPool } from '../src/db/pool.js';
import { api } from './helpers.js';

function roleUrl(role: string, password: string): string {
  const u = new URL(process.env.DATABASE_URL as string);
  u.username = role;
  u.password = password;
  return u.toString();
}

const appPool = new pg.Pool({ connectionString: roleUrl('trf_app', 'f5-test-app'), max: 2 });
const migratorPool = new pg.Pool({ connectionString: roleUrl('trf_migrator', 'f5-test-migrator'), max: 1 });
const storeId = crypto.randomUUID();
const userId = crypto.randomUUID();

beforeAll(async () => {
  await pool.query(`ALTER ROLE trf_app PASSWORD 'f5-test-app'`);
  await pool.query(`ALTER ROLE trf_migrator PASSWORD 'f5-test-migrator'`);
});

afterAll(async () => {
  await appPool.end();
  await migratorPool.end();
});

describe('identidade efetiva trf_app', () => {
  it('avaliador puro aceita só trf_app sem bypass/memberships', () => {
    const ok = {
      current_user: 'trf_app', session_user: 'trf_app',
      rolsuper: false, rolbypassrls: false, rolcanlogin: true, memberships: [],
    };
    expect(evaluateAppIdentity(ok)).toEqual({ ok: true, reasons: [] });
    expect(evaluateAppIdentity({ ...ok, current_user: 'trf_migrator' }).ok).toBe(false);
    expect(evaluateAppIdentity({ ...ok, session_user: 'postgres' }).ok).toBe(false);
    expect(evaluateAppIdentity({ ...ok, rolsuper: true }).ok).toBe(false);
    expect(evaluateAppIdentity({ ...ok, rolbypassrls: true }).ok).toBe(false);
    expect(evaluateAppIdentity({ ...ok, rolcanlogin: false }).ok).toBe(false);
    expect(evaluateAppIdentity({ ...ok, memberships: ['trf_migrator'] }).ok).toBe(false);
    expect(evaluateAppIdentity(null).ok).toBe(false);
  });

  it('banco real: trf_app passa; migrator e pool legado são recusados', async () => {
    expect(await queryAppIdentity(appPool)).toEqual({ ok: true, reasons: [] });
    await expect(assertAppIdentity(appPool)).resolves.toBeUndefined();
    expect((await queryAppIdentity(migratorPool)).ok).toBe(false);
    await expect(assertAppIdentity(migratorPool)).rejects.toThrow(/identidade inválida/);
    expect((await queryAppIdentity(pool)).ok).toBe(false);
  });

  it('membership herdada invalida a identidade', async () => {
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trf_identity_probe') THEN
        CREATE ROLE trf_identity_probe;
      END IF;
    END $$`);
    await pool.query('GRANT trf_identity_probe TO trf_app');
    try {
      const assessment = await queryAppIdentity(appPool);
      expect(assessment.ok).toBe(false);
      expect(assessment.reasons.join(' ')).toContain('trf_identity_probe');
    } finally {
      await pool.query('REVOKE trf_identity_probe FROM trf_app');
      await pool.query('DROP ROLE IF EXISTS trf_identity_probe');
    }
    expect((await queryAppIdentity(appPool)).ok).toBe(true);
  });

  it('cache de identidade expira pelo TTL e reverifica (Fase 5)', async () => {
    if (!poolAppConfigured) return;
    process.env.APP_IDENTITY_CACHE_TTL_MS = '200';
    try {
      await expect(verifyPoolAppIdentity({ cache: true })).resolves.toBe('ok');
      await pool.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'trf_identity_probe') THEN
          CREATE ROLE trf_identity_probe;
        END IF;
      END $$`);
      await pool.query('GRANT trf_identity_probe TO trf_app');
      try {
        // Dentro do TTL, o sucesso cacheado ainda vale...
        await expect(verifyPoolAppIdentity({ cache: true })).resolves.toBe('ok');
        // ...mas expirado, a próxima verificação enxerga a membership nova.
        await new Promise((resolve) => setTimeout(resolve, 300));
        await expect(verifyPoolAppIdentity({ cache: true })).rejects.toThrow(/identidade inválida/);
      } finally {
        await pool.query('REVOKE trf_identity_probe FROM trf_app');
        await pool.query('DROP ROLE IF EXISTS trf_identity_probe');
      }
      // Falha não fica cacheada: corrigida a identidade, volta a passar.
      await expect(verifyPoolAppIdentity({ cache: true })).resolves.toBe('ok');
    } finally {
      delete process.env.APP_IDENTITY_CACHE_TTL_MS;
    }
  });

  it('sem DATABASE_URL_APP: health fallback e poolApp não aponta para o legado', async () => {
    if (poolAppConfigured) return;
    const res = await api().get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.pools).toEqual({ pool: 'ok', poolApp: 'fallback' });
    const options = (poolApp as unknown as { options: { connectionString?: string } }).options;
    expect(options.connectionString).toContain('trf_app_unconfigured');
    expect(options.connectionString).not.toBe(process.env.DATABASE_URL);
  });
});

describe('higiene do callback withTenant', () => {
  it('positivo: contexto presente e transação confirma', async () => {
    const seen = await withTenantOnPool(appPool, storeId, userId, async (client) => {
      const { rows } = await client.query(
        "SELECT current_setting('app.current_store_id', true) AS s, current_setting('app.current_user_id', true) AS u",
      );
      return rows[0];
    });
    expect(seen).toEqual({ s: storeId, u: userId });
  });

  it('COMMIT/ROLLBACK/SET de sessão/set_config(false)/release são recusados', async () => {
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => { await c.query('COMMIT'); }))
      .rejects.toThrow(/callback não pode/);
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => { await c.query('ROLLBACK'); }))
      .rejects.toThrow(/callback não pode/);
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => { await c.query("SET app.current_store_id = 'x'"); }))
      .rejects.toThrow(/callback não pode/);
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => {
      await c.query("SELECT set_config('app.current_store_id', $1, false)", [crypto.randomUUID()]);
    })).rejects.toThrow(/callback não pode/);
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => { c.release(); }))
      .rejects.toThrow(/liberar o client/);
  });

  it('trocar o contexto com set_config local é recusado antes do banco', async () => {
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => {
      await c.query("SELECT set_config('app.current_store_id', $1, true)", [crypto.randomUUID()]);
    })).rejects.toThrow(/callback não pode/);
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => {
      await c.query('/* comentário */ COMMIT');
    })).rejects.toThrow(/callback não pode/);
    await expect(withTenantOnPool(appPool, storeId, userId, async (c) => {
      await c.query('SET LOCAL row_security TO off');
    })).rejects.toThrow(/callback não pode/);
    // Pool continua utilizável e sem contexto vazado.
    const seen = await withTenantOnPool(appPool, storeId, userId, async (c) =>
      (await c.query("SELECT current_setting('app.current_store_id', true) AS s")).rows[0].s);
    expect(seen).toBe(storeId);
  });

  it('client retido após withTenant é revogado (inclusive query/release retidos)', async () => {
    let retained: Parameters<Parameters<typeof withTenantOnPool>[3]>[0] | undefined;
    let retainedQuery: ((...args: unknown[]) => unknown) | undefined;
    let retainedRelease: (() => void) | undefined;
    await withTenantOnPool(appPool, storeId, userId, async (c) => {
      retained = c;
      retainedQuery = c.query as (...args: unknown[]) => unknown;
      retainedRelease = c.release as () => void;
      await c.query('SELECT 1');
    });
    expect(() => retained!.query('SELECT 1')).toThrow(/revogado/);
    expect(() => retainedQuery!('SELECT 1')).toThrow(/revogado/);
    expect(() => retainedRelease!()).toThrow(/revogado/);
    // A conexão voltou ao pool utilizável para uma nova transação com contexto.
    const seen = await withTenantOnPool(appPool, storeId, userId, async (c) =>
      (await c.query("SELECT current_setting('app.current_store_id', true) AS s")).rows[0].s);
    expect(seen).toBe(storeId);
  });
});
