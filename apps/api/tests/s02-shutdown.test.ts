/**
 * S0.2 PR 3 (G4) — SIGTERM em ordem fixa (SYSTEM_ARCHITECTURE §9; regra de encerramento da §5.4; o passo 5, TX-F, é do
 * PR 4), no runtime composto (`ProtocolRuntime.drain()`), com o relógio real:
 *
 * - TG1: para de reivindicar, aborta `ctx.signal`, espera o handler por até SG com o heartbeat ativo e faz **uma**
 *   escrita final — fronteira: handler retornou depois do pedido → conclusão, sem `attempts − 1`; handler interrompido
 *   (lançou depois do pedido ou não retornou em SG) → liberação graceful com `attempts − 1`, uma execução; pedido entre o
 *   batimento inicial confirmado e o início do handler → liberação sem executar.
 * - TG3: claim confirmado em voo durante a drenagem → devolvido sem executar.
 * - TG4 (SIGTERM): o heartbeat é parado e o batimento em voo aguardado antes da escrita final; batimento em voo que
 *   volta com 0 linhas impede a escrita final; nenhum batimento depois dela.
 * - TY4 (liberação graceful): `SET LOCAL` LT, ST e IT; `57014` → uma única execução e nenhuma escrita a mais.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RuntimeHandler } from '../src/worker/protocol/runtime/job-cycle.js';
import { JobLoop } from '../src/worker/protocol/runtime/loop.js';
import { CLAIM_SQL, HEARTBEAT_REGULAR_SQL, REVOKE_COMPLETE_SQL, REVOKE_GRACEFUL_SQL } from '../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { composedRuntime, runtimeHarness, type Composed, type ComposedOptions, type RuntimeHarness } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { insertJob, installObserver, jobRow, serverDefaults } from './support/units-harness.js';

let admin: pg.Client;
const open: { c?: Composed; r?: RuntimeHarness; proxy?: PgProxy }[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ heartbeatSeconds: 1, leaseSeconds: 6, recoveryGraceSeconds: 1, selfFenceSeconds: 5,
  heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, ...over });
const GRACE = 1500;

/** Instante e texto de cada consulta `tfp1:` enviada (como o `installSendLog` do F3). */
function clientQueryLog() {
  const log: { t: number; text: string }[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string };
    const app = String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '');
    if (app.startsWith('tfp1:')) log.push({ t: Date.now(), text: typeof cfg === 'string' ? cfg : cfg?.text ?? '' });
    return orig.apply(this, args);
  };
  return { since: (t: number) => log.filter((q) => q.t >= t).map((q) => q.text), uninstall: () => { proto.query = orig; } };
}

beforeAll(async () => {
  admin = await adminClient();
  // liberação graceful lenta além de ST (TY4): BEFORE UPDATE com pg_sleep quando armada
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_g4_slow (on_ boolean)');
  await admin.query('GRANT SELECT ON public.tf_test_g4_slow TO PUBLIC');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_g4_slow() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.last_error = 'liberado no encerramento' AND EXISTS (SELECT 1 FROM public.tf_test_g4_slow) THEN PERFORM pg_sleep(3); END IF; RETURN NEW; END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_g4_slow ON public.jobs');
  await admin.query('CREATE TRIGGER tf_test_g4_slow BEFORE UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.tf_test_g4_slow()');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_g4_slow ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_g4_slow()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_g4_slow');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_g4_slow'); });
afterEach(async () => {
  for (const o of open.splice(0)) { await o.c?.close(); await o.r?.close(); await o.proxy?.close(); }
});

async function composed(o: ComposedOptions & { rules?: ProxyRules } = {}) {
  const proxy = o.rules ? await startPgProxy(testDbTarget(), o.rules) : undefined;
  const c = composedRuntime({ params: P(), shutdownGraceMs: GRACE, maintenanceEveryMs: 60_000, ...o, proxy });
  open.push({ c, proxy });
  return { c, proxy };
}
async function openAndResume(c: Composed): Promise<void> {
  await expect.poll(() => c.rt.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await c.rt.sweep.runOnce(); } catch { /* varredura agendada em curso */ } return c.rt.gate.isOpen(); }, { timeout: 5000, interval: 100 }).toBe(true);
  await expect.poll(() => c.rt.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
}
/** Inicia o runtime, abre o portão e insere um job do tipo dado; espera o handler começar. */
async function running(c: Composed, type: string): Promise<{ id: string; before: { attempts: number } }> {
  c.rt.start();
  await openAndResume(c);
  const id = await insertJob(admin, { type });
  await expect.poll(() => c.cap.named('job.started').length, { timeout: 10_000, interval: 20 }).toBe(1);
  return { id, before: { attempts: (await jobRow(admin, id)).attempts } };
}

describe('TG1 — SIGTERM: para de reivindicar, aborta, espera até SG e faz uma escrita final (fronteira da §5.4)', () => {
  it('handler que respeita o signal (lança no abort) → liberação graceful com attempts − 1, uma execução; nenhum claim depois do pedido', async () => {
    let sawAbort = false;
    const h: RuntimeHandler = (_p, ctx) => new Promise((_r, rej) => { ctx.signal.addEventListener('abort', () => { sawAbort = true; rej(new Error('abortado')); }); });
    const { c } = await composed({ handlers: (t) => (t === 's02.g4_abortable' ? h : undefined) });
    const log = clientQueryLog();
    try {
      const { id, before } = await running(c, 's02.g4_abortable');
      expect(before.attempts).toBe(1);
      const t0 = Date.now();
      await insertJob(admin, { type: 's02.g4_abortable' }); // na fila: não pode ser reivindicado depois do pedido
      await c.rt.drain();
      expect(Date.now() - t0).toBeLessThan(GRACE); // não esperou SG: o handler parou no abort
      expect(sawAbort).toBe(true);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento', lease_token: null });
      expect(c.cap.named('job.shutdown_released').map((e) => e.fields.reason)).toEqual(['aborted']);
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toHaveLength(1);
      expect(log.since(t0).filter((q) => q === CLAIM_SQL)).toEqual([]);
      expect((await admin.query("SELECT count(*)::int AS n FROM jobs WHERE status = 'queued' AND attempts = 0")).rows[0].n).toBe(2);
    } finally { log.uninstall(); }
  });

  it('handler que ignora o signal e não retorna → espera SG com o heartbeat ativo; liberação graceful (grace_expired)', async () => {
    let aborted = false;
    const h: RuntimeHandler = (_p, ctx) => new Promise(() => { ctx.signal.addEventListener('abort', () => { aborted = true; }); });
    const { c } = await composed({ handlers: (t) => (t === 's02.g4_stuck' ? h : undefined) });
    const log = clientQueryLog();
    try {
      const { id } = await running(c, 's02.g4_stuck');
      const t0 = Date.now();
      await c.rt.drain();
      const took = Date.now() - t0;
      expect(aborted).toBe(true);
      expect(took).toBeGreaterThanOrEqual(GRACE - 50);
      expect(took).toBeLessThan(GRACE + 3000);
      expect(log.since(t0).filter((q) => q === HEARTBEAT_REGULAR_SQL).length).toBeGreaterThanOrEqual(1); // passo 3
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento' });
      expect(c.cap.named('job.shutdown_released').map((e) => e.fields.reason)).toEqual(['grace_expired']);
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toHaveLength(1);
    } finally { log.uninstall(); }
  });

  it('fronteira: handler que retorna depois do pedido e antes de SG → conclusão, sem liberação e sem attempts − 1', async () => {
    let finish!: () => void;
    const h: RuntimeHandler = () => new Promise<void>((r) => { finish = r; });
    const { c } = await composed({ handlers: (t) => (t === 's02.g4_returns' ? h : undefined) });
    const log = clientQueryLog();
    try {
      const { id } = await running(c, 's02.g4_returns');
      const t0 = Date.now();
      const d = c.rt.drain();
      await sleep(300);
      finish(); // a "run" fecha depois do SIGTERM: o handler retorna
      await d;
      expect(Date.now() - t0).toBeLessThan(GRACE);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(c.cap.named('job.shutdown_released')).toEqual([]);
      expect(log.since(t0).filter((q) => q === REVOKE_COMPLETE_SQL)).toHaveLength(1);
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toEqual([]);
    } finally { log.uninstall(); }
  });

  it('fronteira: handler que retorna logo depois de SG → já é interrompido: liberação (o resultado tardio é ignorado)', async () => {
    let finish!: () => void;
    const h: RuntimeHandler = () => new Promise<void>((r) => { finish = r; });
    const { c } = await composed({ handlers: (t) => (t === 's02.g4_late' ? h : undefined) });
    const { id } = await running(c, 's02.g4_late');
    await c.rt.drain();
    finish(); // depois da liberação: ignorado
    await sleep(200);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0 });
    expect(c.cap.named('job.shutdown_released').map((e) => e.fields.reason)).toEqual(['grace_expired']);
  });

  it('pedido depois do batimento inicial confirmado e antes do handler → liberação graceful sem executar o handler', async () => {
    let ran = false;
    const r = runtimeHarness({ params: P(), handlers: () => async () => { ran = true; } });
    open.push({ r });
    const ac = new AbortController();
    const loop = new JobLoop({ ...r.deps, shutdown: { signal: ac.signal, graceMs: GRACE } });
    const id = await insertJob(admin, { type: 's02.g4_never' });
    ac.abort(); // a liberação no início do handler só olha o pedido (o laço deste teste não para de reivindicar)
    const s = await loop.step();
    expect(s).toMatchObject({ kind: 'cycle', cycle: { kind: 'released', reason: 'not_started', revoke: { kind: 'revoked', executions: 1 } } });
    expect(ran).toBe(false);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, last_error: 'liberado no encerramento' });
  });
});

describe('TG3 — claim confirmado em voo durante a drenagem', () => {
  it('COMMIT do claim retido até depois do pedido → devolução antes do início de uma execução; o handler nunca executa', async () => {
    let hold = false;
    let held: (() => void) | undefined;
    let ran = false;
    const claimConns = new Set<number>();
    const { c } = await composed({
      handlers: () => async () => { ran = true; },
      rules: {
        onClientMessage: (conn, _m, text) => { if (hold && text === CLAIM_SQL) claimConns.add(conn.id); return 'pass'; },
        onServerMessage: async (conn, m, ctx) => {
          if (hold && claimConns.has(conn.id) && ctx.pendingQuery === 'COMMIT') { hold = false; await new Promise<void>((r) => { held = r; }); }
          return [m.bytes];
        },
      },
    });
    c.rt.start();
    await openAndResume(c);
    hold = true;
    const id = await insertJob(admin, { type: 's02.g4_inflight' });
    await expect.poll(() => held !== undefined, { timeout: 10_000, interval: 20 }).toBe(true);
    const d = c.rt.drain(); // pedido com o COMMIT do claim em voo
    await sleep(100);
    held!();
    await d;
    expect(ran).toBe(false);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, prestart_returns: 1 });
  });
});

describe('TG4 (SIGTERM) — heartbeat parado e batimento em voo aguardado antes da escrita final', () => {
  it('batimento regular retido no pedido: a liberação só é enviada depois da resposta dele; nenhum batimento depois da liberação', async () => {
    let holdBeat = false;
    let releaseBeat: (() => void) | undefined;
    const sent: { text: string; t: number }[] = [];
    const h: RuntimeHandler = (_p, ctx) => new Promise((_r, rej) => { ctx.signal.addEventListener('abort', () => rej(new Error('abortado'))); });
    const { c } = await composed({
      handlers: () => h,
      rules: {
        onClientMessage: async (_c, _m, text) => { if (text) sent.push({ text, t: Date.now() }); return 'pass' as const; },
        onServerMessage: async (_c, m, ctx) => {
          if (holdBeat && ctx.pendingQuery === HEARTBEAT_REGULAR_SQL) { holdBeat = false; await new Promise<void>((r) => { releaseBeat = r; }); }
          return [m.bytes];
        },
      },
    });
    const { id } = await running(c, 's02.g4_tg4');
    holdBeat = true;
    await expect.poll(() => releaseBeat !== undefined, { timeout: 5000, interval: 20 }).toBe(true);
    const d = c.rt.drain();
    await sleep(300);
    expect(sent.some((q) => q.text === REVOKE_GRACEFUL_SQL)).toBe(false); // o batimento em voo ainda não voltou
    const beatBackAt = Date.now();
    releaseBeat!();
    await d;
    const rel = sent.filter((q) => q.text === REVOKE_GRACEFUL_SQL);
    expect(rel).toHaveLength(1);
    expect(rel[0].t).toBeGreaterThanOrEqual(beatBackAt);
    expect(sent.filter((q) => q.text === HEARTBEAT_REGULAR_SQL && q.t > rel[0].t)).toEqual([]);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('batimento em voo que volta com 0 linhas (posse perdida) → nenhuma escrita final no encerramento', async () => {
    let holdBeat = false;
    let releaseBeat: (() => void) | undefined;
    const h: RuntimeHandler = (_p, ctx) => new Promise((_r, rej) => { ctx.signal.addEventListener('abort', () => rej(new Error('abortado'))); });
    const { c } = await composed({
      handlers: () => h,
      rules: { onClientMessage: async (_c, _m, text) => {
        if (holdBeat && text === HEARTBEAT_REGULAR_SQL) { holdBeat = false; await new Promise<void>((r) => { releaseBeat = r; }); }
        return 'pass' as const;
      } },
    });
    const log = clientQueryLog();
    try {
      const { id } = await running(c, 's02.g4_tg4_lost');
      holdBeat = true;
      await expect.poll(() => releaseBeat !== undefined, { timeout: 5000, interval: 20 }).toBe(true);
      // outro dono assume antes de o batimento retido chegar ao servidor: ele volta com 0 linhas
      await admin.query("UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1", [id]);
      const after = await jobRow(admin, id);
      const t0 = Date.now();
      const d = c.rt.drain();
      await sleep(100);
      releaseBeat!();
      await d;
      expect(c.cap.named('job.lease_lost')).toHaveLength(1);
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL || q === REVOKE_COMPLETE_SQL)).toEqual([]);
      expect(await jobRow(admin, id)).toEqual(after);
    } finally { log.uninstall(); }
  });
});

describe('TY4 — liberação graceful no SIGTERM', () => {
  it('SET LOCAL LT, ST e IT da unidade; 57014 → uma única execução e nenhuma escrita a mais (o job fica para a recuperação)', async () => {
    const h: RuntimeHandler = (_p, ctx) => new Promise((_r, rej) => { ctx.signal.addEventListener('abort', () => rej(new Error('abortado'))); });
    const { c } = await composed({ params: P({ statementTimeoutMs: 1200, lockTimeoutMs: 400, idleInTxTimeoutMs: 6000 }), handlers: () => h });
    const sd = await serverDefaults(admin);
    const obs = installObserver((t) => t === REVOKE_GRACEFUL_SQL);
    const log = clientQueryLog();
    try {
      const { id } = await running(c, 's02.g4_ty4');
      await admin.query('INSERT INTO public.tf_test_g4_slow VALUES (true)');
      const before = await jobRow(admin, id);
      const t0 = Date.now();
      await c.rt.drain();
      expect(obs.records).toHaveLength(1);
      expect(obs.records[0]).toMatchObject({ app: c.app, st: '1200ms', lt: '400ms', it: '6s' });
      expect([obs.records[0].st, obs.records[0].it]).not.toEqual([sd.st, sd.it]);
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toHaveLength(1); // uma execução, apesar do 57014
      const now = await jobRow(admin, id);
      expect(now).toMatchObject({ status: 'running', attempts: before.attempts, lease_token: before.lease_token }); // nenhuma escrita
    } finally { obs.uninstall(); log.uninstall(); }
  });

  it('ociosidade além de IT antes do UPDATE da liberação → 25P03 tratado como resultado desconhecido da execução única; nenhuma escrita a mais', async () => {
    const h: RuntimeHandler = (_p, ctx) => new Promise((_r, rej) => { ctx.signal.addEventListener('abort', () => rej(new Error('abortado'))); });
    let delay = false;
    const { c } = await composed({
      params: P({ idleInTxTimeoutMs: 1500, statementTimeoutMs: 3000 }), handlers: () => h,
      rules: { onClientMessage: async (_c, _m, text) => { if (delay && text === REVOKE_GRACEFUL_SQL) { delay = false; await sleep(2500); } return 'pass' as const; } },
    });
    const log = clientQueryLog();
    try {
      const { id } = await running(c, 's02.g4_ty4_it');
      const before = await jobRow(admin, id);
      delay = true;
      const t0 = Date.now();
      await c.rt.drain();
      expect(log.since(t0).filter((q) => q === REVOKE_GRACEFUL_SQL)).toHaveLength(1);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'running', attempts: before.attempts, lease_token: before.lease_token });
    } finally { log.uninstall(); }
  });
});

describe('F-15 (G5) — destroyConnections() no runtime composto', () => {
  it('fecha a conexão dedicada do heartbeat ociosa (sem empréstimo em curso); as ociosas do pool ficam para o pool.end()', async () => {
    let finish!: () => void;
    const h: RuntimeHandler = () => new Promise<void>((r) => { finish = r; });
    const { c } = await composed({ params: P({ heartbeatSeconds: 3, leaseSeconds: 10, selfFenceSeconds: 8 }), handlers: () => h });
    const { id } = await running(c, 's02.g5_destroy');
    const pids = async () => (await admin.query('SELECT pid FROM pg_stat_activity WHERE application_name = $1 ORDER BY pid', [c.app])).rows.map((r) => r.pid as number);
    // logo depois de um batimento regular (HB = 3 s): nada em voo no canal do heartbeat
    const at = String((await jobRow(admin, id)).locked_at);
    await expect.poll(async () => String((await jobRow(admin, id)).locked_at) !== at, { timeout: 5000, interval: 20 }).toBe(true);
    await sleep(200);
    const before = await pids();
    const opened = c.rt.heartbeat.opened;
    expect(opened).toBeGreaterThanOrEqual(1);
    const r = c.rt.destroyConnections();
    expect(r).toEqual({ loans: 0, suspects: 0 });
    await expect.poll(async () => before.length - (await pids()).length, { timeout: 3000, interval: 50 }).toBe(1); // a dedicada
    finish();
  });
});
