/**
 * S0.2 PR 2b — envoltório comum, fase de abertura e grupos: TY3 (m19) com as exclusões acordadas (L5: (j) e (l) no
 * PR 2c; L6: (e) só com a entrada genérica de destruição local; L7: (k) pendente de decisão) e TSQ1 (parcial, L4).
 *
 * Componente: o envoltório, com proxy TCP de teste entre o `Client` e o PostgreSQL, e a role `tf_proto_hostile`
 * (ou `tf_proto_diag` no (n)). Pré-condição comum: contadores de `jobs` lidos antes do estímulo.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createEnvelope, OPEN_MODE_A, PRODUCTION_GROUP1, PRODUCTION_GROUP2, PRODUCTION_SQLSTATE_LISTS } from '../src/worker/protocol/envelope.js';
import { OrphanRegistry } from '../src/worker/protocol/channels.js';
import { createProtocolPool } from '../src/worker/protocol/protocol-pool.js';
import { installPgRecorder, type Recorder } from './support/pg-recorder.js';
import { build, startPgProxy, testDbTarget, type PgProxy, type ServerAction } from './support/pg-proxy.js';
import { captureEvents } from './support/protocol-env.js';
import { probeLikeSpec, protocolHarness, waitGone, type Harness } from './support/protocol-harness.js';
import { protocolR1 } from './support/protocol-r1.js';
import { createTestEnvelope, TEST_GROUP1_CODE, TEST_GROUP2_CODE, testSqlStateLists } from './support/protocol-test-factory.js';
import { adminClient, fixtureClient } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';
import { ManualClock } from './support/manual-clock.js';

let admin: pg.Client;
let jobId: string;
let rec: Recorder;
const open: { proxy?: PgProxy; h?: Harness }[] = [];

beforeAll(async () => {
  admin = await adminClient();
  const f = await fixtureClient();
  try {
    jobId = (await f.query(`INSERT INTO jobs (type, payload, attempts) VALUES ('s02.m19', '{}', 2) RETURNING id`)).rows[0].id;
  } finally { await f.end(); }
});
afterAll(async () => {
  const f = await fixtureClient();
  try { await f.query('DELETE FROM jobs WHERE id = $1', [jobId]); } finally { await f.end(); }
  await admin.end();
});
afterEach(async () => {
  for (const o of open.splice(0)) { await o.h?.pool.end().catch(() => {}); await o.proxy?.close(); }
  rec?.uninstall();
});

const attempts = async () => (await admin.query('SELECT attempts FROM jobs WHERE id = $1', [jobId])).rows[0].attempts as number;

async function setup(rules: Parameters<typeof startPgProxy>[1] = {}, extra: Parameters<typeof protocolHarness>[0] = {}) {
  const proxy = await startPgProxy(testDbTarget(), rules);
  const h = protocolHarness({ proxy, ...extra });
  open.push({ proxy, h });
  rec = installPgRecorder();
  return { proxy, h };
}

/** Responde a uma instrução da abertura, identificada pelo prefixo, com as mensagens dadas no lugar de C e Z. */
function onOpening(prefix: string, onC: () => ServerAction | Promise<ServerAction>, onZ: () => ServerAction | Promise<ServerAction>) {
  return {
    onServerMessage: async (_c: unknown, m: { type: string; bytes: Buffer }, ctx: { pendingQuery?: string }) => {
      if (ctx.pendingQuery?.startsWith(prefix)) {
        if (m.type === 'C') return onC();
        if (m.type === 'Z') return onZ();
      }
      return [m.bytes];
    },
  };
}

/** Resultado esperado comum dos casos (iii): nenhum byte do corpo nem ROLLBACK; conexão destruída; attempts igual; corpo não chamado. */
async function expectNoBodyNoRollback(proxy: PgProxy, h: Harness, spec: { calls: number }, before: number) {
  const sent = proxy.clientQueries();
  expect(sent.some((q) => q.startsWith('INSERT'))).toBe(false);
  expect(sent.some((q) => /ROLLBACK/i.test(q))).toBe(false);
  expect(spec.calls).toBe(0);
  expect(await waitGone(admin, h.pids.at(-1)!)).toBe(true);
  expect(await attempts()).toBe(before);
}

function openFailureEvent(h: Harness) {
  const e = h.cap.named('worker.unit_open_failure');
  expect(e).toHaveLength(1);
  return e[0];
}

describe('TY3 (m19)(iii) — grupos, um caso por categoria', () => {
  it('(a) ERROR com código da lista de teste do grupo 1 → grupo 1, warn, sem pausa', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('BEGIN', () => [build.errorResponse(TEST_GROUP1_CODE)], () => [build.readyForQuery('I')]));
    const spec = probeLikeSpec(h, 1);
    const out = await h.envelope.run(spec);
    expect(out).toMatchObject({ status: 'open_failed', group: 1, category: 'sqlstate', sqlstate: TEST_GROUP1_CODE });
    expect(h.pauses).toEqual([]);
    const ev = openFailureEvent(h);
    expect(ev.level).toBe('warn');
    expect(ev.fields).toMatchObject({ unit_kind: 'probe', channel: 'probe', group: 1, sqlstate: TEST_GROUP1_CODE, severity_raw: 'ERROR', worker_id: h.workerId });
    expect(typeof ev.fields.elapsed_ms).toBe('number');
    expect(ev.fields.pid).toBe(h.pids.at(-1)); // PR2B-06: pid da identidade da conexão
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(b) grupo 2 da lista de teste → pausa unit_open_permanent, error', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('BEGIN', () => [build.errorResponse(TEST_GROUP2_CODE)], () => [build.readyForQuery('I')]));
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 2 });
    expect(h.pauses).toEqual(['unit_open_permanent']);
    expect(openFailureEvent(h).level).toBe('error');
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(c) SQLSTATE arbitrário (XX000) seguido de ReadyForQuery → grupo 4 e pausa unit_open_unclassified', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('SET LOCAL lock_timeout', () => [build.errorResponse('XX000')], () => [build.readyForQuery('E')]));
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 4, sqlstate: 'XX000' });
    expect(h.pauses).toEqual(['unit_open_unclassified']);
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(d) resposta atrasada até QT → grupo 3 (query_timeout)', async () => {
    const before = await attempts();
    let qt = 0;
    const { proxy, h } = await setup(onOpening('BEGIN', async () => { await new Promise((r) => setTimeout(r, qt + 500)); return [build.commandComplete('BEGIN')]; }, () => [build.readyForQuery('T')]));
    qt = h.params.queryTimeoutMs;
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 3, category: 'query_timeout' });
    expect(h.pauses).toEqual([]);
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(e) parcial (L6): destruição local na abertura → grupo 3 (local_destroy); os gatilhos SF e encerramento são do PR 2c', async () => {
    const before = await attempts();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let begun!: () => void;
    const sawBegin = new Promise<void>((r) => { begun = r; });
    const { proxy, h } = await setup(onOpening('BEGIN', async () => { begun(); await held; return [build.commandComplete('BEGIN')]; }, () => [build.readyForQuery('T')]));
    const spec = probeLikeSpec(h, 1);
    const p = h.envelope.run(spec);
    await sawBegin;
    expect(h.envelope.abortLocal('probe')).toBe(true);
    release();
    expect(await p).toMatchObject({ status: 'open_failed', group: 3, category: 'local_destroy' });
    expect(h.envelope.abortLocal('probe')).toBe(false);
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(f) fechamento do socket na abertura → grupo 3', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening("SET LOCAL client_min_messages", () => 'close', () => 'close'));
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 3, category: 'connection_ended' });
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(g1) ErrorResponse seguida do fechamento do socket → grupo 3 (error_then_end)', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('BEGIN', () => [build.errorResponse('XX000')], () => 'close'));
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 3, category: 'error_then_end' });
    expect(h.pauses).toEqual([]);
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(g2) ErrorResponse sem ReadyForQuery nem fechamento → grupo 3 só depois do resto do QT; conexão destruída e canal liberado', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('BEGIN', () => [build.errorResponse('XX000')], () => []));
    const spec = probeLikeSpec(h, 1);
    const t0 = Date.now();
    const out = await h.envelope.run(spec);
    const elapsed = Date.now() - t0;
    expect(out).toMatchObject({ status: 'open_failed', group: 3, category: 'error_without_rfq' });
    expect(elapsed).toBeGreaterThanOrEqual(h.params.queryTimeoutMs - 150);
    expect(elapsed).toBeLessThan(h.params.queryTimeoutMs + 1500);
    expect(h.orphans.blocked('probe')).toBe(false);
    expect(h.envelope.abortLocal('probe')).toBe(false);
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(h) aviso injetado na abertura → grupo 3 (notice)', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('SET LOCAL synchronous_commit', () => [build.notice(), build.commandComplete('SET')], () => [build.readyForQuery('T')]));
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 3, category: 'notice' });
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('(i) tag de resultado alterada → grupo 3 (unexpected_results)', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('SET LOCAL statement_timeout', () => [build.commandComplete('SELECT 1')], () => [build.readyForQuery('T')]));
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 3, category: 'unexpected_results' });
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });

  it('worker.unit_open_failure: no máximo um por minuto por (tipo, grupo, SQLSTATE), com suprimidos', async () => {
    const { h } = await setup(onOpening('BEGIN', () => [build.errorResponse(TEST_GROUP1_CODE)], () => [build.readyForQuery('I')]));
    for (let i = 0; i < 3; i++) await h.envelope.run(probeLikeSpec(h, 1));
    expect(h.cap.named('worker.unit_open_failure')).toHaveLength(1);
    h.clock.advanceTime(60_000);
    await h.envelope.run(probeLikeSpec(h, 1));
    const ev = h.cap.named('worker.unit_open_failure');
    expect(ev).toHaveLength(2);
    expect(ev[1].fields.suppressed).toBe(2);
  });
});

describe('TY3 (m19)(m) — abertura sem enfileiramento; (iv) ordem; (i) prefixo', () => {
  it('ErrorResponse no BEGIN: nenhuma instrução posterior chega ao servidor', async () => {
    const { proxy, h } = await setup(onOpening('BEGIN', () => [build.errorResponse('XX000')], () => [build.readyForQuery('I')]));
    await h.envelope.run(probeLikeSpec(h, 1));
    const sent = proxy.clientQueries().filter((q) => !q.startsWith('SELECT pg_backend_pid()'));
    expect(sent).toEqual([OPEN_MODE_A]);
  });

  it('resposta normal: cada SET LOCAL só chega depois do ReadyForQuery da anterior; o corpo só depois do último', async () => {
    const { proxy, h } = await setup();
    const spec = probeLikeSpec(h, 7);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'committed' });
    const conn = proxy.conns.find((c) => c.kind === 'session')!.id;
    const ev = proxy.log.filter((e) => e.conn === conn && ((e.dir === 'c2s' && (e.type === 'Q' || e.type === 'P')) || (e.dir === 's2c' && e.type === 'Z')));
    const opening = ev.slice(ev.findIndex((e) => e.text === OPEN_MODE_A));
    // Q, Z, Q, Z, ... sete vezes (com o SET LOCAL de CC, coluna CC do PR 2c-1, A-1); depois o corpo (P)
    const kinds = opening.slice(0, 15).map((e) => e.type);
    expect(kinds).toEqual(['Q', 'Z', 'Q', 'Z', 'Q', 'Z', 'Q', 'Z', 'Q', 'Z', 'Q', 'Z', 'Q', 'Z', 'P']);
    expect(opening.slice(0, 14).filter((e) => e.type === 'Q').map((e) => e.text)).toEqual([
      OPEN_MODE_A, "SET LOCAL client_min_messages = 'warning'", 'SET LOCAL synchronous_commit = on',
      `SET LOCAL lock_timeout = ${h.params.lockTimeoutMs}`, `SET LOCAL statement_timeout = ${h.params.statementTimeoutMs}`,
      `SET LOCAL idle_in_transaction_session_timeout = ${h.params.idleInTxTimeoutMs}`,
      `SET LOCAL client_connection_check_interval = ${h.params.connectionCheckMs}`,
    ]);
    expect(spec.calls).toBe(1);
    expect((await admin.query('SELECT pause_generation::int AS g FROM worker_commit_probe WHERE worker_id = $1', [h.workerId])).rows[0].g).toBe(7);
  });

  it('(i) R1: toda transação tfp1: sem marca começa com o modo A; R1 do 2a sem violação', async () => {
    const { h } = await setup();
    await h.envelope.run(probeLikeSpec(h, 1));
    await h.envelope.run(probeLikeSpec(h, 2, async (tx) => { await tx.query('SELECT 1'); throw new Error('falha do corpo'); }));
    expect(protocolR1(rec)).toEqual([]);
    expect(rec.unresolved()).toEqual([]);
    const starts = rec.queries.filter((q) => (q.client.applicationName ?? '').startsWith('tfp1:') && /^BEGIN/i.test(q.text));
    expect(starts.length).toBe(2);
    expect(rec.queries.some((q) => q.text === 'ROLLBACK')).toBe(true); // erro do corpo: ROLLBACK
  });
});

describe('TY3 (m19)(ii) — reload do padrão de isolamento', () => {
  const exclusive = process.env.TF_TEST_EXCLUSIVE_CLUSTER === '1';
  it.skipIf(!exclusive)('ALTER SYSTEM default_transaction_isolation = serializable + reload: a unidade seguinte continua READ COMMITTED (R3)', async () => {
    const su = (await admin.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper;
    expect(su, 'o caso exige superusuário no cluster exclusivo').toBe(true);
    await admin.query("ALTER SYSTEM SET default_transaction_isolation = 'serializable'");
    await admin.query('SELECT pg_reload_conf()');
    try {
      // PR2B-10: role sem configuração própria (a da DATABASE_URL), para que só o ALTER SYSTEM defina o padrão.
      const role = (await admin.query('SELECT current_user AS u')).rows[0].u as string;
      const own = (await admin.query(`SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
        WHERE r.rolname = $1 AND EXISTS (SELECT 1 FROM unnest(s.setconfig) c WHERE c LIKE 'default_transaction_isolation=%')`, [role])).rows[0].n;
      expect(own, 'a role do caso não pode ter isolamento próprio').toBe(0);
      const probeConn = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: 'tf_test_reload_check' });
      await probeConn.connect();
      try {
        // pré-condição: o padrão efetivo de uma sessão nova dessa role virou serializable
        expect((await probeConn.query('SHOW default_transaction_isolation')).rows[0].default_transaction_isolation).toBe('serializable');
        await probeConn.query('BEGIN');
        expect((await probeConn.query("SELECT current_setting('transaction_isolation') AS i")).rows[0].i).toBe('serializable');
        await probeConn.query('ROLLBACK');
      } finally { await probeConn.end(); }
      const h = protocolHarness({ role: 'app' });
      open.push({ h });
      const marker = (await admin.query(`INSERT INTO public.test_write_audit (application_name, table_name, operation) VALUES ('tf_test_marker', '-', 'MARK') RETURNING seq::text AS seq`)).rows[0].seq;
      expect(await h.envelope.run(probeLikeSpec(h, 1))).toMatchObject({ status: 'committed' });
      // INSERT … ON CONFLICT DO UPDATE dispara os gatilhos por instrução de INSERT e de UPDATE: duas linhas
      const rows = (await admin.query('SELECT transaction_isolation, operation FROM public.test_write_audit WHERE seq > $1::bigint AND table_name = $2 AND application_name = $3',
        [marker, 'worker_commit_probe', h.app])).rows;
      expect(rows.map((r) => r.operation).sort()).toEqual(['INSERT', 'UPDATE']);
      expect(new Set(rows.map((r) => r.transaction_isolation))).toEqual(new Set(['read committed']));
    } finally {
      await admin.query('ALTER SYSTEM RESET default_transaction_isolation');
      await admin.query('SELECT pg_reload_conf()');
    }
  });
});

describe('TY3 (m19)(n) — diagnóstico de client_min_messages com tf_proto_diag', () => {
  it("'error' na role: worker.tx_default_unexpected com o valor e a conexão aceita e usada numa unidade; 'warning': nenhum evento; reversão conferida", async () => {
    const db = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    const count = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
      JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2`, [ROLES.diag, db])).rows[0].n;
    try {
      await admin.query(`ALTER ROLE ${ROLES.diag} IN DATABASE "${db}" SET client_min_messages = 'error'`);
      const h = protocolHarness({ role: ROLES.diag });
      open.push({ h });
      expect(await h.envelope.run(probeLikeSpec(h, 1))).toMatchObject({ status: 'committed' });
      const ev = h.cap.named('worker.tx_default_unexpected');
      expect(ev).toHaveLength(1);
      expect(ev[0].fields.client_min_messages).toBe('error');
      await admin.query(`ALTER ROLE ${ROLES.diag} IN DATABASE "${db}" SET client_min_messages = 'warning'`);
      const h2 = protocolHarness({ role: ROLES.diag });
      open.push({ h: h2 });
      expect(await h2.envelope.run(probeLikeSpec(h2, 1))).toMatchObject({ status: 'committed' });
      expect(h2.cap.named('worker.tx_default_unexpected')).toHaveLength(0);
    } finally {
      await admin.query(`ALTER ROLE ${ROLES.diag} IN DATABASE "${db}" RESET client_min_messages`);
      expect(await count(), 'a reversão do ALTER ROLE precisa se confirmar').toBe(0);
    }
  });
});

describe('TY3 (m19)(o) — sem ouvinte de readyForQuery', () => {
  it('o gancho faz a instalação falhar; ErrorResponse + ReadyForQuery → grupo 4, pausa, conexão destruída, attempts igual', async () => {
    const before = await attempts();
    const { proxy, h } = await setup(onOpening('BEGIN', () => [build.errorResponse('ZT001')], () => [build.readyForQuery('I')]),
      { onRfqListenerInstall: () => { throw new Error('instalação recusada pelo teste'); } });
    const spec = probeLikeSpec(h, 1);
    expect(await h.envelope.run(spec)).toMatchObject({ status: 'open_failed', group: 4, category: 'rfq_listener_unavailable' });
    expect(openFailureEvent(h).fields.group).toBe(4);
    expect(h.pauses).toEqual(['unit_open_unclassified']);
    await expectNoBodyNoRollback(proxy, h, spec, before);
  });
});

describe('TSQ1 (parcial, L4) — listas de produção e fábrica de teste', () => {
  it('envoltório público usa as constantes congeladas por identidade; tamanhos 0 e 0', () => {
    const env = createEnvelope({ pool: {} as pg.Pool, orphans: new OrphanRegistry(new ManualClock().time, captureEvents().events), events: captureEvents().events,
      clock: new ManualClock(), workerId: 'x', onPauseEntry: () => {}, contain: () => {} });
    expect(env.sqlstateLists).toBe(PRODUCTION_SQLSTATE_LISTS);
    expect(env.sqlstateLists.group1).toBe(PRODUCTION_GROUP1);
    expect(env.sqlstateLists.group2).toBe(PRODUCTION_GROUP2);
    expect([PRODUCTION_GROUP1.length, PRODUCTION_GROUP2.length]).toEqual([0, 0]);
    expect(Object.isFrozen(PRODUCTION_GROUP1) && Object.isFrozen(PRODUCTION_GROUP2) && Object.isFrozen(PRODUCTION_SQLSTATE_LISTS)).toBe(true);
  });
  it('PR2B-09: listas, gancho e pontos de teste lacrados em execução (envoltório, sweep e controlador, de produção e de teste)', async () => {
    const { OrphanSweep } = await import('../src/worker/protocol/sweep.js');
    const { PauseController } = await import('../src/worker/protocol/pause-controller.js');
    const { createTestPauseController, createTestSweep } = await import('./support/protocol-test-factory.js');
    const clock = new ManualClock();
    const ev = captureEvents().events;
    const orphans = new OrphanRegistry(clock.time, ev);
    const envDeps = { pool: {} as pg.Pool, orphans, events: ev, clock, workerId: 'x', onPauseEntry: () => {}, contain: () => {} };
    const prod = createEnvelope(envDeps);
    const test = createTestEnvelope(envDeps);
    const fake = Object.freeze({ group1: ['57014'], group2: [] as string[] });
    for (const e of [prod, test]) {
      const before = e.sqlstateLists;
      expect(() => { (e as unknown as { lists: unknown }).lists = fake; }).toThrow(TypeError);
      expect(() => { (e as unknown as { onRfqListenerInstall: unknown }).onRfqListenerInstall = () => {}; }).toThrow(TypeError);
      expect(e.sqlstateLists).toBe(before);
    }
    expect(prod.sqlstateLists).toBe(PRODUCTION_SQLSTATE_LISTS);
    const gate = { inBootWindow: () => false } as never;
    const sweepDeps = { config: {} as never, params: {} as never, orphans, gate, events: ev, diag: {} as never, clock, autotestPassed: () => true };
    for (const sw of [new OrphanSweep(sweepDeps), createTestSweep(sweepDeps, { waitEvent: { type: 'Timeout', event: 'PgSleep' } })]) {
      expect(() => { (sw as unknown as { waitEvent: unknown }).waitEvent = { type: 'x', event: 'y' }; }).toThrow(TypeError);
    }
    const pcDeps = { clock, gate: {} as never, orphans, events: ev, params: { heartbeatSeconds: 5, leaseSeconds: 15 } as never };
    for (const pc of [new PauseController(pcDeps), createTestPauseController(pcDeps, {})]) {
      expect(() => { (pc as unknown as { onProbeClassified: unknown }).onProbeClassified = () => {}; }).toThrow(TypeError);
      expect(() => { (pc as unknown as { onProbeConnectRequested: unknown }).onProbeConnectRequested = () => {}; }).toThrow(TypeError);
    }
  });

  it('a fábrica da lista de teste lança fora de NODE_ENV=test', () => {
    const prev = process.env.NODE_ENV;
    try {
      for (const v of ['production', 'development']) {
        process.env.NODE_ENV = v;
        expect(() => testSqlStateLists()).toThrow(/NODE_ENV=test/);
        expect(() => createTestEnvelope({} as never)).toThrow(/NODE_ENV=test/);
      }
    } finally { process.env.NODE_ENV = prev; }
  });
  it('o corpo recebe um UnitTx marcado, criado só pelo envoltório', async () => {
    const { isUnitTx } = await import('../src/worker/protocol/envelope.js');
    const h = protocolHarness();
    open.push({ h });
    let seen: unknown;
    expect(await h.envelope.run(probeLikeSpec(h, 1, async (tx) => { seen = tx; return tx.query('SELECT 1'); }))).toMatchObject({ status: 'committed' });
    expect(isUnitTx(seen)).toBe(true);
    expect(Object.isFrozen(seen)).toBe(true);
    expect(isUnitTx({ query: async () => ({}) })).toBe(false);
    expect(isUnitTx(null)).toBe(false);
  });
  it('PR2B-02: conexão sem identidade verificada (pool sem consulta de inicialização) → acquire_failed, destruída, nenhum BEGIN', async () => {
    const proxy = await startPgProxy(testDbTarget());
    const base = protocolHarness({ proxy });
    open.push({ proxy, h: base });
    const bare = createProtocolPool(base.config, base.params, { onConnect: async () => {}, events: base.cap.events });
    const env = createTestEnvelope({ pool: bare, orphans: base.orphans, events: base.cap.events, clock: base.clock, workerId: base.workerId,
      onPauseEntry: () => {}, contain: () => {} });
    try {
      const spec = probeLikeSpec(base, 1);
      expect(await env.run(spec)).toEqual({ status: 'acquire_failed', reason: 'identity' });
      expect(spec.calls).toBe(0);
      expect(proxy.clientQueries().some((q) => q.startsWith('BEGIN'))).toBe(false);
      const ev = base.cap.named('worker.identity_mismatch');
      expect(ev).toHaveLength(1);
      expect(ev[0].fields.condition).toBe('unverified');
      expect(base.cap.log.some((e) => e.event === 'worker.unit_identity_missing')).toBe(false);
      expect(bare.totalCount).toBe(0);
    } finally { await bare.end(); }
  });

  it('PR2B-11: UnitTx inutilizável depois da unidade; consulta concorrente recusada; consulta pendente ao fim do corpo → desconhecido sem COMMIT', async () => {
    const proxy = await startPgProxy(testDbTarget());
    const h = protocolHarness({ proxy });
    open.push({ proxy, h });
    let kept: { query(t: string): Promise<unknown> } | undefined;
    expect(await h.envelope.run(probeLikeSpec(h, 1, async (tx) => { kept = tx; return tx.query('SELECT 1'); }))).toMatchObject({ status: 'committed' });
    await expect(kept!.query('SELECT 2')).rejects.toThrow(/encerrado/);
    expect(proxy.clientQueries()).not.toContain('SELECT 2');
    const out = await h.envelope.run(probeLikeSpec(h, 2, async (tx) => {
      const a = tx.query('SELECT pg_sleep(0.1)');
      await expect(tx.query('SELECT 3')).rejects.toThrow(/concorrente/);
      return a;
    }));
    expect(out).toMatchObject({ status: 'committed' });
    expect(proxy.clientQueries()).not.toContain('SELECT 3');
    const n = proxy.clientQueries().length;
    const pending = await h.envelope.run(probeLikeSpec(h, 3, async (tx) => { void tx.query('SELECT pg_sleep(0.2)').catch(() => {}); return 'saiu sem aguardar'; }));
    expect(pending).toMatchObject({ status: 'body_failed', unknown: true });
    expect(proxy.clientQueries().slice(n).filter((q) => q === 'COMMIT' || q === 'ROLLBACK')).toEqual([]);
  });

  it('PR2B2-01: corpo que lança com consulta em voo → desconhecido, sem ROLLBACK enfileirado; idem com Promise.all e consulta concorrente recusada', async () => {
    const proxy = await startPgProxy(testDbTarget());
    const h = protocolHarness({ proxy });
    open.push({ proxy, h });
    const before = h.pids.length;
    const n0 = proxy.clientQueries().length;
    const thrown = await h.envelope.run(probeLikeSpec(h, 1, async (tx) => {
      void tx.query('SELECT pg_sleep(0.3)').catch(() => {});
      throw new Error('falha do corpo com consulta em voo');
    }));
    expect(thrown).toMatchObject({ status: 'body_failed', unknown: true });
    await new Promise((r) => setTimeout(r, 400));
    expect(proxy.clientQueries().slice(n0).filter((q) => q === 'ROLLBACK' || q === 'COMMIT')).toEqual([]);
    expect(h.pool.idleCount).toBe(0); // a conexão foi destruída, não devolvida
    const n1 = proxy.clientQueries().length;
    const all = await h.envelope.run(probeLikeSpec(h, 2, async (tx) => Promise.all([tx.query('SELECT pg_sleep(0.3)'), tx.query('SELECT 1')])));
    expect(all).toMatchObject({ status: 'body_failed', unknown: true });
    await new Promise((r) => setTimeout(r, 400));
    expect(proxy.clientQueries().slice(n1).filter((q) => q === 'ROLLBACK' || q === 'COMMIT')).toEqual([]);
    expect(h.pids.length).toBe(before + 2);
    // controle: corpo que lança sem consulta em voo continua com ROLLBACK e resultado conhecido
    const n2 = proxy.clientQueries().length;
    expect(await h.envelope.run(probeLikeSpec(h, 3, async (tx) => { await tx.query('SELECT 1'); throw new Error('x'); }))).toMatchObject({ status: 'body_failed', unknown: false });
    expect(proxy.clientQueries().slice(n2)).toContain('ROLLBACK');
  });

  it('tipo desconhecido é recusado pelo envoltório', async () => {
    const h = protocolHarness();
    open.push({ h });
    // PR 3 (G3, D3-7): orphan_release passou a ser tipo do inventário; o exemplo de tipo desconhecido é um do PR 4
    await expect(h.envelope.run({ ...probeLikeSpec(h, 1), kind: 'unidade_inexistente' as never })).rejects.toThrow(/unitKind desconhecido/); // PR 4 (H6): o inventário fechou (20/20); o exemplo de tipo desconhecido passa a ser um tipo fora do inventário
  });
});
