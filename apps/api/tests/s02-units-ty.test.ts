/**
 * S0.2 PR 2c-1 — timeouts por transação e casos de falha das unidades de posse (TEST_STRATEGY TY1–TY3, TL6, TATT,
 * TY3 (m19)(iii)(j), (k), (l), TPA1 e os elos de TPA3/TPA5 com o claim e o heartbeat), com o proxy de teste e a
 * contenção real. Componente: as unidades pelo envoltório de teste; nenhuma ligada ao `worker.ts`.
 *
 * Gatilhos de teste (`tf_test_*`) só no banco de teste, removidos no fim. A observação do TY1 executa `current_setting`
 * na mesma transação, imediatamente antes da instrução observada (wrapper em `pg.Client.prototype.query`).
 */
import { PROTOCOL_POOL_MAX } from '../src/worker/protocol/protocol-pool.js';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OrphanRegistry } from '../src/worker/protocol/channels.js';
import type { PauseEntryReason } from '../src/worker/protocol/envelope.js';
import { Containment } from '../src/worker/protocol/contention.js';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { identityOf, runInitQuery } from '../src/worker/protocol/init-query.js';
import { PauseProbe, PROBE_SQL } from '../src/worker/protocol/probe.js';
import { ClaimOpenStreak, runClaim } from '../src/worker/protocol/units/claim.js';
import { runClaimRelease } from '../src/worker/protocol/units/claim-release.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { runPrestartGraceful } from '../src/worker/protocol/units/prestart-graceful.js';
import { RecoveryState, runRecovery } from '../src/worker/protocol/units/recovery.js';
import { runRevoke } from '../src/worker/protocol/units/revoke.js';
import {
  CLAIM_RELEASE_SELECT_SQL, HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL, RECOVERY_RA_SQL, RECOVERY_RB_SQL, REVOKE_COMPLETE_SQL, REVOKE_SELECT_SQL,
} from '../src/worker/protocol/units/sql.js';
import { ManualClock } from './support/manual-clock.js';
import { build, startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { smallParams } from './support/protocol-env.js';
import { protocolR1 } from './support/protocol-r1.js';
import { createTestEnvelope, createTestPauseController, TEST_GROUP1_CODE, TEST_GROUP2_CODE } from './support/protocol-test-factory.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, insertJob, installObserver, jobRow, pgMs, serverDefaults, unitsHarness, type UnitsHarness } from './support/units-harness.js';

const CLAIM_PREFIX = "UPDATE jobs j SET status='running'";
let admin: pg.Client;
const open: { h: UnitsHarness; proxy?: PgProxy }[] = [];
const extra: pg.Client[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  admin = await adminClient();
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_upd_sleep() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('application_name') LIKE 'tfp1:%' AND OLD.status = 'running' THEN
        IF OLD.type = 's02.sleep_rev' AND NEW.status <> 'running' THEN PERFORM pg_sleep(2.5); END IF;
        IF OLD.type = 's02.sleep_hb' AND NEW.status = 'running' THEN PERFORM pg_sleep(2.5); END IF;
        IF OLD.type = 's02.grace_err' AND NEW.status <> 'running' THEN RAISE EXCEPTION 'erro de teste na devolução' USING ERRCODE = 'P0001'; END IF;
      END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_upd_sleep ON public.jobs');
  await admin.query('CREATE TRIGGER tf_test_upd_sleep BEFORE UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.tf_test_upd_sleep()');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_commit_warn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.type = 's02.warn' THEN RAISE WARNING 'aviso no COMMIT (teste)'; END IF;
      IF NEW.type = 's02.failc' AND NEW.status = 'running' THEN RAISE EXCEPTION 'erro no COMMIT (teste)'; END IF;
      RETURN NULL;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_commit_warn ON public.jobs');
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_commit_warn AFTER UPDATE ON public.jobs DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.tf_test_commit_warn()`);
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_upd_sleep ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_upd_sleep()');
  await admin.query('DROP TRIGGER IF EXISTS tf_test_commit_warn ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_commit_warn()');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence'); await admin.query('DELETE FROM jobs'); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const o of open.splice(0)) { await o.h.close(); await o.proxy?.close(); }
});

const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });

async function setup(rules: ProxyRules | undefined, params = P(), o: { role?: 'app'; onPauseEntry?: (r: PauseEntryReason) => void } = {}) {
  const proxy = rules ? await startPgProxy(testDbTarget(), rules) : undefined;
  let containment: Containment | undefined;
  const h = unitsHarness({ proxy, params, role: o.role, onPauseEntry: o.onPauseEntry, contain: (s) => { void containment!.start(s); } });
  containment = new Containment({ config: h.config, params: h.params, orphans: h.orphans, events: h.cap.events, diag: h.diag, autotestPassed: () => true, timers: new ManualClock().timers });
  open.push({ h, proxy });
  return { h, proxy: proxy! };
}
async function claimed(h: UnitsHarness) {
  const r = await runClaim({ ...h.deps, workerId: h.workerId });
  if (r.kind !== 'claimed') throw new Error(`claim: ${r.kind}`);
  return r.job;
}
async function lockRow(id: string): Promise<pg.Client> {
  const c = await adminClient('tf_test_lock');
  extra.push(c);
  await c.query('BEGIN');
  await c.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
  return c;
}

describe('TY1 — timeouts e CC de cada unidade, com os defaults reduzidos e com valores alterados dentro do P5', () => {
  for (const [label, params] of [
    ['valores reduzidos', P()],
    ['valores alterados', P({ lockTimeoutMs: 700, statementTimeoutMs: 2100, idleInTxTimeoutMs: 6000, connectionCheckMs: 1500, heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 1200 })],
    ['CC desligado (0)', P({ connectionCheckMs: 0 })],
  ] as const) {
    it(`${label}: valores exatos da tabela da §3.4 (coluna CC incluída) antes da instrução observada; o SET LOCAL não vaza`, async () => {
      const { h } = await setup(undefined, params);
      const def = await serverDefaults(admin);
      const observed = new Set([CLAIM_RELEASE_SELECT_SQL, HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL, RECOVERY_RA_SQL, REVOKE_SELECT_SQL, PROBE_SQL]);
      const obs = installObserver((t) => t.startsWith(CLAIM_PREFIX) || observed.has(t));
      try {
        const a = await insertJob(admin);
        const j = await claimed(h);
        await runHeartbeat(h.deps, h.hb, { jobId: a, token: j.lease_token }, 'initial');
        await runHeartbeat(h.deps, h.hb, { jobId: a, token: j.lease_token }, 'regular');
        await runRevoke(h.deps, 'complete', { jobId: a, token: j.lease_token });
        const b = await insertJob(admin);
        const jb = await claimed(h);
        await runRevoke(h.deps, 'fail', { jobId: b, token: jb.lease_token, error: 'x' });
        await runClaimRelease(h.deps, { jobId: b, token: jb.lease_token });
        const c = await insertJob(admin);
        const jc = await claimed(h);
        await runClaimRelease(h.deps, { jobId: c, token: jc.lease_token }, { executions: 1, channel: 'deferred_release' });
        const e = await insertJob(admin);
        const je = await claimed(h);
        await runPrestartGraceful(h.deps, { jobId: e, token: je.lease_token, hu: Date.now() });
        const f = await insertJob(admin);
        const jf = await claimed(h);
        await runRevoke(h.deps, 'graceful', { jobId: f, token: jf.lease_token });
        await runRecovery(h.deps, new RecoveryState());
        await new PauseProbe({ envelope: h.envelope, controller: { captureGeneration: () => 1, probeConfirmed: () => {} } as never, params: h.params, workerId: h.workerId }).runOnce();
      } finally { obs.uninstall(); }
      const std = { lt: pgMs(params.lockTimeoutMs), st: pgMs(params.statementTimeoutMs), it: pgMs(params.idleInTxTimeoutMs) };
      const cc = pgMs(params.connectionCheckMs);
      const of = (pred: (t: string) => boolean) => obs.records.filter((r) => pred(r.text));
      const expectAll = (rs: typeof obs.records, v: Record<string, string>, n: number) => {
        expect(rs).toHaveLength(n);
        for (const r of rs) expect({ lt: r.lt, st: r.st, it: r.it, cc: r.cc, cmm: r.cmm, sc: r.sc, iso: r.iso }).toEqual({ ...v, cc, cmm: 'warning', sc: 'on', iso: 'read committed' });
      };
      expectAll(of((t) => t.startsWith(CLAIM_PREFIX)), { lt: def.lt, st: std.st, it: std.it }, 5); // claim: lock_timeout "—"
      expectAll(of((t) => t === CLAIM_RELEASE_SELECT_SQL), std, 2); // imediata e adiada (canal deferred_release)
      expectAll(of((t) => t === REVOKE_SELECT_SQL), std, 4); // conclusão, falha, devolução graceful, revogação graceful
      expectAll(of((t) => t === HEARTBEAT_INITIAL_SQL || t === HEARTBEAT_REGULAR_SQL),
        { lt: pgMs(params.heartbeatLockTimeoutMs), st: pgMs(params.heartbeatQueryTimeoutMs), it: pgMs(params.heartbeatQueryTimeoutMs) }, 2);
      expectAll(of((t) => t === RECOVERY_RA_SQL), { lt: '2s', st: '10s', it: '10s' }, 1);
      expectAll(of((t) => t === PROBE_SQL), std, 1);
      // depois do COMMIT, na mesma conexão do pool, os valores voltam aos do servidor
      expect(h.pool.idleCount).toBeGreaterThan(0);
      const c = await h.pool.connect();
      try {
        const r = (await c.query("SELECT current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st, current_setting('idle_in_transaction_session_timeout') AS it, current_setting('client_connection_check_interval') AS cc")).rows[0];
        expect(r).toEqual(def);
      } finally { c.release(); }
    }, 30_000);
  }
});

describe('TY1 — CC = 0 é enviado explicitamente (não depende do padrão do servidor)', () => {
  it('a abertura de cada unidade traz SET LOCAL client_connection_check_interval = 0', async () => {
    const { h } = await setup(undefined, P({ connectionCheckMs: 0 }));
    await insertJob(admin);
    const rec = installPgRecorder();
    try {
      const j = await claimed(h);
      await runHeartbeat(h.deps, h.hb, { jobId: j.id, token: j.lease_token }, 'initial');
      await runRevoke(h.deps, 'complete', { jobId: j.id, token: j.lease_token });
      await runRecovery(h.deps, new RecoveryState());
      const sets = rec.queries.filter((q) => q.client.applicationName === h.app && q.text.startsWith('SET LOCAL client_connection_check_interval'));
      const begins = rec.queries.filter((q) => q.client.applicationName === h.app && q.text.startsWith('BEGIN ISOLATION LEVEL'));
      expect(sets.length).toBe(begins.length);
      expect(sets.length).toBeGreaterThanOrEqual(4);
      expect(new Set(sets.map((q) => q.text))).toEqual(new Set(['SET LOCAL client_connection_check_interval = 0']));
    } finally { rec.uninstall(); }
  });
});

describe('TY2/TP4 — fora do protocolo, os valores são os do servidor', () => {
  it('db/pool.ts: configuração do pool sem parâmetro de sessão; withTransaction e conexão nova com os padrões do servidor', async () => {
    const { pool, withTransaction } = await import('../src/db/pool.js');
    const def = await serverDefaults(admin);
    const opts = (pool as unknown as { options: Record<string, unknown> }).options;
    for (const k of ['statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'query_timeout', 'options']) expect(opts[k]).toBeUndefined();
    const inTx = await withTransaction(async (c) => (await c.query("SELECT current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st, current_setting('idle_in_transaction_session_timeout') AS it, current_setting('client_connection_check_interval') AS cc")).rows[0]);
    expect(inTx).toEqual(def);
  });
});

describe('TW1 — withTransaction: ROLLBACK que falha descarta a conexão e preserva o erro original', () => {
  it('erro original preservado; a conexão não volta ao pool', async () => {
    const { pool, withTransaction } = await import('../src/db/pool.js');
    let pid = 0;
    const err = await withTransaction(async (c) => {
      pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p;
      const orig = c.query.bind(c);
      (c as unknown as { query: unknown }).query = (q: unknown, ...a: unknown[]) => (q === 'ROLLBACK' ? Promise.reject(new Error('falha do ROLLBACK')) : (orig as (...x: unknown[]) => unknown)(q, ...a));
      throw new Error('erro original');
    }).catch((e: Error) => e);
    expect(err.message).toBe('erro original');
    await expect.poll(async () => (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].n, { timeout: 3000 }).toBe(0);
    expect(pool.totalCount).toBeGreaterThanOrEqual(0);
  });
});

describe('TY3 (a), (b) — revogação e heartbeat com 57014 e 55P03', () => {
  it('(a) revogação: instrução atrasada além de ST → 57014, ROLLBACK, job inalterado, 3 execuções; lock além de LT → 55P03', async () => {
    const { h } = await setup(undefined);
    const id = await insertJob(admin, { type: 's02.sleep_rev' });
    const j = await claimed(h);
    const before = await jobRow(admin, id);
    const rec = installPgRecorder();
    try {
      expect(await runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token })).toEqual({ kind: 'gave_up', executions: 3 });
      const upd = rec.queries.filter((q) => q.client.applicationName === h.app && q.text === REVOKE_COMPLETE_SQL);
      expect(upd).toHaveLength(3);
      expect(upd.every((q) => (q.error as { code?: string })?.code === '57014')).toBe(true);
    } finally { rec.uninstall(); }
    expect(await jobRow(admin, id)).toEqual(before);
    await admin.query("UPDATE jobs SET type = 's02.unit' WHERE id = $1", [id]);
    const lock = await lockRow(id);
    const rec2 = installPgRecorder();
    try {
      const p = runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token });
      await sleep(800);
      await lock.query('ROLLBACK');
      expect(await p).toMatchObject({ kind: 'revoked', executions: 2 });
      const sel = rec2.queries.filter((q) => q.client.applicationName === h.app && q.text === REVOKE_SELECT_SQL);
      expect((sel[0].error as { code?: string }).code).toBe('55P03');
    } finally { rec2.uninstall(); }
  }, 20_000);

  it('(b) heartbeat: lock além de HBL → 55P03; instrução além de HBQ → 57014; o seguinte renova na mesma conexão (nenhum 25P02); token trocado → 0 linhas', async () => {
    const { h } = await setup(undefined);
    const id = await insertJob(admin, { type: 's02.unit' });
    const j = await claimed(h);
    const t = { jobId: id, token: j.lease_token };
    const lock = await lockRow(id);
    expect(await runHeartbeat(h.deps, h.hb, t, 'initial')).toMatchObject({ kind: 'failed', unknown: false, sqlstate: '55P03' });
    await lock.query('ROLLBACK');
    await admin.query("UPDATE jobs SET type = 's02.sleep_hb' WHERE id = $1", [id]);
    expect(await runHeartbeat(h.deps, h.hb, t, 'initial')).toMatchObject({ kind: 'failed', unknown: false, sqlstate: '57014' });
    await admin.query("UPDATE jobs SET type = 's02.unit' WHERE id = $1", [id]);
    expect(await runHeartbeat(h.deps, h.hb, t, 'initial')).toMatchObject({ kind: 'renewed' });
    expect(await runHeartbeat(h.deps, h.hb, t, 'regular')).toMatchObject({ kind: 'renewed' });
    expect(h.hb.opened).toBe(1);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [id]);
    expect(await runHeartbeat(h.deps, h.hb, t, 'regular')).toMatchObject({ kind: 'lost' });
  }, 20_000);
});

describe('TY3 (c) — ociosidade além de IT (25P03): o processo não termina, o lock é liberado e a unidade trata como desconhecido', () => {
  it('claim: COMMIT retido além de IT → job queued com attempts inalterado; lock liberado; liberação não escreve', async () => {
    let hold = true;
    const { h } = await setup({ onClientMessage: async (_c, _m, text) => { if (text === 'COMMIT' && hold) { hold = false; await sleep(6500); } return 'pass' as const; } },
      P({ lockTimeoutMs: 500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 5000 }));
    const id = await insertJob(admin, { attempts: 1 });
    const c = await runClaim({ ...h.deps, workerId: h.workerId });
    expect(c.kind).toBe('release_needed');
    if (c.kind !== 'release_needed') return;
    const probe = await adminClient('tf_test_nowait');
    extra.push(probe);
    await probe.query('BEGIN');
    await probe.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE NOWAIT', [id]);
    await probe.query('ROLLBACK');
    expect(await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token })).toMatchObject({ kind: 'not_ours' });
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 0 });
  }, 30_000);

  it('heartbeat: COMMIT retido além de HBQ → falha de batimento desconhecida; conexão recriada no seguinte', async () => {
    let hold = false;
    const { h } = await setup({ onClientMessage: async (_c, _m, text) => { if (text === 'COMMIT' && hold) { hold = false; await sleep(2500); } return 'pass' as const; } });
    const id = await insertJob(admin);
    const j = await claimed(h);
    hold = true;
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'failed', unknown: true });
    await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'renewed' });
    expect(h.hb.opened).toBe(2);
  }, 30_000);

  it('recuperação: pausa entre (R-a) e (R-b) além de 10 s → 25P03; linhas recuperadas no ciclo seguinte', async () => {
    let hold = true;
    const { h } = await setup({ onClientMessage: async (_c, _m, text) => { if (text === RECOVERY_RB_SQL && hold) { hold = false; await sleep(11_000); } return 'pass' as const; } });
    const id = await insertJob(admin);
    await claimed(h);
    await ageLease(admin, id, 60);
    expect((await runRecovery(h.deps, new RecoveryState())).kind).toBe('error');
    await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true);
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id }] });
  }, 40_000);
});

describe('TY3 (h) — limites no cliente: QT e CA', () => {
  it('claim com a resposta do UPDATE retida além de QT: desiste, destrói a conexão sem ROLLBACK; job queued, attempts inalterado', async () => {
    let qt = 0;
    let seen = 0;
    const { h, proxy } = await setup({ onServerMessage: async (_c, m, ctx) => { if (ctx.pendingQuery?.startsWith(CLAIM_PREFIX) && m.type !== 'Z') { seen ||= Date.now(); await sleep(qt + 300); } return [m.bytes]; } });
    qt = h.params.queryTimeoutMs;
    const id = await insertJob(admin, { attempts: 1 });
    expect(await runClaim({ ...h.deps, workerId: h.workerId })).toEqual({ kind: 'not_claimed', outcome: 'body_failed' });
    expect(Date.now() - seen).toBeLessThan(qt + 400); // desistiu em QT e destruiu: não esperou um ROLLBACK (que ficaria preso atrás da consulta)
    const pid = h.pids.at(-1)!;
    await sleep(800); // depois da resposta retida: nada mais é enviado nessa conexão
    expect(proxy.clientQueries()).not.toContain('ROLLBACK');
    expect((await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].n).toBe(0);
    await expect.poll(async () => (await jobRow(admin, id)).status, { timeout: 5000 }).toBe('queued');
    expect(await jobRow(admin, id)).toMatchObject({ attempts: 1 });
  });

  it('pool esgotado: a aquisição desiste em CA; a conexão que chega depois volta ao pool sem uso', async () => {
    const { h } = await setup(undefined);
    await insertJob(admin);
    const held: pg.PoolClient[] = [];
    for (let i = 0; i < PROTOCOL_POOL_MAX; i++) held.push(await h.pool.connect()); // PR 3 (G2, D3-7): max 10 (era o literal 8)
    const t0 = Date.now();
    expect(await runClaim({ ...h.deps, workerId: h.workerId })).toEqual({ kind: 'not_claimed', outcome: 'acquire_failed' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(h.params.acquireTimeoutMs - 50);
    for (const c of held) c.release();
    await expect.poll(() => h.pool.idleCount, { timeout: 3000 }).toBe(h.pool.totalCount);
    expect(h.pool.waitingCount).toBe(0); // o pedido abandonado saiu da fila (connectionTimeoutMillis = CA)
  });
});

describe('TY3 (i) — statement_timeout finito e client_min_messages antes do COMMIT de toda unidade que escreve', () => {
  it('nunca 0; warning; QT ativo no COMMIT (estouro → desconhecido, conexão destruída sem ROLLBACK)', async () => {
    const { h } = await setup(undefined);
    const obs = installObserver((t) => t === 'COMMIT');
    try {
      const a = await insertJob(admin);
      const j = await claimed(h);
      await runHeartbeat(h.deps, h.hb, { jobId: a, token: j.lease_token }, 'initial');
      await runHeartbeat(h.deps, h.hb, { jobId: a, token: j.lease_token }, 'regular');
      await runRevoke(h.deps, 'fail', { jobId: a, token: j.lease_token, error: 'x' });
      await admin.query('UPDATE jobs SET run_at = clock_timestamp() WHERE id = $1', [a]);
      const j2 = await claimed(h);
      await runClaimRelease(h.deps, { jobId: a, token: j2.lease_token });
      const j3 = await claimed(h);
      await runPrestartGraceful(h.deps, { jobId: a, token: j3.lease_token, hu: Date.now() });
      await admin.query('UPDATE jobs SET run_at = clock_timestamp() WHERE id = $1', [a]);
      const j4 = await claimed(h);
      await ageLease(admin, a, 60);
      await runRecovery(h.deps, new RecoveryState());
      void j4;
    } finally { obs.uninstall(); }
    expect(obs.records.length).toBeGreaterThanOrEqual(10);
    for (const r of obs.records) { expect(r.st).not.toBe('0'); expect(r.cmm).toBe('warning'); }
    const sts = new Set(obs.records.map((r) => r.st));
    expect(sts).toEqual(new Set([pgMs(h.params.statementTimeoutMs), pgMs(h.params.heartbeatQueryTimeoutMs), '10s']));
  });

  it('QT_HB no COMMIT do batimento: resposta retida → desconhecido, conexão destruída sem ROLLBACK, contenção', async () => {
    let hold = false;
    const { h, proxy } = await setup({ onServerMessage: async (_c, m, ctx) => { if (hold && ctx.pendingQuery === 'COMMIT' && m.type === 'C') { hold = false; await sleep(2000); } return [m.bytes]; } });
    const id = await insertJob(admin);
    const j = await claimed(h);
    hold = true;
    const n0 = proxy.clientQueries().length;
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'failed', unknown: true, cause: 'commit_unknown' });
    expect(proxy.clientQueries().slice(n0)).not.toContain('ROLLBACK');
  });
});

describe('TY3 (j-ci) — aviso e erro no COMMIT (gatilho de restrição adiado)', () => {
  it('claim com aviso → não inicia; segue a liberação do claim; pausa commit_unknown', async () => {
    const { h } = await setup(undefined);
    const id = await insertJob(admin, { type: 's02.warn' });
    const c = await runClaim({ ...h.deps, workerId: h.workerId });
    expect(c.kind).toBe('release_needed');
    expect(h.pauses).toContain('commit_unknown');
    if (c.kind !== 'release_needed') return;
    const r = await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token });
    expect(['returned', 'not_ours']).toContain(r.kind);
    expect((await jobRow(admin, id)).status).toBe('queued');
  });

  it('batimento com aviso → falha de batimento; revogação com aviso → releitura NV9 (o job já não é do token: para sem escrever)', async () => {
    const { h } = await setup(undefined);
    const id = await insertJob(admin);
    const j = await claimed(h);
    await admin.query("UPDATE jobs SET type = 's02.warn' WHERE id = $1", [id]);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'failed', unknown: true });
    await expect.poll(() => h.orphans.isEmpty, { timeout: 5000 }).toBe(true);
    expect(await runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token })).toEqual({ kind: 'stopped', executions: 1 });
    expect((await jobRow(admin, id)).status).toBe('succeeded');
  });

  it('RAISE EXCEPTION no COMMIT → (c) não confirmado, sem destruição da conexão; o job continua queued', async () => {
    const { h } = await setup(undefined);
    const id = await insertJob(admin, { type: 's02.failc', attempts: 1 });
    expect(await runClaim({ ...h.deps, workerId: h.workerId })).toEqual({ kind: 'not_claimed', outcome: 'commit_not_confirmed' });
    expect(h.pool.idleCount).toBe(1);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1 });
  });
});

describe('TL6 — revogação com resultado desconhecido (releitura NV9)', () => {
  it('conexão derrubada DEPOIS do COMMIT: a releitura vê que confirmou; nenhuma segunda escrita', async () => {
    const { h, proxy } = await setup({ onServerMessage: (_c, m, ctx) => (ctx.pendingQuery === 'COMMIT' && m.type === 'C' && armed ? (armed = false, 'close') : [m.bytes]) });
    let armed = false;
    const id = await insertJob(admin);
    const j = await claimed(h);
    armed = true;
    expect(await runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token })).toEqual({ kind: 'stopped', executions: 1 });
    expect(proxy.clientQueries().filter((q) => q === REVOKE_COMPLETE_SQL)).toHaveLength(1);
    expect((await jobRow(admin, id)).status).toBe('succeeded');
  });

  it('conexão derrubada ANTES do COMMIT: a releitura vê o job ainda do token; nova execução dentro das 3', async () => {
    let armed = false;
    const { h } = await setup({ onClientMessage: (_c, _m, text) => (text === 'COMMIT' && armed ? (armed = false, 'close') : 'pass') });
    const id = await insertJob(admin);
    const j = await claimed(h);
    armed = true;
    expect(await runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token })).toEqual({ kind: 'revoked', executions: 2 });
    expect((await jobRow(admin, id)).status).toBe('succeeded');
  });
});

describe('Devolução graceful: resultado desconhecido (releitura NV9) e ERROR seguidos', () => {
  it('conexão derrubada antes do COMMIT → releitura vê o job do claim → nova execução devolve', async () => {
    let armed = false;
    const { h } = await setup({ onClientMessage: (_c, _m, text) => (text === 'COMMIT' && armed ? (armed = false, 'close') : 'pass') });
    const id = await insertJob(admin);
    const j = await claimed(h);
    armed = true;
    expect(await runPrestartGraceful(h.deps, { jobId: id, token: j.lease_token, hu: Date.now() })).toMatchObject({ kind: 'returned', executions: 2 });
  });

  it('conexão derrubada depois do COMMIT → releitura vê que já não é do token → para sem escrever', async () => {
    let armed = false;
    const { h } = await setup({ onServerMessage: (_c, m, ctx) => (ctx.pendingQuery === 'COMMIT' && m.type === 'C' && armed ? (armed = false, 'close') : [m.bytes]) });
    const id = await insertJob(admin);
    const j = await claimed(h);
    armed = true;
    expect(await runPrestartGraceful(h.deps, { jobId: id, token: j.lease_token, hu: Date.now() })).toEqual({ kind: 'stopped', reason: 'reread', executions: 1 });
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', prestart_returns: 1 });
  });

  it('3 ERROR seguidos (SQLSTATE fora de 55P03/57014/40P01) → para sem escrever', async () => {
    const { h } = await setup(undefined);
    const id = await insertJob(admin, { type: 's02.grace_err' });
    const j = await claimed(h);
    expect(await runPrestartGraceful(h.deps, { jobId: id, token: j.lease_token, hu: Date.now() })).toEqual({ kind: 'stopped', reason: 'errors', executions: 3 });
    expect(await jobRow(admin, id)).toMatchObject({ status: 'running', lease_token: j.lease_token });
  }, 20_000);
});

/** Injeções da abertura do claim (casos (iii) do (m19)) numa conexão de sessão do proxy. */
type Inject = 'g1' | 'g2' | 'g3_notice' | 'g4' | 'qt' | 'close' | 'err_close' | 'tag' | 'none';
function openingRules(get: () => Inject, qt: () => number): ProxyRules {
  return {
    onServerMessage: async (conn, m, ctx) => {
      const mode = get();
      if (mode === 'none' || !ctx.pendingQuery?.startsWith('BEGIN')) return [m.bytes];
      if (mode === 'g1' || mode === 'g2' || mode === 'g4') {
        const code = mode === 'g1' ? TEST_GROUP1_CODE : mode === 'g2' ? TEST_GROUP2_CODE : 'XX000';
        return m.type === 'C' ? [build.errorResponse(code)] : m.type === 'Z' ? [build.readyForQuery('I')] : [m.bytes];
      }
      if (mode === 'g3_notice') return m.type === 'C' ? [build.notice(), m.bytes] : [m.bytes];
      if (mode === 'qt') { await sleep(qt() + 300); return [m.bytes]; }
      if (mode === 'close') return 'close';
      if (mode === 'err_close') return m.type === 'C' ? [build.errorResponse('XX000')] : 'close';
      if (mode === 'tag') return m.type === 'C' ? [build.commandComplete('SELECT 1')] : [m.bytes];
      void conn;
      return [m.bytes];
    },
  };
}

describe('TATT e TY3 (m19)(iii)(j), (l) — abertura do claim', () => {
  it('TATT: todos os casos do (m19)(iii) no claim, em sequência, terminam com attempts = k (job queued, token nulo)', async () => {
    let mode: Inject = 'none';
    let qt = 0;
    const { h } = await setup(openingRules(() => mode, () => qt));
    qt = h.params.queryTimeoutMs;
    const id = await insertJob(admin, { attempts: 3 });
    const seen: string[] = [];
    for (const m of ['g1', 'g2', 'g4', 'qt', 'close', 'err_close', 'g3_notice', 'tag'] as Inject[]) {
      mode = m;
      const r = await runClaim({ ...h.deps, workerId: h.workerId });
      seen.push(`${m}:${r.kind === 'not_claimed' ? r.outcome : r.kind}`);
      expect(r.kind).toBe('not_claimed');
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 3, lease_token: null });
    }
    expect(seen.every((s) => s.endsWith('open_failed'))).toBe(true);
  }, 30_000);

  it('(j) três falhas do grupo 3 seguidas no claim → pausa unit_open_repeated', async () => {
    let mode: Inject = 'g3_notice';
    const { h } = await setup(openingRules(() => mode, () => 0));
    const entries: string[] = [];
    let g = 1;
    const ctl = { get currentGeneration() { return g; }, enter: (r: string) => { g++; entries.push(r); } };
    const streak = new ClaimOpenStreak(ctl as never);
    await insertJob(admin);
    for (let i = 0; i < 3; i++) await runClaim({ ...h.deps, workerId: h.workerId, streak });
    expect(entries).toEqual(['unit_open_repeated']);
    mode = 'none';
  });

  it('(l) zeramento: sucesso entre as falhas; falha do grupo 1 entre as falhas; entrada na pausa por outro motivo entre as falhas → sem pausa', async () => {
    let mode: Inject = 'g3_notice';
    const { h } = await setup(openingRules(() => mode, () => 0));
    const entries: string[] = [];
    let g = 1;
    const ctl = { get currentGeneration() { return g; }, enter: (r: string) => { g++; entries.push(r); } };
    const streak = new ClaimOpenStreak(ctl as never);
    const run = async (m: Inject) => { mode = m; await runClaim({ ...h.deps, workerId: h.workerId, streak }); };
    await run('g3_notice'); await run('g3_notice'); await run('none'); await run('g3_notice'); await run('g3_notice');
    expect(entries).toEqual([]);
    await run('g3_notice'); // terceira desde o sucesso → agora sim (controle)
    expect(entries).toEqual(['unit_open_repeated']);
    entries.length = 0;
    await run('g3_notice'); await run('g3_notice'); await run('g1'); await run('g3_notice'); await run('g3_notice');
    expect(entries).toEqual([]);
    await run('none');
    await run('g3_notice'); await run('g3_notice'); ctl.enter('commit_unknown'); entries.length = 0; await run('g3_notice'); await run('g3_notice');
    expect(entries).toEqual([]);
  });
});

describe('P2-1 (auditoria do PR 2c-1): falha de abertura nas unidades com orçamento conta uma execução e segue o orçamento', () => {
  for (const m of ['g4', 'err_close'] as Inject[]) {
    it(`${m === 'g4' ? 'grupo 4 (XX000 + ReadyForQuery)' : 'grupo 3 (ErrorResponse + fim da conexão)'}: liberação do claim, revogação e devolução graceful usam as 3 execuções; job inalterado`, async () => {
      let mode: Inject = 'none';
      const { h } = await setup(openingRules(() => mode, () => 0));
      const id = await insertJob(admin);
      const j = await claimed(h);
      const before = await jobRow(admin, id);
      mode = m;
      expect(await runClaimRelease(h.deps, { jobId: id, token: j.lease_token })).toEqual({ kind: 'gave_up', executions: 3 });
      expect(await runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token })).toEqual({ kind: 'gave_up', executions: 3 });
      expect(await runPrestartGraceful(h.deps, { jobId: id, token: j.lease_token, hu: Date.now() }, { executions: 3 })).toEqual({ kind: 'stopped', reason: 'executions', executions: 3 }); // P3-3 (G4): motivo próprio
      mode = 'none';
      expect(await jobRow(admin, id)).toEqual(before);
    }, 30_000);
  }
});

describe('TY3 (m19)(iii)(k) — conexão devolvida ao envoltório com transação aberta (A-3: fonte de conexão de teste no construtor interno)', () => {
  it('getTransactionStatus() ≠ I → grupo 3, nenhum byte enviado, conexão destruída; R1 com a violação esperada só nesse BEGIN', async () => {
    const { h } = await setup(undefined);
    const c = new pg.Client({ ...h.config });
    await c.connect();
    await runInitQuery(c, h.app, h.params.lockTimeoutMs, h.diag, h.cap.events);
    const pid = identityOf(c)!.pid;
    const rec = installPgRecorder();
    let lent = false;
    const env = createTestEnvelope({ pool: h.pool, orphans: new OrphanRegistry(h.clock.time, h.cap.events), events: h.cap.events, clock: h.clock, workerId: h.workerId,
      onPauseEntry: () => {}, contain: () => {} }, { connectionSource: { lend: async () => { lent = true; return { client: c, giveBack: (d) => { if (d) c.end().catch(() => {}); } }; } } });
    try {
      await c.query("SET client_min_messages = 'error'");
      await c.query('BEGIN');
      const n = rec.queries.length;
      const r = await runClaim({ ...h.deps, envelope: env, workerId: h.workerId });
      expect(lent).toBe(true);
      expect(r).toEqual({ kind: 'not_claimed', outcome: 'open_failed' });
      expect(rec.queries.slice(n).filter((q) => q.client.client === c)).toEqual([]); // nenhum byte da unidade
      const v = protocolR1(rec);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatchObject({ kind: 'mode_a', detail: 'BEGIN' });
    } finally { rec.uninstall(); }
    await expect.poll(async () => (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].n, { timeout: 3000 }).toBe(0);
    expect(h.cap.named('worker.unit_open_failure').at(-1)!.fields).toMatchObject({ unit_kind: 'claim', group: 3, category: 'tx_status_not_idle' });
  });
});

describe('TPA1 (componente) e os elos de TPA3/TPA5 com o claim e o heartbeat', () => {
  async function rig(get: () => Inject) {
    let ctl!: ReturnType<typeof createTestPauseController>;
    const { h } = await setup(openingRules(get, () => 0), P(), { onPauseEntry: (r) => ctl.enter(r) });
    const gate = new WorkGate(h.clock.time, h.clock.time.now() - 10 * 60_000, h.params.queryTimeoutMs, h.orphans);
    gate.recordSweep({ ok: true, orphanFound: false, startedAt: h.clock.time.now() });
    ctl = createTestPauseController({ clock: h.clock, gate, orphans: h.orphans, events: h.cap.events, params: h.params });
    ctl.probeConfirmed(ctl.currentGeneration); // sai da pausa inicial do boot
    expect(ctl.claimAllowed()).toBe(true);
    const streak = new ClaimOpenStreak(ctl);
    return { h, ctl, streak };
  }

  for (const [m, reason, times] of [['g2', 'unit_open_permanent', 1], ['g4', 'unit_open_unclassified', 1], ['g3_notice', 'unit_open_repeated', 3]] as const) {
    it(`TPA1: caso ${m === 'g2' ? '(b)' : m === 'g4' ? '(c)' : '(j)'} do (m19) no claim aciona a pausa (${reason}) e bloqueia o claim`, async () => {
      let mode: Inject = m;
      const { h, ctl, streak } = await rig(() => mode);
      await insertJob(admin);
      const rec = installPgRecorder();
      try {
        for (let i = 0; i < times; i++) if (ctl.claimAllowed()) await runClaim({ ...h.deps, workerId: h.workerId, streak });
        expect(ctl.isPaused).toBe(true);
        expect(h.cap.named('worker.claim_pause').at(-1)!.fields).toMatchObject({ reason, renewed: false });
        mode = 'none';
        for (let i = 0; i < 3; i++) if (ctl.claimAllowed()) await runClaim({ ...h.deps, workerId: h.workerId, streak });
        expect(rec.queries.filter((q) => q.text.startsWith(CLAIM_PREFIX))).toEqual([]); // nenhum claim
      } finally { rec.uninstall(); }
    });
  }

  it('TPA5 (origem heartbeat): falhas do grupo 4 na abertura do batimento renovam a pausa com no máximo um renewed = true por minuto por motivo', async () => {
    let mode: Inject = 'none';
    const { h, ctl } = await rig(() => mode);
    const id = await insertJob(admin);
    const j = await claimed(h);
    const g0 = ctl.currentGeneration;
    mode = 'g4';
    for (let i = 0; i < 6; i++) {
      expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'regular')).toMatchObject({ kind: 'failed', cause: 'open_group_4' });
      h.clock.advanceTime(h.params.heartbeatSeconds * 1000);
    }
    const ev = h.cap.named('worker.claim_pause');
    expect(ev.filter((e) => e.fields.renewed === false)).toHaveLength(1);
    expect(ev.filter((e) => e.fields.renewed === true)).toHaveLength(1); // 6 × 5 s = 30 s < 1 min
    expect(ctl.currentGeneration).toBe(g0 + 6); // G_p avança a cada entrada
  });
});

describe('PR2B2-05 — erro de orphans.add com a conexão já destruída', () => {
  it('violação da regra do canal no passo 1: a conexão é destruída antes de o erro se propagar', async () => {
    let armed = false;
    const { h } = await setup({ onClientMessage: (_c, _m, text) => (text === 'COMMIT' && armed ? 'close' : 'pass') });
    const id = await insertJob(admin);
    const j = await claimed(h);
    (h.orphans as unknown as { add: () => void }).add = () => { throw new Error('cota de órfãos excedida (teste)'); };
    armed = true;
    const pidsBefore = [...h.pids];
    await expect(runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token })).rejects.toThrow(/cota de órfãos/);
    for (const pid of pidsBefore) {
      await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND state <> 'idle'", [pid])).rows[0].n, { timeout: 3000 }).toBe(0);
    }
    expect(h.pool.totalCount).toBe(h.pool.idleCount);
  });
});
