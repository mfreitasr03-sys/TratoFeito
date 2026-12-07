/**
 * S0.2 PR 2b — TCOV com R1–R4 (TEST_STRATEGY, linha TCOV). Estímulo: cada tipo do inventário com PR ≤ 2b, ou seja,
 * `probe`, rodando com a role `tf_proto_hostile` (padrões de sessão `serializable` e `read_only = on`).
 *
 * - R1: registro do PR 2a (`pg-recorder.ts`) mais as regras do protocolo (`protocol-r1.ts`).
 * - R2: contexto por `AsyncLocalStorage`; consulta em conexão sem `tfp1:` no contexto do protocolo reprova.
 * - R3: registro de escrita `test_write_audit`, ordenado por `seq` depois do marco; a fixture não aparece depois dele.
 * - R4: o tipo `probe` é observado e o envoltório recusa tipo desconhecido.
 * O mutante "abertura sem ISOLATION LEVEL" é aplicado só na instância do teste, nunca no repositório.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appNameOf, generateWorkerId } from '../src/worker/protocol/app-id.js';
import { runAutotest } from '../src/worker/protocol/autotest.js';
import { currentProtocolContext, runInProtocolContext, type ProtocolContext } from '../src/worker/protocol/context.js';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { PauseProbe } from '../src/worker/protocol/probe.js';
import { installPgRecorder, type Recorder } from './support/pg-recorder.js';
import { probeLikeSpec, protocolHarness, type Harness } from './support/protocol-harness.js';
import { protocolR1 } from './support/protocol-r1.js';
import { createTestPauseController, createTestSweep, PG_SLEEP_WAIT } from './support/protocol-test-factory.js';
import { adminClient, auditAfter, fixtureClient, fixtureLeaks, writeMarker } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';

let admin: pg.Client;
let rec: Recorder;
const open: Harness[] = [];

/** R2: registra o contexto e o `application_name` de cada consulta. */
interface CtxQuery { ctx: ProtocolContext | undefined; app: string; text: string }
let ctxLog: CtxQuery[] = [];
let restoreQuery: (() => void) | undefined;
function installContextRecorder(): void {
  const proto = pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown };
  const orig = proto.query;
  proto.query = function (this: pg.Client, ...args: unknown[]) {
    const cfg = args[0] as string | { text?: string };
    ctxLog.push({ ctx: currentProtocolContext(), app: String((this as unknown as { connectionParameters?: { application_name?: string } }).connectionParameters?.application_name ?? ''), text: typeof cfg === 'string' ? cfg : cfg?.text ?? '' });
    return orig.apply(this, args);
  };
  restoreQuery = () => { proto.query = orig; };
}
function r2Violations(log: CtxQuery[]): CtxQuery[] {
  return log.filter((q) => (q.ctx?.kind === 'unit' || q.ctx?.kind === 'machinery') && !q.app.startsWith('tfp1:'))
    .concat(log.filter((q) => q.app.startsWith('tfp1:') && /^\s*BEGIN ISOLATION/i.test(q.text) && q.ctx?.kind !== 'unit'));
}

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
afterEach(async () => {
  for (const h of open.splice(0)) await h.pool.end().catch(() => {});
  rec?.uninstall();
  restoreQuery?.(); restoreQuery = undefined;
  ctxLog = [];
});

describe('TCOV — tipo probe com a role hostil', () => {
  it('R1–R4 sem violação; R3 registra read committed, read_only off e os SET LOCAL da unidade', async () => {
    const f = await fixtureClient();
    let marker: string;
    try { await f.query(`DELETE FROM worker_commit_probe WHERE worker_id LIKE 'tcov%'`); } finally { await f.end(); }
    marker = await writeMarker(admin);
    rec = installPgRecorder();
    installContextRecorder();
    let ctl!: ReturnType<typeof createTestPauseController>;
    const h = protocolHarness({ workerId: ('tcov' + generateWorkerId()).slice(0, 26), onPauseEntry: (r) => ctl.enter(r) });
    open.push(h);
    const gate = new WorkGate(h.clock.time, h.clock.time.now() - 600_000, h.params.queryTimeoutMs, h.orphans);
    // maquinaria no contexto do protocolo: autoteste e varredura com a mesma role
    let autotestOk = false;
    await runAutotest({ config: h.config, diag: h.diag, events: h.cap.events }).then(() => { autotestOk = true; });
    const sweep = createTestSweep({ config: h.config, params: h.params, orphans: h.orphans, gate, events: h.cap.events, diag: h.diag, clock: h.clock, autotestPassed: () => autotestOk }, { waitEvent: PG_SLEEP_WAIT });
    expect((await sweep.runOnce()).ok).toBe(true);
    sweep.stop();
    ctl = createTestPauseController({ clock: h.clock, gate, orphans: h.orphans, events: h.cap.events, params: h.params }, {});
    const probe = new PauseProbe({ envelope: h.envelope, controller: ctl, params: h.params, workerId: h.workerId });
    expect(await probe.runOnce()).toMatchObject({ status: 'committed' });
    expect(ctl.isPaused).toBe(false);

    // R1
    expect(protocolR1(rec)).toEqual([]);
    expect(rec.unresolved()).toEqual([]);
    // R2
    expect(r2Violations(ctxLog)).toEqual([]);
    expect(ctxLog.some((q) => q.ctx?.kind === 'unit' && q.ctx.unitKind === 'probe')).toBe(true); // R4: probe observado
    expect(ctxLog.some((q) => q.ctx?.kind === 'machinery' && q.ctx.activity === 'sweep')).toBe(true);
    expect(ctxLog.some((q) => q.ctx?.kind === 'machinery' && q.ctx.activity === 'autotest')).toBe(true);
    // R3
    const rows = await auditAfter(admin, marker);
    expect(fixtureLeaks(rows)).toEqual([]);
    // INSERT … ON CONFLICT DO UPDATE dispara os gatilhos por instrução de INSERT e de UPDATE: duas linhas
    const probeRows = rows.filter((r) => r.table_name === 'worker_commit_probe' && r.application_name === h.app);
    expect(probeRows.map((r) => r.operation).sort()).toEqual(['INSERT', 'UPDATE']);
    for (const r of probeRows) expect(r).toMatchObject({
      session_role: ROLES.hostile, current_role_name: ROLES.hostile, application_name: h.app,
      transaction_isolation: 'read committed', transaction_read_only: 'off', client_min_messages: 'warning',
    });
    for (const r of probeRows) expect(r.idle_in_transaction_session_timeout).toBe(`${h.params.idleInTxTimeoutMs / 1000}s`);
  }, 60_000);

  it('mutante "abertura sem ISOLATION LEVEL": R3 registra serializable, R1 aponta o modo A', async () => {
    const marker = await writeMarker(admin);
    rec = installPgRecorder();
    const h = protocolHarness({ workerId: ('tcovm' + generateWorkerId()).slice(0, 26) });
    open.push(h);
    const inst = h.envelope as unknown as { openingStatements: (spec: unknown) => string[] };
    const orig = inst.openingStatements;
    inst.openingStatements = function (spec: unknown) { const s = orig.call(this, spec); s[0] = 'BEGIN READ WRITE'; return s; };
    expect(await h.envelope.run(probeLikeSpec(h, 1))).toMatchObject({ status: 'committed' });
    const rows = (await auditAfter(admin, marker)).filter((r) => r.table_name === 'worker_commit_probe' && r.application_name === h.app);
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.transaction_isolation))).toEqual(new Set(['serializable']));
    expect(protocolR1(rec).map((v) => v.kind)).toEqual(['mode_a']);
  });

  it('R2 negativo: consulta numa conexão sem tfp1: dentro do contexto da unidade é apontada', async () => {
    installContextRecorder();
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'tf_sem_prefixo' });
    await c.connect();
    try { await runInProtocolContext({ kind: 'unit', unitKind: 'probe' }, () => c.query('SELECT 1')); } finally { await c.end(); }
    expect(r2Violations(ctxLog).map((v) => v.app)).toEqual(['tf_sem_prefixo']);
  });

  it('R4: tipo desconhecido é recusado pelo envoltório', async () => {
    const h = protocolHarness({ workerId: appNameOf(generateWorkerId()).slice(5) });
    open.push(h);
    await expect(h.envelope.run({ ...probeLikeSpec(h, 1), kind: 'unidade_inexistente' as never })).rejects.toThrow(/unitKind desconhecido/); // PR 4 (H6): o inventário fechou (20/20); o exemplo de tipo desconhecido passa a ser um tipo fora do inventário
  });
});
