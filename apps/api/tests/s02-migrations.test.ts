/**
 * TMIG15 e TMIG16 (S0.2; TEST_STRATEGY, configuração MIG): migrations 015 e 016 num banco descartável PRÓPRIO,
 * `tratofeito_s02_mig_test`, com guard por nome exato. Nunca toca em `tratofeito_test` nem em `tratofeito_rollback_test`.
 *
 * Estado "após a 014" (setup da configuração MIG): o `migrate` não tem "até a NNN", então o setup aplica tudo e desfaz as
 * duas posteriores (016 e 015) com o próprio `migrate:down`, conferindo em `schema_migrations` que a de maior nome é a 014.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const MIG_DB = 'tratofeito_s02_mig_test';
const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!;
const url = (() => { const u = new URL(base); u.pathname = `/${MIG_DB}`; return u.toString(); })();
// Guard por nome exato (TEST_STRATEGY, MIG): só este banco é criado, alterado e apagado por este arquivo.
if (new URL(url).pathname !== `/${MIG_DB}`) throw new Error(`TMIG15/16: banco inesperado ${new URL(url).pathname}`);
const api = path.resolve(__dirname, '..');
const run = (...args: string[]) => execFileSync('npx', ['tsx', 'src/db/migrate.ts', ...args],
  { cwd: api, env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test' }, encoding: 'utf8', stdio: 'pipe' });
/** Executa o migrate esperando falha; devolve a saída de erro e a duração. */
const runFail = (...args: string[]) => {
  const t0 = Date.now();
  try { run(...args); } catch (e: any) { return { failed: true, out: String(e.stderr ?? '') + String(e.stdout ?? ''), ms: Date.now() - t0 }; }
  return { failed: false, out: '', ms: Date.now() - t0 };
};

let c: pg.Client;
const q = async (sql: string, params: unknown[] = []) => (await c.query(sql, params)).rows;
const migrations = async () => (await q('SELECT name FROM schema_migrations ORDER BY name')).map((r) => r.name as string);
const latest = async () => (await migrations()).at(-1);
const tableExists = async (t: string) => (await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`]))[0].ok as boolean;
const colDefs = async (table: string) => (await q(
  `SELECT column_name AS n, data_type AS t, is_nullable AS nul, column_default AS d FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table])).map((r) => [r.n, r.t, r.nul, r.d]);
const jobsCols = async () => (await colDefs('jobs')).map((r) => r[0] as string);
/** Foto das linhas de teste SEM as colunas da 016 (o operador `-` ignora chaves ausentes): serve antes e depois. */
const snapJobs = async () => (await q(
  `SELECT to_jsonb(j) - 'prestart_returns' - 'prestart_error' AS r FROM jobs j WHERE j.type LIKE 't.mig%' ORDER BY j.type, j.id`)).map((r) => r.r);
const toAfter014 = async () => {
  run();
  run('--down', '--steps=2');
  expect(await latest()).toBe('014_job_leases.sql');
};

/** Conferência da 015 em pg_index (SYSTEM_ARCHITECTURE §2.2.1). */
const check015 = async () => {
  const ix = await q(`SELECT x.indisunique, x.indnkeyatts, x.indnatts, x.indpred IS NULL AS nopred, x.indexprs IS NULL AS noexprs,
      x.indisvalid, x.indexrelid,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum) AS cols,
      (SELECT count(*)::int FROM pg_constraint pc WHERE pc.conindid = x.indexrelid) AS constraints,
      am.amname
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_am am ON am.oid = i.relam
    WHERE i.relname = 'jobs_ownership_key_uq' AND x.indrelid = 'public.jobs'::regclass`);
  expect(ix).toHaveLength(1);
  const r = ix[0];
  expect([r.indisunique, r.indnkeyatts, r.indnatts, r.nopred, r.noexprs, r.indisvalid, r.constraints, r.amname])
    .toEqual([true, 3, 3, true, true, true, 0, 'btree']);
  expect(r.cols).toEqual(['id', 'status', 'lease_token']);
  const v = Number((await q(`SELECT current_setting('server_version_num') AS v`))[0].v);
  if (v >= 150000) {
    // a coluna só existe a partir do PostgreSQL 15
    expect((await q(`SELECT indnullsnotdistinct AS n FROM pg_index WHERE indexrelid = $1`, [r.indexrelid]))[0].n).toBe(false);
  }
};

const EVIDENCE_COLS = [
  ['id', 'bigint', 'NO', "nextval('job_prestart_evidence_id_seq'::regclass)"],
  ['job_id', 'uuid', 'NO', null],
  ['job_type', 'text', 'NO', null],
  ['dedup_key', 'text', 'YES', null],
  ['reason', 'text', 'NO', null],
  ['claim_token', 'uuid', 'NO', null],
  ['claimed_at', 'timestamp with time zone', 'YES', null],
  ['attempts', 'integer', 'NO', null],
  ['max_attempts', 'integer', 'NO', null],
  ['prestart_returns', 'integer', 'NO', null],
  ['prestart_error', 'text', 'YES', null],
  ['last_error', 'text', 'YES', null],
  ['job_status_after', 'text', 'NO', null],
  ['recorded_at', 'timestamp with time zone', 'NO', 'clock_timestamp()'],
  ['state', 'text', 'NO', "'pending'::text"],
  ['state_changed_at', 'timestamp with time zone', 'YES', null],
  ['state_changed_by', 'uuid', 'YES', null],
  ['resolution_note', 'text', 'YES', null],
];
const PROBE_COLS = [
  ['worker_id', 'text', 'NO', null],
  ['probed_at', 'timestamp with time zone', 'NO', null],
  ['pause_generation', 'bigint', 'NO', null],
];

/** Conferência da 016 (TEST_STRATEGY, TMIG16). */
const check016 = async () => {
  const jc = (await colDefs('jobs')).filter((r) => r[0] === 'prestart_returns' || r[0] === 'prestart_error');
  expect(jc).toEqual([['prestart_returns', 'integer', 'NO', '0'], ['prestart_error', 'text', 'YES', null]]);
  expect(await colDefs('job_prestart_evidence')).toEqual(EVIDENCE_COLS);
  expect(await colDefs('worker_commit_probe')).toEqual(PROBE_COLS);
  const cons = await q(`SELECT conrelid::regclass::text AS t, contype, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid IN ('public.job_prestart_evidence'::regclass, 'public.worker_commit_probe'::regclass) ORDER BY 1, 2, 3`);
  const defs = cons.map((r) => `${r.t}|${r.contype}|${r.def}`);
  expect(defs).toEqual(expect.arrayContaining([
    'job_prestart_evidence|p|PRIMARY KEY (id)',
    'job_prestart_evidence|u|UNIQUE (job_id, reason, claim_token)',
    'worker_commit_probe|p|PRIMARY KEY (worker_id)',
  ]));
  expect(cons.filter((r) => r.contype === 'c').map((r) => r.def).sort()).toEqual([
    "CHECK ((job_status_after = ANY (ARRAY['queued'::text, 'dead'::text])))",
    "CHECK ((reason = ANY (ARRAY['prestart_limit'::text, 'o14_suspect'::text])))",
    "CHECK ((state = ANY (ARRAY['pending'::text, 'acknowledged'::text, 'resolved_reexecuted'::text, 'resolved_dismissed'::text])))",
  ]);
  expect(cons.filter((r) => r.contype === 'f')).toEqual([]); // sem FK: a evidência sobrevive ao jobs.cleanup
  expect(cons).toHaveLength(6);
  const ix = await q(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'job_prestart_evidence'
    AND indexname = 'job_prestart_evidence_state_recorded_idx'`);
  expect(ix.map((r) => r.indexdef)).toEqual([
    'CREATE INDEX job_prestart_evidence_state_recorded_idx ON public.job_prestart_evidence USING btree (state, recorded_at)']);
};
const absent016 = async () => {
  expect(await tableExists('job_prestart_evidence')).toBe(false);
  expect(await tableExists('worker_commit_probe')).toBe(false);
  expect((await jobsCols()).filter((n) => n.startsWith('prestart_'))).toEqual([]);
};
const absent015 = async () => {
  expect(await q(`SELECT 1 FROM pg_class WHERE relname = 'jobs_ownership_key_uq'`)).toEqual([]);
};

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${MIG_DB}`);
  await admin.query(`CREATE DATABASE ${MIG_DB}`);
  await admin.end();
  c = new pg.Client({ connectionString: url, application_name: 'tf_test_mig' });
  await c.connect();
}, 60_000);
afterAll(async () => {
  await c?.end().catch(() => {});
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${MIG_DB}`);
  await admin.end();
});

describe('TMIG15 — migration 015 (índice jobs_ownership_key_uq)', () => {
  it('up até a 016, conferência em pg_index, down de duas etapas, up de novo; registros anteriores preservados; nunca rejeita', async () => {
    await toAfter014();
    await absent015();
    // registros ANTERIORES à 015 (inclusive vários lease_token nulos e um running com token)
    await q(`INSERT INTO jobs (type, status, attempts) VALUES ('t.mig-a','queued',0), ('t.mig-b','queued',0), ('t.mig-c','dead',5)`);
    await q(`INSERT INTO jobs (type, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at)
      VALUES ('t.mig-d','running',1, gen_random_uuid(), now() + interval '1 minute', now(), now())`);
    const snap0 = await snapJobs();
    expect(snap0).toHaveLength(4);

    run();
    expect((await migrations()).slice(-3)).toEqual(['014_job_leases.sql', '015_jobs_ownership_key.sql', '016_job_prestart_evidence.sql']);
    await check015();
    await check016();
    expect(await snapJobs()).toEqual(snap0);
    // nunca rejeita: várias linhas com lease_token nulo e mesmo status; troca de status; nenhum 23505
    await q(`INSERT INTO jobs (type, status, attempts) VALUES ('t.mig-e','queued',0), ('t.mig-f','queued',0)`);
    await q(`UPDATE jobs SET status = 'running', lease_token = gen_random_uuid() WHERE type = 't.mig-e'`);
    await q(`UPDATE jobs SET status = 'queued', lease_token = NULL WHERE type = 't.mig-e'`);
    await q(`DELETE FROM jobs WHERE type IN ('t.mig-e','t.mig-f')`);

    // down de DUAS etapas (016 e 015): volta ao estado após a 014
    run('--down', '--steps=2');
    expect(await latest()).toBe('014_job_leases.sql');
    await absent015();
    await absent016();
    expect(await snapJobs()).toEqual(snap0);

    run();
    await check015();
    await check016();
    expect(await snapJobs()).toEqual(snap0);
  }, 180_000);

  it('55P03: com escritor aberto em jobs, a 015 desiste em ~5 s, desfaz tudo e não registra nada; depois aplica', async () => {
    await toAfter014();
    const [job] = await q(`INSERT INTO jobs (type) VALUES ('t.mig-lock15') RETURNING id`);
    const holder = new pg.Client({ connectionString: url, application_name: 'tf_test_mig_holder' });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`UPDATE jobs SET last_error = last_error WHERE id = $1`, [job.id]); // ROW EXCLUSIVE: bloqueia o SHARE do CREATE INDEX
      const r = runFail();
      expect(r.failed).toBe(true);
      expect(r.out).toMatch(/Falha na migration 015_jobs_ownership_key\.sql: canceling statement due to lock timeout/);
      expect(r.ms).toBeGreaterThanOrEqual(4500);
      expect(r.ms).toBeLessThan(15_000); // 5 s de lock_timeout + partida do processo tsx
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await holder.end();
    }
    expect(await latest()).toBe('014_job_leases.sql'); // nada registrado: nem a 015 nem a 016
    await absent015();
    await absent016();
    run();
    await check015();
    await check016();
  }, 120_000);

  it('índice avulso com o mesmo nome e sem registro: a 015 falha com 42P07 e não registra nada (sem IF NOT EXISTS)', async () => {
    await toAfter014();
    await q(`CREATE INDEX jobs_ownership_key_uq ON jobs (id)`); // definição errada, criada à mão
    const r = runFail();
    expect(r.failed).toBe(true);
    expect(r.out).toMatch(/Falha na migration 015_jobs_ownership_key\.sql: relation "jobs_ownership_key_uq" already exists/);
    expect(await latest()).toBe('014_job_leases.sql');
    await q(`DROP INDEX jobs_ownership_key_uq`);
    run();
    await check015();
  }, 120_000);
});

describe('TMIG16 — migration 016 (devoluções antes do início, evidência e sentinela da sonda)', () => {
  it('up/down/up; definições, defaults, NOT NULL, CHECK, unicidade e índice; linhas existentes com 0; down remove tabelas e colunas', async () => {
    await toAfter014();
    run();
    run('--down'); // estado após a 015
    expect(await latest()).toBe('015_jobs_ownership_key.sql');
    await absent016();
    await q(`DELETE FROM jobs WHERE type LIKE 't.mig%'`);
    await q(`INSERT INTO jobs (type, status, attempts, last_error) VALUES ('t.mig-old1','queued',2,'falha anterior'), ('t.mig-old2','dead',5,'x')`);
    const snap0 = await snapJobs();
    const colsBefore = await jobsCols();

    run();
    expect(await latest()).toBe('016_job_prestart_evidence.sql');
    await check016();
    // linhas existentes: prestart_returns = 0 e prestart_error nulo (sem backfill); demais colunas intactas
    expect(await q(`SELECT type, prestart_returns, prestart_error FROM jobs WHERE type LIKE 't.mig-old%' ORDER BY type`))
      .toEqual([{ type: 't.mig-old1', prestart_returns: 0, prestart_error: null }, { type: 't.mig-old2', prestart_returns: 0, prestart_error: null }]);
    expect(await snapJobs()).toEqual(snap0);
    await expect(c.query(`UPDATE jobs SET prestart_returns = NULL WHERE type = 't.mig-old1'`)).rejects.toMatchObject({ code: '23502' });

    // evidência: inserção válida com defaults; CHECKs; NOT NULL; unicidade e idempotência
    const ins = `INSERT INTO job_prestart_evidence (job_id, job_type, reason, claim_token, claimed_at, attempts, max_attempts,
      prestart_returns, prestart_error, last_error, job_status_after) VALUES ($1, 't', $2, $3, now(), 1, 5, 6, 'causa', NULL, $4)`;
    const job = '11111111-1111-4111-8111-111111111111';
    const tok = '22222222-2222-4222-8222-222222222222';
    await c.query(ins, [job, 'prestart_limit', tok, 'dead']);
    const [ev] = await q(`SELECT state, recorded_at IS NOT NULL AS rec, state_changed_at, state_changed_by, resolution_note FROM job_prestart_evidence`);
    expect(ev).toEqual({ state: 'pending', rec: true, state_changed_at: null, state_changed_by: null, resolution_note: null });
    await expect(c.query(ins, [job, 'prestart_limit', tok, 'dead'])).rejects.toMatchObject({ code: '23505' });
    expect((await c.query(`${ins} ON CONFLICT (job_id, reason, claim_token) DO NOTHING`, [job, 'prestart_limit', tok, 'dead'])).rowCount).toBe(0);
    await c.query(ins, [job, 'o14_suspect', tok, 'queued']); // mesmo job e token, outro motivo: permitido
    await expect(c.query(ins, [job, 'outro_motivo', tok, 'dead'])).rejects.toMatchObject({ code: '23514' });
    await expect(c.query(ins, [job, 'prestart_limit', '33333333-3333-4333-8333-333333333333', 'running'])).rejects.toMatchObject({ code: '23514' });
    await expect(c.query(`UPDATE job_prestart_evidence SET state = 'closed'`)).rejects.toMatchObject({ code: '23514' });
    for (const s of ['acknowledged', 'resolved_reexecuted', 'resolved_dismissed', 'pending']) await c.query(`UPDATE job_prestart_evidence SET state = $1`, [s]);
    await expect(c.query(`INSERT INTO job_prestart_evidence (job_id, job_type, reason, claim_token, attempts, max_attempts, prestart_returns, job_status_after)
      VALUES ($1, 't', 'prestart_limit', NULL, 1, 5, 6, 'dead')`, [job])).rejects.toMatchObject({ code: '23502' });
    // sentinela da sonda: uma linha por worker, todas as colunas obrigatórias, upsert pela chave
    await q(`INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('w1', now(), 0)`);
    await q(`INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('w1', now(), 9007199254740993)
      ON CONFLICT (worker_id) DO UPDATE SET probed_at = EXCLUDED.probed_at, pause_generation = EXCLUDED.pause_generation`);
    expect(await q(`SELECT worker_id, pause_generation::text AS g FROM worker_commit_probe`)).toEqual([{ worker_id: 'w1', g: '9007199254740993' }]);
    await expect(c.query(`INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('w2', NULL, 1)`)).rejects.toMatchObject({ code: '23502' });
    await expect(c.query(`INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('w2', now(), NULL)`)).rejects.toMatchObject({ code: '23502' });
    await expect(c.query(`INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('w1', now(), 1)`)).rejects.toMatchObject({ code: '23505' });

    // down (uma etapa): remove as duas tabelas e as duas colunas; a 015 permanece; registros anteriores intactos
    run('--down');
    expect(await latest()).toBe('015_jobs_ownership_key.sql');
    await absent016();
    expect(await jobsCols()).toEqual(colsBefore);
    expect(await snapJobs()).toEqual(snap0);
    await check015();

    // up de novo: tabelas vazias (o down apagou as evidências), contadores de volta a 0
    run();
    await check016();
    expect(await q(`SELECT count(*)::int AS n FROM job_prestart_evidence`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT count(*)::int AS n FROM worker_commit_probe`)).toEqual([{ n: 0 }]);
    expect(await q(`SELECT DISTINCT prestart_returns FROM jobs WHERE type LIKE 't.mig-old%'`)).toEqual([{ prestart_returns: 0 }]);
  }, 180_000);

  it('55P03: com FOR KEY SHARE aberto em jobs, a 016 desiste em ~5 s, desfaz tudo e não registra nada; depois aplica', async () => {
    await toAfter014();
    run();
    run('--down'); // estado após a 015
    const [job] = await q(`INSERT INTO jobs (type) VALUES ('t.mig-lock16') RETURNING id`);
    const holder = new pg.Client({ connectionString: url, application_name: 'tf_test_mig_holder' });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM jobs WHERE id = $1 FOR KEY SHARE`, [job.id]); // ROW SHARE: bloqueia o ACCESS EXCLUSIVE
      const r = runFail();
      expect(r.failed).toBe(true);
      expect(r.out).toMatch(/Falha na migration 016_job_prestart_evidence\.sql: canceling statement due to lock timeout/);
      expect(r.ms).toBeGreaterThanOrEqual(4500);
      expect(r.ms).toBeLessThan(15_000); // 5 s de lock_timeout + partida do processo tsx
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await holder.end();
    }
    expect(await latest()).toBe('015_jobs_ownership_key.sql'); // a 016 não ficou registrada
    await absent016(); // nem coluna nem tabela: rollback completo
    await check015();
    run();
    await check016();
  }, 120_000);
});
