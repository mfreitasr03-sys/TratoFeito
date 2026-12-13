import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Banco descartável próprio: reverter migrations nunca toca o banco compartilhado pelos outros testes.
const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!;
const dbName = 'tratofeito_rollback_test';
const url = (() => { const u = new URL(base); u.pathname = `/${dbName}`; return u.toString(); })();
const api = path.resolve(__dirname, '..');
// prazo do processo do migrate (MIG-02): uma migration presa num lock mata o processo e falha o teste, em vez de travar a CI
const run = (...args: string[]) => execFileSync('npx', ['tsx', 'src/db/migrate.ts', ...args], { cwd: api, env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test' }, encoding: 'utf8', stdio: 'pipe', timeout: 60_000, killSignal: 'SIGKILL' });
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
      ['020', []], // só colunas/índice de sessions (família C2, coberta por session-reuse.test.ts)
      ['019', ['projects', 'project_targets', 'project_agents', 'agent_requests', 'agent_annotations']], // fundação RLS do B1 (coberta por rls-foundation.test.ts)
      ['018', ['job_reconciliations']], // tabela de registros de reconciliação (coberta pelo TMIG18, s02-migrations.test.ts)
      ['017', []], // só o índice market_runs_job_idx (coberto pelo TMIG17, s02-migrations.test.ts)
      ['016', ['worker_commit_probe', 'job_prestart_evidence']], // colunas de jobs cobertas pelo TMIG16 (s02-migrations.test.ts)
      ['015', []], // só o índice jobs_ownership_key_uq (coberto pelo TMIG15)
      ['014', []], // só colunas e índice (cobertos no teste da 014 abaixo)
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
      run('--down', '--steps=7'); // as mais recentes agora são 020, 019, 018, 017, 016, 015 e 014: desfaz as sete; o passo seguinte desfaz a 013, objeto deste teste
      const before = await cols();
      run('--down');
      const after = await cols();
      for (const n of COLS) expect(after).not.toContain(n);
      expect(after.length).toBe(before.length - COLS.length);
      run();
      expect(await cols()).toEqual(expect.arrayContaining(COLS));
    } finally { await c.end(); }
  }, 120_000);

  it('014 (S0.2): colunas de lease e vínculo run→job, índice parcial, up/down/up, registros anteriores preservados e legados com campos nulos', async () => {
    const c = new pg.Client({ connectionString: url }); await c.connect();
    const defs = async () => (await c.query(
      "SELECT table_name || '.' || column_name AS n, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema='public' AND ((table_name='jobs' AND column_name IN ('lease_token','lease_expires_at','claimed_at')) OR (table_name='market_ingestion_runs' AND column_name IN ('job_id','job_lease_token'))) ORDER BY 1")).rows;
    const allCols = async () => (await c.query("SELECT table_name || '.' || column_name AS n FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('jobs','market_ingestion_runs')")).rows.map((r) => r.n as string);
    const index = async () => (await c.query("SELECT i.indexdef, x.indisvalid FROM pg_indexes i JOIN pg_class k ON k.relname = i.indexname JOIN pg_index x ON x.indexrelid = k.oid WHERE i.indexname = 'jobs_lease_expiry_idx'")).rows;
    // foto das linhas SEM as colunas novas (o operador `-` ignora chaves ausentes): serve antes e depois da 014
    const NEW_JOBS = "- 'lease_token' - 'lease_expires_at' - 'claimed_at'", NEW_RUNS = "- 'job_id' - 'job_lease_token'";
    const snapJobs = async () => (await c.query(`SELECT to_jsonb(j) ${NEW_JOBS} AS r FROM jobs j WHERE j.type LIKE 't.legacy%' ORDER BY j.type`)).rows.map((x) => x.r);
    const snapRuns = async () => (await c.query(`SELECT to_jsonb(r) ${NEW_RUNS} AS r FROM market_ingestion_runs r WHERE r.source_id = (SELECT id FROM market_sources WHERE code = 'lease-test') ORDER BY r.error_code`)).rows.map((x) => x.r);
    // este teste trata da 014: trabalha sempre no estado "após a 014" (017, 016 e 015, posteriores, desfeitas; elas têm o TMIG15/16/17;
    // 017 acrescentada no PR 4, D4-3)
    const upTo014 = () => { run(); run('--down', '--steps=6'); };
    try {
      upTo014();
      // definição: cinco colunas, todas anuláveis e sem default
      const d = await defs();
      expect(d.map((x) => [x.n, x.data_type, x.is_nullable, x.column_default])).toEqual([
        ['jobs.claimed_at', 'timestamp with time zone', 'YES', null],
        ['jobs.lease_expires_at', 'timestamp with time zone', 'YES', null],
        ['jobs.lease_token', 'uuid', 'YES', null],
        ['market_ingestion_runs.job_id', 'uuid', 'YES', null],
        ['market_ingestion_runs.job_lease_token', 'uuid', 'YES', null],
      ]);
      // índice parcial: btree em lease_expires_at, apenas status = 'running', válido
      const ix = await index();
      expect(ix).toHaveLength(1);
      expect(ix[0].indisvalid).toBe(true);
      expect(ix[0].indexdef).toMatch(/ON public\.jobs USING btree \(lease_expires_at\) WHERE \(status = 'running'::text\)/);
      // sem foreign key nas colunas novas de market_ingestion_runs
      const fk = (await c.query("SELECT count(*)::int AS n FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey) WHERE c.conrelid = 'market_ingestion_runs'::regclass AND a.attname IN ('job_id','job_lease_token')")).rows[0].n;
      expect(fk).toBe(0);

      // registros ANTERIORES à 014: desfaz a 014 e cria jobs e execuções no esquema antigo
      const before = await allCols();
      run('--down');
      const old = await allCols();
      expect(old.length).toBe(before.length - 5);
      expect(await defs()).toEqual([]);
      expect(await index()).toEqual([]);
      const src = (await c.query("INSERT INTO market_sources (code, name, kind) VALUES ('lease-test','LT','partner_feed') RETURNING id")).rows[0].id;
      await c.query(`INSERT INTO jobs (type, status, attempts, locked_at, locked_by) VALUES ('t.legacy-running','running',1, now() - interval '1 hour','morto')`);
      await c.query(`INSERT INTO jobs (type, status, attempts, dedup_key) VALUES ('t.legacy-queued','queued',0,'legacy-k')`);
      await c.query(`INSERT INTO jobs (type, status, attempts, max_attempts, finished_at, last_error) VALUES ('t.legacy-dead','dead',5,5, now(),'boom')`);
      await c.query(`INSERT INTO market_ingestion_runs (source_id, status, error_code) VALUES ($1,'succeeded','a-ok'), ($1,'failed','b-stale'), ($1,'running','c-run')`, [src]);
      const jobs0 = await snapJobs(); const runs0 = await snapRuns();
      expect(jobs0).toHaveLength(3); expect(runs0).toHaveLength(3);

      // up: registros preservados idênticos; campos novos NULL (sem backfill)
      upTo014();
      expect(await snapJobs()).toEqual(jobs0);
      expect(await snapRuns()).toEqual(runs0);
      const nj = (await c.query("SELECT count(*)::int AS n FROM jobs WHERE type LIKE 't.legacy%' AND lease_token IS NULL AND lease_expires_at IS NULL AND claimed_at IS NULL")).rows[0].n;
      const nr = (await c.query("SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1 AND job_id IS NULL AND job_lease_token IS NULL", [src])).rows[0].n;
      expect(nj).toBe(3); expect(nr).toBe(3);
      expect(await defs()).toHaveLength(5);
      expect(await index()).toHaveLength(1);
      // o índice parcial só contém jobs 'running' (o legado 'running' sem lease entra; os demais não)
      const inIdx = (await c.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'running'")).rows[0].n;
      expect(inIdx).toBeGreaterThanOrEqual(1);

      // down de novo: remove só as cinco colunas e o índice; registros intactos; e up outra vez
      run('--down');
      expect(await defs()).toEqual([]);
      expect(await index()).toEqual([]);
      expect(await allCols()).toEqual(expect.arrayContaining(old));
      expect((await allCols()).length).toBe(old.length);
      expect(await snapJobs()).toEqual(jobs0);
      expect(await snapRuns()).toEqual(runs0);
      upTo014();
      expect(await defs()).toHaveLength(5);
      expect(await index()).toHaveLength(1);
      expect(await snapJobs()).toEqual(jobs0);
      expect(await snapRuns()).toEqual(runs0);
    } finally { await c.end(); }
  }, 180_000);
});
