/**
 * S0.2 PR 2c-2, F1 — runtime do protocolo (`src/worker/protocol/runtime/`): ciclo de posse (TL7, parte da F1) e laço.
 *
 * - TL7 (ordem): `COMMIT` do claim → batimento inicial (e o `COMMIT` dele) → interpretação do `payload` → primeira
 *   instrução do handler; 0 linhas no batimento inicial → nenhuma execução; sem confirmação até h + SF → devolução antes
 *   do início pela tarefa graceful, com o laço prosseguindo (um claim de outro job é feito) e a vaga única respeitada.
 *   O timer que destrói a conexão dedicada em h + SF e o heartbeat regular por timer são da F2 (aqui o prazo é
 *   conferido entre as tentativas).
 * - `ctx.signal`: abortado quando o heartbeat informa perda de posse; nenhuma escrita final depois disso.
 * - Revogação só depois de o driver do heartbeat parar e o batimento em voo ser aguardado.
 * - Laço: `claimAllowed()` antes do claim; recuperação só com o portão aberto; agendas fora do contexto do protocolo;
 *   `COMMIT` do claim com resultado desconhecido → liberação do claim, sem executar o handler; erro do laço registrado
 *   com limite de frequência.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { currentProtocolContext } from '../src/worker/protocol/context.js';
import { runJobCycle, type HeartbeatDriver, type RuntimeHandler } from '../src/worker/protocol/runtime/job-cycle.js';
import { runClaim, type ClaimedJob } from '../src/worker/protocol/units/claim.js';
import type { GracefulSlot } from '../src/worker/protocol/units/prestart-graceful.js';
import { ORPHAN_RUNS_SELECT_SKIP_SQL } from '../src/worker/bodies/run-orphans.js';
import { CLAIM_SQL, HEARTBEAT_INITIAL_SQL, PROBE_CLEANUP_SQL, RECOVERY_RA_SQL, REVOKE_SELECT_SQL, SCHEDULES_ENQUEUE_SQL } from '../src/worker/protocol/units/sql.js';
import { smallParams } from './support/protocol-env.js';
import { runtimeHarness, type RuntimeHarness, type RuntimeHarnessOptions } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { insertJob, installObserver, jobRow } from './support/units-harness.js';

let admin: pg.Client;
const open: RuntimeHarness[] = [];
const extra: pg.Client[] = [];

beforeAll(async () => {
  admin = await adminClient();
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_rt_warn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.type = 's02.rt_warn' AND NEW.status = 'running' THEN RAISE WARNING 'aviso no COMMIT (teste do runtime)'; END IF; RETURN NULL; END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_rt_warn ON public.jobs');
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_rt_warn AFTER UPDATE ON public.jobs DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.tf_test_rt_warn()`);
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_rt_warn ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_rt_warn()');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence'); await admin.query('DELETE FROM jobs'); });
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const r of open.splice(0)) await r.close();
});

const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });

function rt(o: RuntimeHarnessOptions = {}): RuntimeHarness {
  const r = runtimeHarness({ params: P(), ...o });
  open.push(r);
  return r;
}
const handlersOf = (m: Record<string, RuntimeHandler>) => (t: string) => m[t];

async function claimedJob(r: RuntimeHarness): Promise<{ job: ClaimedJob; h: number }> {
  const c = await runClaim({ ...r.deps, workerId: r.workerId });
  if (c.kind !== 'claimed') throw new Error(`claim: ${c.kind}`);
  return { job: c.job, h: c.h };
}
async function lockRow(id: string): Promise<pg.Client> {
  const c = await adminClient('tf_test_lock');
  extra.push(c);
  await c.query('BEGIN');
  await c.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
  return c;
}

/** Registro, em ordem de envio, das consultas `tfp1:` e da instrução marcada do handler, e das interpretações do payload. */
function installOrderLog(payloadText: string) {
  const log: string[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const origQuery = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string };
    const text = typeof cfg === 'string' ? cfg : cfg?.text ?? '';
    const app = String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '');
    if (app.startsWith('tfp1:')) {
      if (text === CLAIM_SQL) log.push('claim');
      else if (text === HEARTBEAT_INITIAL_SQL) log.push('beat_initial');
      else if (text === REVOKE_SELECT_SQL) log.push('revoke');
      else if (text === 'COMMIT') log.push('commit');
    } else if (text === "SELECT 'tl7-handler'") log.push('handler_sql');
    return origQuery.apply(this, args);
  };
  const origParse = JSON.parse;
  JSON.parse = function (s: string, ...rest: unknown[]) { if (s === payloadText) log.push('parse'); return (origParse as (...a: unknown[]) => unknown)(s, ...rest); } as typeof JSON.parse;
  return { log, uninstall: () => { proto.query = origQuery; JSON.parse = origParse; } };
}

describe('TL7 (F1) — ordem do ciclo de posse', () => {
  it('COMMIT do claim → batimento inicial confirmado → payload interpretado → handler; depois a revogação', async () => {
    const seen: { payload: unknown; ctx: string }[] = [];
    const r = rt({ handlers: handlersOf({ 's02.rt': async (p) => { seen.push({ payload: p, ctx: currentProtocolContext()?.kind ?? 'none' }); await pool.query("SELECT 'tl7-handler'"); } }) });
    const id = await insertJob(admin, { type: 's02.rt' });
    const o = installOrderLog('{"k": 1}');
    try { expect(await r.runOneCycle()).toBe(true); } finally { o.uninstall(); }
    expect(o.log).toEqual(['claim', 'commit', 'beat_initial', 'commit', 'parse', 'handler_sql', 'revoke', 'commit']);
    expect(seen).toEqual([{ payload: { k: 1 }, ctx: 'handler_outside' }]);
    expect((await jobRow(admin, id)).status).toBe('succeeded');
  });

  it('0 linhas no batimento inicial (token trocado depois do claim) → handler nunca executa; nenhuma escrita', async () => {
    let calls = 0;
    const r = rt({ handlers: handlersOf({ 's02.rt': async () => { calls++; } }) });
    const id = await insertJob(admin, { type: 's02.rt' });
    const { job, h } = await claimedJob(r);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [id]);
    const other = (await jobRow(admin, id)).lease_token;
    expect(await runJobCycle(r.deps, job, h)).toEqual({ kind: 'not_started', reason: 'lost' });
    expect(calls).toBe(0);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'running', lease_token: other, attempts: 1 });
    expect(r.cap.named('job.not_started')[0].fields).toMatchObject({ job_id: id, reason: 'lost' });
  });

  it('batimento inicial sem confirmação até h + SF → tarefa graceful (sem esperar por ela); o laço segue e a vaga única é respeitada', async () => {
    let calls = 0;
    const r = rt({ params: P({ selfFenceSeconds: 2 }), handlers: handlersOf({ 's02.rt': async () => { calls++; } }) });
    const a = await insertJob(admin, { type: 's02.rt' });
    const ja = await claimedJob(r);
    const la = await lockRow(a);
    const t = Date.now();
    expect(await runJobCycle(r.deps, ja.job, ja.h)).toEqual({ kind: 'not_started', reason: 'graceful' });
    expect(Date.now() - t).toBeGreaterThanOrEqual(1000); // tentativas com pausa de HBL até perto de h + SF
    expect(r.deps.graceful.occupied).toBe(true); // a tarefa ainda espera o lock; o ciclo não a esperou
    // outro job, com a vaga ocupada: não cria segunda tarefa; fica para a recuperação (NS)
    const b = await insertJob(admin, { type: 's02.rt' });
    const jb = await claimedJob(r);
    const lb = await lockRow(b);
    expect(await runJobCycle(r.deps, jb.job, jb.h)).toEqual({ kind: 'not_started', reason: 'graceful_busy' });
    expect(r.cap.named('job.graceful_slot_busy')).toHaveLength(1);
    await la.query('ROLLBACK'); await lb.query('ROLLBACK');
    await expect.poll(() => r.deps.graceful.occupied, { timeout: 15_000, interval: 100 }).toBe(false);
    expect(await jobRow(admin, a)).toMatchObject({ status: 'queued', attempts: 0, prestart_returns: 1, lease_token: null });
    expect(await jobRow(admin, b)).toMatchObject({ status: 'running', attempts: 1 }); // a recuperação a devolve (TR6)
    expect(calls).toBe(0);
  }, 30_000);

  it('rejeição da tarefa graceful é registrada (job.graceful_error) e não derruba o ciclo', async () => {
    const r = rt({ params: P({ selfFenceSeconds: 1 }) });
    const id = await insertJob(admin, { type: 's02.rt' });
    const j = await claimedJob(r);
    const l = await lockRow(id);
    const failing = { start: () => Promise.reject(new Error('falha de teste')), occupied: false } as unknown as GracefulSlot;
    expect(await runJobCycle({ ...r.deps, graceful: failing }, j.job, j.h)).toEqual({ kind: 'not_started', reason: 'graceful' });
    await expect.poll(() => r.cap.named('job.graceful_error').length).toBe(1);
    await l.query('ROLLBACK');
  }, 20_000);
});

describe('ctx.signal e driver do heartbeat', () => {
  it('perda de posse durante o handler → signal abortado; sem revogação nem escrita final', async () => {
    let onLost!: () => void;
    let stopped = 0;
    const driver: HeartbeatDriver = { start: (_t, cb) => { onLost = cb; return { stop: async () => { stopped++; return { lost: false }; } }; } };
    let aborted: boolean | undefined;
    const r = rt({ driver, handlers: handlersOf({ 's02.rt': async (_p, ctx) => { onLost(); aborted = ctx.signal.aborted; } }) });
    const id = await insertJob(admin, { type: 's02.rt' });
    const { job, h } = await claimedJob(r);
    const before = await jobRow(admin, id);
    expect(await runJobCycle(r.deps, job, h)).toEqual({ kind: 'lost' });
    expect(aborted).toBe(true);
    expect(stopped).toBe(1);
    const after = await jobRow(admin, id);
    expect(after).toMatchObject({ status: 'running', lease_token: before.lease_token, attempts: before.attempts });
    expect(r.cap.named('job.lease_lost')).toHaveLength(1);
  });

  it('o driver é parado (e o batimento em voo aguardado) antes da revogação; stop() com perda de posse → sem escrita', async () => {
    const order: string[] = [];
    let lostAtStop = false;
    const driver: HeartbeatDriver = {
      start: (t, _cb) => { order.push(`start:${t.jobId === undefined ? '?' : 'ok'}:${typeof t.h}`); return { stop: async () => { order.push('stop'); return { lost: lostAtStop }; } }; },
    };
    const r = rt({ driver, handlers: handlersOf({ 's02.rt': async () => { order.push('handler'); } }) });
    const id = await insertJob(admin, { type: 's02.rt' });
    const o = installOrderLog('-');
    try { expect(await r.runOneCycle()).toBe(true); } finally { o.uninstall(); }
    expect(order).toEqual(['start:ok:number', 'handler', 'stop']);
    expect(o.log.indexOf('revoke')).toBeGreaterThan(-1);
    expect((await jobRow(admin, id)).status).toBe('succeeded');
    lostAtStop = true;
    const id2 = await insertJob(admin, { type: 's02.rt' });
    const { job, h } = await claimedJob(r);
    expect(await runJobCycle(r.deps, job, h)).toEqual({ kind: 'lost' });
    expect((await jobRow(admin, id2)).status).toBe('running');
  });

  it('handler que lança → revogação de falha com last_error e backoff; sem handler → falha explícita', async () => {
    const r = rt({ handlers: handlersOf({ 's02.rt': async () => { throw new Error('boom do handler'); } }) });
    const id = await insertJob(admin, { type: 's02.rt' });
    const { job, h } = await claimedJob(r);
    expect(await runJobCycle(r.deps, job, h)).toMatchObject({ kind: 'failed', error: 'boom do handler', revoke: { kind: 'revoked' } });
    const j = await jobRow(admin, id);
    expect(j).toMatchObject({ status: 'queued', last_error: 'boom do handler', lease_token: null });
    expect(new Date(j.run_at).getTime()).toBeGreaterThan(Date.now() + 20_000);
    const id2 = await insertJob(admin, { type: 's02.sem_handler', max_attempts: 1 });
    const c2 = await claimedJob(r);
    expect(await runJobCycle(r.deps, c2.job, c2.h)).toMatchObject({ kind: 'failed', error: 'sem handler para o job "s02.sem_handler"' });
    expect(await jobRow(admin, id2)).toMatchObject({ status: 'dead' });
  });
});

describe('JobLoop — laço de posse', () => {
  it('claimAllowed() falso → nenhum claim (nenhum UPDATE do claim enviado)', async () => {
    const r = rt({ permit: { claimAllowed: () => false, gateOpen: () => true } });
    await insertJob(admin, { type: 's02.rt' });
    const o = installOrderLog('-');
    try { expect(await r.loop.step()).toEqual({ kind: 'not_allowed' }); } finally { o.uninstall(); }
    expect(o.log).toEqual([]);
  });

  it('COMMIT do claim com resultado desconhecido → liberação do claim, handler nunca executa, pausa commit_unknown', async () => {
    let calls = 0;
    const r = rt({ handlers: handlersOf({ 's02.rt_warn': async () => { calls++; } }) });
    const id = await insertJob(admin, { type: 's02.rt_warn' });
    const s = await r.loop.step();
    expect(s.kind).toBe('released');
    expect(calls).toBe(0);
    expect(r.pauses).toContain('commit_unknown');
    expect((await jobRow(admin, id)).status).toBe('queued');
  });

  // PR 3 (G3, D3-7): as agendas deixaram de ser um passo fora do protocolo; os quatro passos são unidades `tfp1:` e
  // todos esperam o portão (antes: recuperação com portão, agendas em handler_outside sem portão)
  it('os quatro passos da manutenção só com o portão aberto, todos como unidades do protocolo', async () => {
    const MAINT = [RECOVERY_RA_SQL, ORPHAN_RUNS_SELECT_SKIP_SQL, SCHEDULES_ENQUEUE_SQL, PROBE_CLEANUP_SQL];
    const obs = installObserver((t) => MAINT.includes(t));
    try {
    let gate = false;
    const r = rt({ permit: { claimAllowed: () => true, gateOpen: () => gate } });
    const id = await insertJob(admin, { type: 's02.rt', status: 'running', attempts: 1 });
    await admin.query("UPDATE jobs SET locked_at = now() - interval '1 hour', locked_by = 'morto' WHERE id = $1", [id]);
    await r.maint.runOnce();
    expect((await jobRow(admin, id)).status).toBe('running'); // portão fechado: sem recuperação
    expect(obs.records).toEqual([]); // nenhum passo começou
    gate = true;
    await r.maint.runOnce();
    expect((await jobRow(admin, id)).status).toBe('queued');
    expect(obs.records.map((o) => MAINT.indexOf(o.text))).toEqual([0, 1, 2, 3]); // em série, na ordem da SA §9
    expect(obs.records.every((o) => o.app === r.app)).toBe(true);
    } finally { obs.uninstall(); }
  });

  // PR 3 (G2, D3-7): a manutenção tem laço próprio; o teste liga os dois laços (antes, o JobLoop a rodava no início)
  it('start/stop: executa os jobs prontos, roda a manutenção e para sem deixar passo em curso', async () => {
    const done: number[] = [];
    const r = rt({ pollMs: 50, maintenanceEveryMs: 60_000,
      handlers: handlersOf({ 's02.rt': async (p) => { done.push(p.k); } }) });
    for (let k = 0; k < 3; k++) await admin.query(`INSERT INTO jobs (type, payload) VALUES ('s02.rt', $1)`, [JSON.stringify({ k })]);
    r.loop.start();
    r.loop.start(); // idempotente
    r.maint.start();
    r.maint.start(); // idempotente
    await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'succeeded'")).rows[0].n, { timeout: 10_000 }).toBe(3);
    await Promise.all([r.loop.stop(), r.maint.stop()]);
    expect(done.sort()).toEqual([0, 1, 2]);
    expect(r.maint.completedCycles).toBe(1);
  });

  it('erro no laço → worker.loop_error com limite de frequência; o laço continua', async () => {
    let n = 0;
    const r = rt({ pollMs: 20, permit: { claimAllowed: () => { n++; throw new Error('falha de teste'); }, gateOpen: () => false } });
    r.loop.start();
    await expect.poll(() => n, { timeout: 5000 }).toBeGreaterThanOrEqual(3);
    await r.loop.stop();
    expect(r.cap.named('worker.loop_error')).toHaveLength(1);
    expect(r.cap.named('worker.loop_error')[0].fields).toMatchObject({ error: 'falha de teste', suppressed: 0 });
  });
});
