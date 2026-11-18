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
    // da mais recente para a mais antiga; ao criar uma migration reversível, acrescente UMA linha aqui
    const CHAIN: [string, string[]][] = [
      ['012', ['market_freshness_snapshots', 'market_run_metrics']],
      ['011', ['market_feed_rows', 'market_feed_uploads', 'market_feed_configs']],
      ['010', ['market_analyses']],
      ['009', ['credit_ledger', 'credit_wallets', 'credit_settings', 'credit_actions', 'credit_plan_grants']],
      ['008', ['market_alerts', 'market_alert_rules']],
      ['007', ['market_aggregates', 'market_settings']],
      ['006', ['market_sources', 'market_listings']],
      ['005', ['jobs']],
    ];
    const ALL = CHAIN.flatMap(([, t]) => t);
    run();
    expect(await tables()).toEqual(expect.arrayContaining(ALL));
    for (let k = 1; k <= CHAIN.length; k++) {
      if (k === 1) run('--down'); else run('--down', `--steps=${k}`);
      const t = await tables();
      CHAIN.forEach(([, names], i) => { for (const n of names) i < k ? expect(t, `migration ${CHAIN[i][0]} deveria estar desfeita com steps=${k}`).not.toContain(n) : expect(t).toContain(n); });
      expect(t).toContain('users'); // o resto permanece
      run();
      expect(await tables()).toEqual(expect.arrayContaining(ALL));
    }
    // um passo além alcançaria a 004 (sem reversão): recusa e não desfaz nada
    let msg = '';
    try { run('--down', `--steps=${CHAIN.length + 1}`); } catch (e: any) { msg = String(e.stderr ?? e.message); }
    expect(msg).toContain('não é reversível');
    expect(await tables()).toEqual(expect.arrayContaining(['users', ...ALL]));
  }, 420_000);
});
