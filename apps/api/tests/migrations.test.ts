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

  it('reverte a mais recente, várias, reaplica; migrations anteriores à convenção recusam tudo ou nada', async () => {
    run();
    expect(await tables()).toEqual(expect.arrayContaining(['jobs', 'market_sources', 'market_listings', 'market_aggregates', 'market_settings', 'market_alerts', 'market_alert_rules']));
    run('--down'); // 008
    let t = await tables();
    expect(t).not.toContain('market_alerts');
    expect(t).not.toContain('market_alert_rules');
    expect(t).toContain('market_aggregates');
    run();
    run('--down', '--steps=2'); // 008 e 007
    t = await tables();
    expect(t).not.toContain('market_aggregates');
    expect(t).not.toContain('market_alerts');
    expect(t).toContain('market_sources');
    run();
    run('--down', '--steps=3'); // 008, 007 e 006
    t = await tables();
    expect(t).not.toContain('market_sources');
    expect(t).toContain('jobs');
    expect(t).toContain('users'); // o resto permanece
    run();
    run('--down', '--steps=4'); // 008, 007, 006 e 005
    expect(await tables()).not.toContain('jobs');
    run();
    expect(await tables()).toEqual(expect.arrayContaining(['jobs', 'market_sources', 'market_aggregates', 'market_alerts']));
    // 5 passos alcançariam a 004 (sem reversão): recusa e não desfaz nada
    let msg = '';
    try { run('--down', '--steps=5'); } catch (e: any) { msg = String(e.stderr ?? e.message); }
    expect(msg).toContain('não é reversível');
    expect(await tables()).toEqual(expect.arrayContaining(['users', 'jobs', 'market_sources', 'market_aggregates', 'market_alerts']));
  }, 300_000);
});
