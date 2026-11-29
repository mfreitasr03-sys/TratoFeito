/**
 * S0.2 PR 2c-2, F3 — runtime composto (`ProtocolRuntime`): laço de posse ligado ao portão, ao controlador da pausa, à
 * sonda, à varredura e à contenção (TEST_STRATEGY: TPA1 com o laço real, TPA2, TPA4, TY3 (k), (m8a), (m8b); boot em
 * pausa (componente); L15 no início da pausa).
 *
 * Relógio real e parâmetros reduzidos só de teste (HB 1 s, TTL 4 s, QT 1,5 s). O proxy de teste fica entre o protocolo
 * e o PostgreSQL quando o caso injeta falhas na abertura ou segura um `COMMIT`; a contenção é a real.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROBE_SQL } from '../src/worker/protocol/probe.js';
import type { RuntimeHandler } from '../src/worker/protocol/runtime/job-cycle.js';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { runClaimRelease } from '../src/worker/protocol/units/claim-release.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { RecoveryState, runRecovery } from '../src/worker/protocol/units/recovery.js';
import { runRevoke } from '../src/worker/protocol/units/revoke.js';
import { CLAIM_RELEASE_SELECT_SQL, CLAIM_SQL, HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL, RECOVERY_RA_SQL, REVOKE_COMPLETE_SQL, REVOKE_GRACEFUL_SQL } from '../src/worker/protocol/units/sql.js';
import { build, startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { TEST_GROUP2_CODE } from './support/protocol-test-factory.js';
import { composedRuntime, type Composed, type ComposedOptions } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';
import { insertJob, installObserver, jobRow, pgMs } from './support/units-harness.js';

let admin: pg.Client;
const open: { c: Composed; proxy?: PgProxy }[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ heartbeatSeconds: 1, leaseSeconds: 4, recoveryGraceSeconds: 1, selfFenceSeconds: 3,
  heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, ...over });

beforeAll(async () => {
  admin = await adminClient();
  // aviso no COMMIT: claim de jobs do tipo s02.f3_warn; sonda dos worker_id marcados em tf_test_probe_warn (tabela sentinela)
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_probe_warn (worker_id text PRIMARY KEY)');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_f3_warn_jobs() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
    BEGIN IF NEW.type = 's02.f3_warn' AND NEW.status = 'running' THEN RAISE WARNING 'aviso no COMMIT (F3, claim)'; END IF; RETURN NULL; END $$`);
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_f3_warn_probe() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
    BEGIN IF EXISTS (SELECT 1 FROM public.tf_test_probe_warn w WHERE w.worker_id = NEW.worker_id) THEN RAISE WARNING 'aviso no COMMIT (F3, sonda)'; END IF; RETURN NULL; END $$`);
  for (const [t, f] of [['jobs', 'tf_test_f3_warn_jobs'], ['worker_commit_probe', 'tf_test_f3_warn_probe']]) {
    await admin.query(`DROP TRIGGER IF EXISTS tf_test_f3_warn ON public.${t}`);
    await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_f3_warn AFTER INSERT OR UPDATE ON public.${t} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.${f}()`);
  }
});
afterAll(async () => {
  for (const t of ['jobs', 'worker_commit_probe']) await admin.query(`DROP TRIGGER IF EXISTS tf_test_f3_warn ON public.${t}`);
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_f3_warn_jobs(); DROP FUNCTION IF EXISTS public.tf_test_f3_warn_probe()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_probe_warn');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_probe_warn'); });
afterEach(async () => { for (const o of open.splice(0)) { await o.c.close(); await o.proxy?.close(); } });

async function composed(o: ComposedOptions & { rules?: ProxyRules } = {}) {
  const proxy = o.rules ? await startPgProxy(testDbTarget(), o.rules) : undefined;
  const c = composedRuntime({ params: P(), ...o, proxy });
  open.push({ c, proxy });
  return { c, proxy };
}
/** Espera a janela de boot e abre o portão com uma varredura iniciada depois dela; depois, a saída da pausa pela sonda. */
async function openAndResume(c: Composed): Promise<void> {
  await expect.poll(() => c.rt.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await c.rt.sweep.runOnce(); } catch { /* varredura agendada em curso */ } return c.rt.gate.isOpen(); }, { timeout: 5000, interval: 100 }).toBe(true);
  await expect.poll(() => c.rt.controller.isPaused, { timeout: 10_000, interval: 50 }).toBe(false);
}
/** Instante de envio das consultas `tfp1:` (texto e `Client`). */
function installSendLog() {
  const log: { t: number; text: string; client: object; qt?: number }[] = [];
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string; query_timeout?: number };
    const app = String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? '');
    if (app.startsWith('tfp1:')) log.push({ t: Date.now(), text: typeof cfg === 'string' ? cfg : cfg?.text ?? '', client: this, qt: typeof cfg === 'string' ? undefined : cfg?.query_timeout });
    return orig.apply(this, args);
  };
  return { log, count: (text: string, since = 0) => log.filter((q) => q.text === text && q.t >= since).length, uninstall: () => { proto.query = orig; } };
}
const claims = (l: ReturnType<typeof installSendLog>, since = 0) => l.log.filter((q) => q.text === CLAIM_SQL && q.t >= since);

describe('Boot em pausa (componente) e L15 no início da pausa', () => {
  it('start(): pausa boot; nenhum claim durante a janela de boot nem antes da sonda (a) com a geração vigente; depois, o job executa', async () => {
    const ran: string[] = [];
    const { c } = await composed({ handlers: (t) => (t === 's02.f3' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const id = await insertJob(admin, { type: 's02.f3' });
    const l = installSendLog();
    try {
      c.rt.start();
      expect(c.rt.controller.isPaused).toBe(true);
      expect(c.cap.named('worker.claim_pause')[0].fields).toMatchObject({ reason: 'boot', renewed: false });
      await sleep(800); // dentro da janela de boot (QT = 1,5 s): portão fechado
      expect(c.rt.gate.isOpen()).toBe(false);
      expect(c.rt.gate.lastSweep).toBeDefined(); // a varredura agendada começa no start(), dentro da janela (não libera)
      expect(c.rt.gate.sweepClear()).toBe(false);
      expect(claims(l)).toEqual([]);
      expect(l.count(RECOVERY_RA_SQL)).toBe(0); // recuperação só com o portão aberto
      await openAndResume(c);
      await expect.poll(() => ran.length, { timeout: 10_000 }).toBe(1);
    } finally { l.uninstall(); }
    const firstProbe = l.log.find((q) => q.text === PROBE_SQL)!.t;
    const firstClaim = claims(l)[0].t;
    expect(firstClaim).toBeGreaterThan(firstProbe); // a sonda vem antes do primeiro claim
    const resume = c.cap.log.findIndex((e) => e.event === 'worker.claim_resume');
    const started = c.cap.log.findIndex((e) => e.event === 'job.started');
    expect(resume).toBeGreaterThan(-1);
    expect(started).toBeGreaterThan(resume);
    expect(c.cap.named('worker.claim_resume')[0].fields.generation).toBe(c.cap.named('worker.claim_pause')[0].fields.generation);
    expect((await jobRow(admin, id)).status).toBe('succeeded');
    // L15: registro no início da pausa do boot, sem encerrar nada
    await expect.poll(() => c.cap.named('worker.sync_config').length, { timeout: 3000 }).toBeGreaterThanOrEqual(1);
    expect(c.cap.named('worker.sync_config')[0].fields).toMatchObject({ phase: 'pause_start', synchronous_commit: 'on' });
  }, 30_000);
});

type Inject = 'none' | 'g2' | 'g4' | 'g3_notice';
/** Falhas da fase de abertura (resposta do `BEGIN`), como no (m19): g2 pela lista de teste, g4 por XX000, g3 por aviso. */
function openingRules(get: () => Inject, only?: (conn: number) => boolean, extra: Partial<ProxyRules> = {}): ProxyRules {
  return {
    ...extra,
    onServerMessage: async (conn, m, ctx) => {
      const mode = get();
      if (mode === 'none' || !ctx.pendingQuery?.startsWith('BEGIN') || (only && !only(conn.id))) return extra.onServerMessage ? extra.onServerMessage(conn, m, ctx) : [m.bytes];
      if (mode === 'g2' || mode === 'g4') return m.type === 'C' ? [build.errorResponse(mode === 'g2' ? TEST_GROUP2_CODE : 'XX000')] : m.type === 'Z' ? [build.readyForQuery('I')] : [m.bytes];
      return m.type === 'C' ? [build.notice(), m.bytes] : [m.bytes];
    },
  };
}

describe('TPA1 (laço real) e TPA2', () => {
  for (const [m, reason] of [['g2', 'unit_open_permanent'], ['g4', 'unit_open_unclassified'], ['g3_notice', 'unit_open_repeated']] as const) {
    it(`TPA1: caso ${m === 'g2' ? '(b) (lista de teste)' : m === 'g4' ? '(c)' : '(j)'} do (m19) na abertura do claim → pausa ${reason}; nenhum claim depois da entrada; jobs inalterado${m === 'g4' ? '; TPA2: removida a injeção, a sonda com a geração vigente encerra a pausa e o claim volta' : ''}`, async () => {
      let mode: Inject = 'none';
      const ran: string[] = [];
      const { c } = await composed({ rules: openingRules(() => mode), maintenanceEveryMs: 600_000,
        handlers: (t) => (t === 's02.f3' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
      c.rt.start();
      await openAndResume(c);
      const l = installSendLog();
      let id: string;
      try {
        const failuresBefore = c.cap.named('worker.unit_open_failure').length;
        mode = m; // fila vazia e manutenção fora do intervalo: a única unidade em curso é o claim do laço
        await expect.poll(() => c.rt.controller.isPaused, { timeout: 10_000, interval: 20 }).toBe(true);
        const entryAt = Date.now();
        const entry = c.cap.named('worker.claim_pause').at(-1)!;
        expect(entry.fields).toMatchObject({ reason, renewed: false });
        const failures = c.cap.named('worker.unit_open_failure').slice(failuresBefore);
        expect(failures.length).toBeGreaterThanOrEqual(1);
        expect(failures[0].fields).toMatchObject({ unit_kind: 'claim', channel: 'job_unit' });
        id = await insertJob(admin, { type: 's02.f3', attempts: 2 });
        await sleep(2500); // a injeção continua: a sonda também falha e a pausa se renova
        expect(claims(l, entryAt + 1)).toEqual([]); // nenhum UPDATE do claim depois da entrada
        expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 2, lease_token: null });
        expect(ran).toEqual([]);
        if (m !== 'g4') return;
        // TPA2
        mode = 'none';
        await expect.poll(() => c.cap.named('worker.claim_resume').length, { timeout: 10_000, interval: 50 }).toBe(2);
        const resume = c.cap.named('worker.claim_resume').at(-1)!;
        expect(resume.fields.generation).toBe(c.rt.controller.currentGeneration); // geração vigente
        await expect.poll(() => ran.length, { timeout: 10_000 }).toBe(1);
        expect(claims(l, entryAt + 1).length).toBeGreaterThanOrEqual(1);
        await expect.poll(async () => (await jobRow(admin, id)).status, { timeout: 5000 }).toBe('succeeded');
      } finally { l.uninstall(); }
    }, 40_000);
  }
});

describe('TPA4 e TY3 (k) — durante a pausa, o trabalho começado continua e o claim fica bloqueado', () => {
  it('TPA4: pausa por grupo 4 (abertura do batimento) com job em execução: batimentos com 1 linha a cada HB, revogação da conclusão com 1 linha, uma recuperação por ciclo com o portão aberto, nenhum claim; pausa até a sonda', async () => {
    const hbConns = new Set<number>();
    let injectHb = false;
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    const { c } = await composed({
      maintenanceEveryMs: 1000,
      rules: openingRules(() => (injectHb ? 'g4' : 'none'), (cid) => hbConns.has(cid), {
        onClientMessage: (conn, _m, text) => { if (text === HEARTBEAT_INITIAL_SQL) hbConns.add(conn.id); return 'pass'; },
        onServerMessage: async (_conn, m) => [m.bytes],
      }),
      handlers: (t) => (t === 's02.f3_long' ? async () => { await until; } : t === 's02.f3' ? async () => {} : undefined),
    });
    c.rt.start();
    await openAndResume(c);
    const id = await insertJob(admin, { type: 's02.f3_long' });
    await expect.poll(() => c.cap.named('job.started').length, { timeout: 10_000 }).toBe(1);
    const l = installSendLog();
    let pausedAt = 0;
    try {
      // uma falha do grupo 4 na abertura do próximo batimento aciona a pausa; a sonda também passa a falhar (aviso no COMMIT)
      await admin.query('INSERT INTO public.tf_test_probe_warn VALUES ($1)', [c.workerId]);
      injectHb = true;
      await expect.poll(() => c.rt.controller.isPaused, { timeout: 5000, interval: 20 }).toBe(true);
      injectHb = false;
      pausedAt = Date.now();
      expect(c.cap.named('worker.claim_pause').at(-1)!.fields).toMatchObject({ reason: 'unit_open_unclassified' });
      const second = await insertJob(admin, { type: 's02.f3' });
      await sleep(4000);
      expect(c.rt.controller.isPaused).toBe(true); // pausa ativa até a sonda
      // batimentos regulares confirmados (1 linha) durante a pausa: a renovação de lease_expires_at avança
      const beats = l.count(HEARTBEAT_REGULAR_SQL, pausedAt);
      expect(beats).toBeGreaterThanOrEqual(3);
      expect(c.cap.named('job.self_fenced')).toEqual([]);
      expect(claims(l, pausedAt)).toEqual([]); // nenhum claim
      release();
      await expect.poll(async () => (await jobRow(admin, id)).status, { timeout: 5000 }).toBe('succeeded'); // revogação com 1 linha
      expect(l.count(REVOKE_COMPLETE_SQL, pausedAt)).toBe(1);
      // recuperação: uma por ciclo de 1 s do laço de manutenção (próprio desde o PR 3; antes, entre ciclos do laço serial), com o portão aberto
      // PR 3 (G3, D3-7): o ciclo tem agora quatro unidades (≈ 0,4 s cada através do proxy deste teste) e o intervalo MI
      // conta do fim do ciclo; a asserção passa a ser "uma recuperação por ciclo", contada pelos ciclos do laço
      const freeAt = Date.now();
      const cyclesAt = c.rt.maintenance.completedCycles;
      await sleep(6000);
      expect(c.rt.controller.isPaused).toBe(true);
      const ra = l.count(RECOVERY_RA_SQL, freeAt);
      const cycles = c.rt.maintenance.completedCycles - cyclesAt;
      expect(cycles).toBeGreaterThanOrEqual(2);
      // ciclo em curso nas bordas: o do início pode ter enviado a recuperação antes da janela, o do fim já dentro dela
      expect(ra).toBeGreaterThanOrEqual(cycles - 1);
      expect(ra).toBeLessThanOrEqual(cycles + 1);
      expect(claims(l, pausedAt)).toEqual([]);
      expect((await jobRow(admin, second)).status).toBe('queued');
      // sonda sem o aviso → sai da pausa; o claim volta
      await admin.query('DELETE FROM public.tf_test_probe_warn');
      await expect.poll(() => c.rt.controller.isPaused, { timeout: 15_000, interval: 50 }).toBe(false);
      await expect.poll(async () => (await jobRow(admin, second)).status, { timeout: 10_000 }).toBe('succeeded');
    } finally { release(); l.uninstall(); }
  }, 60_000);

  it('TMT1 (PR 3): a manutenção continua com um job longo em execução — recuperação a cada MI no canal maintenance, em paralelo ao handler; cota 6 e pool max 10', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    const { c } = await composed({ maintenanceEveryMs: 1000, handlers: (t) => (t === 's02.f3_long' ? async () => { await until; } : undefined) });
    expect((c.pool as unknown as { options: { max: number } }).options.max).toBe(10);
    c.rt.start();
    await openAndResume(c);
    const id = await insertJob(admin, { type: 's02.f3_long' });
    await expect.poll(() => c.cap.named('job.started').length, { timeout: 10_000 }).toBe(1);
    const l = installSendLog();
    try {
      const from = Date.now();
      const cyclesBefore = c.rt.maintenance.completedCycles;
      await sleep(3500);
      expect((await jobRow(admin, id)).status).toBe('running'); // o handler continua em curso
      const ra = l.count(RECOVERY_RA_SQL, from);
      expect(ra).toBeGreaterThanOrEqual(3); // MI = 1 s: ≈ 3 ciclos com o job em curso (no PR 2: nenhum)
      expect(ra).toBeLessThanOrEqual(5);
      expect(c.rt.maintenance.completedCycles - cyclesBefore).toBeGreaterThanOrEqual(3);
      release();
      await expect.poll(async () => (await jobRow(admin, id)).status, { timeout: 5000 }).toBe('succeeded');
    } finally { release(); l.uninstall(); }
  }, 40_000);

  it('TY3 (k): COMMIT do claim com aviso → pausa; sonda a cada HB dobrando até TTL; aviso no COMMIT da sonda mantém a pausa (sem claim, sem prestart_returns de claims novos); sonda com LT, ST, IT e QT; heartbeat, revogação e recuperação continuam; sem o aviso, a primeira sonda confirmada retoma; worker_id da sonda é o da instância', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    const ran: string[] = [];
    const { c } = await composed({ maintenanceEveryMs: 1000,
      handlers: (t) => (t === 's02.f3_long' ? async () => { await until; } : t === 's02.f3' || t === 's02.f3_warn' ? async (_p, ctx) => { ran.push(ctx.jobId); } : undefined) });
    const other = await composed({}); // segunda instância: linha própria em worker_commit_probe
    c.rt.start(); other.c.rt.start();
    await openAndResume(c); await openAndResume(other.c);
    const ids = (await admin.query('SELECT worker_id FROM worker_commit_probe WHERE worker_id IN ($1, $2) ORDER BY 1', [c.workerId, other.c.workerId])).rows.map((r) => r.worker_id);
    expect(ids.sort()).toEqual([c.workerId, other.c.workerId].sort());
    await other.c.rt.stop();
    const long = await insertJob(admin, { type: 's02.f3_long', run_at_offset_s: -20 });
    await expect.poll(() => c.cap.named('job.started').length, { timeout: 10_000 }).toBe(1);
    const l = installSendLog();
    const obs = installObserver((t) => t === PROBE_SQL);
    try {
      await admin.query('INSERT INTO public.tf_test_probe_warn VALUES ($1)', [c.workerId]); // aviso no COMMIT da sonda
      const warn = await insertJob(admin, { type: 's02.f3_warn', run_at_offset_s: -10 }); // um claim com aviso aciona a pausa…
      release(); // …depois que o job longo termina (o laço é serial)
      await expect.poll(() => c.cap.named('worker.claim_pause').some((e) => e.fields.reason === 'commit_unknown'), { timeout: 10_000 }).toBe(true);
      const pausedAt = Date.now();
      await expect.poll(async () => (await jobRow(admin, long)).status, { timeout: 5000 }).toBe('succeeded'); // revogação continua
      const waiting = await insertJob(admin, { type: 's02.f3' });
      await sleep(7500);
      expect(c.rt.controller.isPaused).toBe(true);
      expect(claims(l, pausedAt)).toEqual([]);
      expect((await jobRow(admin, waiting))).toMatchObject({ status: 'queued', prestart_returns: 0 });
      expect(await jobRow(admin, warn)).toMatchObject({ status: 'queued', prestart_returns: 1 }); // um só claim, devolvido
      // sonda a cada HB dobrando até TTL (4 s)
      const probes = l.log.filter((q) => q.text === PROBE_SQL && q.t >= pausedAt).map((q) => q.t);
      expect(probes.length).toBeGreaterThanOrEqual(2);
      const gaps = probes.slice(1).map((t, i) => t - probes[i]);
      for (const g of gaps) expect(g).toBeLessThanOrEqual(4000 + 400);
      for (let i = 1; i < gaps.length; i++) expect(gaps[i]).toBeGreaterThanOrEqual(Math.min(gaps[i - 1] * 2, 4000) - 400);
      // a sonda abre com LT, ST e IT da unidade e QT no cliente; worker_id da instância
      expect(obs.records.length).toBeGreaterThanOrEqual(1);
      for (const r of obs.records) expect(r).toMatchObject({ lt: pgMs(c.params.lockTimeoutMs), st: pgMs(c.params.statementTimeoutMs), it: pgMs(c.params.idleInTxTimeoutMs) });
      for (const q of l.log.filter((x) => x.text === PROBE_SQL)) expect(q.qt).toBe(c.params.queryTimeoutMs);
      // recuperação continua durante a pausa (portão aberto)
      expect(l.count(RECOVERY_RA_SQL, pausedAt)).toBeGreaterThanOrEqual(3);
      // sem o aviso: a primeira sonda confirmada retoma os claims
      await admin.query('DELETE FROM public.tf_test_probe_warn');
      await expect.poll(() => c.rt.controller.isPaused, { timeout: 15_000, interval: 50 }).toBe(false);
      await expect.poll(async () => (await jobRow(admin, waiting)).status, { timeout: 10_000 }).toBe('succeeded');
      expect(ran).not.toContain(warn); // o job dos claims com aviso nunca executou
    } finally { release(); l.uninstall(); obs.uninstall(); }
  }, 60_000);
});

/** Segura a resposta do servidor ao COMMIT da próxima transação cuja instrução corresponde a `match`. */
function holdCommitAfter(match: (text: string) => boolean) {
  const marked = new Set<number>();
  const st = { armed: true, held: 0, commitsSent: 0 };
  const rules: ProxyRules = {
    onClientMessage: (conn, _m, text) => {
      if (text && match(text) && st.armed) marked.add(conn.id);
      if (text === 'COMMIT') st.commitsSent++;
      if (text === 'COMMIT' && marked.has(conn.id)) { marked.delete(conn.id); st.armed = false; st.held++; (conn as unknown as { hold: boolean }).hold = true; }
      return 'pass';
    },
    onServerMessage: async (conn, m, ctx) => {
      const k = conn as unknown as { hold?: boolean };
      if (k.hold && ctx.pendingQuery === 'COMMIT') return []; // nunca entrega a resposta do COMMIT segurado
      return [m.bytes];
    },
    onCancel: () => 'drop',
  };
  return { rules, st };
}

describe('TY3 (m8a)/(m8b) — cota e regra do canal no runtime composto', () => {
  // cada canal isoladamente, com o COMMIT preso e a contenção sem confirmação (autoteste não aprovado): nenhum outro COMMIT no canal
  const cases: { ch: string; match: (t: string) => boolean; run: (c: Composed) => Promise<unknown> }[] = [
    { ch: 'job_unit', match: (t) => t === CLAIM_SQL, run: (c) => runClaim({ ...c.rt.unitDeps, workerId: c.workerId }) },
    { ch: 'heartbeat', match: (t) => t === HEARTBEAT_INITIAL_SQL, run: async (c) => {
      const j = await claimedJob(c);
      return runHeartbeat(c.rt.unitDeps, c.rt.heartbeat, { jobId: j.id, token: j.lease_token }, 'initial');
    } },
    { ch: 'graceful', match: (t) => t === REVOKE_GRACEFUL_SQL, run: async (c) => {
      const j = await claimedJob(c);
      return runRevoke(c.rt.unitDeps, 'graceful', { jobId: j.id, token: j.lease_token }, { executions: 1 });
    } },
    { ch: 'deferred_release', match: (t) => t === CLAIM_RELEASE_SELECT_SQL, run: async (c) => {
      const j = await claimedJob(c);
      return runClaimRelease(c.rt.unitDeps, { jobId: j.id, token: j.lease_token }, { executions: 1, channel: 'deferred_release' });
    } },
    { ch: 'probe', match: (t) => t === PROBE_SQL, run: (c) => c.rt.probe.runOnce() },
    // PR 3 (G2): 6º canal, o laço de manutenção (recuperação)
    { ch: 'maintenance', match: (t) => t === RECOVERY_RA_SQL, run: (c) => runRecovery(c.rt.unitDeps, new RecoveryState()) },
  ];
  let claimedSeq = 0;
  async function claimedJob(c: Composed) {
    await insertJob(admin, { type: 's02.f3', run_at_offset_s: -100 + claimedSeq++ });
    const r = await runClaim({ ...c.rt.unitDeps, workerId: c.workerId });
    if (r.kind !== 'claimed') throw new Error(r.kind);
    return r.job;
  }
  for (const k of cases) {
    it(`(m8a) canal ${k.ch}: COMMIT preso → órfão no canal; a unidade seguinte no mesmo canal não envia COMMIT (canal bloqueado)`, async () => {
      const { rules, st } = holdCommitAfter(k.match);
      const { c } = await composed({ rules, autotestPassed: () => false });
      await k.run(c); // primeira: COMMIT preso → QT → contenção sem confirmação
      expect(st.held).toBe(1);
      await expect.poll(() => c.rt.orphans.blocked(k.ch as never), { timeout: 5000 }).toBe(true);
      expect(c.rt.orphans.size).toBe(1);
      const before = st.commitsSent;
      await k.run(c).catch(() => undefined); // segunda no mesmo canal
      // a unidade do canal bloqueado não envia COMMIT (o claim prévio dos canais que precisam de job usa job_unit, livre)
      const extraClaims = k.ch === 'job_unit' || k.ch === 'probe' || k.ch === 'maintenance' ? 0 : 1;
      expect(st.commitsSent - before).toBe(extraClaims);
      expect(c.rt.orphans.size).toBe(1);
    }, 30_000);
  }

  it('(m8b) unidade do job e heartbeat presos juntos → no máximo 2 órfãos e nenhum terceiro COMMIT do processo', async () => {
    let hbArmed = false;
    let revArmed = false;
    const marked = new Map<number, string>();
    let commits = 0;
    const holds = new Set<number>();
    const rules: ProxyRules = {
      onClientMessage: (conn, _m, text) => {
        if (text === HEARTBEAT_REGULAR_SQL && hbArmed) { marked.set(conn.id, 'hb'); hbArmed = false; }
        if (text === REVOKE_COMPLETE_SQL && revArmed) { marked.set(conn.id, 'rev'); revArmed = false; }
        if (text === 'COMMIT') { commits++; if (marked.has(conn.id)) { marked.delete(conn.id); holds.add(conn.id); } }
        return 'pass';
      },
      onServerMessage: async (conn, m, ctx) => (holds.has(conn.id) && ctx.pendingQuery === 'COMMIT' ? [] : [m.bytes]),
      onCancel: () => 'drop',
    };
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    let autotest = true; // aprovado até o portão abrir; depois, contenção sem confirmação (os órfãos ficam)
    const { c } = await composed({ rules, autotestPassed: () => autotest, params: P({ selfFenceSeconds: 30, leaseSeconds: 60, heartbeatQueryTimeoutMs: 700 }), maintenanceEveryMs: 1000,
      handlers: (t) => (t === 's02.f3_long' ? async () => { await until; } : undefined) });
    c.rt.start();
    await openAndResume(c);
    autotest = false;
    await insertJob(admin, { type: 's02.f3_long' });
    await expect.poll(() => c.cap.named('job.started').length, { timeout: 10_000 }).toBe(1);
    hbArmed = true;
    await expect.poll(() => c.rt.orphans.blocked('heartbeat'), { timeout: 5000 }).toBe(true);
    revArmed = true;
    release(); // fim do handler → revogação com o COMMIT preso
    await expect.poll(() => c.rt.orphans.size, { timeout: 10_000 }).toBe(2);
    const n = commits;
    await insertJob(admin, { type: 's02.f3' });
    await sleep(4000); // laço, manutenção e sonda seguem tentando; o portão está fechado (órfãos)
    expect(c.rt.gate.isOpen()).toBe(false);
    expect(commits).toBe(n); // nenhum terceiro COMMIT
    expect(c.rt.orphans.size).toBe(2);
  }, 40_000);
});
