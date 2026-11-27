/**
 * S0.2 PR 2b — controlador da pausa e sonda: TPG1–TPG5, TPA3 e TPA5 (sem os casos dependentes do claim; L5, L13).
 *
 * Componente: o controlador da pausa e a sonda real (`worker_commit_probe`), com o relógio injetado (`ManualClock`:
 * avançar o tempo nunca dispara temporizadores) e o proxy de teste. Sem fake timers globais; `setImmediate`,
 * `process.nextTick` e `queueMicrotask` são reais. "Nenhum claim" é conferido por `claimAllowed()`, porque o claim
 * é do PR 2c.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OrphanRegistry } from '../src/worker/protocol/channels.js';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { PAUSE_ONGOING_EVERY_MS, type PauseController } from '../src/worker/protocol/pause-controller.js';
import { PauseProbe, PROBE_SQL } from '../src/worker/protocol/probe.js';
import { macrotaskTurn, signal } from './support/manual-clock.js';
import { build, startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { protocolHarness, type Harness } from './support/protocol-harness.js';
import { protocolR1 } from './support/protocol-r1.js';
import { createTestPauseController, TEST_GROUP2_CODE } from './support/protocol-test-factory.js';
import { adminClient } from './support/s02-db.js';

let admin: pg.Client;
const open: { proxy?: PgProxy; h?: Harness; ctl?: PauseController }[] = [];
beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
afterEach(async () => {
  for (const o of open.splice(0)) { o.ctl?.stop(); await o.h?.pool.end().catch(() => {}); await o.proxy?.close(); }
});

interface Rig {
  h: Harness; proxy: PgProxy; ctl: PauseController; probe: PauseProbe; gate: WorkGate;
  /** Eventos da pausa, em ordem. */
  pauseLog(): { event: string; fields: Record<string, unknown> }[];
  row(): Promise<number | undefined>;
}

async function rig(opts: { rules?: ProxyRules; hooks?: Parameters<typeof createTestPauseController>[1] } = {}): Promise<Rig> {
  const proxy = await startPgProxy(testDbTarget(), opts.rules ?? {});
  let ctl!: PauseController;
  const h = protocolHarness({ proxy, onPauseEntry: (r) => ctl.enter(r) });
  const orphans = h.orphans as OrphanRegistry;
  const gate = new WorkGate(h.clock.time, h.clock.time.now() - 10 * 60_000, h.params.queryTimeoutMs, orphans);
  gate.recordSweep({ ok: true, orphanFound: false, startedAt: h.clock.time.now() });
  ctl = createTestPauseController({ clock: h.clock, gate, orphans, events: h.cap.events, params: h.params }, opts.hooks ?? {});
  const probe = new PauseProbe({ envelope: h.envelope, controller: ctl, params: h.params, workerId: h.workerId });
  open.push({ proxy, h, ctl });
  const names = new Set(['worker.claim_pause', 'worker.claim_resume', 'worker.claim_resume_stale', 'worker.claim_pause_ongoing']);
  return {
    h, proxy, ctl, probe, gate,
    pauseLog: () => h.cap.log.filter((e) => names.has(e.event)).map((e) => ({ event: e.event, fields: e.fields as Record<string, unknown> })),
    row: async () => (await admin.query('SELECT pause_generation::int AS g FROM worker_commit_probe WHERE worker_id = $1', [h.workerId])).rows[0]?.g,
  };
}

/** Regra do proxy que segura a resposta ao COMMIT até `release`, avisando quando o COMMIT foi enviado. */
function holdCommit() {
  const sent = signal();
  const gate = signal();
  const rules: ProxyRules = {
    onServerMessage: async (_c, m, ctx) => {
      if (ctx.pendingQuery === 'COMMIT' && m.type === 'C' && !gate.resolved()) { sent.resolve(); await gate.promise; }
      return [m.bytes];
    },
  };
  return { rules, sent, release: gate.resolve };
}

describe('TPG1–TPG3 — geração da pausa', () => {
  it('TPG1: nova entrada com a sonda em voo → a pausa continua, claim_resume_stale, pause_generation = g, nenhum claim', async () => {
    const hold = holdCommit();
    const r = await rig({ rules: hold.rules });
    const g = r.ctl.currentGeneration;
    const p = r.probe.runOnce();
    await hold.sent.promise;
    r.ctl.enter('unit_open_unclassified'); // L13: entrada pela função de entrada do controlador
    expect(r.ctl.currentGeneration).toBe(g + 1);
    hold.release();
    expect(await p).toMatchObject({ status: 'committed' });
    expect(r.ctl.isPaused).toBe(true);
    expect(r.ctl.claimAllowed()).toBe(false);
    expect(r.pauseLog().filter((e) => e.event === 'worker.claim_resume_stale').map((e) => e.fields.generation)).toEqual([g]);
    expect(r.pauseLog().some((e) => e.event === 'worker.claim_resume')).toBe(false);
    expect(await r.row()).toBe(g);
  });

  it('TPG2: sem nova entrada, a sonda seguinte sai com generation = g + 1', async () => {
    const r = await rig();
    r.ctl.enter('unit_open_unclassified');
    const g = r.ctl.currentGeneration;
    expect(g).toBe(2);
    expect(await r.probe.runOnce()).toMatchObject({ status: 'committed' });
    expect(r.ctl.isPaused).toBe(false);
    expect(r.ctl.claimAllowed()).toBe(true);
    expect(r.pauseLog().filter((e) => e.event === 'worker.claim_resume').map((e) => e.fields.generation)).toEqual([g]);
    expect(await r.row()).toBe(g);
  });

  it('TPG3: com a sonda segurada além do intervalo, nenhuma segunda sonda fica em voo', async () => {
    const hold = holdCommit();
    const r = await rig({ rules: hold.rules });
    r.ctl.start(async () => { await r.probe.runOnce(); });
    r.h.clock.advanceTime(r.h.params.heartbeatSeconds * 1000);
    expect(r.h.clock.runDueTimers()).toBe(1);
    await hold.sent.promise;
    expect(r.ctl.probeRunning).toBe(true);
    for (let i = 0; i < 5; i++) { r.h.clock.advanceTime(r.h.params.leaseSeconds * 1000); r.h.clock.runDueTimers(); }
    expect(r.proxy.clientQueries().filter((q) => q === PROBE_SQL)).toHaveLength(1);
    hold.release();
    for (let i = 0; i < 100 && r.ctl.probeRunning; i++) await new Promise((x) => setTimeout(x, 10));
    expect(r.proxy.clientQueries().filter((q) => q === PROBE_SQL)).toHaveLength(1);
  });
});

describe('TPG4 — await indevido na saída (mutação A)', () => {
  it('claim_resume(g) seguido de claim_pause(renewed = false, g + 1), sem renewed = true entre eles; estado final em pausa com G_p = g + 1', async () => {
    const triggerDone = signal();
    let ctlRef!: PauseController;
    const r = await rig({ hooks: {
      onProbeClassified: () => {
        queueMicrotask(() => { ctlRef.enter('unit_open_unclassified'); triggerDone.resolve(); });
      },
    } });
    ctlRef = r.ctl;
    // Limite de frequência: antes de montar o estado inicial, avança além de 1 minuto sem disparar temporizadores.
    r.h.clock.advanceTime(61_000);
    const g = r.ctl.currentGeneration;
    void r.probe.runOnce();
    await triggerDone.promise;
    await macrotaskTurn();
    const log = r.pauseLog();
    const iResume = log.findIndex((e) => e.event === 'worker.claim_resume' && e.fields.generation === g);
    expect(iResume, 'claim_resume(g) ausente').toBeGreaterThanOrEqual(0);
    const after = log.slice(iResume + 1);
    const iPause = after.findIndex((e) => e.event === 'worker.claim_pause');
    expect(iPause, 'claim_pause depois do resume ausente').toBeGreaterThanOrEqual(0);
    expect(after[iPause].fields).toMatchObject({ renewed: false, generation: g + 1 });
    expect(log.some((e) => e.event === 'worker.claim_pause' && e.fields.renewed === true)).toBe(false);
    expect(r.ctl.isPaused).toBe(true);
    expect(r.ctl.currentGeneration).toBe(g + 1);
    expect(r.ctl.claimAllowed()).toBe(false);
  });
});

describe('TPG5 — captura tardia da geração (mutação B)', () => {
  it('entrada com a conexão TCP nova da sonda retida: pause_generation = g, claim_resume_stale, a pausa continua', async () => {
    const opened = signal();
    const releaseConn = signal();
    let retain = false;
    const r = await rig({ rules: { onConnection: async () => { if (!retain) return; retain = false; opened.resolve(); await releaseConn.promise; } } });
    const g = r.ctl.currentGeneration;
    // (ii) esvaziamento das ociosas pela API pública; (iii) totalCount < max; (iv) nada em espera.
    await r.probe.runOnce(); // cria e devolve uma conexão ociosa, para o esvaziamento ter efeito
    const before = r.ctl.currentGeneration;
    expect(before).toBe(g);
    r.ctl.enter('unit_open_unclassified'); // a sonda anterior saiu; volta à pausa (geração g + 1)
    const gp = r.ctl.currentGeneration;
    while (r.h.pool.idleCount > 0) { const c = await r.h.pool.connect(); c.release(true); }
    expect(r.h.pool.idleCount).toBe(0);
    expect(r.h.pool.totalCount).toBeLessThan(8);
    expect(r.h.pool.waitingCount).toBe(0);
    retain = true; // (v)
    const total0 = r.h.pool.totalCount;
    const p = r.probe.runOnce();
    await opened.promise; // âncora: o proxy observa a conexão TCP nova
    expect(r.h.pool.totalCount).toBe(total0 + 1);
    r.ctl.enter('unit_open_unclassified');
    expect(r.ctl.currentGeneration).toBe(gp + 1);
    releaseConn.resolve(); // antes de CA
    const out = await p;
    expect(out).toMatchObject({ status: 'committed' });
    expect(await r.row()).toBe(gp);
    expect(r.pauseLog().filter((e) => e.event === 'worker.claim_resume_stale').map((e) => e.fields.generation)).toContain(gp);
    expect(r.ctl.isPaused).toBe(true);
  });
});

describe('TPA3 — intervalo global com entradas alternadas (sem o grupo 3 escalado pelo claim; L5)', () => {
  it('intervalos HB, 2·HB, … até TTL; saídas válidas ≤ ⌈log₂(TTL/HB)⌉ + ⌈T/TTL⌉; volta a HB só depois de TTL contínuo fora da pausa', async () => {
    let mode: 'ok' | 'g2' | 'g4' | 'unknown' = 'ok';
    const r = await rig({ rules: {
      onServerMessage: (_c, m, ctx) => {
        if (mode === 'g2' && ctx.pendingQuery?.startsWith('BEGIN')) return m.type === 'C' ? [build.errorResponse(TEST_GROUP2_CODE)] : m.type === 'Z' ? [build.readyForQuery('I')] : [m.bytes];
        if (mode === 'g4' && ctx.pendingQuery?.startsWith('SET LOCAL lock_timeout')) return m.type === 'C' ? [build.errorResponse('XX000')] : m.type === 'Z' ? [build.readyForQuery('E')] : [m.bytes];
        if (mode === 'unknown' && ctx.pendingQuery === 'COMMIT' && m.type === 'C') return [build.notice(), m.bytes];
        return [m.bytes];
      },
    } });
    const HB = r.h.params.heartbeatSeconds * 1000;
    const TTL = r.h.params.leaseSeconds * 1000;
    const T = 3 * TTL;
    const starts: number[] = [];
    const ends: number[] = [];
    r.ctl.start(async () => { starts.push(r.h.clock.time.now()); await r.probe.runOnce(); ends.push(r.h.clock.time.now()); });
    const t0 = r.h.clock.time.now();
    const pattern: (() => void)[] = [
      () => { mode = 'g2'; }, () => { mode = 'g4'; }, () => { mode = 'unknown'; },
    ];
    let validExits = 0;
    let k = 0;
    while (r.h.clock.time.now() - t0 < T) {
      const due = r.h.clock.pendingDue();
      if (!due.length) break;
      const next = Math.min(...due);
      r.h.clock.advanceTime(Math.max(0, next - r.h.clock.time.now()));
      const n0 = starts.length;
      r.h.clock.runDueTimers();
      if (starts.length > n0) {
        for (let i = 0; i < 200 && ends.length < starts.length; i++) await new Promise((x) => setTimeout(x, 10));
      }
      if (!r.ctl.isPaused) {
        validExits++;
        // oscilação: uma nova entrada logo depois de cada saída, alternando os motivos (inclusive unit_open_repeated)
        const reasons = ['unit_open_permanent', 'unit_open_unclassified', 'unit_open_repeated', 'commit_unknown'] as const;
        r.ctl.enter(reasons[k % reasons.length]);
        mode = 'ok';
      } else {
        pattern[k % pattern.length]();
      }
      k++;
      if (mode !== 'ok' && k % 2 === 0) mode = 'ok';
    }
    const gaps = starts.slice(1).map((s, i) => s - ends[i]);
    expect(gaps.length).toBeGreaterThan(2);
    expect(gaps[0]).toBe(2 * HB);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBe(Math.min(gaps[i - 1] * 2, TTL));
    expect(starts[0] - t0).toBe(HB);
    expect(validExits).toBeLessThanOrEqual(Math.ceil(Math.log2(TTL / HB)) + Math.ceil(T / TTL));
    // TTL contínuo fora da pausa: o intervalo volta a HB
    mode = 'ok';
    while (r.ctl.isPaused) {
      const next = Math.min(...r.h.clock.pendingDue());
      r.h.clock.advanceTime(Math.max(0, next - r.h.clock.time.now()));
      const n0 = starts.length;
      r.h.clock.runDueTimers();
      if (starts.length > n0) for (let i = 0; i < 200 && ends.length < starts.length; i++) await new Promise((x) => setTimeout(x, 10));
    }
    expect(r.ctl.probeIntervalMs).toBe(TTL);
    r.h.clock.advanceTime(TTL - 1);
    r.ctl.enter('unit_open_unclassified');
    expect(r.ctl.probeIntervalMs).toBe(TTL); // menos que TTL fora: retoma o dobrado
    const n = starts.length;
    while (starts.length === n) {
      const next = Math.min(...r.h.clock.pendingDue());
      r.h.clock.advanceTime(Math.max(0, next - r.h.clock.time.now()));
      r.h.clock.runDueTimers();
    }
    for (let i = 0; i < 200 && ends.length < starts.length; i++) await new Promise((x) => setTimeout(x, 10));
    if (r.ctl.isPaused) { mode = 'ok'; }
    while (r.ctl.isPaused) {
      const next = Math.min(...r.h.clock.pendingDue());
      r.h.clock.advanceTime(Math.max(0, next - r.h.clock.time.now()));
      const m0 = starts.length;
      r.h.clock.runDueTimers();
      if (starts.length > m0) for (let i = 0; i < 200 && ends.length < starts.length; i++) await new Promise((x) => setTimeout(x, 10));
    }
    r.h.clock.advanceTime(TTL);
    r.ctl.enter('unit_open_unclassified');
    expect(r.ctl.probeIntervalMs).toBe(HB);
  }, 60000);
});

describe('TPA5 — frequência de worker.claim_pause', () => {
  it('pausa ativa e falhas do grupo 4 a cada HB por 3 minutos: ≤ 1 renewed por minuto por motivo, com geração mais recente e suprimidos; G_p avança a cada entrada', async () => {
    const r = await rig({ rules: {
      onServerMessage: (_c, m, ctx) => (ctx.pendingQuery?.startsWith('BEGIN') ? (m.type === 'C' ? [build.errorResponse('XX000')] : m.type === 'Z' ? [build.readyForQuery('I')] : [m.bytes]) : [m.bytes]),
    } });
    const HB = r.h.params.heartbeatSeconds * 1000;
    const g0 = r.ctl.currentGeneration;
    // uma entrada real, vinda da abertura do grupo 4 da sonda
    expect(await r.probe.runOnce()).toMatchObject({ status: 'open_failed', group: 4 });
    let entries = 1;
    const t0 = r.h.clock.time.now();
    while (r.h.clock.time.now() - t0 < 3 * 60_000) {
      r.h.clock.advanceTime(HB);
      r.ctl.enter('unit_open_unclassified'); // L13: origem heartbeat no PR 2c
      entries++;
    }
    expect(r.ctl.currentGeneration).toBe(g0 + entries);
    const renewed = r.pauseLog().filter((e) => e.event === 'worker.claim_pause' && e.fields.renewed === true);
    expect(renewed.length).toBeGreaterThanOrEqual(3);
    expect(renewed.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < renewed.length; i++) expect(Number(renewed[i].fields.suppressed)).toBeGreaterThan(0);
    const last = renewed.at(-1)!;
    expect(Number(last.fields.generation)).toBeLessThanOrEqual(r.ctl.currentGeneration);
    expect(Number(last.fields.generation)).toBeGreaterThan(g0 + entries - 60_000 / HB - 1);
  });
});

describe('Controlador — eventos da pausa e R1 da sonda', () => {
  it('worker.claim_pause_ongoing a cada 5 minutos de pausa; boot registra a pausa inicial com G_p = 1', async () => {
    const r = await rig();
    r.ctl.start(async () => {});
    expect(r.pauseLog()[0]).toEqual({ event: 'worker.claim_pause', fields: { reason: 'boot', generation: 1, renewed: false } });
    r.h.clock.advanceTime(PAUSE_ONGOING_EVERY_MS);
    r.h.clock.runDueTimers();
    expect(r.pauseLog().filter((e) => e.event === 'worker.claim_pause_ongoing')).toHaveLength(1);
  });

  it('a sonda: 9 idas, modo A, com CC (coluna CC do PR 2c-1, A-1; no PR 2b eram 8, sem CC, L9); R1 sem violação', async () => {
    const r = await rig();
    const rec = installPgRecorder();
    try {
      expect(await r.probe.runOnce()).toMatchObject({ status: 'committed' });
      const mine = rec.queries.filter((q) => (q.client.applicationName ?? '') === r.h.app && !q.text.startsWith('SELECT pg_backend_pid()'));
      expect(mine.map((q) => q.text.split(' ').slice(0, 3).join(' '))).toEqual([
        'BEGIN ISOLATION LEVEL', "SET LOCAL client_min_messages", 'SET LOCAL synchronous_commit', 'SET LOCAL lock_timeout',
        'SET LOCAL statement_timeout', 'SET LOCAL idle_in_transaction_session_timeout', 'SET LOCAL client_connection_check_interval',
        'INSERT INTO worker_commit_probe', 'COMMIT',
      ]);
      expect(mine.filter((q) => q.text === `SET LOCAL client_connection_check_interval = ${r.h.params.connectionCheckMs}`)).toHaveLength(1);
      expect(protocolR1(rec)).toEqual([]);
      expect(rec.unresolved()).toEqual([]);
    } finally { rec.uninstall(); }
  });
});
