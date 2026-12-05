/**
 * S0.2 PR 2c-1 — partes puras das unidades de posse, sem banco: espera do canal (regra do canal × orçamento),
 * contagem do grupo 3 do claim e liberação adiada (`runNow`, `cancel`), com o `ManualClock`.
 */
import { describe, expect, it } from 'vitest';
import { OrphanRegistry } from '../src/worker/protocol/channels.js';
import type { UnitEnvelope, UnitOutcome } from '../src/worker/protocol/envelope.js';
import { NO_EVENTS } from '../src/worker/protocol/events.js';
import { ClaimOpenStreak } from '../src/worker/protocol/units/claim.js';
import { DeferredReleaseSlot } from '../src/worker/protocol/units/claim-release.js';
import { awaitChannelFree, type UnitDeps } from '../src/worker/protocol/units/common.js';
import { runTxf } from '../src/worker/protocol/units/ingest.js';
import { ManualClock } from './support/manual-clock.js';
import { smallParams } from './support/protocol-env.js';

const id = { processID: 1, secretKey: 2, pid: 3, bs: '2026-01-01 00:00:00.000001+00' };

function deps(over: Partial<UnitDeps> = {}) {
  const clock = new ManualClock();
  const orphans = new OrphanRegistry(clock.time, NO_EVENTS);
  const runs: unknown[] = [];
  const envelope = { run: async (s: unknown) => { runs.push(s); return { status: 'rolled_back', reason: 'not_ours' } as UnitOutcome<unknown>; } } as unknown as UnitEnvelope;
  return { d: { envelope, params: smallParams(), events: NO_EVENTS, clock, orphans, ...over } as UnitDeps, clock, orphans, runs };
}

describe('awaitChannelFree — espera o canal sair da contenção por até B_c', () => {
  it('canal livre ou sem conjunto de órfãos: undefined (nenhuma volta de microtarefa)', () => {
    const { d } = deps();
    expect(awaitChannelFree(d, 'job_unit')).toBeUndefined();
    expect(awaitChannelFree({ ...d, orphans: undefined }, 'job_unit')).toBeUndefined();
  });

  it('canal bloqueado: resolve quando a contenção confirma o órfão daquele canal (um órfão de outro canal não libera)', async () => {
    const { d, orphans } = deps();
    orphans.add('job_unit', id);
    orphans.add('heartbeat', { ...id, pid: 4 });
    let done = false;
    const p = awaitChannelFree(d, 'job_unit')!.then(() => { done = true; });
    orphans.confirm('heartbeat', { ...id, pid: 4 });
    await Promise.resolve();
    expect(done).toBe(false);
    orphans.confirm('job_unit', id);
    await p;
    expect(done).toBe(true);
  });

  it('canal bloqueado: desiste em B_c (a execução segue e o envoltório a recusa)', async () => {
    const { d, orphans, clock } = deps();
    orphans.add('job_unit', id);
    let done = false;
    const p = awaitChannelFree(d, 'job_unit')!.then(() => { done = true; });
    clock.advanceTime(d.params.containmentBoundMs - 1);
    clock.runDueTimers();
    await Promise.resolve();
    expect(done).toBe(false);
    clock.advanceTime(1);
    clock.runDueTimers();
    await p;
    expect(done).toBe(true);
    expect(orphans.blocked('job_unit')).toBe(true);
  });
});

describe('ClaimOpenStreak — contagem do grupo 3 da abertura do claim', () => {
  it('conta só aberturas do grupo 3; aquisição e canal bloqueado não contam nem zeram', () => {
    let g = 1;
    const entries: string[] = [];
    const s = new ClaimOpenStreak({ get currentGeneration() { return g; }, enter: (r) => { g++; entries.push(r); } });
    const g3 = { status: 'open_failed', group: 3, category: 'notice' } as const;
    s.observe(g3); s.observe({ status: 'acquire_failed', reason: 'timeout' }); s.observe({ status: 'channel_blocked' });
    expect(s.current).toBe(1);
    s.observe(g3);
    expect(s.current).toBe(2);
    s.observe(g3);
    expect(entries).toEqual(['unit_open_repeated']);
    expect(s.current).toBe(0);
  });
});

describe('DeferredReleaseSlot — só antes de t0 + TTL (SA §5, V369-09)', () => {
  it('instante já passado e além de t0 + TTL: não agenda (job.deferred_release_skipped)', () => {
    const events: string[] = [];
    const { d, clock } = deps({ events: (e) => { events.push(e); } });
    const slot = new DeferredReleaseSlot(d);
    const t0 = clock.time.now();
    clock.advanceTime(d.params.leaseSeconds * 1000);
    expect(slot.schedule({ jobId: 'j', token: 't' }, t0)).toBe('not_scheduled');
    expect(events).toEqual(['job.deferred_release_skipped']);
  });

  it('instante já passado mas antes de t0 + TTL: execução imediata (timer com prazo 0)', async () => {
    const { d, clock, runs } = deps();
    const slot = new DeferredReleaseSlot(d);
    const t0 = clock.time.now();
    clock.advanceTime(d.params.idleInTxTimeoutMs + d.params.statementTimeoutMs + d.params.lockTimeoutMs + 10);
    expect(slot.schedule({ jobId: 'j', token: 't' }, t0)).toBe('scheduled');
    clock.advanceTime(1); // atraso 0 → 1 ms, como no setTimeout do Node
    clock.runDueTimers();
    await expect.poll(() => runs.length).toBe(1);
  });

  it('o timer dispara depois de t0 + TTL (processo atrasado): a execução não é feita', async () => {
    const events: string[] = [];
    const { d, clock, runs } = deps({ events: (e) => { events.push(e); } });
    const slot = new DeferredReleaseSlot(d);
    expect(slot.schedule({ jobId: 'j', token: 't' }, clock.time.now())).toBe('scheduled');
    clock.advanceTime(d.params.leaseSeconds * 1000);
    clock.runDueTimers();
    await Promise.resolve(); await Promise.resolve();
    expect(runs).toHaveLength(0);
    expect(events).toEqual(['job.deferred_release_skipped']);
    expect(slot.occupied).toBe(false);
  });
});

describe('DeferredReleaseSlot — runNow e cancel', () => {
  it('runNow executa a pendente uma vez, no canal deferred_release; sem pendente, undefined; cancel libera a vaga', async () => {
    const { d, runs } = deps();
    const slot = new DeferredReleaseSlot(d);
    expect(await slot.runNow()).toBeUndefined();
    expect(slot.schedule({ jobId: 'j', token: 't' }, d.clock.time.now())).toBe('scheduled');
    expect(await slot.runNow()).toEqual({ kind: 'not_ours', executions: 1 });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: 'claim_release', channel: 'deferred_release' });
    expect(slot.occupied).toBe(false);
    expect(slot.schedule({ jobId: 'k', token: 't' }, d.clock.time.now())).toBe('scheduled');
    expect(slot.schedule({ jobId: 'l', token: 't' }, d.clock.time.now())).toBe('busy'); // job.deferred_slot_busy
    slot.cancel();
    expect(slot.occupied).toBe(false);
  });
});

/**
 * D1 — linearização entre o pedido de encerramento e o início de uma execução nova da TX-F (revisão de `8610c0d`): a leitura
 * de `stopping()` e a reserva do canal por `envelope.run` ficam na mesma fatia síncrona, depois da espera do canal. Puro e
 * determinístico: `ManualClock`, `OrphanRegistry` real, `runTxf` real e envoltório falso; a 1ª execução devolve `COMMIT` de
 * resultado desconhecido e a contenção registra o órfão no canal `job_unit` (o canal fica bloqueado, como em produção).
 */
describe('D1 — SIGTERM durante a espera do canal (awaitChannelFree): nenhuma execução nova da TX-F', () => {
  const C0 = { seen: 0, created: 0, updated: 0, priceChanges: 0, rejected: 0 };
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };
  function txf(o: { firstUnknown?: boolean; blockBefore?: boolean } = {}) {
    const clock = new ManualClock();
    const orphans = new OrphanRegistry(clock.time, NO_EVENTS);
    const events: [string, Record<string, unknown>][] = [];
    let runs = 0;
    let stopping = false;
    if (o.blockBefore) orphans.add('job_unit', id); // canal bloqueado por uma unidade anterior (TX2/TX3) antes da 1ª execução
    const envelope = { run: async () => {
      runs++;
      if (o.firstUnknown && runs === 1) { orphans.add('job_unit', id); return { status: 'commit_unknown', value: undefined }; }
      return { status: 'committed', value: 1 };
    } } as unknown as UnitEnvelope;
    const d = { envelope, params: smallParams(), events: (e: string, _l: unknown, f: Record<string, unknown>) => { events.push([e, f]); }, clock, orphans } as unknown as UnitDeps;
    const result = runTxf(d, { jobId: 'j', token: 't' } as never, { runId: 'r', code: 'error', message: 'm', counters: C0 },
      { single: false, random: () => 0, stopping: () => stopping });
    const firePause = async () => { await flush(); clock.advanceTime(1); clock.runDueTimers(); await flush(); };
    return { clock, orphans, events, result, d, runs: () => runs, stop: () => { stopping = true; }, firePause };
  }

  it('desconhecido → pausa → SIGTERM durante a espera do canal → canal liberado: nenhuma 2ª execução', async () => {
    const t = txf({ firstUnknown: true });
    await t.firePause();
    expect(t.runs()).toBe(1);
    expect(t.orphans.blocked('job_unit')).toBe(true); // a TX-F está em awaitChannelFree
    t.stop();                                        // SIGTERM
    t.orphans.confirm('job_unit', id);               // a contenção confirma o órfão: canal livre
    expect(await t.result).toEqual({ kind: 'gave_up', detail: 'shutdown:unknown:commit_unknown' });
    expect(t.runs()).toBe(1);
    expect(t.events.filter(([e]) => e === 'job.txf_not_confirmed').map(([, f]) => [f.executions, f.cause])).toEqual([[1, 'shutdown:unknown:commit_unknown']]);
  });

  it('canal bloqueado até o limite da espera (B_c) com SIGTERM no meio: nenhuma execução nova', async () => {
    const t = txf({ firstUnknown: true });
    await t.firePause();
    t.clock.advanceTime(t.d.params.containmentBoundMs - 2);
    t.clock.runDueTimers(); await flush();
    expect(t.runs()).toBe(1);
    t.stop();
    t.clock.advanceTime(2); t.clock.runDueTimers();  // a espera desiste em B_c com o canal ainda bloqueado
    expect(await t.result).toEqual({ kind: 'gave_up', detail: 'shutdown:unknown:commit_unknown' });
    expect(t.runs()).toBe(1);
    expect(t.orphans.blocked('job_unit')).toBe(true);
  });

  it('o mesmo cenário sem SIGTERM: a 2ª execução acontece normalmente quando o canal libera', async () => {
    const t = txf({ firstUnknown: true });
    await t.firePause();
    expect(t.runs()).toBe(1);
    t.orphans.confirm('job_unit', id);
    expect(await t.result).toEqual({ kind: 'closed', rows: 1 });
    expect(t.runs()).toBe(2);
    expect(t.events.filter(([e]) => e === 'job.txf_closed').map(([, f]) => f.executions)).toEqual([2]);
  });

  it('D-L1: TX-F pedida antes do SIGTERM esperando o canal para a 1ª execução: exatamente uma execução, nenhuma nova', async () => {
    const t = txf({ blockBefore: true, firstUnknown: true });
    await flush();
    expect(t.runs()).toBe(0);                        // ainda esperando o canal
    t.stop();                                        // SIGTERM antes da 1ª execução
    t.orphans.confirm('job_unit', id);               // canal livre: a 1ª execução começa (é a única depois do sinal)
    await flush();
    expect(t.runs()).toBe(1);
    expect(await t.result).toEqual({ kind: 'gave_up', detail: 'shutdown:unknown:commit_unknown' }); // checagem pós-execução
    expect(t.runs()).toBe(1);
  });
});
