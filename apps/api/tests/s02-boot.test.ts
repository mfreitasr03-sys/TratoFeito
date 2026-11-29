/**
 * S0.2 PR 2c-2, F4 — boot e encerramento do worker no próprio processo de teste (`bootWorker`, `WorkerProcess`), com o
 * banco de teste, relógio real e parâmetros reduzidos: ordem do boot (SA §9 com B-4 e B-6), L15 no boot (três ramos),
 * `worker.boot` e TSQ1 (identidade das listas), colisão de `application_name` (TY3 (m10)), identidade e autoteste
 * (TY3 (m6), parte do boot), `application_name` e `options` da URL (TY3 (m10)), encerramento mínimo do PR 2c (handler
 * curto → 0; batimento inicial não confirmado → devolução graceful de uma execução; órfão → 1), L16 (TTL + G → 1) e o
 * teto do encerramento com `worker.orphan_unresolved` (D-F0-2).
 *
 * Os mesmos casos de processo (worker.ts real como processo filho) estão em `s02-boot-process.test.ts`.
 */
import os from 'node:os';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemClock } from '../src/shared/clock.js';
import { appNameOf, generateWorkerId } from '../src/worker/protocol/app-id.js';
import { PROBE_SQL } from '../src/worker/protocol/probe.js';
import type { DerivedParams } from '../src/worker/protocol/params.js';
import { BootFailure, bootWorker, type BootDeps, type BootSeams, type WorkerProcess } from '../src/worker/protocol/runtime/boot.js';
import type { HandlerLookup } from '../src/worker/protocol/runtime/job-cycle.js';
import { CLAIM_RELEASE_SELECT_SQL, CLAIM_SQL, HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL, REVOKE_COMPLETE_SQL, REVOKE_GRACEFUL_SQL, REVOKE_SELECT_SQL, SCHEDULES_ENQUEUE_SQL } from '../src/worker/protocol/units/sql.js';
import { build, startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { captureEvents, protocolUrl, smallParams } from './support/protocol-env.js';
import { createTestSweep, PG_SLEEP_WAIT } from './support/protocol-test-factory.js';
import { runtimeHarness } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { insertJob, jobRow } from './support/units-harness.js';

let admin: pg.Client;
const cleanups: (() => Promise<unknown>)[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ heartbeatSeconds: 1, leaseSeconds: 4, recoveryGraceSeconds: 1, selfFenceSeconds: 3,
  heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, ...over });

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs'); });
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f().catch(() => undefined); });

interface Boot {
  cap: ReturnType<typeof captureEvents>;
  exits: number[];
  registered: number[];
  appPool: pg.Pool;
  deps: BootDeps;
  run(): Promise<WorkerProcess>;
}
/** Dependências do boot: pool do protocolo e `db/pool.ts` com a role da `DATABASE_URL` de teste (a paridade exige a mesma). */
function boot(o: { params?: DerivedParams; proxy?: PgProxy; url?: string; handlers?: HandlerLookup; seams?: BootSeams; shutdownGraceSeconds?: number } = {}): Boot {
  const cap = captureEvents();
  const exits: number[] = [];
  const registered: number[] = [];
  const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  appPool.on('error', () => {});
  const { syncCommit: _sc, ...params } = o.params ?? P();
  const deps: BootDeps = {
    params, databaseUrl: o.url ?? protocolUrl('app', o.proxy), connectionEnv: {}, appPool, events: cap.events, clock: systemClock,
    host: { hostname: os.hostname(), pid: process.pid },
    handlers: o.handlers ?? (() => undefined),
    registerJobs: async () => { registered.push(cap.log.length); },
    exit: (c) => { exits.push(c); },
    seams: { pollMs: 100, ...o.seams },
    shutdownGraceSeconds: o.shutdownGraceSeconds,
  };
  let w: WorkerProcess | undefined;
  cleanups.push(async () => { if (w) await w.shutdown(0, 'cleanup'); else await appPool.end().catch(() => undefined); });
  return { cap, exits, registered, appPool, deps, run: async () => { w = await bootWorker(deps); return w; } };
}
const idx = (b: Boot, e: string) => b.cap.log.findIndex((x) => x.event === e);
async function openAndResume(w: WorkerProcess): Promise<void> {
  const rt = w.runtime;
  await expect.poll(() => rt.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await rt.sweep.runOnce(); } catch { /* varredura agendada em curso */ } return rt.gate.isOpen(); }, { timeout: 5000, interval: 100 }).toBe(true);
  await expect.poll(() => rt.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
}
async function proxy(rules: ProxyRules = {}): Promise<PgProxy> {
  const p = await startPgProxy(testDbTarget(), rules);
  cleanups.push(() => p.close());
  return p;
}

describe('Boot (SA §9, B-4, B-6), worker.boot e TSQ1', () => {
  it('ordem: L15 (boot) → paridade e autoteste → agendas → worker.boot → pausa de boot; nenhuma escrita do protocolo antes de worker.boot; listas === produção, 0 e 0', async () => {
    const b = boot();
    const w = await b.run();
    const boot0 = b.cap.named('worker.boot')[0];
    expect(boot0.fields).toMatchObject({ worker_id: w.workerId, hostname: os.hostname(), pid: process.pid, sqlstate_lists: { group1: 0, group2: 0 }, production_lists: true, synchronous_commit: 'on' });
    expect(w.workerId).toMatch(/^[a-z2-7]{26}$/);
    const sc = b.cap.named('worker.sync_config')[0];
    expect(sc.fields).toMatchObject({ phase: 'boot', synchronous_commit: 'on' });
    expect(sc.level).toBe(sc.fields.sync_replicas === 0 ? 'warn' : 'info'); // CI sem réplica síncrona: aviso, e o boot segue
    const order = ['worker.sync_config', 'worker.autotest_passed', 'worker.boot', 'worker.claim_pause'].map((e) => idx(b, e));
    expect(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]))).toBe(true);
    expect(b.registered).toHaveLength(1);
    expect(b.registered[0]).toBeGreaterThan(idx(b, 'worker.autotest_passed')); // B-4: agendas só depois da identidade
    expect(b.registered[0]).toBeLessThanOrEqual(idx(b, 'worker.boot'));
    expect(b.cap.named('worker.claim_pause')[0].fields).toMatchObject({ reason: 'boot' });
    expect((await admin.query('SELECT count(*)::int AS n FROM worker_commit_probe WHERE worker_id = $1', [w.workerId])).rows[0].n).toBe(0);
    expect(w.runtime.envelope.sqlstateLists.group1).toHaveLength(0);
    expect(await w.shutdown(0, 'test')).toBe(0);
    expect(b.exits).toEqual([0]);
    expect(b.cap.named('worker.stopped')[0].fields).toMatchObject({ code: 0, orphans: 0 });
  }, 30_000);

  it('L15: synchronous_commit = local → saída 1 antes da paridade, do autoteste e das agendas; pools fechados', async () => {
    const b = boot({ seams: { readSync: async () => ({ synchronousCommit: 'local', standbyNames: '', syncReplicas: 0 }) } });
    await expect(b.run()).rejects.toBeInstanceOf(BootFailure);
    expect(b.cap.named('worker.sync_config')[0]).toMatchObject({ level: 'error', fields: { phase: 'boot', synchronous_commit: 'local' } });
    expect(b.cap.named('worker.boot_failed')[0].fields).toMatchObject({ step: 'sync_config', error: 'ProtocolConfigViolation' });
    expect(b.registered).toEqual([]);
    expect(idx(b, 'worker.autotest_passed')).toBe(-1);
    expect(idx(b, 'worker.boot')).toBe(-1);
  }, 30_000);

  it('L15: sem pg_read_all_stats (réplica não verificável) → registro "não verificável" e o boot segue', async () => {
    const b = boot({ seams: { readSync: async () => ({ synchronousCommit: 'on', standbyNames: 'r1', syncReplicas: null }) } });
    await b.run();
    expect(b.cap.named('worker.sync_config')[0]).toMatchObject({ level: 'info', fields: { phase: 'boot', replica_verifiable: false, sync_replicas: null } });
    expect(b.cap.named('worker.boot')).toHaveLength(1);
  }, 30_000);
});

describe('TY3 (m10) e (m6) no boot', () => {
  it('(m10) colisão de application_name (sorteio injetado) → novo sorteio, worker.app_name_collision; três colisões → saída 1', async () => {
    const taken = generateWorkerId();
    const other = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: `tfp1:${taken}` });
    await other.connect();
    cleanups.push(() => other.end());
    const fresh = generateWorkerId();
    const seq = [taken, fresh];
    const b = boot({ seams: { generateId: () => seq.shift()! } });
    const w = await b.run();
    expect(w.workerId).toBe(fresh);
    expect(b.cap.named('worker.app_name_collision')[0].fields).toMatchObject({ attempt: 1, exhausted: false });
    const all = boot({ seams: { generateId: () => taken } });
    await expect(all.run()).rejects.toBeInstanceOf(BootFailure);
    expect(all.cap.named('worker.app_name_collision').map((e) => e.fields.attempt)).toEqual([1, 2, 3]);
    expect(all.cap.named('worker.boot_failed')[0].fields).toMatchObject({ code: 'app_name_collision' });
    expect(all.registered).toEqual([]);
  }, 40_000);

  it('(m10) application_name=x na URL não altera o do pool do protocolo; options com application_name → saída 1', async () => {
    const b = boot({ url: protocolUrl('app', undefined, 'application_name=x') });
    const w = await b.run();
    const apps = (await admin.query("SELECT DISTINCT application_name AS a FROM pg_stat_activity WHERE application_name LIKE 'tfp1:%' AND application_name = $1", [`tfp1:${w.workerId}`])).rows;
    expect(apps).toEqual([{ a: `tfp1:${w.workerId}` }]);
    expect(Buffer.byteLength(`tfp1:${w.workerId}`, 'ascii')).toBe(31);
    const bad = boot({ url: protocolUrl('app', undefined, 'options=-c%20application_name%3Dy') });
    await expect(bad.run()).rejects.toBeInstanceOf(BootFailure);
    expect(bad.cap.named('worker.boot_failed')[0].fields).toMatchObject({ step: 'pool', code: 'options_forbidden' });
  }, 30_000);

  it('(m6) processID do BackendKeyData diferente do pid (PgBouncer simulado) → worker.identity_mismatch e saída 1, sem agendas', async () => {
    const px = await proxy({ onServerMessage: (_c, m) => { if (m.type === 'K') { const x = Buffer.from(m.bytes); x.writeInt32BE(x.readInt32BE(5) + 1, 5); return [x]; } return [m.bytes]; } });
    const b = boot({ proxy: px });
    await expect(b.run()).rejects.toBeInstanceOf(BootFailure);
    expect(b.cap.named('worker.identity_mismatch')[0].fields).toMatchObject({ condition: 'i_pid' });
    expect(b.cap.named('worker.boot_failed')[0].fields).toMatchObject({ step: 'collision' });
    expect(b.registered).toEqual([]);
  }, 30_000);

  it('(m6) autoteste que falha (a sessão A em pg_sleep fecha) → saída 1, sem agendas', async () => {
    const px = await proxy({ onClientMessage: (c, _m, t) => (t?.includes('pg_sleep(') ? (c.close(), 'close') : 'pass') });
    const b = boot({ proxy: px });
    await expect(b.run()).rejects.toBeInstanceOf(BootFailure);
    expect(b.cap.named('worker.autotest_failed')).toHaveLength(1);
    expect(b.cap.named('worker.boot_failed')[0].fields).toMatchObject({ step: 'autotest' });
    expect(b.registered).toEqual([]);
  }, 30_000);
});

/** Segura a resposta do COMMIT da primeira sonda; descarta CancelRequest; retém toda conexão nova depois disso. */
function holdProbe() {
  const st = { marked: new Set<number>(), held: undefined as number | undefined, waiters: [] as (() => void)[] };
  const rules: ProxyRules = {
    onConnection: () => (st.held !== undefined ? new Promise<void>((r) => { st.waiters.push(r); }) : undefined),
    onClientMessage: (conn, _m, text) => {
      if (st.held === undefined && text === PROBE_SQL) st.marked.add(conn.id);
      if (st.held === undefined && text === 'COMMIT' && st.marked.has(conn.id)) st.held = conn.id;
      return 'pass';
    },
    onServerMessage: (conn, m, ctx) => (conn.id === st.held && ctx.pendingQuery === 'COMMIT' ? [] : [m.bytes]),
    onCancel: () => 'drop',
  };
  return { rules, st, release: () => { for (const r of st.waiters.splice(0)) r(); } };
}
async function bootWithHeldProbe(seams: BootSeams = {}, params?: DerivedParams) {
  const h = holdProbe();
  const px = await proxy(h.rules);
  cleanups.push(async () => h.release());
  const b = boot({ proxy: px, seams, params });
  const w = await b.run();
  await expect.poll(() => w.runtime.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await w.runtime.sweep.runOnce(); } catch { /* em curso */ } return h.st.held !== undefined; }, { timeout: 15_000, interval: 200 }).toBe(true);
  await expect.poll(() => w.runtime.orphans.size, { timeout: 10_000 }).toBe(1);
  return { b, w, h };
}

describe('Encerramento mínimo do PR 2c, L16 e teto (D-3, D-F0-2)', () => {
  it('handler em curso: esperado com o heartbeat ativo, revogação com uma execução, nenhum claim depois do pedido, saída 0', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    const b = boot({ handlers: (t) => (t === 's02.f4_long' ? async () => { await until; } : t === 's02.f4' ? async () => {} : undefined) });
    const w = await b.run();
    await openAndResume(w);
    const id = await insertJob(admin, { type: 's02.f4_long' });
    await expect.poll(() => b.cap.named('job.started').length, { timeout: 10_000 }).toBe(1);
    const sent: string[] = [];
    const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
    const orig = proto.query;
    proto.query = function (this: pg.Client, ...a: unknown[]) { const c = a[0] as string | { text?: string }; sent.push(typeof c === 'string' ? c : c?.text ?? ''); return orig.apply(this, a); };
    try {
      const done = w.shutdown(0, 'SIGTERM');
      const second = await insertJob(admin, { type: 's02.f4' });
      await sleep(2500); // o handler continua; o heartbeat renova
      expect(b.exits).toEqual([]);
      expect((await jobRow(admin, id)).status).toBe('running');
      release();
      expect(await done).toBe(0);
      expect((await jobRow(admin, id)).status).toBe('succeeded');
      expect((await jobRow(admin, second)).status).toBe('queued'); // nenhum claim depois do pedido
      expect(sent.filter((q) => q === REVOKE_COMPLETE_SQL)).toHaveLength(1);
      expect(b.exits).toEqual([0]);
    } finally { proto.query = orig; release(); }
  }, 40_000);

  // PR 3 (G2, D3-7): a manutenção saiu do laço de claims, que agora segue livre enquanto ela roda. O job passa a ser
  // inserido DEPOIS do pedido e de o passo de claim em curso terminar (SA §9, passo 1: o passo em curso termina; antes,
  // o laço preso na manutenção garantia que não houvesse passo em curso); as asserções são as mesmas, e o encerramento
  // também espera o ciclo de manutenção em curso.
  it('P2-1: SIGTERM durante a manutenção (lenta) → nenhum claim novo depois do pedido; o job continua queued com attempts inalterado; saída 0', async () => {
    // PR 3 (G3, D3-7): o passo lento agora é a unidade schedules_enqueue (no protocolo), com a resposta retida pelo proxy
    // (abaixo de QT); antes, um passo injetado fora do protocolo
    let slow = false;
    let entered = false;
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const px = await proxy({ onServerMessage: async (_c, m, ctx) => {
      if (slow && ctx.pendingQuery === SCHEDULES_ENQUEUE_SQL) { entered = true; await held; }
      return [m.bytes];
    } });
    const ran: string[] = [];
    const b = boot({ proxy: px, seams: { maintenanceEveryMs: 200 },
      handlers: (t) => (t === 's02.p21' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const w = await b.run();
    await openAndResume(w);
    slow = true;
    await expect.poll(() => entered, { timeout: 10_000, interval: 20 }).toBe(true); // o laço de manutenção está no passo lento
    const done = w.shutdown(0, 'SIGTERM'); // pedido com a manutenção em curso
    await w.runtime.loop.stop(); // o passo de claim que já estava em curso no pedido termina
    const id = await insertJob(admin, { type: 's02.p21', attempts: 2 });
    const claimsBefore = px.clientQueries().filter((q) => q === CLAIM_SQL).length;
    await sleep(300);
    let finished = false;
    void done.then(() => { finished = true; });
    await sleep(50);
    expect(finished).toBe(false); // o encerramento espera o ciclo de manutenção em curso
    release(); // a manutenção termina depois do pedido
    expect(await done).toBe(0);
    expect(px.clientQueries().filter((q) => q === CLAIM_SQL).length).toBe(claimsBefore); // nenhum claim novo
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 2, prestart_returns: 0, lease_token: null });
    expect(ran).toEqual([]);
  }, 40_000);

  it('claim confirmado com o batimento inicial não confirmado: devolução graceful de uma execução, o handler não roda, saída 0', async () => {
    let failBeat = false;
    const px = await proxy({
      onServerMessage: (_c, m, ctx) => {
        if (!failBeat || ctx.pendingQuery !== HEARTBEAT_INITIAL_SQL) return [m.bytes];
        if (m.type === 'C') return [build.errorResponse('55P03')];
        if (m.type === 'D') return [];
        if (m.type === 'Z') return [build.readyForQuery('E')];
        return [m.bytes];
      },
    });
    const ran: string[] = [];
    const b = boot({ proxy: px, handlers: (t) => (t === 's02.f4' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const w = await b.run();
    await openAndResume(w);
    failBeat = true;
    const id = await insertJob(admin, { type: 's02.f4' });
    await expect.poll(() => px.clientQueries().filter((q) => q === HEARTBEAT_INITIAL_SQL).length, { timeout: 10_000, interval: 20 }).toBeGreaterThanOrEqual(1);
    expect(await w.shutdown(0, 'SIGTERM')).toBe(0);
    expect(ran).toEqual([]);
    expect(b.cap.named('job.not_started').at(-1)!.fields).toMatchObject({ job_id: id, reason: 'shutdown' });
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', prestart_returns: 1, lease_token: null });
  }, 40_000);

  /** `55P03` injetado na resposta das instruções escolhidas (o servidor executa; o cliente recebe o erro e desfaz). */
  function lockErrorOn(texts: () => Set<string>): ProxyRules {
    return {
      onServerMessage: (_c, m, ctx) => {
        if (!ctx.pendingQuery || !texts().has(ctx.pendingQuery)) return [m.bytes];
        if (m.type === 'C') return [build.errorResponse('55P03')];
        if (m.type === 'D') return [];
        if (m.type === 'Z') return [build.readyForQuery('E')];
        return [m.bytes];
      },
    };
  }

  it('no encerramento, a revogação final tem uma execução (55P03 sem nova tentativa)', async () => {
    let failing = new Set<string>();
    const px = await proxy(lockErrorOn(() => failing));
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    const b = boot({ proxy: px, handlers: (t) => (t === 's02.f4_long' ? async () => { await until; } : t === 's02.f4' ? async () => {} : undefined) });
    const w = await b.run();
    await openAndResume(w);
    const id = await insertJob(admin, { type: 's02.f4_long' });
    await expect.poll(() => b.cap.named('job.started').length, { timeout: 10_000 }).toBe(1);
    const done = w.shutdown(0, 'SIGTERM');
    failing = new Set([REVOKE_SELECT_SQL]);
    const before = px.clientQueries().filter((q) => q === REVOKE_SELECT_SQL).length;
    release();
    expect(await done).toBe(0);
    expect(px.clientQueries().filter((q) => q === REVOKE_SELECT_SQL).length - before).toBe(1); // uma execução (fora do encerramento: 3)
    expect((await jobRow(admin, id)).status).toBe('running'); // fica para a recuperação depois de TTL + G
  }, 40_000);

  it('no encerramento, a devolução graceful tem uma execução (55P03 na liberação graceful sem nova tentativa)', async () => {
    let failing = new Set<string>();
    const px = await proxy(lockErrorOn(() => failing));
    const b = boot({ proxy: px, handlers: (t) => (t === 's02.f4' ? async () => {} : undefined) });
    const w = await b.run();
    await openAndResume(w);
    failing = new Set([HEARTBEAT_INITIAL_SQL, REVOKE_SELECT_SQL]);
    const id = await insertJob(admin, { type: 's02.f4' });
    await expect.poll(() => px.clientQueries().filter((q) => q === HEARTBEAT_INITIAL_SQL).length, { timeout: 10_000, interval: 20 }).toBeGreaterThanOrEqual(1);
    expect(await w.shutdown(0, 'SIGTERM')).toBe(0);
    expect(px.clientQueries().filter((q) => q === REVOKE_SELECT_SQL)).toHaveLength(1);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'running', prestart_returns: 0 });
  }, 40_000);

  it('SIGTERM com órfão não confirmado (CancelRequest descartado, verificação retida) → contenção esperada, saída 1', async () => {
    const { b, w } = await bootWithHeldProbe();
    expect(await w.shutdown(0, 'SIGTERM')).toBe(1);
    expect(b.exits).toEqual([1]);
    expect(b.cap.named('worker.stopped')[0].fields).toMatchObject({ code: 1, orphans: 1 });
    expect(b.cap.named('worker.shutdown_deadline')).toEqual([]);
  }, 40_000);

  it('SIGTERM durante uma contenção que confirma (resposta do COMMIT segurada, verificação livre): o encerramento a espera e sai com 0', async () => {
    const marked = new Set<number>();
    let held: number | undefined;
    const px = await proxy({
      onClientMessage: (conn, _m, text) => {
        if (held === undefined && text === PROBE_SQL) marked.add(conn.id);
        if (held === undefined && text === 'COMMIT' && marked.has(conn.id)) held = conn.id;
        return 'pass';
      },
      onServerMessage: (conn, m, ctx) => (conn.id === held && ctx.pendingQuery === 'COMMIT' ? [] : [m.bytes]),
    });
    const b = boot({ proxy: px });
    const w = await b.run();
    await expect.poll(() => w.runtime.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
    await expect.poll(async () => { try { await w.runtime.sweep.runOnce(); } catch { /* em curso */ } return w.runtime.orphans.size; }, { timeout: 15_000, interval: 50 }).toBe(1);
    expect(w.runtime.containment.running.size).toBe(1);
    expect(await w.shutdown(0, 'SIGTERM')).toBe(0);
    expect(b.cap.named('worker.containment_confirmed')).toHaveLength(1);
    expect(b.cap.named('worker.stopped')[0].fields).toMatchObject({ code: 0, orphans: 0 });
  }, 40_000);

  it('L16: conjunto não vazio por mais que TTL + G → worker.orphan_unresolved com as identidades e encerramento com 1', async () => {
    const { b, w } = await bootWithHeldProbe();
    const addedAt = Date.now();
    await expect.poll(() => b.exits.length, { timeout: 15_000, interval: 100 }).toBe(1);
    expect(Date.now() - addedAt).toBeGreaterThanOrEqual((w.params.leaseSeconds + w.params.recoveryGraceSeconds) * 1000 - 500);
    expect(b.exits).toEqual([1]);
    const ev = b.cap.named('worker.orphan_unresolved');
    expect(ev).toHaveLength(1);
    expect(ev[0].fields.orphans).toEqual([expect.objectContaining({ channel: 'probe', pid: expect.any(Number), bs: expect.any(String) })]);
    expect(b.cap.named('worker.shutdown')[0].fields).toMatchObject({ reason: 'orphan_unresolved', requested: 1 });
  }, 40_000);

  // PR 3 (G5, D3-7): o teto de 20 s (D-F0-2) foi substituído pelo timer de prazo total em duas fases; com T reduzido
  // (menor que CA), a fase de cancelamento começa no pedido e a saída acontece em T, com o estado da entrega
  it('timer de prazo total (G5; antes, teto D-F0-2): com a contenção ainda em curso, worker.orphan_unresolved com as identidades e o estado da entrega, saída 1 em T', async () => {
    const h = holdProbe();
    const px = await proxy(h.rules);
    cleanups.push(async () => h.release());
    const b = boot({ proxy: px, seams: { deadlineMs: 150 }, params: P({ lockTimeoutMs: 2000, statementTimeoutMs: 3000 }) });
    const w = await b.run();
    await expect.poll(() => w.runtime.gate.inBootWindow(), { timeout: 10_000, interval: 50 }).toBe(false);
    await expect.poll(async () => { try { await w.runtime.sweep.runOnce(); } catch { /* em curso */ } return w.runtime.orphans.size; }, { timeout: 30_000, interval: 100 }).toBe(1);
    expect(w.runtime.containment.running.size).toBe(1); // CA = 2 s: a verificação ainda espera a conexão retida
    const done = w.shutdown(0, 'SIGTERM');
    await expect.poll(() => b.exits.length, { timeout: 3000, interval: 20 }).toBeGreaterThanOrEqual(1);
    expect(b.exits[0]).toBe(1);
    const ev = b.cap.named('worker.orphan_unresolved');
    expect(ev[0].fields).toMatchObject({ reason: 'shutdown_deadline' });
    expect(ev[0].fields.orphans).toEqual([expect.objectContaining({ channel: 'probe', delivery: expect.stringMatching(/^(confirmed|not_confirmed)$/) })]);
    expect(b.cap.named('worker.shutdown_deadline')[0].fields).toMatchObject({ deadline_ms: 150, orphans: 1 });
    await done; // o encerramento termina depois (aqui o exit é simulado)
    expect(b.exits).toEqual([1]); // uma única saída: o fim tardio do encerramento não chama exit de novo
    expect(b.cap.named('worker.stopped')).toEqual([]);
  }, 60_000);
});

/**
 * Segura a resposta do `COMMIT` do próximo claim (o servidor confirma; o cliente estoura QT e o resultado fica
 * desconhecido) e, enquanto `failRelease`, injeta `55P03` na resposta do `SELECT … FOR UPDATE` da liberação do claim.
 * CancelRequest e verificação da contenção passam: o órfão do claim é confirmado.
 */
function claimUnknown() {
  const st = { armed: false, failRelease: false, marked: new Set<number>(), held: new Set<number>(), releases: 0 };
  const rules: ProxyRules = {
    onClientMessage: (conn, _m, text) => {
      if (st.armed && text === CLAIM_SQL) { st.marked.add(conn.id); st.armed = false; }
      if (text === 'COMMIT' && st.marked.delete(conn.id)) st.held.add(conn.id);
      if (text === CLAIM_RELEASE_SELECT_SQL) st.releases++;
      return 'pass';
    },
    onServerMessage: (conn, m, ctx) => {
      if (st.held.has(conn.id) && ctx.pendingQuery === 'COMMIT') return [];
      if (!st.failRelease || ctx.pendingQuery !== CLAIM_RELEASE_SELECT_SQL) return [m.bytes];
      if (m.type === 'C') return [build.errorResponse('55P03')];
      if (m.type === 'D') return [];
      if (m.type === 'Z') return [build.readyForQuery('E')];
      return [m.bytes];
    },
  };
  return { rules, st };
}

describe('Encerramento: claim com COMMIT desconhecido e liberação adiada pendente (F5)', () => {
  it('COMMIT do claim desconhecido durante o encerramento → liberação com uma execução e sem liberação adiada; o job fica para a recuperação; saída 0', async () => {
    const cu = claimUnknown();
    const px = await proxy(cu.rules);
    const ran: string[] = [];
    const b = boot({ proxy: px, params: P({ leaseSeconds: 15 }), handlers: (t) => (t === 's02.f5' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const w = await b.run();
    await openAndResume(w);
    cu.st.armed = true;
    cu.st.failRelease = true;
    const id = await insertJob(admin, { type: 's02.f5' });
    await expect.poll(() => cu.st.held.size, { timeout: 10_000, interval: 20 }).toBe(1); // COMMIT do claim enviado e segurado
    const done = w.shutdown(0, 'SIGTERM'); // o pedido chega com o claim ainda esperando a resposta
    expect(await done).toBe(0);
    expect(cu.st.releases).toBe(1); // uma execução (fora do encerramento: 3, e depois a adiada)
    expect(w.runtime.loopDeps.deferred.occupied).toBe(false);
    expect(ran).toEqual([]);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'running', prestart_returns: 0 }); // fica para a recuperação (NS)
    expect(b.cap.named('worker.containment_confirmed')).toHaveLength(1);
  }, 40_000);

  it('liberação adiada pendente no encerramento → executada uma vez agora, antes do instante agendado; job devolvido; saída 0', async () => {
    const cu = claimUnknown();
    const px = await proxy(cu.rules);
    const ran: string[] = [];
    const params = P({ leaseSeconds: 30, idleInTxTimeoutMs: 20_000 }); // t0 + IT + ST + LT (21,5 s) < t0 + TTL: agendada bem depois do encerramento
    const b = boot({ proxy: px, params, handlers: (t) => (t === 's02.f5' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const w = await b.run();
    await openAndResume(w);
    cu.st.armed = true;
    cu.st.failRelease = true;
    const id = await insertJob(admin, { type: 's02.f5' });
    await expect.poll(() => w.runtime.loopDeps.deferred.occupied, { timeout: 15_000, interval: 20 }).toBe(true); // imediata esgotada (3)
    expect(cu.st.releases).toBe(3);
    const scheduledAt = Date.now();
    cu.st.failRelease = false;
    expect(await w.shutdown(0, 'SIGTERM')).toBe(0);
    const tookMs = Date.now() - scheduledAt;
    expect(cu.st.releases).toBe(4); // a adiada, uma execução, agora
    expect(tookMs).toBeLessThan(10_000); // bem antes do instante agendado (t0 + 21,5 s): executada pelo encerramento, não pelo timer
    expect(w.runtime.loopDeps.deferred.occupied).toBe(false);
    expect(ran).toEqual([]);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', prestart_returns: 1, lease_token: null });
  }, 40_000);
});

describe('Fechamento do PR 2c-2: TY3 (e3b2) e (m9)', () => {
  it('(e3b2) COMMIT do claim desconhecido, liberação imediata esgotada e adiada desligada pela condição (t0 + IT + ST + LT ≥ t0 + TTL) → a recuperação devolve o job sem consumir tentativa, inclusive com attempts = max_attempts; o handler nunca executa', async () => {
    const cu = claimUnknown();
    const px = await proxy(cu.rules);
    const ran: string[] = [];
    const params = P(); // TTL 4 s; IT + ST + LT = 6,5 s: a adiada não é agendada
    expect(params.idleInTxTimeoutMs + params.statementTimeoutMs + params.lockTimeoutMs).toBeGreaterThanOrEqual(params.leaseSeconds * 1000);
    const b = boot({ proxy: px, params, seams: { maintenanceEveryMs: 500 }, handlers: (t) => (t === 's02.e3b2' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const w = await b.run();
    await openAndResume(w);
    for (const [attempts, max] of [[1, 5], [4, 5]] as const) { // depois do claim: 2 de 5 e 5 de 5 (= max_attempts)
      const releasesBefore = cu.st.releases;
      cu.st.armed = true;
      cu.st.failRelease = true;
      const id = await insertJob(admin, { type: 's02.e3b2', attempts, max_attempts: max, last_error: 'semeado' });
      let deferredSeen = false;
      await expect.poll(async () => {
        deferredSeen ||= w.runtime.loopDeps.deferred.occupied;
        return (await jobRow(admin, id)).status === 'queued' && cu.st.releases - releasesBefore === 3;
      }, { timeout: 30_000, interval: 50 }).toBe(true);
      cu.st.failRelease = false;
      expect(deferredSeen).toBe(false); // a adiada nunca foi agendada (condição)
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts, prestart_returns: 1, prestart_error: 'claim sem início confirmado (lease vencido)',
        last_error: 'semeado', finished_at: null, lease_token: null, locked_by: null });
      // devolução pela recuperação deste worker (o evento vem depois da confirmação, que já é visível na linha)
      await expect.poll(() => b.cap.named('job.prestart_return').some((e) => e.fields.job_id === id && e.fields.via === 'recovery'), { timeout: 5000, interval: 20 }).toBe(true);
      await expect.poll(() => w.runtime.controller.isPaused, { timeout: 15_000, interval: 50 }).toBe(false); // a sonda encerra a pausa do COMMIT desconhecido
    }
    expect(ran).toEqual([]);
  }, 90_000);

  it('(m9) COMMIT de um handler fora do protocolo preso por mais que A_t (gatilho e predicado PgSleep) não é encerrado pela varredura de nenhum worker; pool da aplicação sem prefixo, pool do protocolo e dedicados com tfp1:', async () => {
    await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_m9 (id serial PRIMARY KEY, v text)');
    await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_m9_sleep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(7); RETURN NULL; END $$`);
    await admin.query('DROP TRIGGER IF EXISTS tf_test_m9 ON public.tf_test_m9');
    await admin.query('CREATE CONSTRAINT TRIGGER tf_test_m9 AFTER INSERT ON public.tf_test_m9 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.tf_test_m9_sleep()');
    cleanups.push(async () => { await admin.query('DROP TABLE IF EXISTS public.tf_test_m9'); await admin.query('DROP FUNCTION IF EXISTS public.tf_test_m9_sleep()'); });
    await admin.query('GRANT ALL ON public.tf_test_m9 TO PUBLIC; GRANT ALL ON SEQUENCE public.tf_test_m9_id_seq TO PUBLIC');
    const seams: BootSeams = { sweepFactory: (d) => createTestSweep(d, { waitEvent: PG_SLEEP_WAIT }) };
    // os dois workers têm o handler (qualquer um pode reivindicar o job); cada um usa o seu pool da aplicação
    const pools: pg.Pool[] = [];
    const handlerOf = (k: number): HandlerLookup => (t) => (t === 's02.m9' ? async () => {
      const c = await pools[k].connect();
      try { await c.query('BEGIN'); await c.query("INSERT INTO public.tf_test_m9 (v) VALUES ('handler')"); await c.query('COMMIT'); } finally { c.release(); }
    } : undefined);
    const b1 = boot({ seams, handlers: handlerOf(0) });
    const b2 = boot({ seams, handlers: handlerOf(1) });
    pools.push(b1.appPool, b2.appPool);
    const [w1, w2] = [await b1.run(), await b2.run()];
    await openAndResume(w1); await openAndResume(w2);
    const id = await insertJob(admin, { type: 's02.m9' });
    // o COMMIT do handler fica preso em pg_sleep, numa sessão do pool da aplicação
    let stuck: { pid: number; app: string } | undefined;
    const findStuck = async () => {
      stuck = (await admin.query(`SELECT pid, application_name AS app FROM pg_stat_activity WHERE datname = current_database() AND state = 'active'
        AND wait_event = 'PgSleep' AND query = 'COMMIT'`)).rows.find((r) => r.app === '');
      return stuck !== undefined;
    };
    await expect.poll(findStuck, { timeout: 15_000, interval: 50 }).toBe(true);
    const since = Date.now();
    const at = w1.params.queryTimeoutMs + 5 * w1.params.lockTimeoutMs; // A_t = QT + B_c
    expect(at).toBeLessThan(7000);
    let sweeps = 0;
    while (Date.now() - since < at + 1500) { // varreduras dos dois workers além de A_t
      for (const w of [w1, w2]) { try { await w.runtime.sweep.runOnce(); sweeps++; } catch { /* varredura agendada em curso */ } }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(sweeps).toBeGreaterThanOrEqual(4);
    expect((await admin.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [stuck!.pid])).rowCount).toBe(1); // não encerrada
    await expect.poll(async () => (await jobRow(admin, id)).status, { timeout: 15_000, interval: 100 }).toBe('succeeded');
    expect((await admin.query("SELECT count(*)::int AS n FROM public.tf_test_m9 WHERE v = 'handler'")).rows[0].n).toBe(1); // o COMMIT do handler confirmou
    expect(stuck!.app.startsWith('tfp1:')).toBe(false);
    for (const w of [w1, w2]) {
      const apps = (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [`tfp1:${w.workerId}`])).rows[0].n as number;
      expect(apps).toBeGreaterThanOrEqual(2); // pool do protocolo e Client dedicado da varredura (e o do heartbeat em w1)
    }
    const appSessions = (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE 'tfp1:%' AND pid = $1", [stuck!.pid])).rows[0].n;
    expect(appSessions).toBe(0);
  }, 60_000);
});

// ------------------------------------------------------------------------------------------------ PR 3, G4: TG2
/**
 * TG2 — banco indisponível no encerramento (decisão do G4: semântica da SA §9, passo 8). O código de saída depende do
 * estado efetivo do encerramento, não da indisponibilidade em si:
 * - **0:** nenhum `COMMIT` ficou pendente (a liberação desiste antes do `COMMIT`; nada a conter);
 * - **1 por órfão não confirmado:** o `COMMIT` da liberação foi enviado e a resposta não volta; a contenção não confirma;
 * - **1 pelo timer:** o encerramento não termina no prazo (por processo, em `s02-shutdown-process.test.ts`).
 * Em todos: nenhuma escrita a mais no job e recuperação por outra réplica depois de TTL + G.
 */
describe('TG2 (G4) — banco indisponível no encerramento: saída conforme o estado efetivo; nenhuma escrita a mais; outra réplica recupera', () => {
  const TP = () => P({ heartbeatSeconds: 3, leaseSeconds: 6, selfFenceSeconds: 5 });
  const abortable: HandlerLookup = () => (_p, ctx) => new Promise((_r, rej) => { ctx.signal.addEventListener('abort', () => rej(new Error('abortado'))); });
  async function runningJob(w: WorkerProcess, b: Boot): Promise<string> {
    await expect.poll(() => w.runtime.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
    await expect.poll(async () => { try { await w.runtime.sweep.runOnce(); } catch { /* em curso */ } return w.runtime.gate.isOpen(); }, { timeout: 10_000, interval: 100 }).toBe(true);
    await expect.poll(() => w.runtime.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
    const id = await insertJob(admin, { type: 's02.g4_tg2' });
    await expect.poll(() => b.cap.named('job.started').length, { timeout: 10_000, interval: 20 }).toBe(1);
    return id;
  }
  /** Outra réplica (pool direto, sem o proxy): a recuperação devolve o job depois de TTL + G. */
  async function recoveredByOther(id: string, token: string): Promise<void> {
    const r = runtimeHarness({ params: TP() });
    cleanups.push(() => r.close());
    await expect.poll(async () => { await r.recoverNow(); return (await jobRow(admin, id)).lease_token !== token; }, { timeout: 20_000, interval: 500 }).toBe(true);
    expect((await jobRow(admin, id)).status).toBe('queued');
  }

  it('saída 0: o banco cai sem COMMIT pendente (logo depois de um batimento confirmado) → liberação desiste antes do COMMIT; sem órfão', async () => {
    let down = false;
    let beatOkAt = 0;
    const px = await proxy({
      onClientMessage: async () => { if (down) await new Promise(() => undefined); return 'pass' as const; },
      onServerMessage: (_c, m, ctx) => { if (ctx.pendingQuery === 'COMMIT') beatOkAt = Date.now(); return [m.bytes]; },
      onCancel: () => 'drop',
    });
    const b = boot({ proxy: px, params: TP(), handlers: abortable, seams: { maintenanceEveryMs: 120_000 } });
    const w = await b.run();
    const id = await runningJob(w, b);
    const sent: string[] = [];
    px.rules.onClientMessage = async (_c, _m, text) => { if (down) { if (text) sent.push(text); await new Promise(() => undefined); } return 'pass' as const; };
    // espera um COMMIT recém-confirmado e derruba o banco antes do batimento seguinte (HB = 3 s)
    const mark = Date.now();
    await expect.poll(() => beatOkAt > mark, { timeout: 5000, interval: 10 }).toBe(true);
    down = true;
    const before = await jobRow(admin, id); // estado no instante da queda (inclui o último batimento confirmado)
    const code = await w.shutdown(0, 'SIGTERM');
    expect(code).toBe(0);
    expect(b.exits).toEqual([0]);
    expect(sent).not.toContain('COMMIT'); // nenhum COMMIT chegou a ser enviado depois da queda
    expect(b.cap.named('worker.stopped')[0].fields).toMatchObject({ code: 0, orphans: 0 });
    expect(b.cap.named('worker.shutdown_deadline')).toEqual([]);
    expect(b.cap.named('job.shutdown_released').map((e) => e.fields.reason)).toEqual(['aborted']);
    expect(await jobRow(admin, id)).toEqual(before); // nenhuma escrita a mais
    await recoveredByOther(id, before.lease_token);
  }, 60_000);

  it('saída 1 por órfão: o COMMIT da liberação é enviado e a resposta não volta (banco cai nele) → contenção sem confirmação; nenhuma escrita a mais', async () => {
    let down = false;
    const relConns = new Set<number>();
    const px = await proxy({
      onClientMessage: async (conn, _m, text) => {
        if (down) await new Promise(() => undefined);
        if (text === REVOKE_GRACEFUL_SQL) relConns.add(conn.id);
        if (text === 'COMMIT' && relConns.has(conn.id)) { down = true; await new Promise(() => undefined); } // o COMMIT nunca chega ao servidor
        return 'pass' as const;
      },
      onCancel: () => 'drop',
    });
    const b = boot({ proxy: px, params: TP(), handlers: abortable, seams: { maintenanceEveryMs: 120_000 } });
    const w = await b.run();
    const id = await runningJob(w, b);
    const before = await jobRow(admin, id);
    const code = await w.shutdown(0, 'SIGTERM');
    expect(down).toBe(true);
    expect(code).toBe(1);
    expect(b.exits).toEqual([1]);
    expect(b.cap.named('worker.stopped')[0].fields).toMatchObject({ code: 1, orphans: 1 });
    expect(b.cap.named('worker.shutdown_deadline')).toEqual([]); // não foi o timer
    expect(await jobRow(admin, id)).toEqual(before); // o UPDATE da liberação nunca confirmou
    await recoveredByOther(id, before.lease_token);
  }, 60_000);
});

// ------------------------------------------------------------------------------------------------ PR 3, G5: F-15
describe('F-15 (G5) — encerramento real das conexões do protocolo no timer', () => {
  // o encerramento fica preso de propósito (handler que ignora o signal, liberação retida), para que só o timer feche as
  // conexões: o exit aqui é simulado, então qualquer sessão que o F-15 não feche continua visível no servidor
  it('em T, com o encerramento preso: a liberação em voo é descartada (release(true)), a dedicada do heartbeat fechada e as ociosas encerradas por pool.end(); nenhuma sessão tfp1: fica no servidor', async () => {
    let hold = false;
    const px = await proxy({
      onClientMessage: async (_c, _m, text) => { if (hold && text === REVOKE_GRACEFUL_SQL) await new Promise(() => undefined); return 'pass' as const; },
      onCancel: () => 'drop',
    });
    // QT e IT bem acima de T: sem o F-15, a sessão da liberação ficaria aberta (ociosa na transação)
    const params = P({ heartbeatSeconds: 3, leaseSeconds: 10, selfFenceSeconds: 8, statementTimeoutMs: 20_000, idleInTxTimeoutMs: 30_000 });
    const stuck: HandlerLookup = () => () => new Promise(() => undefined); // ignora o signal (como o market.ingest até o PR 4)
    const b = boot({ proxy: px, params, handlers: stuck, shutdownGraceSeconds: 1, seams: { deadlineMs: 4000, maintenanceEveryMs: 120_000 } });
    const w = await b.run();
    await expect.poll(() => w.runtime.gate.inBootWindow(), { timeout: 30_000, interval: 50 }).toBe(false);
    await expect.poll(async () => { try { await w.runtime.sweep.runOnce(); } catch { /* em curso */ } return w.runtime.gate.isOpen(); }, { timeout: 30_000, interval: 100 }).toBe(true);
    await expect.poll(() => w.runtime.controller.isPaused, { timeout: 30_000, interval: 50 }).toBe(false);
    await insertJob(admin, { type: 's02.g5_f15' });
    await expect.poll(() => b.cap.named('job.started').length, { timeout: 10_000, interval: 20 }).toBe(1);
    const app = appNameOf(w.workerId);
    const sessions = async () => (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [app])).rows[0].n as number;
    expect(await sessions()).toBeGreaterThanOrEqual(2); // pool do protocolo e dedicada do heartbeat
    hold = true;
    void w.shutdown(0, 'SIGTERM');
    // SG = 1 s: a liberação começa e fica retida; em T = 4 s, o timer
    await expect.poll(() => b.exits.length, { timeout: 10_000, interval: 20 }).toBe(1);
    expect(b.exits).toEqual([1]);
    expect(b.cap.named('job.shutdown_released').map((e) => e.fields.reason)).toEqual(['grace_expired']);
    const dl = b.cap.named('worker.shutdown_deadline')[0].fields;
    expect(dl).toMatchObject({ deadline_ms: 4000 });
    expect((dl.destroyed as { loans: number }).loans).toBe(1); // a liberação em voo
    // o servidor vê as conexões caírem: nenhuma sessão do protocolo deste processo continua (o processo não saiu)
    await expect.poll(sessions, { timeout: 3000, interval: 100 }).toBe(0);
    expect(b.cap.named('worker.stopped')).toEqual([]); // foi o timer que fechou, não o fim do encerramento
  }, 90_000);
});

