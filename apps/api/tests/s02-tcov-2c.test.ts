/**
 * S0.2 PR 2c-2, F1 (achado F0-1) — TCOV com R1–R4 para os 10 tipos do inventário com PR ≤ 2c (TEST_STRATEGY, linha
 * TCOV: "R3 … Estímulo: cada tipo de unidade do inventário"; "R4: todo tipo de unidade do inventário com PR menor ou
 * igual ao PR corrente é observado no TCOV"). O `s02-tcov.test.ts` do PR 2b cobre o `probe`; este arquivo estimula os
 * 10 tipos pelo runtime (`JobLoop`/`runJobCycle`) e pelas unidades que o laço usa fora do caminho feliz, todos com a
 * role `tf_proto_hostile` (padrões de sessão `serializable` e `read_only = on`).
 *
 * - R1: registro do PR 2a mais as regras do protocolo; nenhuma violação e nenhuma consulta não resolvida.
 * - R2: contexto por `AsyncLocalStorage`; consulta `tfp1:` fora de unidade/maquinaria ou consulta sem `tfp1:` no contexto
 *   do protocolo reprova; o handler roda em `handler_outside`.
 * - R3: toda escrita depois do marco (ordem por `seq`) vem da role hostil, com `tfp1:`, `read committed`,
 *   `read_only = off`, `client_min_messages = warning` e o `idle_in_transaction_session_timeout` da unidade (≠ do
 *   servidor); nenhuma linha da fixture depois do marco.
 * - R4: o conjunto dos tipos observados é exatamente `UNIT_KINDS`; o caso negativo mostra que um tipo ausente reprova.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentProtocolContext, type ProtocolContext } from '../src/worker/protocol/context.js';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { PauseProbe } from '../src/worker/protocol/probe.js';
import { runJobCycle, type HeartbeatDriver } from '../src/worker/protocol/runtime/job-cycle.js';
import { UNIT_KINDS } from '../src/worker/protocol/unit-kinds.js';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { runRevoke } from '../src/worker/protocol/units/revoke.js';
import { installPgRecorder, type Recorder } from './support/pg-recorder.js';
import { smallParams } from './support/protocol-env.js';
import { protocolR1 } from './support/protocol-r1.js';
import { createTestPauseController } from './support/protocol-test-factory.js';
import { runtimeHarness, type RuntimeHarness } from './support/runtime-harness.js';
import { adminClient, auditAfter, fixtureClient, fixtureLeaks, writeMarker } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';

let admin: pg.Client;
let r: RuntimeHarness;

interface CtxQuery { ctx: ProtocolContext | undefined; app: string; text: string }
function installContextRecorder() {
  const log: CtxQuery[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string };
    log.push({ ctx: currentProtocolContext(), app: String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? ''), text: typeof cfg === 'string' ? cfg : cfg?.text ?? '' });
    return orig.apply(this, args);
  };
  return { log, uninstall: () => { proto.query = orig; } };
}
const r2Violations = (log: CtxQuery[]) => log.filter((q) => (q.ctx?.kind === 'unit' || q.ctx?.kind === 'machinery') && !q.app.startsWith('tfp1:'))
  .concat(log.filter((q) => q.app.startsWith('tfp1:') && /^\s*BEGIN ISOLATION/i.test(q.text) && q.ctx?.kind !== 'unit'));
/** R4: tipos do inventário (≤ PR corrente) que não foram observados numa unidade. */
const r4Missing = (log: CtxQuery[]) => {
  const seen = new Set(log.flatMap((q) => (q.ctx?.kind === 'unit' ? [q.ctx.unitKind] : [])));
  return UNIT_KINDS.filter((k) => !seen.has(k));
};

beforeAll(async () => {
  admin = await adminClient();
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_tcov_warn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.type = 's02.tcov_warn' AND NEW.status = 'running' THEN RAISE WARNING 'aviso no COMMIT (TCOV)'; END IF; RETURN NULL; END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_tcov_warn ON public.jobs');
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_tcov_warn AFTER UPDATE ON public.jobs DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.tf_test_tcov_warn()`);
});
afterAll(async () => {
  await r?.close();
  await admin.query('DROP TRIGGER IF EXISTS tf_test_tcov_warn ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_tcov_warn()');
  await admin.end();
});

// PR 3 (G3, D3-7): o mesmo estímulo passa a cobrir os 13 tipos (o ciclo da manutenção roda também orphan_release,
// schedules_enqueue e probe_cleanup); fixtures novas para que cada passo escreva, e R3 com as tabelas deles
// PR 4 (H2–H6, incremental): tx0, tx1, tx2, tx3, txf, run_metrics e ingest_blocked_audit, pelo porto do ctx num handler do caminho J (os 20 tipos entregues — inventário fechado)
describe('TCOV (PR 2c, ampliado nos PRs 3 e 4) — os tipos entregues com a role hostil', () => {
  it('R1–R4 sem violação; R3 registra só escritas da role hostil com a abertura da unidade; R4 observa exatamente UNIT_KINDS', async () => {
    // fixture (antes do marco): um job por caminho, todos pela conexão de fixture
    const f = await fixtureClient();
    const ids: Record<string, string> = {};
    try {
      await f.query("DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM worker_commit_probe WHERE worker_id LIKE 'tcov%'");
      const ins = async (k: string, type: string, extra = '') => {
        ids[k] = (await f.query(`INSERT INTO jobs (type, payload, run_at) VALUES ($1, '{"k":1}', clock_timestamp() - interval '${k.length} seconds') RETURNING id`, [type])).rows[0].id;
        if (extra) await f.query(extra, [ids[k]]);
      };
      // a ordem de run_at define a ordem dos claims (o mais antigo primeiro)
      await ins('_ingest_tx0_tx1____', 's02.tcov_ingest'); // PR 4 (H2): o primeiro a ser reivindicado
      await ins('a_completed_______', 's02.tcov');
      await ins('b_failed_________', 's02.tcov_fail');
      await ins('c_regular_______', 's02.tcov');
      await ins('d_release______', 's02.tcov_warn');
      await ins('e_graceful____', 's02.tcov');
      await ins('f_revgrace___', 's02.tcov');
      await ins('g_recovery', 's02.tcov', "UPDATE jobs SET status='running', attempts=1, locked_at = now() - interval '1 hour', locked_by='morto' WHERE id = $1");
      // PR 3: run legada de mais de 60 min (orphan_release), agenda vencida (schedules_enqueue), linha antiga da sonda (probe_cleanup)
      await f.query("DELETE FROM market_sources WHERE code IN ('tcov-g3', 'tcov-h2'); DELETE FROM job_schedules WHERE name = 'tcov-g3'; UPDATE job_schedules SET enabled = false");
      // PR 4 (H2): fonte da TX0/TX1, com run legada de mais de 60 min (a TX0 a libera; a TX1 cria a run do job)
      ids.srcH2 = (await f.query("INSERT INTO market_sources (code, name, kind) VALUES ('tcov-h2', 'TCOV H2', 'internal') RETURNING id")).rows[0].id;
      ids.runH2 = (await f.query("INSERT INTO market_ingestion_runs (source_id, status, started_at) VALUES ($1, 'running', now() - interval '2 hours') RETURNING id", [ids.srcH2])).rows[0].id;
      const src = (await f.query("INSERT INTO market_sources (code, name, kind) VALUES ('tcov-g3', 'TCOV', 'internal') RETURNING id")).rows[0].id;
      ids.run = (await f.query("INSERT INTO market_ingestion_runs (source_id, status, started_at) VALUES ($1, 'running', now() - interval '2 hours') RETURNING id", [src])).rows[0].id;
      await f.query("INSERT INTO job_schedules (name, type, interval_seconds) VALUES ('tcov-g3', 's02.tcov_sched', 60)");
      await f.query("INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('tcovold', now() - interval '8 days', 1)");
    } finally { await f.end(); }
    const marker = await writeMarker(admin);
    const rec: Recorder = installPgRecorder();
    const ctx = installContextRecorder();
    const locks: pg.Client[] = [];
    try {
      // heartbeat regular pelo contrato do driver: um batimento regular por sessão, aguardado no stop()
      const driver: HeartbeatDriver = {
        start: (t) => {
          const beat = runHeartbeat(r.deps, r.hb, t, 'regular');
          return { stop: async () => ({ lost: (await beat).kind === 'lost' }) };
        },
      };
      r = runtimeHarness({
        params: smallParams({ leaseSeconds: 30, heartbeatSeconds: 5, heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 2 }),
        workerId: ('tcov' + (await import('../src/worker/protocol/app-id.js')).generateWorkerId()).slice(0, 26),
        handlers: (t) => (t === 's02.tcov_fail' ? async () => { throw new Error('falha TCOV'); } : t === 's02.tcov' || t === 's02.tcov_warn' ? async () => {}
          : t === 's02.tcov_ingest' ? async (_p, c) => { // PR 4 (H2): só unidades pelo porto do ctx, nenhuma consulta fora delas
            // PR 4 (H6): ingest_blocked_audit pelo porto (o registro de sempre, antes de qualquer run)
            await c.ingest.ingestBlockedAudit({ actorId: null, action: 'market.ingest_blocked', entityType: 'market_source', entityId: ids.srcH2, data: { code: 'tcov-h2', terms: 'pending', enabled: true } });
            expect(await c.ingest.tx0(ids.srcH2)).toMatchObject({ kind: 'committed', stale: 1 });
            const r1 = await c.ingest.tx1({ sourceId: ids.srcH2, uploadId: null });
            if (r1.kind !== 'created') throw new Error(r1.kind);
            // PR 4 (H4): tx2 pelo porto (lote vazio: só o fence (1)–(3), nenhuma escrita)
            expect(await c.ingest.tx2({ runId: r1.run.id, sourceId: ids.srcH2, items: [], sourceAsOf: null })).toEqual({ created: 0, updated: 0, priceChanges: 0, observations: [] });
            // PR 4 (H5): txf pelo porto sobre a run legada (já liberada pela TX0, sem job): CAS com 0 linhas, nenhuma escrita
            expect(await c.ingest.txf({ runId: ids.runH2, code: 'error', message: 'tcov', counters: { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 } })).toEqual({ kind: 'closed', rows: 0 });
            // PR 4 (H3): tx3 pelo porto (desfecho de negócio sem upload, ausências nem retry)
            expect(await c.ingest.tx3({ runId: r1.run.id, status: 'succeeded', complete: false, errorCode: null, errorMessage: null,
              counters: { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 }, upload: null, absences: null, retry: null })).toEqual({ kind: 'confirmed', via: 'committed' });
            // PR 4 (H6): run_metrics pelo porto, depois da TX3 confirmada e fora dela (§3.3): grava com a posse do job
            expect(await c.ingest.runMetrics({ runId: r1.run.id, coverage: 'incomplete', observedBefore: 0, matched: 0, reappeared: 0, created: 0, duplicates: 0,
              gapBuckets: JSON.stringify({ counts: Array(16).fill(0), negative: 0, invalid: 0 }), pages: 0, intervalSeconds: null, finishedCleanly: false, schemeVersion: 1 })).toBe(true);
          } : undefined),
        driver,
      });
      // probe
      const gate = new WorkGate(r.clock.time, r.clock.time.now() - 600_000, r.params.queryTimeoutMs, r.orphans);
      gate.recordSweep({ ok: true, orphanFound: false, startedAt: r.clock.time.now() });
      const ctl = createTestPauseController({ clock: r.clock, gate, orphans: r.orphans, events: r.cap.events, params: r.params }, {});
      expect(await new PauseProbe({ envelope: r.envelope, controller: ctl, params: r.params, workerId: r.workerId }).runOnce()).toMatchObject({ status: 'committed' });
      // PR 4 (H2): tx0 e tx1 pelo handler do caminho J (job _ingest)
      expect((await r.loop.step())).toMatchObject({ kind: 'cycle', cycle: { kind: 'completed' } });
      // claim + heartbeat_initial + heartbeat + revoke_complete (job a), revoke_fail (job b), heartbeat regular (job c)
      expect((await r.loop.step()).kind).toBe('cycle');
      expect((await r.loop.step())).toMatchObject({ kind: 'cycle', cycle: { kind: 'failed' } });
      expect((await r.loop.step())).toMatchObject({ kind: 'cycle', cycle: { kind: 'completed' } });
      // claim_release: COMMIT do claim com aviso (job d)
      expect((await r.loop.step()).kind).toBe('released');
      // prestart_return_graceful: batimento inicial bloqueado até h + SF (job e)
      const ce = await runClaim({ ...r.deps, workerId: r.workerId });
      if (ce.kind !== 'claimed') throw new Error(ce.kind);
      const le = await adminClient('tf_test_lock'); locks.push(le);
      await le.query('BEGIN'); await le.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [ce.job.id]);
      expect(await runJobCycle(r.deps, ce.job, ce.h)).toEqual({ kind: 'not_started', reason: 'graceful' });
      await le.query('ROLLBACK');
      await expect.poll(() => r.deps.graceful.occupied, { timeout: 15_000, interval: 100 }).toBe(false);
      // revoke_graceful (job f): liberação graceful depois do batimento inicial confirmado
      const cf = await runClaim({ ...r.deps, workerId: r.workerId });
      if (cf.kind !== 'claimed') throw new Error(cf.kind);
      expect((await runHeartbeat(r.deps, r.hb, { jobId: cf.job.id, token: cf.job.lease_token }, 'initial')).kind).toBe('renewed');
      expect(await runRevoke(r.deps, 'graceful', { jobId: cf.job.id, token: cf.job.lease_token })).toMatchObject({ kind: 'revoked' });
      // recovery (job g, linha legada), pelo passo de manutenção do laço (portão aberto)
      await r.maint.runOnce();
    } finally {
      for (const l of locks) await l.end().catch(() => {});
      rec.uninstall(); ctx.uninstall();
    }

    // estados finais (o estímulo teve efeito)
    const st = async (k: string) => (await admin.query('SELECT status, prestart_returns FROM jobs WHERE id = $1', [ids[k]])).rows[0];
    expect(await st('a_completed_______')).toMatchObject({ status: 'succeeded' });
    expect(await st('b_failed_________')).toMatchObject({ status: 'queued' });
    expect(await st('c_regular_______')).toMatchObject({ status: 'succeeded' });
    expect(await st('d_release______')).toMatchObject({ status: 'queued', prestart_returns: 1 });
    expect(await st('e_graceful____')).toMatchObject({ status: 'queued', prestart_returns: 1 });
    expect(await st('f_revgrace___')).toMatchObject({ status: 'queued' });
    expect(await st('g_recovery')).toMatchObject({ status: 'queued' });
    expect((await admin.query('SELECT error_code FROM market_ingestion_runs WHERE id = $1', [ids.run])).rows[0].error_code).toBe('stale');
    // PR 4 (H2, H3): a TX0 liberou a legada; a TX1 criou a run do job e a TX3 a finalizou (a manutenção não a toca)
    expect(await st('_ingest_tx0_tx1____')).toMatchObject({ status: 'succeeded' });
    expect((await admin.query('SELECT error_code FROM market_ingestion_runs WHERE id = $1', [ids.runH2])).rows[0].error_code).toBe('stale');
    expect((await admin.query('SELECT status, error_code, job_id FROM market_ingestion_runs WHERE source_id = $1 AND id <> $2', [ids.srcH2, ids.runH2])).rows)
      .toEqual([{ status: 'succeeded', error_code: null, job_id: ids['_ingest_tx0_tx1____'] }]);
    // PR 4 (H6): a auditoria do bloqueio e as métricas da run do estímulo ficaram gravadas pelas unidades
    expect((await admin.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'market.ingest_blocked' AND entity_id = $1", [ids.srcH2])).rows[0].n).toBe(1);
    expect((await admin.query('SELECT count(*)::int AS n FROM market_run_metrics m JOIN market_ingestion_runs r ON r.id = m.run_id WHERE r.source_id = $1', [ids.srcH2])).rows[0].n).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM jobs WHERE dedup_key = 'schedule:tcov-g3'")).rows[0].n).toBe(1);
    expect((await admin.query("SELECT count(*)::int AS n FROM worker_commit_probe WHERE worker_id = 'tcovold'")).rows[0].n).toBe(0);

    // R1
    expect(protocolR1(rec)).toEqual([]);
    expect(rec.unresolved()).toEqual([]);
    // R2
    expect(r2Violations(ctx.log)).toEqual([]);
    expect(ctx.log.some((q) => q.ctx?.kind === 'handler_outside')).toBe(false); // os handlers do teste não consultam o banco
    // R4
    expect(r4Missing(ctx.log)).toEqual([]);
    expect(new Set(ctx.log.flatMap((q) => (q.ctx?.kind === 'unit' ? [q.ctx.unitKind] : [])))).toEqual(new Set(UNIT_KINDS));
    // R4 negativo: sem o estímulo da recuperação, o tipo falta
    expect(r4Missing(ctx.log.filter((q) => !(q.ctx?.kind === 'unit' && q.ctx.unitKind === 'recovery')))).toEqual(['recovery']);
    for (const k of ['orphan_release', 'schedules_enqueue', 'probe_cleanup', 'tx0', 'tx1', 'tx2', 'tx3', 'txf', 'run_metrics', 'ingest_blocked_audit'] as const) {
      expect(r4Missing(ctx.log.filter((q) => !(q.ctx?.kind === 'unit' && q.ctx.unitKind === k)))).toEqual([k]);
    }
    // R3
    const rows = await auditAfter(admin, marker);
    expect(fixtureLeaks(rows)).toEqual([]);
    expect(rows.length).toBeGreaterThanOrEqual(12);
    for (const row of rows) {
      expect(row).toMatchObject({ session_role: ROLES.hostile, current_role_name: ROLES.hostile, application_name: r.app,
        transaction_isolation: 'read committed', transaction_read_only: 'off', client_min_messages: 'warning' });
      expect(row.idle_in_transaction_session_timeout).not.toBe('0');
    }
    expect(new Set(rows.map((x) => x.table_name))).toEqual(new Set(['jobs', 'worker_commit_probe', 'market_ingestion_runs', 'job_schedules', 'market_run_metrics', 'audit_events']));
    await admin.query("DELETE FROM market_sources WHERE code IN ('tcov-g3', 'tcov-h2'); DELETE FROM job_schedules WHERE name = 'tcov-g3'; UPDATE job_schedules SET enabled = true");
  }, 90_000);
});
