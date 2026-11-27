/**
 * S0.2 PR 2b — testes de módulo do autoteste, da varredura, do portão e da verificação de synchronous_commit
 * (M2B-autotest, M2B-sweep, M2B-gate, M2B-sync; decisão L12). Origem: TY3 (m11), (m14), (m15), (m18). Os casos TY3
 * continuam do PR 2c; aqui não há boot nem claim.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appNameOf, generateWorkerId } from '../src/worker/protocol/app-id.js';
import { AUTOTEST, AutotestFailure, runAutotest } from '../src/worker/protocol/autotest.js';
import { OrphanRegistry } from '../src/worker/protocol/channels.js';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { InitDiagnostics } from '../src/worker/protocol/init-query.js';
import { buildProtocolConnectionConfig } from '../src/worker/protocol/protocol-pool.js';
import { logSyncConfig, readSyncConfig, syncCommitAccepted } from '../src/worker/protocol/sync-config.js';
import type { SweepDeps, SweepRow } from '../src/worker/protocol/sweep.js';
import { FOREIGN_ROLE_ALERT_MS } from '../src/worker/protocol/sweep.js';
import { ManualClock } from './support/manual-clock.js';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { captureEvents, protocolUrl, smallParams } from './support/protocol-env.js';
import { protocolHarness } from './support/protocol-harness.js';
import { protocolR1 } from './support/protocol-r1.js';
import { createTestSweep, PG_SLEEP_WAIT } from './support/protocol-test-factory.js';
import { adminClient, roleClient } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';

let admin: pg.Client;
const cleanups: (() => Promise<unknown> | unknown)[] = [];
beforeAll(async () => {
  admin = await adminClient();
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_commit_long() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
    BEGIN IF NEW.worker_id LIKE 'long%' THEN PERFORM pg_sleep(9); END IF; RETURN NULL; END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_commit_long ON public.worker_commit_probe');
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_commit_long AFTER INSERT OR UPDATE ON public.worker_commit_probe
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.tf_test_commit_long()`);
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_commit_long ON public.worker_commit_probe');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_commit_long()');
  await admin.end();
});
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await Promise.resolve(f()).catch(() => {}); });

function env(app = appNameOf(generateWorkerId()), via?: PgProxy, params = smallParams()) {
  const cap = captureEvents();
  const clock = new ManualClock();
  const config = buildProtocolConnectionConfig(protocolUrl(ROLES.hostile, via), app, {}, cap.events);
  const diag = new InitDiagnostics(clock.time, cap.events);
  return { cap, clock, config, diag, params, app };
}

describe('M2B-autotest — autoteste do predicado (de TY3 (m14), (m18)(v))', () => {
  it('passa com a role do worker; A e B com a marca autotest; R1 isenta só pela marca', async () => {
    const e = env();
    const rec = installPgRecorder(); cleanups.push(() => rec.uninstall());
    await runAutotest({ config: e.config, diag: e.diag, events: e.cap.events });
    expect(e.cap.named('worker.autotest_passed')).toHaveLength(1);
    const begins = rec.queries.filter((q) => q.text.startsWith('BEGIN;'));
    expect(begins).toHaveLength(1);
    expect(rec.isAutotest(begins[0].client)).toBe(true);
    expect(protocolR1(rec)).toEqual([]);
  });

  it('consulta de A atrasada 300 ms pelo proxy (distinção pelo conteúdo): a amostragem em laço vê A e passa', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, t) => { if (t?.includes('pg_sleep(')) await new Promise((r) => setTimeout(r, 300)); return 'pass' as const; } });
    cleanups.push(() => proxy.close());
    const e = env(undefined, proxy);
    await runAutotest({ config: e.config, diag: e.diag, events: e.cap.events });
  });

  it('consulta de A retida por mais de 1,5 s → falha na fase 4', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, t) => { if (t?.includes('pg_sleep(')) await new Promise((r) => setTimeout(r, 1700)); return 'pass' as const; } });
    cleanups.push(() => proxy.close());
    const e = env(undefined, proxy);
    await expect(runAutotest({ config: e.config, diag: e.diag, events: e.cap.events })).rejects.toMatchObject({ phase: 4 });
    expect(e.cap.named('worker.autotest_failed')[0].fields.phase).toBe(4);
  });

  it('com LT = 100 ms o autoteste passa (prazos próprios, nunca LT); termina em até 19 s', async () => {
    const e = env(undefined, undefined, smallParams({ lockTimeoutMs: 100 }));
    const t0 = Date.now();
    await runAutotest({ config: e.config, diag: e.diag, events: e.cap.events });
    expect(Date.now() - t0).toBeLessThan(AUTOTEST.C_at * 2 + AUTOTEST.C_q + AUTOTEST.Q_at + AUTOTEST.E_at * 2 + AUTOTEST.D_at);
  });

  it("statement_timeout padrão de 1 s na role: o SET LOCAL '3s' o neutraliza", async () => {
    const db = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    await admin.query(`ALTER ROLE ${ROLES.hostile} IN DATABASE "${db}" SET statement_timeout = '1s'`);
    try {
      const e = env();
      await runAutotest({ config: e.config, diag: e.diag, events: e.cap.events });
    } finally {
      await admin.query(`ALTER ROLE ${ROLES.hostile} IN DATABASE "${db}" RESET statement_timeout`);
    }
  });

  it('PR2B-04: fechamento de A retido além de E_at → falha na fase 5; de B → fase 7', async () => {
    for (const [target, phase] of [['A', 5], ['B', 7]] as const) {
      let aConn = -1;
      const isTarget = (id: number) => (target === 'A' ? id === aConn : aConn !== -1 && id !== aConn);
      const proxy = await startPgProxy(testDbTarget(), {
        // retém o Terminate (X) e o FIN do alvo: nem o servidor nem o proxy fecham a conexão
        onClientMessage: (c, m, t) => { if (t?.includes('pg_sleep(')) aConn = c.id; return m.type === 'X' && isTarget(c.id) ? 'drop' : 'pass'; },
        onClientEnd: (c) => (isTarget(c.id) ? 'hold' : 'close'),
      });
      cleanups.push(() => proxy.close());
      const e = env(undefined, proxy);
      await expect(runAutotest({ config: e.config, diag: e.diag, events: e.cap.events }), target).rejects.toMatchObject({ phase });
      expect(proxy.log.some((x) => x.type === 'client_end_held'), target).toBe(true);
    }
  }, 30_000);

  it('o proxy fecha uma conexão do autoteste → falha', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: (c, _m, t) => (t?.includes('pg_sleep(') ? (c.close(), 'close') : 'pass') });
    cleanups.push(() => proxy.close());
    const e = env(undefined, proxy);
    await expect(runAutotest({ config: e.config, diag: e.diag, events: e.cap.events })).rejects.toBeInstanceOf(AutotestFailure);
  });
});

function sweepFixture(o: { proxy?: PgProxy; autotest?: boolean; bootWindowMs?: number; opts?: Parameters<typeof createTestSweep>[1]; production?: boolean } = {}) {
  const e = env(undefined, o.proxy);
  const orphans = new OrphanRegistry(e.clock.time, e.cap.events);
  const gate = new WorkGate(e.clock.time, e.clock.time.now() - 1_000_000, o.bootWindowMs ?? e.params.queryTimeoutMs, orphans);
  const deps: SweepDeps = { config: e.config, params: e.params, orphans, gate, events: e.cap.events, diag: e.diag, clock: e.clock, autotestPassed: () => o.autotest ?? true };
  const sweep = createTestSweep(deps, { waitEvent: PG_SLEEP_WAIT, ...o.opts });
  cleanups.push(() => sweep.stop());
  return { ...e, orphans, gate, sweep };
}

const fakeRow = (over: Partial<SweepRow>): SweepRow => ({ pid: 999999, bs: '2026-01-01 00:00:00.000001+00', qs: null, application_name: 'tfp1:fake', usename: ROLES.hostile,
  foreign_role: false, state: null, wait_event_type: null, wait_event: null, age: null, ...over });

describe('M2B-sweep — varredura de órfãos (de TY3 (m11), (m14), (m15), (m18))', () => {
  it('sem órfão: 3 amostras, sucesso, portão aberto depois da janela', async () => {
    const f = sweepFixture();
    const r = await f.sweep.runOnce();
    expect(r).toMatchObject({ ok: true, orphanFound: false, failures: [] });
    expect(f.gate.isOpen()).toBe(true);
  });

  it('autoteste não aprovado → falha, portão fechado', async () => {
    const f = sweepFixture({ autotest: false });
    expect(await f.sweep.runOnce()).toMatchObject({ ok: false, failures: ['autotest'] });
    expect(f.gate.isOpen()).toBe(false);
    expect(f.cap.named('worker.sweep_failed')).toHaveLength(1);
  });

  it('órfão preso (predicado injetado) com age ≥ A_t: encontrado e terminado em lote; a sessão do handler sem prefixo nunca é alcançada', async () => {
    const f = sweepFixture();
    const stuck = await roleClient(ROLES.hostile, appNameOf(generateWorkerId()));
    stuck.on('error', () => {});
    const handler = await roleClient(ROLES.hostile, 'tf_handler_like');
    cleanups.push(() => stuck.end(), () => handler.end());
    await stuck.query('BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE');
    await stuck.query("INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('long' || md5(random()::text), clock_timestamp(), 1)");
    const stuckCommit = stuck.query('COMMIT').then(() => 'ok', (e) => e.code ?? e.message);
    await handler.query('BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE');
    await handler.query("INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ('long' || md5(random()::text), clock_timestamp(), 1)");
    const handlerCommit = handler.query('COMMIT').then(() => 'ok', (e) => e.code ?? e.message);
    await new Promise((r) => setTimeout(r, f.params.terminateAgeMs + 300));
    const r = await f.sweep.runOnce();
    expect(r.orphanFound).toBe(true);
    expect(r.terminated).toBe(1);
    expect(f.gate.isOpen()).toBe(false);
    expect(await stuckCommit).not.toBe('ok');
    expect(await handlerCommit).toBe('ok'); // sem prefixo tfp1: o handler nunca é encerrado
  }, 30000);

  it('state nulo: (i) só na amostra 1 → conclui; (ii) nas 3 → inconclusivo; (iii) só na 3ª → releitura; (iv) prazo esgotado → inconclusivo', async () => {
    const nul = fakeRow({ state: null });
    const s1 = sweepFixture({ opts: { injectRows: (n, rows) => (n === 1 ? [...rows, nul] : rows) } });
    expect(await s1.sweep.runOnce()).toMatchObject({ ok: true });
    const s2 = sweepFixture({ opts: { injectRows: (_n, rows) => [...rows, nul] } });
    expect(await s2.sweep.runOnce()).toMatchObject({ ok: false, failures: ['null_state'] });
    const s3a = sweepFixture({ opts: { injectRows: (n, rows) => (n === 3 ? [...rows, nul] : rows), injectReread: () => 'idle' } });
    expect(await s3a.sweep.runOnce()).toMatchObject({ ok: true });
    const s3b = sweepFixture({ opts: { injectRows: (n, rows) => (n === 3 ? [...rows, nul] : rows), injectReread: () => undefined } });
    expect(await s3b.sweep.runOnce()).toMatchObject({ ok: true });
    const s3r = sweepFixture({ opts: { injectRows: (n, rows) => (n === 3 ? [...rows, nul] : rows), injectReread: () => 'real' } });
    expect(await s3r.sweep.runOnce()).toMatchObject({ ok: true }); // releitura real: a sessão sintética não existe
    const s3c = sweepFixture({ opts: { injectRows: (n, rows) => (n === 3 ? [...rows, nul] : rows), injectReread: () => null } });
    expect(await s3c.sweep.runOnce()).toMatchObject({ ok: false, failures: ['null_state'] });
    const s4 = sweepFixture({ opts: { sampleDelayMs: 300 } }); // LT = 500 ms: a terceira amostra não cabe
    expect(await s4.sweep.runOnce()).toMatchObject({ ok: false, failures: ['inconclusive'] });
  });

  it("state = 'disabled' → falha imediata; outra role → worker.foreign_role_session, falha, e o lote dos órfãos da própria role roda", async () => {
    const d = sweepFixture({ opts: { injectRows: (_n, rows) => [...rows, fakeRow({ state: 'disabled' })] } });
    expect(await d.sweep.runOnce()).toMatchObject({ ok: false, failures: ['disabled'] });
    const fr = sweepFixture({ opts: { injectRows: (_n, rows) => [...rows, fakeRow({ state: 'active', foreign_role: true, usename: 'outra_role', wait_event_type: 'Timeout', wait_event: 'PgSleep', age: 999 })] } });
    const r = await fr.sweep.runOnce();
    expect(r).toMatchObject({ ok: false, failures: ['foreign_role'], terminated: 0 });
    const ev = fr.cap.named('worker.foreign_role_session');
    expect(ev).toHaveLength(1);
    expect(ev[0].level).toBe('error');
    expect(ev[0].fields).toMatchObject({ usename: 'outra_role', application_name: 'tfp1:fake', pid: 999999 });
    expect(typeof ev[0].fields.gate_closed_ms).toBe('number');
    await fr.sweep.runOnce();
    expect(fr.cap.named('worker.foreign_role_session')).toHaveLength(1); // ≤ 1 por minuto
  });

  it('L14 (PR 2c-1): alerta por log do worker.foreign_role_session só com o portão fechado há 2 × P_sw (70 s) ou mais', async () => {
    let foreign = false;
    const f = sweepFixture({ opts: { injectRows: (_n, rows) => (foreign ? [...rows, fakeRow({ state: 'active', foreign_role: true, usename: 'outra_role' })] : rows) } });
    expect(await f.sweep.runOnce()).toMatchObject({ ok: true }); // portão aberto
    expect(f.gate.closedForMs()).toBe(0);
    foreign = true;
    await f.sweep.runOnce(); // o portão fecha agora
    let ev = f.cap.named('worker.foreign_role_session');
    expect(ev).toHaveLength(1);
    expect(ev[0].fields).toMatchObject({ alert: false });
    expect(Number(ev[0].fields.gate_closed_ms)).toBeLessThan(FOREIGN_ROLE_ALERT_MS);
    f.clock.advanceTime(FOREIGN_ROLE_ALERT_MS);
    await f.sweep.runOnce();
    ev = f.cap.named('worker.foreign_role_session');
    expect(ev).toHaveLength(2);
    expect(ev[1].fields).toMatchObject({ alert: true });
    expect(Number(ev[1].fields.gate_closed_ms)).toBeGreaterThanOrEqual(FOREIGN_ROLE_ALERT_MS);
    expect(FOREIGN_ROLE_ALERT_MS).toBe(70_000);
  });

  it('janela de boot: o portão fica fechado durante a janela mesmo com varredura sem órfão', async () => {
    const e = env();
    const orphans = new OrphanRegistry(e.clock.time, e.cap.events);
    const gate = new WorkGate(e.clock.time, e.clock.time.now(), e.params.queryTimeoutMs, orphans);
    const sweep = createTestSweep({ config: e.config, params: e.params, orphans, gate, events: e.cap.events, diag: e.diag, clock: e.clock, autotestPassed: () => true }, { waitEvent: PG_SLEEP_WAIT });
    cleanups.push(() => sweep.stop());
    expect((await sweep.runOnce()).ok).toBe(true);
    expect(gate.isOpen()).toBe(false); // varredura iniciada dentro da janela
    e.clock.advanceTime(e.params.queryTimeoutMs);
    expect(gate.isOpen()).toBe(false); // nenhuma varredura depois da janela
    await sweep.runOnce();
    expect(gate.isOpen()).toBe(true);
    orphans.add('probe', { processID: 1, secretKey: 1, pid: 1, bs: 'x' });
    expect(gate.isOpen()).toBe(false);
  });

  it('conexão da varredura terminada entre execuções: o processo não cai, recriação no início da próxima, com as 3 amostras', async () => {
    const f = sweepFixture();
    await f.sweep.runOnce();
    const pid = (await admin.query(`SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND usename = $2 ORDER BY backend_start DESC LIMIT 1`, [f.app, ROLES.hostile])).rows[0].pid;
    const killer = await roleClient(ROLES.hostile, 'tf_test_killer'); cleanups.push(() => killer.end());
    await killer.query('SELECT pg_terminate_backend($1)', [pid]);
    await new Promise((r) => setTimeout(r, 100));
    expect((await f.sweep.runOnce()).ok).toBe(true);
    expect(f.cap.named('worker.sweep_conn_lost')).toHaveLength(1);
  });

  it('criação recusada (proxy): falha da varredura, portão fechado, sem laço de reconexão', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onConnection: (c) => { c.close(); } });
    cleanups.push(() => proxy.close());
    const f = sweepFixture({ proxy });
    expect(await f.sweep.runOnce()).toMatchObject({ ok: false, failures: ['connection'] });
    expect(proxy.conns.length).toBe(1);
    expect(f.gate.isOpen()).toBe(false);
  });

  it('agenda: uma varredura por P_sw, pelo Scheduler injetado', async () => {
    const f = sweepFixture();
    f.sweep.start();
    for (let i = 0; i < 100 && !f.gate.lastSweep; i++) await new Promise((r) => setTimeout(r, 20));
    expect(f.gate.lastSweep).toBeDefined();
    const first = f.gate.lastSweep;
    for (let i = 0; i < 100 && f.clock.pendingDue().length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(f.clock.runDueTimers()).toBe(0); // antes de P_sw, nada dispara
    f.clock.advanceTime(35_000);
    expect(f.clock.runDueTimers()).toBe(1);
    for (let i = 0; i < 100 && f.gate.lastSweep === first; i++) await new Promise((r) => setTimeout(r, 20));
    expect(f.gate.lastSweep).not.toBe(first);
    await expect(Promise.all([f.sweep.runOnce(), f.sweep.runOnce()])).rejects.toThrow(/em curso/);
  });
});

describe('M2B-sync — synchronous_commit e réplicas (decisão L15)', () => {
  it('leitura só de leitura no pool do protocolo; sem privilégio, réplica não verificável ou zero; registro sem decisão', async () => {
    const h = protocolHarness();
    cleanups.push(() => h.pool.end());
    const c = await readSyncConfig(h.pool, 1000);
    expect(c.synchronousCommit).toBe('on');
    expect(syncCommitAccepted(c.synchronousCommit)).toBe(true);
    expect(syncCommitAccepted('local')).toBe(false);
    logSyncConfig(c, 'pause_start', h.cap.events);
    logSyncConfig({ ...c, synchronousCommit: 'off' }, 'boot', h.cap.events);
    logSyncConfig({ ...c, syncReplicas: 0 }, 'boot', h.cap.events);
    expect(h.cap.named('worker.sync_config').map((x) => x.level)).toEqual([c.syncReplicas === 0 ? 'warn' : 'info', 'error', 'warn']);
  });
});
