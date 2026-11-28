import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { clearHandlers, enqueue, enqueueDueSchedules, registerHandler, registerSchedule } from '../src/shared/jobs.js';
import { registerCoreHandlers } from '../src/shared/job-handlers.js';
import { runtimeHarness, type RuntimeHarness } from './support/runtime-harness.js';

const status = async (id: string) => (await pool.query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0];

// S0.2 PR 2c-2 (B-2, autorizado): a fila anterior saiu; o ponto de entrada passa a ser o runtime do protocolo.
// runOne() → rt.runOneCycle() (claim → batimento inicial → handler → revogação); recoverStale() → rt.recoverNow()
// (unidade `recovery`). As asserções são as mesmas do teste anterior.
let rt: RuntimeHarness;
const extra: RuntimeHarness[] = [];
const runOne = () => rt.runOneCycle();
const recoverStale = () => rt.recoverNow();

describe('fila de jobs', () => {
  beforeAll(() => { rt = runtimeHarness(); });
  afterAll(async () => { await rt.close(); for (const r of extra.splice(0)) await r.close(); });
  beforeEach(async () => { clearHandlers(); await pool.query('DELETE FROM jobs; DELETE FROM job_schedules;'); });

  it('executa o handler com o payload e marca como concluído', async () => {
    const seen: unknown[] = [];
    registerHandler('t.ok', async (p) => { seen.push(p); });
    const id = (await enqueue('t.ok', { a: 1 }))!;
    expect(await runOne()).toBe(true);
    expect(seen).toEqual([{ a: 1 }]);
    expect((await status(id)).status).toBe('succeeded');
    expect(await runOne()).toBe(false);
  });

  it('dedupKey não duplica job ativo, mas permite novo depois de concluído', async () => {
    registerHandler('t.d', async () => {});
    expect(await enqueue('t.d', {}, { dedupKey: 'k' })).toBeTruthy();
    expect(await enqueue('t.d', {}, { dedupKey: 'k' })).toBeNull();
    await runOne();
    expect(await enqueue('t.d', {}, { dedupKey: 'k' })).toBeTruthy();
  });

  it('falha → reenfileira com espera (backoff) → vira "dead" ao esgotar as tentativas', async () => {
    registerHandler('t.fail', async () => { throw new Error('boom'); });
    const id = (await enqueue('t.fail', {}, { maxAttempts: 2 }))!;
    await runOne();
    let j = await status(id);
    expect(j.status).toBe('queued');
    expect(j.attempts).toBe(1);
    expect(j.last_error).toBe('boom');
    expect(new Date(j.run_at).getTime()).toBeGreaterThan(Date.now() + 20_000);
    expect(await runOne()).toBe(false); // ainda em espera
    await pool.query("UPDATE jobs SET run_at = now() WHERE id = $1", [id]);
    await runOne();
    j = await status(id);
    expect(j.status).toBe('dead');
    expect(j.finished_at).toBeTruthy();
  });

  it('job sem handler falha de forma explícita (não some)', async () => {
    const id = (await enqueue('t.sem-handler', {}, { maxAttempts: 1 }))!;
    await runOne();
    const j = await status(id);
    expect(j.status).toBe('dead');
    expect(j.last_error).toContain('sem handler');
  });

  it('vários workers em paralelo executam cada job exatamente uma vez', async () => {
    const counts = new Map<number, number>();
    registerHandler('t.par', async (p) => { counts.set(p.n, (counts.get(p.n) ?? 0) + 1); await new Promise((r) => setTimeout(r, 5)); });
    for (let n = 0; n < 30; n++) await enqueue('t.par', { n });
    // cinco runtimes independentes (B-3), cada um com o seu <id>, pool tfp1:<id> e conexão dedicada
    while (extra.length < 4) extra.push(runtimeHarness());
    const worker = async (r: RuntimeHarness) => { while (await r.runOneCycle()); };
    await Promise.all([worker(rt), worker(extra[0]), worker(extra[1]), worker(extra[2]), worker(extra[3])]);
    expect(counts.size).toBe(30);
    expect([...counts.values()].every((c) => c === 1)).toBe(true);
    expect((await pool.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'succeeded'")).rows[0].n).toBe(30);
  });

  it('recupera job órfão (worker morto) e respeita o limite de tentativas', async () => {
    const a = (await enqueue('t.stale', {}))!;
    const b = (await enqueue('t.stale', {}, { maxAttempts: 1 }))!;
    await pool.query("UPDATE jobs SET status = 'running', attempts = 1, locked_at = now() - interval '1 hour', locked_by = 'morto' WHERE id IN ($1,$2)", [a, b]);
    await recoverStale();
    expect((await status(a)).status).toBe('queued');
    expect((await status(b)).status).toBe('dead');
  });

  it('agendamento enfileira uma vez por janela, mesmo chamado várias vezes', async () => {
    await registerSchedule('s1', 't.sched', 3600);
    const first = await enqueueDueSchedules();
    const again = await enqueueDueSchedules();
    expect(first).toBe(1);
    expect(again).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM jobs WHERE type = 't.sched'")).rows[0].n).toBe(1);
  });

  it('limpeza remove só jobs concluídos antigos', async () => {
    registerCoreHandlers();
    const old = (await enqueue('x', {}))!; const fresh = (await enqueue('x', {}))!; const active = (await enqueue('x', {}))!;
    await pool.query("UPDATE jobs SET status='succeeded', finished_at = now() - interval '30 days' WHERE id = $1", [old]);
    await pool.query("UPDATE jobs SET status='succeeded', finished_at = now() WHERE id = $1", [fresh]);
    await enqueue('jobs.cleanup');
    // isola o job de limpeza: roda apenas ele
    await pool.query("UPDATE jobs SET run_at = now() + interval '1 day' WHERE id IN ($1,$2)", [fresh, active]);
    await runOne();
    expect((await pool.query('SELECT 1 FROM jobs WHERE id = $1', [old])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM jobs WHERE id = $1', [fresh])).rowCount).toBe(1);
    expect((await pool.query('SELECT 1 FROM jobs WHERE id = $1', [active])).rowCount).toBe(1);
  });
});
