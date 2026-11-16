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
    const ALL = ['jobs', 'market_sources', 'market_listings', 'market_aggregates', 'market_settings', 'market_alerts', 'market_alert_rules', 'credit_ledger', 'credit_wallets'];
    run();
    expect(await tables()).toEqual(expect.arrayContaining(ALL));
    run('--down'); // 009
    let t = await tables();
    for (const x of ['credit_ledger', 'credit_wallets', 'credit_settings', 'credit_actions', 'credit_plan_grants']) expect(t).not.toContain(x);
    expect(t).toContain('market_alerts');
    run();
    run('--down', '--steps=2'); // 009 e 008
    t = await tables();
    expect(t).not.toContain('credit_ledger');
    expect(t).not.toContain('market_alerts');
    expect(t).toContain('market_aggregates');
    run();
    run('--down', '--steps=3'); // 009, 008 e 007
    t = await tables();
    expect(t).not.toContain('market_aggregates');
    expect(t).toContain('market_sources');
    run();
    run('--down', '--steps=4'); // ... e 006
    t = await tables();
    expect(t).not.toContain('market_sources');
    expect(t).toContain('jobs');
    expect(t).toContain('users'); // o resto permanece
    run();
    run('--down', '--steps=5'); // ... e 005
    expect(await tables()).not.toContain('jobs');
    run();
    expect(await tables()).toEqual(expect.arrayContaining(ALL));
    // 6 passos alcançariam a 004 (sem reversão): recusa e não desfaz nada
    let msg = '';
    try { run('--down', '--steps=6'); } catch (e: any) { msg = String(e.stderr ?? e.message); }
    expect(msg).toContain('não é reversível');
    expect(await tables()).toEqual(expect.arrayContaining(['users', ...ALL]));
  }, 300_000);
});
