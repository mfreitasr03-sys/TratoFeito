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
      ['013', []], // só colunas (coberta no teste de colunas abaixo)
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

  it('013 (S0.1): up cria as seis colunas, down remove só elas; FK circular com SET NULL', async () => {
    const COLS = ['market_ingestion_runs.source_as_of', 'market_ingestion_runs.feed_upload_id', 'market_listings.source_as_of', 'market_listings.first_source_as_of', 'market_feed_uploads.regressive', 'market_feed_uploads.prior_reference'];
    const c = new pg.Client({ connectionString: url }); await c.connect();
    const cols = async () => (await c.query("SELECT table_name || '.' || column_name AS n FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('market_ingestion_runs','market_listings','market_feed_uploads')")).rows.map((r) => r.n as string);
    try {
      run();
      expect(await cols()).toEqual(expect.arrayContaining(COLS));
      // dados criados DEPOIS da 013 em um banco só deste teste: não há backfill nem alteração de registros antigos
      const src = (await c.query("INSERT INTO market_sources (code, name, kind) VALUES ('rb-test','RB','partner_feed') RETURNING id")).rows[0].id;
      const usr = (await c.query("INSERT INTO users (email, name, password_hash) VALUES ('rb@test.dev','RB','x') RETURNING id")).rows[0].id;
      const up = (await c.query("INSERT INTO market_feed_uploads (source_id, uploaded_by, filename, sha256, size_bytes, rows_total, rows_staged) VALUES ($1,$2,'a.csv','h',1,1,1) RETURNING id, regressive, prior_reference", [src, usr])).rows[0];
      expect(up.regressive).toBe(false); expect(up.prior_reference).toBeNull(); // default constante; nada estimado
      const runId = (await c.query("INSERT INTO market_ingestion_runs (source_id, status, source_as_of, feed_upload_id) VALUES ($1,'succeeded','2026-11-18',$2) RETURNING id", [src, up.id])).rows[0].id;
      await c.query('UPDATE market_feed_uploads SET run_id = $2 WHERE id = $1', [up.id, runId]); // FK circular: as duas apontam uma para a outra
      // excluir o upload: a execução permanece (referência declarada preservada), só o vínculo vira NULL
      await c.query('DELETE FROM market_feed_uploads WHERE id = $1', [up.id]);
      const r = (await c.query("SELECT source_as_of::text AS d, feed_upload_id FROM market_ingestion_runs WHERE id = $1", [runId])).rows[0];
      expect(r).toEqual({ d: '2026-11-18', feed_upload_id: null });
      // down remove exatamente as seis colunas e nenhuma outra
      const before = await cols();
      run('--down');
      const after = await cols();
      for (const n of COLS) expect(after).not.toContain(n);
      expect(after.length).toBe(before.length - COLS.length);
      run();
      expect(await cols()).toEqual(expect.arrayContaining(COLS));
    } finally { await c.end(); }
  }, 120_000);
});
