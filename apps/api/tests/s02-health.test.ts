/**
 * S0.2 PR 3 (G6) — health HTTP do worker, no próprio processo de teste:
 *
 * - servidor (`src/worker/health.ts`): `/live`, `/ready` (200/503 com os motivos fixos), 404 no resto, JSON mínimo,
 *   porta ocupada rejeita, `close` libera a porta;
 * - condição do banco pelo último desfecho de unidade (G6-A(i)): `unknown` → `ok`/`failed`; `channel_blocked` não conta;
 * - TH1 com `bootWorker` real: boot (portão fechado), normal (200), banco indisponível (503) e volta, drenagem (`/live`
 *   200, `/ready` 503 `shutting_down`);
 * - nenhuma conexão adicional: rajada de requisições sem conexão nova no proxy nem empréstimo novo dos pools.
 *
 * Os casos de processo (porta real, desligado, porta ocupada, SIGTERM e timer G5) estão em `s02-health-process.test.ts`.
 */
import net from 'node:net';
import os from 'node:os';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { systemClock } from '../src/shared/clock.js';
import { startHealthServer, type HealthReadiness as Readiness, type HealthServer } from '../src/worker/health.js';
import { UnitRollback } from '../src/worker/protocol/envelope.js';
import type { DerivedParams } from '../src/worker/protocol/params.js';
import { bootWorker, type BootDeps, type WorkerProcess } from '../src/worker/protocol/runtime/boot.js';
import type { HandlerLookup } from '../src/worker/protocol/runtime/job-cycle.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { captureEvents, protocolUrl, smallParams } from './support/protocol-env.js';
import { probeLikeSpec, protocolHarness, type Harness } from './support/protocol-harness.js';
import { adminClient } from './support/s02-db.js';
import { insertJob } from './support/units-harness.js';

let admin: pg.Client;
const cleanups: (() => Promise<unknown>)[] = [];
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ heartbeatSeconds: 1, leaseSeconds: 4, recoveryGraceSeconds: 1, selfFenceSeconds: 3,
  heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, ...over });

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs'); });
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await f().catch(() => undefined); });

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '0.0.0.0', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
async function get(port: number, path: string, method = 'GET'): Promise<{ status: number; body: unknown; type: string | null }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null, type: r.headers.get('content-type') };
}
async function server(readiness: () => Readiness, cap = captureEvents()): Promise<HealthServer> {
  const s = await startHealthServer(await freePort(), readiness, cap.events);
  cleanups.push(async () => s.close());
  return s;
}
async function proxy(rules: ProxyRules = {}): Promise<PgProxy> {
  const p = await startPgProxy(testDbTarget(), rules);
  cleanups.push(() => p.close());
  return p;
}

describe('servidor de health (G6)', () => {
  it('/live 200; /ready 200 ou 503 com o motivo; 404 no resto; JSON mínimo; worker.health_listening em 0.0.0.0', async () => {
    let r: Readiness = { ready: true };
    const cap = captureEvents();
    const s = await server(() => r, cap);
    expect(cap.named('worker.health_listening')[0].fields).toEqual({ host: '0.0.0.0', port: s.port });
    expect(await get(s.port, '/live')).toEqual({ status: 200, body: { status: 'ok' }, type: 'application/json; charset=utf-8' });
    expect(await get(s.port, '/ready')).toMatchObject({ status: 200, body: { status: 'ok' } });
    for (const reason of ['starting', 'shutting_down', 'gate_closed', 'db_unknown', 'db_unavailable'] as const) {
      r = { ready: false, reason };
      expect(await get(s.port, '/ready')).toMatchObject({ status: 503, body: { status: 'unavailable', reason } });
      expect(await get(s.port, '/live')).toMatchObject({ status: 200, body: { status: 'ok' } }); // /live não depende da prontidão
    }
    expect(await get(s.port, '/ready?x=1')).toMatchObject({ status: 503 });
    for (const p of ['/', '/health', '/live/', '/readyz', '/metrics']) expect(await get(s.port, p)).toMatchObject({ status: 404, body: { status: 'not_found' } });
    expect(await get(s.port, '/live', 'POST')).toMatchObject({ status: 404 });
    expect((await fetch(`http://127.0.0.1:${s.port}/live`, { method: 'HEAD' })).status).toBe(200);
  });

  it('prontidão que lança → 503 (nunca 200 por engano)', async () => {
    const s = await server(() => { throw new Error('x'); });
    expect(await get(s.port, '/ready')).toMatchObject({ status: 503, body: { status: 'unavailable' } });
    expect(await get(s.port, '/live')).toMatchObject({ status: 200 });
  });

  it('porta ocupada → rejeita com EADDRINUSE; close libera a porta', async () => {
    const s = await server(() => ({ ready: true }));
    await expect(startHealthServer(s.port, () => ({ ready: true }), captureEvents().events)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    s.close();
    const again = await startHealthServer(s.port, () => ({ ready: true }), captureEvents().events);
    expect(again.port).toBe(s.port);
    again.close();
  });
});

describe('condição do banco pelo último desfecho de unidade (G6-A(i))', () => {
  const opened: Harness[] = [];
  afterEach(async () => { for (const h of opened.splice(0)) await h.pool.end().catch(() => {}); });
  const harness = (o: Parameters<typeof protocolHarness>[0] = {}) => { const h = protocolHarness(o); opened.push(h); return h; };

  it('unknown no início; committed e rolled_back → ok; body_failed → failed; channel_blocked não muda; sucesso posterior → ok', async () => {
    const h = harness();
    expect(h.envelope.dbStatus()).toBe('unknown');
    expect((await h.envelope.run(probeLikeSpec(h, 1, (tx) => tx.query('SELECT 1')))).status).toBe('committed');
    expect(h.envelope.dbStatus()).toBe('ok');
    expect((await h.envelope.run(probeLikeSpec(h, 1, async () => { throw new Error('corpo'); }))).status).toBe('body_failed');
    expect(h.envelope.dbStatus()).toBe('failed');
    expect((await h.envelope.run(probeLikeSpec(h, 1, async () => { throw new UnitRollback('not_ours'); }))).status).toBe('rolled_back');
    expect(h.envelope.dbStatus()).toBe('ok');
    h.orphans.add('probe', { processID: 1, secretKey: 1, pid: 1, bs: 'x' });
    expect((await h.envelope.run(probeLikeSpec(h, 1, (tx) => tx.query('SELECT 1')))).status).toBe('channel_blocked');
    expect(h.envelope.dbStatus()).toBe('ok'); // canal bloqueado não toca o banco: o último desfecho continua o anterior
  });

  it('banco sem resposta (aquisição esgota) → failed; banco de volta → ok', async () => {
    let down = true;
    const px = await proxy({ onConnection: async () => { while (down) await new Promise((r) => setTimeout(r, 20)); } });
    const h = harness({ proxy: px, role: 'app' });
    expect((await h.envelope.run(probeLikeSpec(h, 1, (tx) => tx.query('SELECT 1')))).status).toBe('acquire_failed');
    expect(h.envelope.dbStatus()).toBe('failed');
    down = false;
    await expect.poll(async () => (await h.envelope.run(probeLikeSpec(h, 1, (tx) => tx.query('SELECT 1')))).status, { timeout: 10_000, interval: 100 }).toBe('committed');
    expect(h.envelope.dbStatus()).toBe('ok');
  });
});

// ------------------------------------------------------------------------------------------------- TH1 (bootWorker real)
interface Boot { cap: ReturnType<typeof captureEvents>; appPool: pg.Pool; run(): Promise<WorkerProcess> }
function boot(o: { params?: DerivedParams; proxy?: PgProxy; handlers?: HandlerLookup } = {}): Boot {
  const cap = captureEvents();
  const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  appPool.on('error', () => {});
  const { syncCommit: _sc, ...params } = o.params ?? P();
  const deps: BootDeps = {
    params, databaseUrl: protocolUrl('app', o.proxy), connectionEnv: {}, appPool, events: cap.events, clock: systemClock,
    host: { hostname: os.hostname(), pid: process.pid },
    handlers: o.handlers ?? (() => undefined),
    registerJobs: async () => {},
    exit: () => {},
    seams: { pollMs: 100 },
    shutdownGraceSeconds: 6,
  };
  let w: WorkerProcess | undefined;
  cleanups.push(async () => { if (w) await w.shutdown(0, 'cleanup'); else await appPool.end().catch(() => undefined); });
  return { cap, appPool, run: async () => { w = await bootWorker(deps); return w; } };
}
async function openGate(w: WorkerProcess): Promise<void> {
  const rt = w.runtime;
  await expect.poll(() => rt.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await rt.sweep.runOnce(); } catch { /* varredura agendada em curso */ } return rt.gate.isOpen(); }, { timeout: 10_000, interval: 100 }).toBe(true);
}
const readyOf = (w: WorkerProcess) => w.readiness();

describe('TH1 — prontidão com o worker real (boot, normal, banco indisponível, drenagem)', () => {
  it('boot: 503 gate_closed; normal: 200 depois da primeira unidade com sucesso e portão aberto', async () => {
    const b = boot();
    const w = await b.run();
    const s = await server(() => w.readiness());
    expect(readyOf(w)).toEqual({ ready: false, reason: 'gate_closed' }); // janela de boot
    expect(await get(s.port, '/ready')).toMatchObject({ status: 503, body: { status: 'unavailable', reason: 'gate_closed' } });
    expect(await get(s.port, '/live')).toMatchObject({ status: 200 });
    await openGate(w);
    await expect.poll(() => readyOf(w), { timeout: 15_000, interval: 50 }).toEqual({ ready: true });
    expect(w.runtime.envelope.dbStatus()).toBe('ok');
    expect(await get(s.port, '/ready')).toEqual({ status: 200, body: { status: 'ok' }, type: 'application/json; charset=utf-8' });
  }, 40_000);

  it('banco indisponível → 503 (db_unavailable ou gate_closed), nunca 200; banco de volta → 200 de novo', async () => {
    let down = false;
    const px = await proxy({
      onClientMessage: async () => { if (down) await new Promise(() => undefined); return 'pass' as const; },
      onCancel: () => 'drop',
    });
    const b = boot({ proxy: px });
    const w = await b.run();
    const s = await server(() => w.readiness());
    await openGate(w);
    await expect.poll(() => readyOf(w).ready, { timeout: 15_000, interval: 50 }).toBe(true);
    down = true;
    const seen = new Set<string>();
    await expect.poll(() => { const r = readyOf(w); if (!r.ready) seen.add(r.reason); return w.runtime.envelope.dbStatus(); }, { timeout: 15_000, interval: 20 }).toBe('failed');
    const r = await get(s.port, '/ready');
    expect(r.status).toBe(503);
    expect(['db_unavailable', 'gate_closed']).toContain((r.body as { reason: string }).reason);
    process.stdout.write(`TH1 banco indisponível: motivos vistos ${JSON.stringify([...seen])}\n`);
    down = false;
    await openGate(w);
    await expect.poll(() => readyOf(w), { timeout: 30_000, interval: 50 }).toEqual({ ready: true });
    expect(await get(s.port, '/ready')).toMatchObject({ status: 200 });
  }, 90_000);

  it('drenagem: desde o início do encerramento /ready 503 shutting_down e /live 200, até a saída', async () => {
    let release!: () => void;
    const until = new Promise<void>((r) => { release = r; });
    const b = boot({ handlers: (t) => (t === 's02.g6_hold' ? async () => { await until; } : undefined) });
    const w = await b.run();
    const s = await server(() => w.readiness());
    await openGate(w);
    const id = await insertJob(admin, { type: 's02.g6_hold' });
    await expect.poll(async () => (await admin.query("SELECT status FROM jobs WHERE id = $1", [id])).rows[0].status, { timeout: 15_000, interval: 50 }).toBe('running');
    await expect.poll(() => readyOf(w).ready, { timeout: 15_000, interval: 50 }).toBe(true);
    const done = w.shutdown(0, 'test');
    expect(readyOf(w)).toEqual({ ready: false, reason: 'shutting_down' }); // síncrono: já no início
    for (let i = 0; i < 5; i++) {
      expect(await get(s.port, '/ready')).toMatchObject({ status: 503, body: { status: 'unavailable', reason: 'shutting_down' } });
      expect(await get(s.port, '/live')).toMatchObject({ status: 200, body: { status: 'ok' } });
      await new Promise((r) => setTimeout(r, 100));
    }
    release();
    expect(await done).toBe(0);
    expect(readyOf(w)).toEqual({ ready: false, reason: 'shutting_down' });
  }, 40_000);

  it('nenhuma conexão adicional: rajada de /ready e /live sem conexão nova no proxy e sem empréstimo novo dos pools', async () => {
    let conns = 0;
    const px = await proxy({ onConnection: () => { conns++; } });
    const b = boot({ proxy: px });
    const w = await b.run();
    const s = await server(() => w.readiness());
    await openGate(w);
    await expect.poll(() => readyOf(w).ready, { timeout: 15_000, interval: 50 }).toBe(true);
    // pausa o laço e a manutenção para que só o health rode durante a medição
    await Promise.all([w.runtime.loop.stop(), w.runtime.maintenance.stop()]);
    w.runtime.sweep.stop();
    await new Promise((r) => setTimeout(r, 1500)); // batimento/varredura em voo terminam
    const before = { conns, app: b.appPool.totalCount };
    for (let i = 0; i < 100; i++) { await get(s.port, '/ready'); await get(s.port, '/live'); }
    expect({ conns, app: b.appPool.totalCount }).toEqual(before);
  }, 40_000);
});
