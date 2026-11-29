/**
 * S0.2 PR 3 (G2) — laço de manutenção próprio (SYSTEM_ARCHITECTURE §9, "Manutenção (PR 3)"; §3.4, canal 6): timer
 * encadeado sem sobreposição, MI ± MJ, passos isolados (TMT3), erro no máximo uma vez por minuto por passo, portão.
 * Puro: relógio manual, envoltório falso (sem banco). O TMT1 (job longo não para a manutenção) roda no runtime
 * composto, em `s02-runtime-f3.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { OrphanRegistry } from '../src/worker/protocol/channels.js';
import type { UnitEnvelope } from '../src/worker/protocol/envelope.js';
import { DEFAULT_PROTOCOL_PARAMS, deriveParams } from '../src/worker/protocol/params.js';
import { MaintenanceLoop, maintenanceSteps, type MaintenanceDeps } from '../src/worker/protocol/runtime/maintenance-loop.js';
import { RecoveryState } from '../src/worker/protocol/units/recovery.js';
import { unitLimits } from '../src/worker/protocol/units/timeouts.js';
import { macrotaskTurn, ManualClock } from './support/manual-clock.js';

type Ev = { event: string; fields: Record<string, unknown> };

function setup(o: { events?: (event: string) => void; gate?: () => boolean; envelopeRun?: (spec: { channel: string }) => Promise<unknown>; schedules?: () => Promise<unknown>; random?: () => number } = {}) {
  const clock = new ManualClock();
  const evs: Ev[] = [];
  const events = (event: string, _l: unknown, fields: Record<string, unknown> = {}) => { evs.push({ event, fields }); o.events?.(event); };
  const channels: string[] = [];
  const envelope = {
    run: async (spec: { channel: string }) => { channels.push(spec.channel); return o.envelopeRun ? o.envelopeRun(spec) : { status: 'committed', value: { ra: [], rb: [], evidence: 0 } }; },
  } as unknown as UnitEnvelope;
  const d: MaintenanceDeps = {
    envelope, params: deriveParams({ ...DEFAULT_PROTOCOL_PARAMS }), events: events as never, clock, orphans: new OrphanRegistry(clock.time, events as never),
    permit: { gateOpen: o.gate ?? (() => true) }, recovery: new RecoveryState(),
    intervalMs: 30_000, jitterMs: 5_000, random: o.random ?? (() => 0.5),
  };
  // G3 (D3-7): `schedules` vira um passo `schedules_enqueue` falso depois da recuperação real (antes, o gancho fora do
  // protocolo); sem ele, os quatro passos reais do PR 3 sobre o envoltório falso
  const recovery = maintenanceSteps(d)[0];
  const sched = o.schedules;
  const steps = sched ? [recovery, { name: 'schedules_enqueue' as const, run: async () => { await sched(); return undefined; } }] : undefined;
  return { clock, evs, channels, loop: new MaintenanceLoop({ ...d, steps }) };
}
/** O primeiro ciclo é agendado com atraso 0; o relógio manual o vence em 1 ms (PR2A-11). */
const first = (c: ManualClock) => { c.advanceTime(1); c.runDueTimers(); };
const settle = async () => { for (let i = 0; i < 20; i++) await macrotaskTurn(); };
const errs = (evs: Ev[]) => evs.filter((e) => e.event === 'worker.maintenance_error');

describe('PR 3 (G2) — laço de manutenção', () => {
  it('canal maintenance na recuperação; MI ± MJ com jitter uniforme', () => {
    expect(unitLimits('recovery', deriveParams({ ...DEFAULT_PROTOCOL_PARAMS })).channel).toBe('maintenance');
    for (const [u, want] of [[0, 25_000], [0.5, 30_000], [0.25, 27_500], [0.9999999, 35_000]] as const) {
      expect(setup({ random: () => u }).loop.nextDelayMs()).toBe(want);
    }
  });

  // G3 (correção do agendamento): o intervalo conta do INÍCIO do ciclo; com D (120 s) > δ (25 s), o próximo vem logo
  // depois do fim (o ManualClock vence um atraso 0 em 1 ms, PR2A-11). Antes: δ depois do fim.
  it('timer encadeado: primeiro ciclo no start; nenhum ciclo novo com o anterior em curso; com D > δ, o próximo vem logo depois do fim', async () => {
    let release!: () => void;
    let calls = 0;
    const s = setup({ random: () => 0, schedules: async () => { calls++; if (calls === 1) await new Promise<void>((r) => { release = r; }); } });
    s.loop.start();
    s.loop.start(); // idempotente
    expect(s.clock.pendingDue()).toHaveLength(1);
    first(s.clock);
    await settle();
    expect(calls).toBe(1);
    expect(s.clock.pendingDue()).toEqual([]); // ciclo em curso: nada agendado
    s.clock.advanceTime(120_000);
    expect(s.clock.runDueTimers()).toBe(0); // sem sobreposição, por mais que o ciclo demore
    const endAt = s.clock.time.now();
    release();
    await settle();
    expect(s.loop.completedCycles).toBe(1);
    expect(s.clock.pendingDue()).toEqual([endAt + 1]); // max(0, δ − D) = 0
    s.clock.advanceTime(1);
    s.clock.runDueTimers();
    await settle();
    expect(calls).toBe(2);
    await s.loop.stop();
  });

  it('TMT3: erro num passo não interrompe os demais nem o laço; worker.maintenance_error no máximo 1/min por passo, com os suprimidos', async () => {
    let sched = 0;
    const s = setup({
      envelopeRun: async () => { throw Object.assign(new Error('falha de recuperação'), { code: '57014' }); },
      schedules: async () => { sched++; throw new Error('falha das agendas'); },
    });
    s.loop.start();
    first(s.clock);
    await settle();
    expect(sched).toBe(1); // a falha da recuperação não impediu as agendas
    expect(errs(s.evs).map((e) => e.fields)).toEqual([
      { step: 'recovery', error: 'falha de recuperação', sqlstate: '57014', suppressed: 0 },
      { step: 'schedules_enqueue', error: 'falha das agendas', sqlstate: null, suppressed: 0 },
    ]);
    expect(s.loop.completedCycles).toBe(1);
    s.clock.advanceTime(30_000); s.clock.runDueTimers(); await settle(); // segundo ciclo, dentro do minuto
    expect(sched).toBe(2);
    expect(errs(s.evs)).toHaveLength(2);
    s.clock.advanceTime(30_000); s.clock.runDueTimers(); await settle(); // terceiro, 60 s depois do primeiro
    expect(errs(s.evs).slice(2).map((e) => [e.fields.step, e.fields.suppressed])).toEqual([['recovery', 1], ['schedules_enqueue', 1]]);
    expect(s.loop.completedCycles).toBe(3);
    await s.loop.stop();
  });

  it('recuperação com resultado de erro de banco também é registrada; portão fechado → nenhum passo começa', async () => {
    let gate = false;
    let sched = 0;
    const s = setup({ gate: () => gate, schedules: async () => { sched++; },
      envelopeRun: async () => ({ status: 'commit_not_confirmed', sqlstate: '40P01' }) });
    await s.loop.runOnce();
    expect(s.channels).toEqual([]);
    expect(sched).toBe(0); // G3: as agendas também esperam o portão (no G2, fora do protocolo, rodavam)
    gate = true;
    await s.loop.runOnce();
    expect(s.channels).toEqual(['maintenance']);
    expect(sched).toBe(1);
    const e = errs(s.evs);
    expect(e).toHaveLength(1);
    expect(e[0].fields).toEqual({ step: 'recovery', error: 'commit_not_confirmed', sqlstate: '40P01', suppressed: 0 });
  });

  it('stop(): cancela o timer pendente, espera o ciclo em curso e não agenda outro', async () => {
    let release!: () => void;
    let calls = 0;
    const s = setup({ schedules: async () => { calls++; await new Promise<void>((r) => { release = r; }); } });
    s.loop.start();
    first(s.clock);
    await settle();
    let stopped = false;
    const p = s.loop.stop().then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false); // espera o ciclo em curso
    release();
    await p;
    expect(s.clock.pendingDue()).toEqual([]);
    const s2 = setup();
    s2.loop.start();
    await s2.loop.stop(); // timer ainda pendente: cancelado
    expect(s2.clock.pendingDue()).toEqual([]);
    expect(calls).toBe(1);
  });

  it('falha do logger no registro do erro: nenhuma rejeição não tratada; o laço continua; stop() resolve', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let sched = 0;
      let release: (() => void) | undefined;
      const s = setup({
        events: (ev) => { if (ev === 'worker.maintenance_error') throw new Error('logger lançou'); },
        schedules: async () => { sched++; if (sched === 3) await new Promise<void>((r) => { release = r; }); throw new Error('falha das agendas'); },
      });
      s.loop.start();
      first(s.clock);
      await settle();
      expect(sched).toBe(1);
      expect(s.clock.pendingDue()).toHaveLength(1); // ciclo rejeitado internamente → próximo agendado mesmo assim
      s.clock.advanceTime(60_000); s.clock.runDueTimers(); await settle(); // 2º ciclo, de novo com o logger lançando
      expect(sched).toBe(2);
      s.clock.advanceTime(60_000); s.clock.runDueTimers(); await settle(); // 3º ciclo, preso no passo
      expect(sched).toBe(3);
      const stopped = s.loop.stop();
      release!(); // o ciclo em curso termina com o logger lançando, durante o stop()
      await expect(stopped).resolves.toBeUndefined();
      await settle();
      expect(unhandled).toEqual([]);
      expect(s.clock.pendingDue()).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('stop() seguido de start() com o ciclo anterior em curso: uma só cadeia, nunca dois ciclos simultâneos', async () => {
    let release: (() => void) | undefined;
    let running = 0;
    let maxRunning = 0;
    let calls = 0;
    const s = setup({ random: () => 0.5, schedules: async () => {
      calls++; running++; maxRunning = Math.max(maxRunning, running);
      if (calls === 1) await new Promise<void>((r) => { release = r; });
      running--;
    } });
    s.loop.start();
    first(s.clock);
    await settle();
    const stopped = s.loop.stop();
    s.loop.start(); // reinício com o 1º ciclo em curso
    expect(s.clock.pendingDue()).toEqual([]); // nada agendado enquanto o ciclo anterior não termina
    s.clock.advanceTime(1); s.clock.runDueTimers(); await settle();
    expect(calls).toBe(1);
    release!();
    await stopped;
    await settle();
    expect(s.clock.pendingDue()).toHaveLength(1); // o fim do ciclo anterior agenda o próximo, uma única vez
    for (let i = 0; i < 3; i++) { s.clock.advanceTime(30_000); s.clock.runDueTimers(); await settle(); expect(s.clock.pendingDue()).toHaveLength(1); }
    expect(calls).toBe(4);
    expect(maxRunning).toBe(1);
    await s.loop.stop();
  });
});

describe('PR 3 (G3) — os quatro passos da manutenção', () => {
  it('inventário: orphan_release (LT "—", SKIP LOCKED), schedules_enqueue e probe_cleanup (LT) no canal maintenance, com ST, IT, CC, QT = ST + LT e CA = LT', () => {
    const p = deriveParams({ ...DEFAULT_PROTOCOL_PARAMS });
    const std = { statementTimeoutMs: p.statementTimeoutMs, idleInTxTimeoutMs: p.idleInTxTimeoutMs, connectionCheckMs: p.connectionCheckMs };
    expect(unitLimits('orphan_release', p)).toEqual({ timeouts: { ...std, lockTimeoutMs: null }, queryTimeoutMs: p.queryTimeoutMs, acquireTimeoutMs: p.acquireTimeoutMs, channel: 'maintenance' });
    for (const k of ['schedules_enqueue', 'probe_cleanup'] as const) {
      expect(unitLimits(k, p)).toEqual({ timeouts: { ...std, lockTimeoutMs: p.lockTimeoutMs }, queryTimeoutMs: p.queryTimeoutMs, acquireTimeoutMs: p.acquireTimeoutMs, channel: 'maintenance' });
    }
    expect(p.queryTimeoutMs).toBe(p.statementTimeoutMs + p.lockTimeoutMs);
    expect(p.acquireTimeoutMs).toBe(p.lockTimeoutMs);
  });

  it('TMT3 ampliado: a falha de cada passo (exceção, erro ou desconhecido) não impede os outros três; um evento por passo', async () => {
    for (const failing of ['recovery', 'orphan_release', 'schedules_enqueue', 'probe_cleanup'] as const) {
      const kinds: string[] = [];
      const s = setup({ envelopeRun: async (spec) => {
        const k = (spec as unknown as { kind: string }).kind;
        kinds.push(k);
        if (k !== failing) return { status: 'committed', value: k === 'recovery' ? { ra: [], rb: [], evidence: 0 } : k === 'orphan_release' ? { locked: 0, leaseLost: 0, stale: 0 } : 0 };
        if (k === 'orphan_release') throw new Error('exceção do passo');
        if (k === 'schedules_enqueue') return { status: 'commit_unknown' };
        return { status: 'commit_not_confirmed', sqlstate: '57014' };
      } });
      await s.loop.runOnce();
      expect(kinds, failing).toEqual(['recovery', 'orphan_release', 'schedules_enqueue', 'probe_cleanup']);
      expect(errs(s.evs).map((e) => e.fields.step), failing).toEqual([failing]);
      expect(s.loop.completedCycles).toBe(1);
    }
  });

  it('portão por passo: fechado no meio do ciclo → os passos seguintes não começam', async () => {
    const kinds: string[] = [];
    let open = true;
    const s = setup({ gate: () => open, envelopeRun: async (spec) => {
      const k = (spec as unknown as { kind: string }).kind;
      kinds.push(k);
      if (k === 'orphan_release') open = false; // a varredura fecha o portão durante o 2º passo
      return { status: 'committed', value: k === 'recovery' ? { ra: [], rb: [], evidence: 0 } : { locked: 0, leaseLost: 0, stale: 0 } };
    } });
    await s.loop.runOnce();
    expect(kinds).toEqual(['recovery', 'orphan_release']);
    open = true;
    kinds.length = 0;
    await s.loop.runOnce();
    expect(kinds).toEqual(['recovery', 'orphan_release']); // fechou de novo no 2º
  });
});

describe('PR 3 (G3) — intervalo contado do início do ciclo: s_{k+1} = s_k + max(δ, D_k), sem sobreposição', () => {
  /** Passo falso com duração controlada pelo teste; registra início e fim de cada ciclo e a concorrência máxima. */
  function timed(random = () => 0.5) {
    const starts: number[] = [];
    const ends: number[] = [];
    let running = 0;
    let maxRunning = 0;
    let release: (() => void) | undefined;
    const s = setup({ random, schedules: async () => {
      starts.push(s.clock.time.now()); running++; maxRunning = Math.max(maxRunning, running);
      await new Promise<void>((r) => { release = r; });
      running--; ends.push(s.clock.time.now());
    } });
    const finish = async (durationMs: number) => { s.clock.advanceTime(durationMs); release!(); release = undefined; await settle(); };
    const fireDue = async () => { const n = s.clock.runDueTimers(); await settle(); return n; };
    return { s, starts, ends, finish, fireDue, maxRunning: () => maxRunning };
  }

  it('1. D < δ: o próximo ciclo começa em s_k + δ (não em fim + δ)', async () => {
    const t = timed(); // δ = 30 s
    t.s.loop.start();
    first(t.s.clock); await settle();
    const s0 = t.starts[0];
    await t.finish(10_000); // D = 10 s
    expect(t.s.clock.pendingDue()).toEqual([s0 + 30_000]);
    t.s.clock.advanceTime(19_999);
    expect(await t.fireDue()).toBe(0);
    t.s.clock.advanceTime(1);
    expect(await t.fireDue()).toBe(1);
    expect(t.starts[1]).toBe(s0 + 30_000);
    await t.finish(0); // D = 0: o seguinte em s_1 + δ
    expect(t.s.clock.pendingDue()).toEqual([t.starts[1] + 30_000]);
    await t.s.loop.stop();
  });

  it('2. D > δ: o próximo ciclo começa logo depois do fim do anterior; D = δ também', async () => {
    const t = timed(() => 0); // δ = 25 s
    t.s.loop.start();
    first(t.s.clock); await settle();
    await t.finish(40_000); // D = 40 s > δ
    const end0 = t.ends[0];
    expect(t.s.clock.pendingDue()).toEqual([end0 + 1]); // atraso 0 (o ManualClock vence em 1 ms)
    t.s.clock.advanceTime(1); await t.fireDue();
    expect(t.starts[1]).toBe(end0 + 1);
    await t.finish(25_000); // D = δ
    expect(t.s.clock.pendingDue()).toEqual([t.ends[1] + 1]);
    await t.s.loop.stop();
  });

  it('3. nunca dois ciclos simultâneos, com durações abaixo, igual e acima de δ e jitter variável', async () => {
    const us = [0, 0.9999999, 0.5, 0.25, 0, 0.75];
    let i = 0;
    const t = timed(() => us[i++ % us.length]);
    t.s.loop.start();
    first(t.s.clock); await settle();
    for (const d of [5_000, 60_000, 30_000, 0, 24_999, 100_000]) {
      // enquanto o ciclo está em curso, o tempo passa muito além de qualquer δ: nada dispara
      t.s.clock.advanceTime(Math.floor(d / 2));
      expect(await t.fireDue()).toBe(0);
      await t.finish(d - Math.floor(d / 2));
      expect(t.s.clock.pendingDue()).toHaveLength(1);
      t.s.clock.advanceTime(t.s.clock.pendingDue()[0] - t.s.clock.time.now());
      expect(await t.fireDue()).toBe(1);
    }
    expect(t.maxRunning()).toBe(1);
    for (let k = 1; k < t.starts.length; k++) expect(t.starts[k]).toBeGreaterThan(t.ends[k - 1]); // começa depois do fim
    await t.finish(0);
    await t.s.loop.stop();
  });

  it('4. stop(): com o ciclo em curso espera o fim e não agenda; com o atraso restante pendente, cancela', async () => {
    const t = timed();
    t.s.loop.start();
    first(t.s.clock); await settle();
    let stopped = false;
    const p = t.s.loop.stop().then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false); // espera o ciclo em curso
    await t.finish(10_000);
    await p;
    expect(t.s.clock.pendingDue()).toEqual([]);
    // atraso restante (δ − D) pendente: cancelado
    const u = timed();
    u.s.loop.start();
    first(u.s.clock); await settle();
    await u.finish(10_000);
    expect(u.s.clock.pendingDue()).toEqual([u.starts[0] + 30_000]);
    await u.s.loop.stop();
    expect(u.s.clock.pendingDue()).toEqual([]);
    u.s.clock.advanceTime(60_000);
    expect(await u.fireDue()).toBe(0);
    expect(u.starts).toHaveLength(1);
  });

  it('5. reinício (stop + start) com o ciclo em curso: uma só cadeia, o próximo em s_k + δ contado do ciclo em curso', async () => {
    const t = timed();
    t.s.loop.start();
    first(t.s.clock); await settle();
    const s0 = t.starts[0];
    const stopped = t.s.loop.stop();
    t.s.loop.start(); // reinício durante o ciclo
    expect(t.s.clock.pendingDue()).toEqual([]);
    await t.finish(10_000);
    await stopped;
    expect(t.s.clock.pendingDue()).toEqual([s0 + 30_000]); // uma só cadeia, intervalo do início do ciclo em curso
    t.s.clock.advanceTime(20_000);
    expect(await t.fireDue()).toBe(1);
    expect(t.starts[1]).toBe(s0 + 30_000);
    expect(t.maxRunning()).toBe(1);
    await t.finish(0);
    await t.s.loop.stop();
  });
});

describe('PR 3 (G7, P2-1) — encerramento no meio de um ciclo', () => {
  it('stop() durante um passo: o passo em execução termina; nenhum passo seguinte começa; start() volta a rodar o ciclo inteiro', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    let release!: () => void;
    let hold = true;
    const s = setup({ envelopeRun: async (spec) => {
      const k = (spec as unknown as { kind: string }).kind;
      started.push(k);
      if (k === 'recovery' && hold) await new Promise<void>((r) => { release = r; });
      finished.push(k);
      return { status: 'committed', value: k === 'recovery' ? { ra: [], rb: [], evidence: 0 } : k === 'orphan_release' ? { locked: 0, leaseLost: 0, stale: 0 } : 0 };
    } });
    s.loop.start();
    first(s.clock);
    await settle();
    expect(started).toEqual(['recovery']); // ciclo em curso, preso no 1º passo
    let stopped = false;
    const stopping = s.loop.stop().then(() => { stopped = true; });
    await settle();
    expect(stopped).toBe(false); // o stop espera o passo em execução
    release();
    await stopping;
    expect(finished).toEqual(['recovery']); // o passo em andamento terminou normalmente
    expect(started).toEqual(['recovery']); // e nenhum passo seguinte começou
    expect(s.clock.pendingDue()).toEqual([]); // nenhum ciclo novo agendado
    expect(errs(s.evs)).toEqual([]);
    // start() limpa o pedido: o ciclo seguinte roda os quatro passos
    hold = false;
    started.length = 0;
    s.loop.start();
    first(s.clock);
    await settle();
    expect(started).toEqual(['recovery', 'orphan_release', 'schedules_enqueue', 'probe_cleanup']);
    await s.loop.stop();
  });

  it('runOnce() direto, sem start(), roda os quatro passos (o pedido de parada só vale depois de stop())', async () => {
    const kinds: string[] = [];
    const s = setup({ envelopeRun: async (spec) => {
      const k = (spec as unknown as { kind: string }).kind;
      kinds.push(k);
      return { status: 'committed', value: k === 'recovery' ? { ra: [], rb: [], evidence: 0 } : k === 'orphan_release' ? { locked: 0, leaseLost: 0, stale: 0 } : 0 };
    } });
    await s.loop.runOnce();
    expect(kinds).toEqual(['recovery', 'orphan_release', 'schedules_enqueue', 'probe_cleanup']);
  });
});
