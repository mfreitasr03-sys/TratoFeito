/**
 * S0.2 PR 2c-2, F2 — heartbeat regular por timer encadeado, auto-fence por SF e contenção do `COMMIT` do batimento,
 * liberação adiada coordenada pelo laço (TEST_STRATEGY: TT1–TT2; TY3 (d), (m1), (m2), (m3), (m13); TL7, parte do
 * timer de SF no batimento inicial).
 *
 * O proxy de teste fica entre o protocolo e o PostgreSQL só nos casos de `COMMIT` preso ou socket fechado; a contenção
 * é a real (`Containment`). Parâmetros reduzidos só de teste (HB de 1 s etc.); as regras R-* não se aplicam a eles.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Containment, VERIFY_TERMINATE_SQL } from '../src/worker/protocol/contention.js';
import type { SuspectCommit } from '../src/worker/protocol/envelope.js';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { PauseProbe } from '../src/worker/protocol/probe.js';
import { ChainedHeartbeat } from '../src/worker/protocol/runtime/heartbeat-timer.js';
import { runJobCycle, type RuntimeHandler } from '../src/worker/protocol/runtime/job-cycle.js';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { CLAIM_RELEASE_SELECT_SQL, HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL, REVOKE_SELECT_SQL } from '../src/worker/protocol/units/sql.js';
import { ManualClock } from './support/manual-clock.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { createTestPauseController } from './support/protocol-test-factory.js';
import { runtimeHarness, type RuntimeHarness, type RuntimeHarnessOptions } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, insertJob, jobRow } from './support/units-harness.js';

let admin: pg.Client;
const open: { r: RuntimeHarness; proxy?: PgProxy }[] = [];
const extra: pg.Client[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  admin = await adminClient();
  // batimento regular atrasado (só os regulares: locked_at passa de claimed_at + 1 µs)
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_f2_slow() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('application_name') LIKE 'tfp1:%' AND OLD.type = 's02.f2_slow' AND NEW.status = 'running'
         AND NEW.locked_at > OLD.claimed_at + interval '1 microsecond' THEN PERFORM pg_sleep(1.5); END IF;
      RETURN NEW;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_f2_slow ON public.jobs');
  await admin.query('CREATE TRIGGER tf_test_f2_slow BEFORE UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.tf_test_f2_slow()');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_f2_warn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.type = 's02.f2_warn' AND NEW.status = 'running' THEN RAISE WARNING 'aviso no COMMIT (F2)'; END IF; RETURN NULL; END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_f2_warn ON public.jobs');
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_f2_warn AFTER UPDATE ON public.jobs DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.tf_test_f2_warn()`);
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_f2_slow ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_f2_slow()');
  await admin.query('DROP TRIGGER IF EXISTS tf_test_f2_warn ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_f2_warn()');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence'); await admin.query('DELETE FROM jobs'); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const o of open.splice(0)) { await o.r.close(); await o.proxy?.close(); }
});

const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ heartbeatSeconds: 1, heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700,
  selfFenceSeconds: 20, leaseSeconds: 30, recoveryGraceSeconds: 5, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, ...over });

/** Runtime com a contenção real; eventos com instante (para medir a ordem e os intervalos). */
async function rt(o: RuntimeHarnessOptions & { rules?: ProxyRules; autotestPassed?: boolean } = {}) {
  const proxy = o.rules ? await startPgProxy(testDbTarget(), o.rules) : undefined;
  const timed: { event: string; at: number; fields: Record<string, unknown> }[] = [];
  const suspects: { at: number; socketOpen: boolean }[] = [];
  let containment: Containment | undefined;
  const r = runtimeHarness({ params: P(), ...o, proxy, contain: (s: SuspectCommit) => { suspects.push({ at: Date.now(), socketOpen: s.socketOpen }); void containment!.start(s); } });
  const baseEvents = r.deps.events;
  const events = (e: string, l: Parameters<typeof baseEvents>[1], f: Parameters<typeof baseEvents>[2]) => { timed.push({ event: e, at: Date.now(), fields: { ...f } }); baseEvents(e, l, f); };
  containment = new Containment({ config: r.config, params: r.params, orphans: r.orphans, events, diag: r.diag, autotestPassed: () => o.autotestPassed ?? true, timers: new ManualClock().timers });
  const deps = { ...r.deps, events };
  const driver = new ChainedHeartbeat({ ...deps, heartbeat: r.hb });
  open.push({ r, proxy });
  return { r, proxy, timed, suspects, deps: { ...deps, driver }, containment };
}
async function claimed(r: RuntimeHarness) {
  const c = await runClaim({ ...r.deps, workerId: r.workerId });
  if (c.kind !== 'claimed') throw new Error(`claim: ${c.kind}`);
  return c;
}
async function lockRow(id: string): Promise<pg.Client> {
  const c = await adminClient('tf_test_f2_lock');
  extra.push(c);
  await c.query('BEGIN');
  await c.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
  return c;
}

/** Transações do heartbeat (por `Client`), com início (BEGIN) e fim (resposta do COMMIT/ROLLBACK ou erro). */
function installBeatLog() {
  const txs: { client: object; begin: number; end?: number; sql?: string; endedBy?: string }[] = [];
  const queries: { t: number; text: string; client: object }[] = [];
  const open = new Map<object, (typeof txs)[number]>();
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string };
    const text = typeof cfg === 'string' ? cfg : cfg?.text ?? '';
    const app = String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '');
    const res = orig.apply(this, args);
    if (!app.startsWith('tfp1:')) return res;
    queries.push({ t: Date.now(), text, client: this });
    if (/^BEGIN/.test(text)) { const tx = { client: this, begin: Date.now() }; open.set(this, tx); txs.push(tx); }
    const tx = open.get(this);
    if (tx && (text === HEARTBEAT_REGULAR_SQL || text === HEARTBEAT_INITIAL_SQL)) tx.sql = text;
    if (tx && (text === 'COMMIT' || text === 'ROLLBACK')) {
      const done = () => { tx.end = Date.now(); tx.endedBy = text; open.delete(this); };
      (res as Promise<unknown>).then(done, done);
    }
    return res;
  };
  return { txs, queries, beats: () => txs.filter((t) => t.sql === HEARTBEAT_REGULAR_SQL), uninstall: () => { proto.query = orig; } };
}

const until = (signal: AbortSignal, ms: number) => new Promise<void>((res) => { const t = setTimeout(res, ms); signal.addEventListener('abort', () => { clearTimeout(t); res(); }); });

describe('TY3 (d) — serialização do heartbeat (timer encadeado)', () => {
  it('batimento atrasado além de HB: no máximo um em voo; o seguinte começa em max(início + HB, fim); a revogação espera o batimento em voo; depois da parada, nenhuma conexão nova', async () => {
    const { r, deps } = await rt({ params: P({ heartbeatQueryTimeoutMs: 2500, heartbeatSeconds: 1 }) });
    const id = await insertJob(admin, { type: 's02.f2_slow' });
    const c = await claimed(r);
    const log = installBeatLog();
    let res;
    try {
      res = await runJobCycle({ ...deps, handlers: () => async () => { await sleep(4200); } }, c.job, c.h);
    } finally { log.uninstall(); }
    expect(res).toMatchObject({ kind: 'completed', revoke: { kind: 'revoked' } });
    const beats = log.beats();
    expect(beats.length).toBeGreaterThanOrEqual(2);
    // nunca dois batimentos em voo: os intervalos [BEGIN, fim] não se sobrepõem
    for (let i = 1; i < beats.length; i++) {
      expect(beats[i - 1].end).toBeDefined();
      expect(beats[i].begin).toBeGreaterThanOrEqual(beats[i - 1].end!);
      expect(beats[i].begin).toBeGreaterThanOrEqual(beats[i - 1].begin + 1000 - 50);
    }
    // a revogação começou depois do fim do último batimento (o batimento em voo foi aguardado)
    const revokeAt = log.queries.find((q) => q.text === REVOKE_SELECT_SQL)!.t;
    expect(revokeAt).toBeGreaterThanOrEqual(beats[beats.length - 1].end!);
    expect((await jobRow(admin, id)).status).toBe('succeeded');
    const opened = r.hb.opened;
    await sleep(2500);
    expect(r.hb.opened).toBe(opened);
    expect(log.queries.filter((q) => q.t > revokeAt && q.text === HEARTBEAT_REGULAR_SQL)).toEqual([]);
  }, 30_000);
});

describe('TT1–TT2 — falha transitória e auto-fence', () => {
  it('TT1: batimento com falha transitória (55P03) retoma; a renovação seguinte rearma o SF (sem auto-fence); o handler conclui sem aborto', async () => {
    const { r, deps, timed } = await rt({ params: P({ selfFenceSeconds: 3 }) });
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    let aborted = false;
    const p = runJobCycle({ ...deps, handlers: () => async (_p, ctx) => { await sleep(4000); aborted = ctx.signal.aborted; } }, c.job, c.h);
    await sleep(800);
    const l = await lockRow(id);
    await expect.poll(() => timed.filter((e) => e.event === 'job.heartbeat_failed' && e.fields.sqlstate === '55P03').length, { timeout: 5000 }).toBeGreaterThanOrEqual(1);
    await l.query('ROLLBACK');
    expect(await p).toMatchObject({ kind: 'completed' });
    expect(aborted).toBe(false);
    expect(timed.filter((e) => e.event === 'job.self_fenced')).toEqual([]);
    expect((await jobRow(admin, id)).status).toBe('succeeded');
  }, 20_000);

  it('TT1: depois da falha, um batimento confirma e estende o lease (lease_expires_at cresce)', async () => {
    const { r, deps, timed } = await rt();
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    const seen: number[] = [];
    const p = runJobCycle({ ...deps, handlers: () => async () => {
      const l = await lockRow(id); await sleep(1700); await l.query('ROLLBACK');
      seen.push(new Date((await jobRow(admin, id)).lease_expires_at).getTime());
      await sleep(2200);
      seen.push(new Date((await jobRow(admin, id)).lease_expires_at).getTime());
    } }, c.job, c.h);
    expect(await p).toMatchObject({ kind: 'completed' });
    expect(timed.some((e) => e.event === 'job.heartbeat_failed')).toBe(true);
    expect(seen[1]).toBeGreaterThan(seen[0]);
  }, 20_000);

  it('TT2: heartbeat bloqueado → auto-fence em h + SF, antes do prazo do banco; signal abortado; sem escrita final', async () => {
    const { r, deps, timed } = await rt({ params: P({ selfFenceSeconds: 3 }) });
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    let abortedAt: number | undefined;
    let l: pg.Client | undefined;
    const t0 = Date.now();
    const p = runJobCycle({ ...deps, handlers: () => async (_p, ctx) => {
      l = await lockRow(id);
      await until(ctx.signal, 10_000);
      if (ctx.signal.aborted) abortedAt = Date.now();
    } }, c.job, c.h);
    expect(await p).toEqual({ kind: 'lost' });
    await l!.query('ROLLBACK');
    const fence = timed.find((e) => e.event === 'job.self_fenced')!;
    expect(fence.fields).toMatchObject({ how: 'timer' });
    expect(Number(fence.fields.since_h_ms)).toBeGreaterThanOrEqual(3000 - 50);
    expect(Number(fence.fields.since_h_ms)).toBeLessThan(3000 + 500);
    expect(abortedAt).toBeDefined();
    expect(abortedAt! - t0).toBeLessThan(5000);
    const row = await jobRow(admin, id);
    expect(row).toMatchObject({ status: 'running', lease_token: c.job.lease_token }); // nenhuma escrita final
    expect(fence.at).toBeLessThan(new Date(row.lease_expires_at).getTime()); // antes do prazo do banco
    expect(timed.some((e) => e.event === 'job.lease_lost')).toBe(true);
  }, 20_000);
});

describe('ChainedHeartbeat — perda de posse', () => {
  it('0 linhas num batimento regular (token trocado) → signal abortado, nenhum batimento a mais, sem escrita final', async () => {
    const { r, deps, timed } = await rt();
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    let aborted = false;
    const log = installBeatLog();
    let res;
    try {
      res = await runJobCycle({ ...deps, handlers: () => async (_p, ctx) => {
        await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [id]);
        await until(ctx.signal, 5000);
        aborted = ctx.signal.aborted;
        await sleep(1500);
      } }, c.job, c.h);
    } finally { log.uninstall(); }
    expect(res).toEqual({ kind: 'lost' });
    expect(aborted).toBe(true);
    expect(log.beats()).toHaveLength(1);
    expect(timed.some((e) => e.event === 'job.heartbeat_lost')).toBe(true);
    expect(log.queries.some((q) => q.text === REVOKE_SELECT_SQL)).toBe(false);
    expect((await jobRow(admin, id)).status).toBe('running');
  }, 20_000);
});

describe('TL7 (F2) — timer de SF no batimento inicial', () => {
  it('em h + SF o timer destrói a conexão dedicada com o batimento inicial em voo (sem esperar o HBL) e segue para a tarefa graceful', async () => {
    const { r, deps } = await rt({ params: P({ selfFenceSeconds: 1, heartbeatLockTimeoutMs: 8000, heartbeatQueryTimeoutMs: 9000 }) });
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    const l = await lockRow(id);
    const t = Date.now();
    expect(await runJobCycle({ ...deps, handlers: () => async () => {} }, c.job, c.h)).toEqual({ kind: 'not_started', reason: 'graceful' });
    expect(Date.now() - t).toBeLessThan(3000); // não esperou o lock_timeout de 8 s do batimento
    await l.query('ROLLBACK');
    await expect.poll(() => r.deps.graceful.occupied, { timeout: 15_000, interval: 100 }).toBe(false);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', prestart_returns: 1 });
  }, 30_000);
});

/** Regras do proxy: segura (ou fecha) o `COMMIT` dos batimentos regulares. */
function regularCommitRules(mode: 'hold_response' | 'close_on_commit') {
  const st = { regularConns: new Set<number>(), held: 0, releaseAll: () => {} };
  const waiters: (() => void)[] = [];
  st.releaseAll = () => { for (const w of waiters.splice(0)) w(); };
  const rules: ProxyRules = {
    onClientMessage: (conn, _m, text) => {
      if (text === HEARTBEAT_REGULAR_SQL) st.regularConns.add(conn.id);
      if (text === 'COMMIT' && st.regularConns.has(conn.id)) {
        st.regularConns.delete(conn.id);
        if (mode === 'close_on_commit') { st.held++; conn.close(); return 'drop'; }
        st.held++;
        (conn as unknown as { holdCommit: boolean }).holdCommit = true;
      }
      return 'pass';
    },
    onServerMessage: async (conn, m, ctx) => {
      const c = conn as unknown as { holdCommit?: boolean };
      if (c.holdCommit && ctx.pendingQuery === 'COMMIT' && m.type === 'C') { c.holdCommit = false; await new Promise<void>((r) => waiters.push(r)); }
      return [m.bytes];
    },
    onCancel: () => 'drop',
  };
  return { rules, st };
}

describe('TY3 (m1)–(m3) — COMMIT do batimento regular: QT_HB, timer de SF e evento error', () => {
  it('(m1) COMMIT preso → estouro de QT_HB, contenção (com a espera W), falha de batimento, nenhum ROLLBACK; o canal do heartbeat não envia novo COMMIT sem confirmação; auto-fence por SF', async () => {
    const { rules, st } = regularCommitRules('hold_response');
    const { r, proxy, deps, timed, suspects } = await rt({ rules, autotestPassed: false, params: P({ selfFenceSeconds: 5 }) });
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    const log = installBeatLog();
    let res;
    try {
      res = await runJobCycle({ ...deps, handlers: () => async (_p, ctx) => { await until(ctx.signal, 15_000); } }, c.job, c.h);
    } finally { log.uninstall(); st.releaseAll(); }
    expect(res).toEqual({ kind: 'lost' });
    expect(st.held).toBe(1);
    expect(suspects).toHaveLength(1);
    expect(suspects[0].socketOpen).toBe(true); // estouro de QT_HB com o socket aberto: contenção com o passo 3
    const failure = timed.find((e) => e.event === 'job.heartbeat_failed' && e.fields.unknown === true && e.fields.cause === 'commit_unknown');
    expect(failure).toBeDefined();
    // nenhum ROLLBACK na conexão suspeita
    for (const conn of proxy!.conns) {
      const q = proxy!.clientQueries(conn.id);
      const i = q.lastIndexOf('COMMIT');
      if (q.includes(HEARTBEAT_REGULAR_SQL) && i >= 0) expect(q.slice(i + 1)).not.toContain('ROLLBACK');
    }
    // depois do COMMIT preso, nenhum outro batimento enviou COMMIT (canal bloqueado: o órfão não foi confirmado)
    const heldTx = log.beats()[0];
    expect(log.beats().filter((b) => b.begin > heldTx.begin && b.endedBy === 'COMMIT')).toEqual([]);
    expect(timed.some((e) => e.event === 'job.self_fenced')).toBe(true);
    expect(r.orphans.isEmpty).toBe(false);
    expect((await jobRow(admin, id)).status).toBe('running');
  }, 30_000);

  it('(m2) timer de SF com o COMMIT do batimento preso: conexão destruída em h + SF e contenção sem o passo 3 (nenhuma espera W; verificação logo depois)', async () => {
    const { rules, st } = regularCommitRules('hold_response');
    const { r, deps, timed, suspects } = await rt({ rules, params: P({ selfFenceSeconds: 3, heartbeatQueryTimeoutMs: 8000, lockTimeoutMs: 2000, statementTimeoutMs: 4000 }) });
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    const log = installBeatLog();
    let res;
    try {
      res = await runJobCycle({ ...deps, handlers: () => async (_p, ctx) => { await until(ctx.signal, 15_000); } }, c.job, c.h);
      await expect.poll(() => log.queries.some((q) => q.text === VERIFY_TERMINATE_SQL), { timeout: 5000 }).toBe(true);
    } finally { log.uninstall(); st.releaseAll(); }
    expect(res).toEqual({ kind: 'lost' });
    const fence = timed.find((e) => e.event === 'job.self_fenced')!;
    expect(fence.fields).toMatchObject({ how: 'timer', destroyed_in_flight: true });
    expect(Number(fence.fields.since_h_ms)).toBeGreaterThanOrEqual(3000 - 50);
    expect(suspects).toHaveLength(1);
    expect(suspects[0].socketOpen).toBe(false);
    const vt = log.queries.find((q) => q.text === VERIFY_TERMINATE_SQL)!.t;
    expect(vt - fence.at).toBeLessThan(1200); // W = LT = 2 s: a verificação com término não esperou W
    await expect.poll(() => r.orphans.isEmpty, { timeout: 5000 }).toBe(true);
    expect((await jobRow(admin, id)).status).toBe('running');
  }, 30_000);

  it("(m3) evento 'error': o socket fecha com o COMMIT do batimento pendente → contenção sem o passo 3; o encadeamento segue com conexão nova", async () => {
    const { rules, st } = regularCommitRules('close_on_commit');
    const { r, deps, timed, suspects } = await rt({ rules, params: P({ lockTimeoutMs: 2000, statementTimeoutMs: 4000 }) });
    const id = await insertJob(admin, { type: 's02.f2' });
    const c = await claimed(r);
    const log = installBeatLog();
    let res;
    const opened0 = r.hb.opened;
    try {
      res = await runJobCycle({ ...deps, handlers: () => async () => { await sleep(4500); } }, c.job, c.h);
    } finally { log.uninstall(); }
    expect(st.held).toBeGreaterThanOrEqual(1);
    expect(suspects.length).toBeGreaterThanOrEqual(1);
    expect(suspects[0].socketOpen).toBe(false);
    const vt = log.queries.find((q) => q.text === VERIFY_TERMINATE_SQL)!.t;
    expect(vt - suspects[0].at).toBeLessThan(1200); // sem a espera W (2 s)
    expect(timed.some((e) => e.event === 'job.heartbeat_failed' && e.fields.unknown === true)).toBe(true);
    expect(r.hb.opened).toBeGreaterThan(opened0); // batimento seguinte abriu outra conexão depois da confirmação
    expect(res).toMatchObject({ kind: 'completed' });
    expect((await jobRow(admin, id)).status).toBe('succeeded');
  }, 30_000);
});

describe('TY3 (m13) — liberação adiada com vaga única e transbordo, coordenada pelo laço', () => {
  it('claims voltam depois da sonda sem esperar a adiada; segundo COMMIT desconhecido com a vaga ocupada não cria outra (job.deferred_slot_busy) e a recuperação o devolve sem consumir tentativa', async () => {
    let ctl!: ReturnType<typeof createTestPauseController>;
    const done: string[] = [];
    const handlers = (t: string): RuntimeHandler | undefined => (t === 's02.f2' || t === 's02.f2_warn' ? async (_p, ctx) => { done.push(ctx.jobId); } : undefined);
    const gateClock = new ManualClock();
    let gate!: WorkGate;
    // a liberação imediata esgota porque o proxy derruba cada conexão que envia o SELECT da liberação (3 resultados
    // desconhecidos); a adiada passa (o proxy deixa de derrubar antes de ela disparar)
    let dropRelease = false;
    const rules: ProxyRules = { onClientMessage: (conn, _m, text) => { if (dropRelease && text === CLAIM_RELEASE_SELECT_SQL) { conn.close(); return 'drop'; } return 'pass'; } };
    const { r } = await rt({ rules, params: P({ idleInTxTimeoutMs: 15_000 }), handlers, onPauseEntry: (reason) => ctl.enter(reason), permit: { claimAllowed: () => ctl.claimAllowed(), gateOpen: () => gate.isOpen() } });
    gate = new WorkGate(gateClock.time, gateClock.time.now() - 600_000, r.params.queryTimeoutMs, r.orphans);
    gate.recordSweep({ ok: true, orphanFound: false, startedAt: gateClock.time.now() });
    ctl = createTestPauseController({ clock: r.clock, gate, orphans: r.orphans, events: r.cap.events, params: r.params }, {});
    const probe = new PauseProbe({ envelope: r.envelope, controller: ctl, params: r.params, workerId: r.workerId });
    expect(await probe.runOnce()).toMatchObject({ status: 'committed' }); // sai da pausa inicial
    expect(ctl.claimAllowed()).toBe(true);
    const j1 = await insertJob(admin, { type: 's02.f2_warn', attempts: 1, run_at_offset_s: -30 });
    dropRelease = true;
    const s1 = await r.loop.step();
    dropRelease = false;
    expect(s1).toMatchObject({ kind: 'released', release: { kind: 'gave_up' }, deferred: 'scheduled' });
    expect(r.deps.deferred.occupied).toBe(true);
    expect(ctl.claimAllowed()).toBe(false); // pausa commit_unknown
    expect(await r.loop.step()).toEqual({ kind: 'not_allowed' });
    // a sonda confirma antes de t0 + IT + ST + LT: os claims voltam sem esperar a liberação adiada
    expect(await probe.runOnce()).toMatchObject({ status: 'committed' });
    const j2 = await insertJob(admin, { type: 's02.f2', run_at_offset_s: -20 });
    expect(await r.loop.step()).toMatchObject({ kind: 'cycle', cycle: { kind: 'completed' } });
    expect(done).toEqual([j2]);
    expect(r.deps.deferred.occupied).toBe(true); // a adiada continua pendente
    // segundo claim com COMMIT desconhecido e liberação imediata esgotada, com a vaga ocupada
    expect(await probe.runOnce()).toMatchObject({ status: 'committed' });
    const j3 = await insertJob(admin, { type: 's02.f2_warn', attempts: 1, run_at_offset_s: -10 });
    dropRelease = true;
    expect(await r.loop.step()).toMatchObject({ kind: 'released', release: { kind: 'gave_up' }, deferred: 'busy' });
    dropRelease = false;
    expect(r.cap.named('job.deferred_slot_busy')).toHaveLength(1);
    expect(await jobRow(admin, j3)).toMatchObject({ status: 'running', attempts: 2 });
    // a adiada (vaga única) devolve o primeiro job em t0 + IT + ST + LT
    await expect.poll(async () => (await jobRow(admin, j1)).status, { timeout: 25_000, interval: 200 }).toBe('queued');
    expect(await jobRow(admin, j1)).toMatchObject({ attempts: 1, prestart_returns: 1 });
    // a recuperação devolve o terceiro sem consumir tentativa (NS)
    await ageLease(admin, j3, r.params.recoveryGraceSeconds + 60);
    await r.loop.maintain();
    expect(await jobRow(admin, j3)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 1 });
    expect(done).toEqual([j2]); // os handlers dos jobs com COMMIT desconhecido nunca executaram
  }, 60_000);
});
