import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Banco descartável próprio: reverter migrations nunca toca o banco compartilhado pelos outros testes.
const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!;
const dbName = 'tratofeito_rollback_test';
const url = (() => { const u = new URL(base); u.pathname = `/${dbName}`; return u.toString(); })();
const api = path.resolve(__dirname, '..');
const run = (...args: string[]) => execFileSync('npx', ['tsx', 'src/db/migrate.ts', ...args], { cwd: api, env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test' }, encoding: 'utf8', stdio: 'pipe' });
const tables = async () => {
  const c = new pg.Client({ connectionString: url }); await c.connect();
  const r = await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
  await c.end(); return r.rows.map((x) => x.table_name as string);
};

describe('migrations reversíveis', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: base }); await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); await admin.query(`CREATE DATABASE ${dbName}`); await admin.end();
  }, 60_000);
  afterAll(async () => {
    const admin = new pg.Client({ connectionString: base }); await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`); await admin.end();
  });

  it('aplica, reverte a mais recente (jobs) e reaplica; as antigas recusam reversão', async () => {
    run();
    expect(await tables()).toEqual(expect.arrayContaining(['jobs', 'job_schedules']));
    run('--down');
    const after = await tables();
    expect(after).not.toContain('jobs');
    expect(after).toContain('users'); // o resto permanece
    run();
    expect(await tables()).toContain('jobs');
    // reverter além do limite da convenção deve falhar de forma explícita, sem alterar nada
    let msg = '';
    try { run('--down', '--steps=2'); } catch (e: any) { msg = String(e.stderr ?? e.message); }
    expect(msg).toContain('não é reversível');
    expect(await tables()).toEqual(expect.arrayContaining(['users', 'jobs'])); // nada foi desfeito pela tentativa recusada
  }, 120_000);
});
