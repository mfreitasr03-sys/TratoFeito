/**
 * TMIG15, TMIG16, TMIG17 e TMIG18 (S0.2; TEST_STRATEGY, configuração MIG): migrations 015, 016, 017 e 018 num banco
 * descartável PRÓPRIO, `tratofeito_s02_mig_test`, com guard por nome exato. Nunca toca em `tratofeito_test` nem em
 * `tratofeito_rollback_test`.
 *
 * Estado "após a 014" (setup da configuração MIG): o `migrate` não tem "até a NNN", então o setup aplica tudo e desfaz as
 * posteriores (018, 017, 016 e 015; a 017 é do PR 4, a 018 do PR 6) com o próprio `migrate:down`, conferindo em
 * `schema_migrations` que a de maior nome é a 014.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const MIG_DB = 'tratofeito_s02_mig_test';
const base = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL!;
const url = (() => { const u = new URL(base); u.pathname = `/${MIG_DB}`; return u.toString(); })();
// Guard por nome exato (TEST_STRATEGY, MIG): só este banco é criado, alterado e apagado por este arquivo.
if (new URL(url).pathname !== `/${MIG_DB}`) throw new Error(`TMIG15/16/17/18: banco inesperado ${new URL(url).pathname}`);
const api = path.resolve(__dirname, '..');
/**
 * Prazo do processo do migrate (MIG-02): uma execução normal leva poucos segundos e a desistência por lock_timeout ~5 s; uma
 * migration sem o lock_timeout esperado ficaria esperando o lock para sempre. O processo filho é morto (SIGKILL) ao fim do prazo,
 * e o teste falha com a marca MIGRATE_TIMEOUT, em vez de travar a CI.
 */
const MIGRATE_TIMEOUT_MS = 60_000;
const run = (...args: string[]) => execFileSync('npx', ['tsx', 'src/db/migrate.ts', ...args],
  { cwd: api, env: { ...process.env, DATABASE_URL: url, NODE_ENV: 'test' }, encoding: 'utf8', stdio: 'pipe',
    timeout: MIGRATE_TIMEOUT_MS, killSignal: 'SIGKILL' });
/** Executa o migrate esperando falha; devolve a saída de erro e a duração. */
const runFail = (...args: string[]) => {
  const t0 = Date.now();
  try { run(...args); } catch (e: any) {
    const timedOut = e.code === 'ETIMEDOUT' || e.signal === 'SIGKILL';
    return { failed: true, out: (timedOut ? 'MIGRATE_TIMEOUT ' : '') + String(e.stderr ?? '') + String(e.stdout ?? ''), ms: Date.now() - t0 };
  }
  return { failed: false, out: '', ms: Date.now() - t0 };
};

let c: pg.Client;
const MIG_DIR = path.join(api, 'src', 'db', 'migrations');
/**
 * SQLSTATE produzido pelo arquivo da migration executado numa transação própria, sempre desfeita (MIG-08): confere o código do
 * erro sem depender do idioma das mensagens do servidor (o `migrate` embrulha o erro e descarta o SQLSTATE).
 */
const sqlStateOf = async (file: string): Promise<string | null> => {
  const t = new pg.Client({ connectionString: url, application_name: 'tf_test_mig_sqlstate' });
  await t.connect();
  try {
    await t.query('BEGIN');
    // salvaguarda contra espera indefinida; o SET LOCAL lock_timeout do próprio arquivo prevalece quando existe
    await t.query(`SET LOCAL lock_timeout = '30s'`);
    await t.query(fs.readFileSync(path.join(MIG_DIR, file), 'utf8'));
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? 'sem-código';
  } finally {
    await t.query('ROLLBACK').catch(() => {});
    await t.end();
  }
};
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
// Com as posteriores, o estado "após a 014" exige desfazer cinco migrations (019, 018, 017, 016, 015).
const toAfter014 = async () => {
  run();
  run('--down', '--steps=6');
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
  // MIG-08: só os tipos de constraint que a 016 cria (p, u, c, f); o PostgreSQL 18 também cataloga NOT NULL ('n')
  const cons = await q(`SELECT conrelid::regclass::text AS t, contype, pg_get_constraintdef(oid) AS def,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(conkey) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = conrelid AND a.attnum = k.attnum) AS cols
    FROM pg_constraint WHERE contype IN ('p', 'u', 'c', 'f')
      AND conrelid IN ('public.job_prestart_evidence'::regclass, 'public.worker_commit_probe'::regclass) ORDER BY 1, 2, 3`);
  const keys = cons.filter((r) => r.contype === 'p' || r.contype === 'u').map((r) => `${r.t}|${r.contype}|${r.cols.join(',')}`).sort();
  expect(keys).toEqual([
    'job_prestart_evidence|p|id',
    'job_prestart_evidence|u|job_id,reason,claim_token',
    'worker_commit_probe|p|worker_id',
  ]);
  // CHECKs: um por coluna, sobre a coluna certa e com exatamente os valores permitidos (o comportamento é conferido por 23514 no teste)
  const checks = cons.filter((r) => r.contype === 'c');
  expect(checks.map((r) => r.cols.join(',')).sort()).toEqual(['job_status_after', 'reason', 'state']);
  const literals = (def: string) => [...def.matchAll(/'([^']*)'/g)].map((m) => m[1]).sort();
  const allowed: Record<string, string[]> = {
    job_status_after: ['dead', 'queued'],
    reason: ['o14_suspect', 'prestart_limit'],
    state: ['acknowledged', 'pending', 'resolved_dismissed', 'resolved_reexecuted'],
  };
  for (const r of checks) expect(literals(r.def), r.cols[0]).toEqual(allowed[r.cols[0]]);
  expect(cons.filter((r) => r.contype === 'f')).toEqual([]); // sem FK: a evidência sobrevive ao jobs.cleanup
  expect(cons).toHaveLength(6);
  // índice (state, recorded_at): conferido no catálogo, sem depender do texto de pg_indexes
  const ix = await q(`SELECT x.indisunique, x.indpred IS NULL AS nopred, x.indexprs IS NULL AS noexprs, x.indisvalid, am.amname,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum) AS cols
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_am am ON am.oid = i.relam
    WHERE i.relname = 'job_prestart_evidence_state_recorded_idx' AND x.indrelid = 'public.job_prestart_evidence'::regclass`);
  expect(ix.map((r) => [r.cols, r.indisunique, r.nopred, r.noexprs, r.indisvalid, r.amname]))
    .toEqual([[['state', 'recorded_at'], false, true, true, true, 'btree']]);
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
  it('up até a 016, conferência em pg_index, down até a 014, up de novo; registros anteriores preservados; nunca rejeita', async () => {
    await toAfter014();
    await absent015();
    // registros ANTERIORES à 015 (inclusive vários lease_token nulos e um running com token)
    await q(`INSERT INTO jobs (type, status, attempts) VALUES ('t.mig-a','queued',0), ('t.mig-b','queued',0), ('t.mig-c','dead',5)`);
    await q(`INSERT INTO jobs (type, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at)
      VALUES ('t.mig-d','running',1, gen_random_uuid(), now() + interval '1 minute', now(), now())`);
    const snap0 = await snapJobs();
    expect(snap0).toHaveLength(4);

    run();
    expect((await migrations()).slice(-7)).toEqual(['014_job_leases.sql', '015_jobs_ownership_key.sql', '016_job_prestart_evidence.sql', '017_market_runs_job_idx.sql', '018_job_reconciliations.sql', '019_b1_rls_foundation.sql', '020_session_family.sql']);
    await check015();
    await check016();
    expect(await snapJobs()).toEqual(snap0);
    // nunca rejeita: várias linhas com lease_token nulo e mesmo status; troca de status; nenhum 23505
    await q(`INSERT INTO jobs (type, status, attempts) VALUES ('t.mig-e','queued',0), ('t.mig-f','queued',0)`);
    await q(`UPDATE jobs SET status = 'running', lease_token = gen_random_uuid() WHERE type = 't.mig-e'`);
    await q(`UPDATE jobs SET status = 'queued', lease_token = NULL WHERE type = 't.mig-e'`);
    await q(`DELETE FROM jobs WHERE type IN ('t.mig-e','t.mig-f')`);

    // down de CINCO etapas (019, 018, 017, 016 e 015): volta ao estado após a 014
    run('--down', '--steps=6');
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
      expect(r.out).not.toMatch(/MIGRATE_TIMEOUT/);
      expect(r.out).toMatch(/Falha na migration 015_jobs_ownership_key\.sql: /);
      expect(await sqlStateOf('015_jobs_ownership_key.sql')).toBe('55P03'); // o mesmo bloqueio, SQLSTATE sem depender do idioma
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
    expect(r.out).toMatch(/Falha na migration 015_jobs_ownership_key\.sql: .*jobs_ownership_key_uq/);
    expect(await sqlStateOf('015_jobs_ownership_key.sql')).toBe('42P07');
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
    run('--down', '--steps=5'); // estado após a 015 (desfaz a 020, a 019, a 018, a 017 e a 016)
    expect(await latest()).toBe('015_jobs_ownership_key.sql');
    await absent016();
    await q(`DELETE FROM jobs WHERE type LIKE 't.mig%'`);
    await q(`INSERT INTO jobs (type, status, attempts, last_error) VALUES ('t.mig-old1','queued',2,'falha anterior'), ('t.mig-old2','dead',5,'x')`);
    const snap0 = await snapJobs();
    const colsBefore = await jobsCols();

    run();
    expect((await migrations()).slice(-5)).toEqual(['016_job_prestart_evidence.sql', '017_market_runs_job_idx.sql', '018_job_reconciliations.sql', '019_b1_rls_foundation.sql', '020_session_family.sql']); // 017, 018, 019 e 020 vêm junto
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

    // down da 016 (com a 017, a 018 e a 019 posteriores, quatro etapas): remove as duas tabelas e as duas colunas;
    // a 015 permanece; registros anteriores intactos
    run('--down', '--steps=5');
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
    run('--down', '--steps=5'); // estado após a 015 (desfaz a 020, a 019, a 018, a 017 e a 016)
    const [job] = await q(`INSERT INTO jobs (type) VALUES ('t.mig-lock16') RETURNING id`);
    const holder = new pg.Client({ connectionString: url, application_name: 'tf_test_mig_holder' });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT id FROM jobs WHERE id = $1 FOR KEY SHARE`, [job.id]); // ROW SHARE: bloqueia o ACCESS EXCLUSIVE
      const r = runFail();
      expect(r.failed).toBe(true);
      expect(r.out).not.toMatch(/MIGRATE_TIMEOUT/);
      expect(r.out).toMatch(/Falha na migration 016_job_prestart_evidence\.sql: /);
      expect(await sqlStateOf('016_job_prestart_evidence.sql')).toBe('55P03'); // o mesmo bloqueio, SQLSTATE sem depender do idioma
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

/** Conferência da 017 em pg_index: btree não único, uma coluna (job_id), sem predicado, sem expressões, sem constraint. */
const check017 = async () => {
  const ix = await q(`SELECT x.indisunique, x.indnkeyatts, x.indnatts, x.indpred IS NULL AS nopred, x.indexprs IS NULL AS noexprs,
      x.indisvalid,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum) AS cols,
      (SELECT count(*)::int FROM pg_constraint pc WHERE pc.conindid = x.indexrelid) AS constraints,
      am.amname
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_am am ON am.oid = i.relam
    WHERE i.relname = 'market_runs_job_idx' AND x.indrelid = 'public.market_ingestion_runs'::regclass`);
  expect(ix).toHaveLength(1);
  const r = ix[0];
  expect([r.indisunique, r.indnkeyatts, r.indnatts, r.nopred, r.noexprs, r.indisvalid, r.constraints, r.amname])
    .toEqual([false, 1, 1, true, true, true, 0, 'btree']);
  expect(r.cols).toEqual(['job_id']);
};
const absent017 = async () => {
  expect(await q(`SELECT 1 FROM pg_class WHERE relname = 'market_runs_job_idx'`)).toEqual([]);
};
/** Foto das runs de teste (todas as colunas): a 017 não muda dados. */
const snapRuns = async () => (await q(
  `SELECT to_jsonb(r) AS r FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id WHERE s.code LIKE 'mig17%' ORDER BY r.started_at, r.id`)).map((x) => x.r);
/** Estado "após a 016": tudo aplicado e a 017, a 018 e a 019 desfeitas. */
const toAfter016 = async () => {
  run();
  run('--down', '--steps=4');
  expect(await latest()).toBe('016_job_prestart_evidence.sql');
};
/** Estado "após a 017": tudo aplicado e a 018 e a 019 desfeitas. */
const toAfter017 = async () => {
  run();
  run('--down', '--steps=3');
  expect(await latest()).toBe('017_market_runs_job_idx.sql');
};

describe('TMIG17 — migration 017 (índice market_runs_job_idx; PR 4, H1)', () => {
  it('up/down/up; conferência em pg_index; não rejeita linha (job_id nulo e repetido); dados intactos; down remove só o índice', async () => {
    await toAfter016();
    await absent017();
    await q(`DELETE FROM market_ingestion_runs WHERE source_id IN (SELECT id FROM market_sources WHERE code LIKE 'mig17%')`);
    await q(`DELETE FROM market_sources WHERE code LIKE 'mig17%'`);
    const [src] = await q(`INSERT INTO market_sources (code, name, kind) VALUES ('mig17-a','M17','partner_feed') RETURNING id`);
    const job = '00000000-0000-4000-8000-000000000017';
    // registros ANTERIORES à 017: caminho D (job_id nulo) e duas runs terminadas do mesmo job (o índice não é único)
    await q(`INSERT INTO market_ingestion_runs (source_id, status, finished_at, error_code) VALUES ($1, 'failed', now(), 'stale')`, [src.id]);
    await q(`INSERT INTO market_ingestion_runs (source_id, status, finished_at, job_id, job_lease_token)
      VALUES ($1, 'failed', now(), $2, gen_random_uuid()), ($1, 'succeeded', now(), $2, gen_random_uuid())`, [src.id, job]);
    const snap0 = await snapRuns();
    expect(snap0).toHaveLength(3);

    run();
    expect(await latest()).toBe('020_session_family.sql'); // a 018, a 019 e a 020 vêm junto com a 017
    await check017();
    expect(await snapRuns()).toEqual(snap0);
    // nunca rejeita: mais uma run do mesmo job e outra com job_id nulo
    const extra = await q(`INSERT INTO market_ingestion_runs (source_id, status, finished_at, job_id, job_lease_token)
      VALUES ($1, 'failed', now(), $2, gen_random_uuid()), ($1, 'failed', now(), NULL, NULL) RETURNING id`, [src.id, job]);
    expect((await q(`SELECT count(*)::int AS n FROM market_ingestion_runs WHERE job_id = $1`, [job]))[0].n).toBe(3);
    await q(`DELETE FROM market_ingestion_runs WHERE id = ANY($1::uuid[])`, [extra.map((x) => x.id)]);
    expect(await snapRuns()).toEqual(snap0);

    // down de TRÊS etapas (019, 018 e 017): remove a 019, a 018 e só o índice; a 016 permanece; dados intactos
    run('--down', '--steps=4');
    expect(await latest()).toBe('016_job_prestart_evidence.sql');
    await absent017();
    await check016();
    expect(await snapRuns()).toEqual(snap0);

    run();
    await check017();
    expect(await snapRuns()).toEqual(snap0);
  }, 180_000);

  it('55P03: com escritor aberto em market_ingestion_runs, a 017 desiste em ~5 s, desfaz tudo e não registra nada; depois aplica', async () => {
    await toAfter016();
    await q(`DELETE FROM market_ingestion_runs WHERE source_id IN (SELECT id FROM market_sources WHERE code LIKE 'mig17%')`);
    await q(`DELETE FROM market_sources WHERE code LIKE 'mig17%'`);
    const [src] = await q(`INSERT INTO market_sources (code, name, kind) VALUES ('mig17-lock','M17L','partner_feed') RETURNING id`);
    const [r0] = await q(`INSERT INTO market_ingestion_runs (source_id, status, finished_at) VALUES ($1, 'failed', now()) RETURNING id`, [src.id]);
    const holder = new pg.Client({ connectionString: url, application_name: 'tf_test_mig_holder' });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`UPDATE market_ingestion_runs SET error_message = error_message WHERE id = $1`, [r0.id]); // ROW EXCLUSIVE: bloqueia o SHARE do CREATE INDEX
      const r = runFail();
      expect(r.failed).toBe(true);
      expect(r.out).not.toMatch(/MIGRATE_TIMEOUT/);
      expect(r.out).toMatch(/Falha na migration 017_market_runs_job_idx\.sql: /);
      expect(await sqlStateOf('017_market_runs_job_idx.sql')).toBe('55P03'); // o mesmo bloqueio, SQLSTATE sem depender do idioma
      expect(r.ms).toBeGreaterThanOrEqual(4500);
      expect(r.ms).toBeLessThan(15_000); // 5 s de lock_timeout + partida do processo tsx
    } finally {
      await holder.query('ROLLBACK').catch(() => {});
      await holder.end();
    }
    expect(await latest()).toBe('016_job_prestart_evidence.sql'); // a 017 não ficou registrada
    await absent017();
    run();
    await check017();
  }, 120_000);

  it('índice avulso com o mesmo nome e sem registro: a 017 falha com 42P07 e não registra nada (sem IF NOT EXISTS)', async () => {
    await toAfter016();
    await q(`CREATE INDEX market_runs_job_idx ON market_ingestion_runs (source_id)`); // definição errada, criada à mão
    const r = runFail();
    expect(r.failed).toBe(true);
    expect(r.out).toMatch(/Falha na migration 017_market_runs_job_idx\.sql: .*market_runs_job_idx/);
    expect(await sqlStateOf('017_market_runs_job_idx.sql')).toBe('42P07');
    expect(await latest()).toBe('016_job_prestart_evidence.sql');
    await q(`DROP INDEX market_runs_job_idx`);
    run();
    await check017();
  }, 120_000);
});

/** Conferência da 018 (TEST_STRATEGY, TMIG18): colunas, defaults, PK sem FK e índice (estado, detected_at). */
const REC_COLS = [
  ['job_id', 'uuid', 'NO', null],
  ['job_type', 'text', 'NO', null],
  ['source_code', 'text', 'YES', null],
  ['attempts', 'integer', 'NO', null],
  ['max_attempts', 'integer', 'NO', null],
  ['claimed_at', 'timestamp with time zone', 'YES', null],
  ['finished_at', 'timestamp with time zone', 'YES', null],
  ['last_error', 'text', 'YES', null],
  ['categoria', 'text', 'NO', null],
  ['confirmed_run_ids', 'ARRAY', 'NO', "'{}'::uuid[]"],
  ['final_run_id', 'uuid', 'YES', null],
  ['upload_coerente', 'boolean', 'NO', null],
  ['detected_at', 'timestamp with time zone', 'NO', 'clock_timestamp()'],
  ['estado', 'text', 'NO', "'pendente'::text"],
  ['resolucao', 'text', 'YES', null],
  ['resolvido_por', 'uuid', 'YES', null],
  ['resolvido_em', 'timestamp with time zone', 'YES', null],
  ['nota', 'text', 'YES', null],
];
const check018 = async () => {
  expect(await colDefs('job_reconciliations')).toEqual(REC_COLS);
  const pk = await q(`SELECT conname FROM pg_constraint WHERE conrelid = 'public.job_reconciliations'::regclass AND contype = 'p'`);
  expect(pk).toEqual([{ conname: 'job_reconciliations_pkey' }]);
  // sem FK para jobs: o registro sobrevive ao job apagado (a 018 não cria nenhuma FK)
  expect(await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'public.job_reconciliations'::regclass AND contype = 'f'`)).toEqual([{ n: 0 }]);
  const ix = await q(`SELECT x.indisunique,
      (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum) AS cols,
      am.amname
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid JOIN pg_am am ON am.oid = i.relam
    WHERE i.relname = 'job_reconciliations_estado_detected_idx' AND x.indrelid = 'public.job_reconciliations'::regclass`);
  expect(ix).toEqual([{ indisunique: false, cols: ['estado', 'detected_at'], amname: 'btree' }]);
};
const absent018 = async () => {
  expect(await tableExists('job_reconciliations')).toBe(false);
};

describe('TMIG18 — migration 018 (registro persistente job_reconciliations; PR 6)', () => {
  it('up/down/up; definições, defaults, NOT NULL, CHECKs, PK sem FK e índice; down destrutivo (apaga os registros)', async () => {
    await toAfter017();
    await absent018();
    run();
    expect(await latest()).toBe('020_session_family.sql'); // a 019 e a 020 vêm junto com a 018
    await check018();

    // inserção válida com defaults; CHECKs de estado/resolução; NOT NULL; unicidade e idempotência
    const job = '44444444-4444-4444-8444-444444444444';
    const ins = `INSERT INTO job_reconciliations (job_id, job_type, source_code, attempts, max_attempts, claimed_at, finished_at, last_error, categoria, confirmed_run_ids, final_run_id, upload_coerente)
      VALUES ($1, 'market.ingest', 'fonte-mig18', 5, 5, now(), now(), 'lease_lost', 'RC-1', ARRAY['55555555-5555-4555-8555-555555555555'::uuid], '55555555-5555-4555-8555-555555555555', true)`;
    await c.query(ins, [job]);
    const [rec] = await q(`SELECT estado, detected_at IS NOT NULL AS det, confirmed_run_ids, resolucao, resolvido_em, nota FROM job_reconciliations`);
    expect(rec).toEqual({ estado: 'pendente', det: true, confirmed_run_ids: ['55555555-5555-4555-8555-555555555555'], resolucao: null, resolvido_em: null, nota: null });
    await expect(c.query(ins, [job])).rejects.toMatchObject({ code: '23505' }); // PK por job: um registro por job
    expect((await c.query(`${ins} ON CONFLICT (job_id) DO NOTHING`, [job])).rowCount).toBe(0);
    const bad = async (sql: string, params: unknown[]) => { await expect(c.query(sql, params)).rejects.toMatchObject({ code: '23514' }); };
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-3', true)`, []);
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, estado) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, 'fechado')`, []);
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, resolucao) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, 'encerrado')`, []); // resolução sem resolvido
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, resolvido_em) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, now())`, []);
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, nota) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, 'n')`, []);
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, resolvido_por) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, '66666666-6666-4666-8666-666666666666')`, []); // autor sem resolvido
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, estado) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, 'resolvido')`, []); // resolvido sem os quatro
    await bad(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente, resolucao) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', true, 'outra')`, []);
    await expect(c.query(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente) VALUES (gen_random_uuid(), NULL, 5, 5, 'RC-1', true)`)).rejects.toMatchObject({ code: '23502' });
    await expect(c.query(`INSERT INTO job_reconciliations (job_id, job_type, attempts, max_attempts, categoria, upload_coerente) VALUES (gen_random_uuid(), 'market.ingest', 5, 5, 'RC-1', NULL)`)).rejects.toMatchObject({ code: '23502' });
    // resolução completa válida (os quatro campos juntos)
    await c.query(`UPDATE job_reconciliations SET estado = 'resolvido', resolucao = 'encerrado', resolvido_por = '66666666-6666-4666-8666-666666666666', resolvido_em = now(), nota = 'trabalho confirmado' WHERE job_id = $1`, [job]);
    expect((await q(`SELECT estado FROM job_reconciliations`))).toEqual([{ estado: 'resolvido' }]);

    // down de DUAS etapas (019 e 018): remove as tabelas (e os registros — destrutivo, exportar antes, ver DEPLOYMENT); a 017 permanece
    run('--down', '--steps=3');
    expect(await latest()).toBe('017_market_runs_job_idx.sql');
    await absent018();

    run();
    await check018();
    expect(await q(`SELECT count(*)::int AS n FROM job_reconciliations`)).toEqual([{ n: 0 }]); // tabela vazia: o down apagou o registro
  }, 180_000);

  it('tabela avulsa com o mesmo nome e sem registro: a 018 falha com 42P07 e não registra nada (sem IF NOT EXISTS)', async () => {
    await toAfter017();
    await q(`CREATE TABLE job_reconciliations (id int)`); // definição errada, criada à mão
    const r = runFail();
    expect(r.failed).toBe(true);
    expect(r.out).toMatch(/Falha na migration 018_job_reconciliations\.sql: .*job_reconciliations/);
    expect(await sqlStateOf('018_job_reconciliations.sql')).toBe('42P07');
    expect(await latest()).toBe('017_market_runs_job_idx.sql');
    await q(`DROP TABLE job_reconciliations`);
    run();
    await check018();
  }, 120_000);
});
