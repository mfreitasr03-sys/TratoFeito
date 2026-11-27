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
