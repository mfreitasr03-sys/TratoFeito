/**
 * TJ1–TJ9 (TEST_STRATEGY, "TJ1–TJ9: revogação da posse do job com lote aberto"): suíte compartilhada pelas configurações
 * K15 (`tests/s02-tj.test.ts`, banco `tratofeito_test`, com o índice da 015) e K14 (`tests/k14/s02-tj-k14.test.ts`, banco
 * `tratofeito_s02_k14_test`, sem o índice), cada uma no seu processo. A sessão de teste executa as instruções (1)–(3) do
 * fence da TX2 (SYSTEM_ARCHITECTURE §3.2) e fica aberta: o código do lote só existe no PR 4.
 * O pool do protocolo usa a credencial da `DATABASE_URL` (role 'app'), presente nas duas configurações.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runClaim } from '../../src/worker/protocol/units/claim.js';
import { runHeartbeat } from '../../src/worker/protocol/units/heartbeat.js';
import { RecoveryState, runRecovery } from '../../src/worker/protocol/units/recovery.js';
import { runRevoke, type RevokeKind } from '../../src/worker/protocol/units/revoke.js';
import { REVOKE_SELECT_SQL } from '../../src/worker/protocol/units/sql.js';
import { installPgRecorder } from './pg-recorder.js';
import { smallParams } from './protocol-env.js';
import { ageLease, insertJob, jobRow, unitsHarness, type UnitsHarness } from './units-harness.js';

export type DbConfig = 'K15' | 'K14';

async function connect(app: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: app });
  await c.connect();
  return c;
}

/** Lote aberto: as instruções (1)–(3) do fence do caminho J numa transação de teste que fica aberta. */
async function openBatch(app: string, jobId: string, token: string): Promise<pg.Client> {
  const c = await connect(app);
  try {
    return await fence(c, jobId, token);
  } catch (e) {
    await c.end().catch(() => {});
    throw e;
  }
}

async function fence(c: pg.Client, jobId: string, token: string): Promise<pg.Client> {
  const src = (await c.query(`INSERT INTO market_sources (code, name, kind) VALUES ('tj-' || substr(md5(random()::text), 1, 10), 'TJ', 'partner_feed') RETURNING id`)).rows[0].id;
  const run = (await c.query('INSERT INTO market_ingestion_runs (source_id, job_id, job_lease_token) VALUES ($1, $2, $3) RETURNING id', [src, jobId, token])).rows[0].id;
  await c.query('BEGIN');
  expect((await c.query("SELECT r.id FROM market_ingestion_runs r WHERE r.id=$1 AND r.status='running' AND r.job_id=$2 AND r.job_lease_token=$3 FOR SHARE OF r", [run, jobId, token])).rowCount).toBe(1);
  expect((await c.query("SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR KEY SHARE", [jobId, token])).rowCount).toBe(1);
  expect((await c.query('SELECT 1 FROM jobs WHERE id=$1 AND lease_expires_at > clock_timestamp()', [jobId])).rowCount).toBe(1);
  return c;
}

/** Espera até a sessão com `application_name` = app aparecer esperando lock (`wait_event_type = 'Lock'`). */
async function waitsOnLock(admin: pg.Client, app: string, ms = 2500): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const n = (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [app])).rows[0].n;
    if (n > 0) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}

export function defineTjSuite(config: DbConfig): void {
  let admin: pg.Client;
  const open: UnitsHarness[] = [];
  const batches: pg.Client[] = [];
  // LT longo o bastante para observar a espera; ST > LT (R-LT)
  const params = () => smallParams({ lockTimeoutMs: 2500, statementTimeoutMs: 6000, idleInTxTimeoutMs: 15000, leaseSeconds: 30, recoveryGraceSeconds: 5,
    heartbeatSeconds: 5, heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 2000, selfFenceSeconds: 15 });
  const H = (p = params()) => { const h = unitsHarness({ role: 'app', params: p }); open.push(h); return h; };
  const batch = async (jobId: string, token: string) => { const b = await openBatch(`tf_test_batch_${config}`, jobId, token); batches.push(b); return b; };
  const claim = async (h: UnitsHarness) => {
    const r = await runClaim({ ...h.deps, workerId: h.workerId });
    if (r.kind !== 'claimed') throw new Error(`claim: ${r.kind}`);
    await runHeartbeat(h.deps, h.hb, { jobId: r.job.id, token: r.job.lease_token }, 'initial');
    return r.job;
  };

  beforeAll(async () => {
    admin = await connect('tf_test_tj_admin');
    // guard em execução: o banco conectado é exatamente o da configuração anunciada (antes de qualquer DELETE)
    const expected = config === 'K14' ? process.env.TF_S02_EXPECTED_DATABASE : (process.env.TF_TEST_K15_DATABASE || 'tratofeito_test');
    expect(process.env.TF_S02_DB_CONFIG ?? 'K15').toBe(config);
    expect((await admin.query('SELECT current_database() AS d')).rows[0].d).toBe(expected);
    const idx = (await admin.query("SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'jobs_ownership_key_uq'")).rows[0].n;
    expect(idx).toBe(config === 'K15' ? 1 : 0); // a configuração é a anunciada
  });
  afterAll(async () => { await admin.end(); });
  beforeEach(async () => {
    await admin.query('DELETE FROM market_ingestion_runs WHERE job_id IS NOT NULL');
    await admin.query("DELETE FROM market_sources WHERE code LIKE 'tj-%'");
    await admin.query('DELETE FROM job_prestart_evidence');
    await admin.query('DELETE FROM jobs');
  });
  afterEach(async () => {
    for (const b of batches.splice(0)) await b.end().catch(() => {});
    for (const h of open.splice(0)) await h.close();
  });

  describe(`TJ1–TJ9 (${config}) — revogação da posse do job com lote aberto`, () => {
    it('TJ1: heartbeat com lote aberto não espera e renova (1 linha)', async () => {
      const h = H();
      await insertJob(admin);
      const j = await claim(h);
      await batch(j.id, j.lease_token);
      const t0 = Date.now();
      expect(await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.lease_token }, 'regular')).toMatchObject({ kind: 'renewed' });
      expect(Date.now() - t0).toBeLessThan(500);
    });

    it('TJ2: recuperação (SKIP LOCKED) pula a linha com o lote aberto e a recupera depois do commit do lote', async () => {
      const h = H();
      await insertJob(admin);
      const j = await claim(h);
      const b = await batch(j.id, j.lease_token);
      await ageLease(admin, j.id, 60); // UPDATE de coluna que não é chave: compatível com o FOR KEY SHARE do lote
      const t0 = Date.now();
      expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [] });
      expect(Date.now() - t0).toBeLessThan(500);
      await b.query('COMMIT');
      expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: j.id }] });
    });

    for (const [k, after] of [
      ['complete', { status: 'succeeded' }],
      ['fail', { status: 'queued', attempts: 1, last_error: 'falhou' }],
      ['graceful', { status: 'queued', attempts: 0, last_error: 'liberado no encerramento' }],
    ] as [RevokeKind, Record<string, unknown>][]) {
      const id = k === 'complete' ? 'TJ3 (parte 1)' : k === 'fail' ? 'TJ4' : 'TJ5';
      it(`${id}: ${k} do próprio dono espera o lote (pg_stat_activity), confirma só depois do commit; transação de dados posterior devolve 0 em (2)`, async () => {
        const h = H();
        await insertJob(admin);
        const j = await claim(h);
        const b = await batch(j.id, j.lease_token);
        const p = runRevoke(h.deps, k, { jobId: j.id, token: j.lease_token, error: 'falhou' });
        expect(await waitsOnLock(admin, h.app)).toBe(true);
        expect(await jobRow(admin, j.id)).toMatchObject({ status: 'running', lease_token: j.lease_token });
        await b.query('COMMIT');
        expect(await p).toEqual({ kind: 'revoked', executions: 1 });
        expect(await jobRow(admin, j.id)).toMatchObject({ ...after, lease_token: null });
        if (k === 'fail') {
          const s = (await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp())::float AS s FROM jobs WHERE id = $1', [j.id])).rows[0].s;
          expect(s).toBeGreaterThan(25); expect(s).toBeLessThanOrEqual(30); // 30 × 2^(1−1)
        }
        const c = await connect('tf_test_tj_after');
        try {
          await c.query('BEGIN');
          expect((await c.query("SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR KEY SHARE", [j.id, j.lease_token])).rowCount).toBe(0);
          await c.query('ROLLBACK');
        } finally { await c.end(); }
      });
    }

    it(`TJ6a/TJ6b: UPDATE manual de status / de lease_token sem FOR UPDATE — ${config === 'K15' ? 'espera o lote (índice da 015)' : 'caracterização: não espera (sem o índice)'}`, async () => {
      const h = H();
      await insertJob(admin);
      const j = await claim(h);
      for (const sql of ["UPDATE jobs SET status='queued' WHERE id = $1", 'UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1']) {
        const b = await batch(j.id, j.lease_token);
        const m = await connect('tf_test_tj_manual');
        try {
          await m.query("SET lock_timeout = '800ms'");
          let err: { code?: string } | undefined;
          await m.query('BEGIN');
          try { await m.query(sql, [j.id]); } catch (e) { err = e as { code?: string }; }
          await m.query('ROLLBACK');
          if (config === 'K15') expect(err?.code).toBe('55P03'); else expect(err).toBeUndefined();
        } finally { await m.end(); await b.query('ROLLBACK'); }
      }
    });

    it('TJ6c: UPDATE que regrava o mesmo valor de status/lease_token não espera (não é alteração de chave)', async () => {
      const h = H();
      await insertJob(admin);
      const j = await claim(h);
      const b = await batch(j.id, j.lease_token);
      const m = await connect('tf_test_tj_same');
      try {
        await m.query("SET lock_timeout = '800ms'");
        await m.query('BEGIN');
        await m.query('UPDATE jobs SET status = status, lease_token = lease_token WHERE id = $1', [j.id]);
        await m.query('ROLLBACK');
      } finally { await m.end(); await b.query('ROLLBACK'); }
    });

    it('TJ7: lote aberto + novo claim → o job running não é candidato; nada é reivindicado', async () => {
      const h = H();
      await insertJob(admin);
      const j = await claim(h);
      await batch(j.id, j.lease_token);
      expect(await runClaim({ ...h.deps, workerId: h.workerId })).toEqual({ kind: 'empty' });
    });

    it('TJ8: zumbi (token trocado; o NOVO dono tem lote aberto) → 0 linhas imediatamente, sem esperar e sem nova tentativa; job do NOVO inalterado', async () => {
      const old = H();
      const neu = H();
      await insertJob(admin);
      const j = await claim(old);
      await admin.query('UPDATE jobs SET status = \'queued\', lease_token = NULL, lease_expires_at = NULL, locked_at = NULL WHERE id = $1', [j.id]);
      const j2 = await claim(neu);
      expect(j2.id).toBe(j.id);
      await batch(j2.id, j2.lease_token);
      const before = await jobRow(admin, j.id);
      const rec = installPgRecorder();
      try {
        for (const k of ['complete', 'fail', 'graceful'] as const) {
          const t0 = Date.now();
          expect(await runRevoke(old.deps, k, { jobId: j.id, token: j.lease_token, error: 'x' })).toEqual({ kind: 'fenced', executions: 1 });
          expect(Date.now() - t0).toBeLessThan(500);
        }
        expect(rec.queries.filter((q) => q.client.applicationName === old.app && q.text === REVOKE_SELECT_SQL)).toHaveLength(3);
      } finally { rec.uninstall(); }
      expect(await jobRow(admin, j.id)).toEqual(before);
    });

    for (const maxCase of ['6a', '6b'] as const) {
      it(`TJ9 (${maxCase}) e TJ3 (parte 2): 3 × 55P03 com o job inalterado em cada uma, nenhuma quarta, job.revoke_timeout; recuperação pula com a transação presa e seleciona depois`, async () => {
        const h = H();
        await insertJob(admin, maxCase === '6a' ? { attempts: 0, max_attempts: 5 } : { attempts: 4, max_attempts: 5 });
        const j = await claim(h);
        const b = await batch(j.id, j.lease_token);
        // E1: dois batimentos do código real confirmados com o lote aberto
        expect(await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.lease_token }, 'regular')).toMatchObject({ kind: 'renewed' });
        expect(await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.lease_token }, 'regular')).toMatchObject({ kind: 'renewed' });
        const before = await jobRow(admin, j.id);
        const rec = installPgRecorder();
        let result;
        try {
          const p = runRevoke(h.deps, 'complete', { jobId: j.id, token: j.lease_token });
          expect(await waitsOnLock(admin, h.app)).toBe(true); // E3: espera comprovada
          result = await p;
          const sel = rec.queries.filter((q) => q.client.applicationName === h.app && q.text === REVOKE_SELECT_SQL);
          expect(sel).toHaveLength(3);
          expect(sel.every((q) => q.outcome === 'error' && (q.error as { code?: string }).code === '55P03')).toBe(true);
          expect(rec.queries.filter((q) => q.client.applicationName === h.app && q.text === 'ROLLBACK').length).toBe(3);
        } finally { rec.uninstall(); }
        expect(result).toEqual({ kind: 'gave_up', executions: 3 });
        expect(h.cap.named('job.revoke_timeout')).toHaveLength(1);
        const after = await jobRow(admin, j.id);
        expect({ status: after.status, attempts: after.attempts, lease_token: after.lease_token }).toEqual({ status: before.status, attempts: before.attempts, lease_token: before.lease_token });
        // E4: lease envelhecido, transação presa ainda aberta → a recuperação pula
        await ageLease(admin, j.id, 60);
        expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [] });
        // E5–E7: a transação presa termina; a recuperação seleciona e aplica
        await b.query('ROLLBACK');
        expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: j.id, ns: false }] });
        const r = await jobRow(admin, j.id);
        if (maxCase === '6a') {
          expect(r).toMatchObject({ status: 'queued', attempts: 1, lease_token: null });
          const s = (await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp())::float AS s FROM jobs WHERE id = $1', [j.id])).rows[0].s;
          expect(s).toBeGreaterThan(25);
        } else {
          expect(r).toMatchObject({ status: 'dead', attempts: 5, last_error: 'lease expirado (worker perdido)' });
          expect(r.finished_at).not.toBeNull();
        }
      }, 30_000);
    }
  });
}
