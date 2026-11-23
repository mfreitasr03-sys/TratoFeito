/**
 * S0.2 PR 2b — prefixo reservado `tfp1:` no boot: TID1 (worker), TID2 (API) e TID4 (CLIs). TID3 é do PR 4 (L2).
 *
 * Cada caso sobe o processo real (`tsx`) como processo filho, contra um banco descartável próprio
 * (`tratofeito_s02_tid_test`), e confere o código de saída 1, a mensagem de violação e a ausência de qualquer escrita
 * (`schema_migrations` continua inexistente: nem o `CREATE TABLE IF NOT EXISTS` do `migrate()` rodou).
 * O caso do servidor (`ALTER ROLE … IN DATABASE … SET application_name`) vale só para o banco descartável e é
 * revertido no fim, com conferência em `pg_db_role_setting`. A URL e a senha nunca vão para a saída dos testes.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';

const TID_DB = 'tratofeito_s02_tid_test';
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
let admin: pg.Client;
let role: string;

function tidUrl(query = ''): string {
  const u = new URL(process.env.DATABASE_URL!);
  u.pathname = `/${TID_DB}`;
  u.search = query;
  return u.toString();
}

interface Run { code: number | null; stdout: string; stderr: string }

function run(script: string, env: Record<string, string | undefined>): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [tsxCli, script], {
      cwd: apiDir,
      env: { ...process.env, PORT: '0', PLATFORM_ADMIN_EMAIL: 'tid@example.test', PLATFORM_ADMIN_PASSWORD: 'tid-nao-usada-123', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, stdout, stderr }); });
  });
}

const tableExists = async (name: string) => {
  const c = new pg.Client({ connectionString: tidUrl() });
  await c.connect();
  try { return (await c.query('SELECT to_regclass($1) IS NOT NULL AS e', [`public.${name}`])).rows[0].e as boolean; } finally { await c.end(); }
};

const roleSettingCount = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
  JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2`, [role, TID_DB])).rows[0].n as number;

beforeAll(async () => {
  admin = await adminClient();
  role = (await admin.query('SELECT current_user AS u')).rows[0].u;
  await admin.query(`DROP DATABASE IF EXISTS ${TID_DB}`);
  await admin.query(`CREATE DATABASE ${TID_DB}`);
}, 60_000);
afterAll(async () => {
  await admin.query(`ALTER ROLE "${role}" IN DATABASE ${TID_DB} RESET application_name`).catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${TID_DB} WITH (FORCE)`);
  await admin.end();
}, 60_000);

const ENV_CASES: [string, Record<string, string | undefined>][] = [
  ['PGAPPNAME', { PGAPPNAME: 'tfp1:x', DATABASE_URL: tidUrl() }],
  ['application_name da URL', { DATABASE_URL: tidUrl('application_name=tfp1%3Ax') }],
  ['fallback_application_name da URL', { DATABASE_URL: tidUrl('fallback_application_name=tfp1%3Ax') }],
  ['PGOPTIONS com application_name', { PGOPTIONS: '-c application_name=qualquer', DATABASE_URL: tidUrl() }],
  ['options da URL com application_name', { DATABASE_URL: tidUrl('options=-c%20application_name%3Dqualquer') }],
];

const SCRIPTS = { server: 'src/server.ts', worker: 'src/worker.ts', migrate: 'src/db/migrate.ts', seed: 'src/db/seed.ts', bootstrap: 'src/db/bootstrap-admin.ts' } as const;

function expectRefusedByEnv(r: Run) {
  expect(r.code).toBe(1);
  expect(r.stderr).toMatch(/prefixo reservado tfp1:/);
  expect(r.stdout + r.stderr).not.toMatch(/Trato Feito API em|worker iniciado|migration aplicada/);
  expect(r.stdout + r.stderr).not.toContain(new URL(process.env.DATABASE_URL!).password || '\u0000');
}

describe('TID2 — API: os cinco casos de config/env.ts', () => {
  for (const [name, env] of ENV_CASES) {
    it(name, async () => {
      expectRefusedByEnv(await run(SCRIPTS.server, env));
      expect(await tableExists('schema_migrations')).toBe(false);
    }, 40_000);
  }
});

describe('TID1 — worker: os cinco casos de config/env.ts', () => {
  for (const [name, env] of ENV_CASES) {
    it(name, async () => {
      expectRefusedByEnv(await run(SCRIPTS.worker, env));
      expect(await tableExists('job_schedules')).toBe(false);
    }, 40_000);
  }
});

describe('TID4 — CLIs: um caso de config/env.ts em cada', () => {
  for (const k of ['migrate', 'seed', 'bootstrap'] as const) {
    it(k, async () => {
      expectRefusedByEnv(await run(SCRIPTS[k], ENV_CASES[0][1]));
      expect(await tableExists('schema_migrations')).toBe(false);
    }, 40_000);
  }
});

describe('TID1, TID2, TID4 — sexto caso: ALTER ROLE … IN DATABASE … SET application_name (só no servidor)', () => {
  it('API, worker, migrate, seed e bootstrap-admin saem com 1 antes de qualquer escrita; reversão conferida', async () => {
    try {
      await admin.query(`ALTER ROLE "${role}" IN DATABASE ${TID_DB} SET application_name = 'tfp1:x'`);
      expect(await roleSettingCount()).toBe(1);
      const results = await Promise.all(Object.entries(SCRIPTS).map(async ([k, s]) => [k, await run(s, { DATABASE_URL: tidUrl() })] as const));
      for (const [k, r] of results) {
        expect(r.code, k).toBe(1);
        expect(r.stdout + r.stderr, `${k}: ${(r.stdout + r.stderr).replace(/postgres(ql)?:\/\/[^\s"]*/g, '<url>').slice(-800)}`).toMatch(/application_name efetivo começa com o prefixo reservado tfp1:/);
        expect(r.stdout + r.stderr, k).not.toMatch(/Trato Feito API em|worker iniciado|migration aplicada/);
      }
    } finally {
      await admin.query(`ALTER ROLE "${role}" IN DATABASE ${TID_DB} RESET application_name`);
    }
    expect(await roleSettingCount(), 'a reversão do ALTER ROLE precisa se confirmar').toBe(0);
    expect(await tableExists('schema_migrations')).toBe(false);
    expect(await tableExists('job_schedules')).toBe(false);
  }, 90_000);

  it('controle positivo: sem o prefixo, o CLI de migrate aplica normalmente', async () => {
    const r = await run(SCRIPTS.migrate, { DATABASE_URL: tidUrl() });
    expect(r.code).toBe(0);
    expect(await tableExists('schema_migrations')).toBe(true);
  }, 90_000);
});
