/**
 * S0.2 PR 3 (G6) — health HTTP por processo (`src/worker.ts` real, banco descartável, porta real escolhida livre):
 *
 * - ligado: `worker.health_listening` antes do `worker.boot`; socket em escuta em 0.0.0.0 no próprio processo; `/live`
 *   200 desde o início; `/ready` 503 no boot e 200 depois; SIGTERM gracioso → saída 0 e porta liberada;
 * - desligado (`WORKER_HEALTH_PORT` vazio): nenhum socket em escuta, nenhum evento de health;
 * - porta ocupada (G6-C(i)): `worker.health_error` e saída 1, sem `worker.boot` e sem claim;
 * - timer G5: handler preso → durante a drenagem `/live` 200 e `/ready` 503 `shutting_down`; saída 1 pelo
 *   `worker.shutdown_deadline`; porta liberada.
 */
import { execFileSync } from 'node:child_process';
import net from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, spawnWorker, withDb, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_g6_test';
let admin: pg.Client;
const children: WorkerChild[] = [];
const lockers: pg.Client[] = [];
const blockers: net.Server[] = [];
const SG = '6';

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterEach(async () => {
  for (const l of lockers.splice(0)) await l.end().catch(() => undefined);
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  for (const b of blockers.splice(0)) await new Promise((r) => b.close(() => r(undefined)));
  await withDb(DB, (c) => c.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs')).catch(() => undefined);
});
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

const ev = (w: WorkerChild, name: string) => w.lines.filter((l) => l.event === name);
const idx = (w: WorkerChild, name: string) => w.lines.findIndex((l) => l.event === name);

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '0.0.0.0', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
/** A porta pode ser aberta de novo (nenhum processo a segura). */
async function canBind(port: number): Promise<boolean> {
  const s = net.createServer();
  const ok = await new Promise<boolean>((r) => { s.once('error', () => r(false)); s.listen(port, '0.0.0.0', () => r(true)); });
  if (ok) await new Promise<void>((r) => s.close(() => r()));
  return ok;
}
/** Sockets TCP em escuta do processo (lsof), como `endereço:porta`. */
function listening(pid: number): string[] {
  try {
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-nP', '-Fn'], { encoding: 'utf8' });
    return out.split('\n').filter((l) => l.startsWith('n')).map((l) => l.slice(1));
  } catch { return []; } // lsof sai com 1 quando não há nenhum
}
async function get(port: number, path: string): Promise<{ status: number; body: { status: string; reason?: string } }> {
  const r = await fetch(`http://127.0.0.1:${port}${path}`);
  return { status: r.status, body: (await r.json()) as { status: string; reason?: string } };
}

describe('health por processo (G6)', () => {
  it('ligado: escuta antes do boot em 0.0.0.0; /live 200; /ready 503 → 200; SIGTERM → 0; porta liberada', async () => {
    const port = await freePort();
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG, WORKER_HEALTH_PORT: String(port) });
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.health_listening', 60_000);
    expect(ev(w, 'worker.health_listening')[0]).toMatchObject({ host: '0.0.0.0', port });
    expect(listening(w.child.pid!)).toEqual([`*:${port}`]);
    expect(await get(port, '/live')).toEqual({ status: 200, body: { status: 'ok' } });
    const early = await get(port, '/ready');
    expect(early.status).toBe(503);
    expect(['starting', 'gate_closed', 'db_unknown']).toContain(early.body.reason);
    await w.waitFor((l) => l.event === 'worker.boot', 60_000);
    expect(idx(w, 'worker.health_listening')).toBeLessThan(idx(w, 'worker.boot'));
    const tBoot = Date.now();
    await expect.poll(async () => (await get(port, '/ready')).status, { timeout: 60_000, interval: 200 }).toBe(200);
    const toReady = Date.now() - tBoot;
    const pauseEvents = w.lines.filter((l) => /claim_pause|claim_resume|sweep/.test(String(l.event))).map((l) => `${String(l.event)}@${Number(l.time) - Number(ev(w, 'worker.boot')[0].time)}`);
    expect(await get(port, '/ready')).toEqual({ status: 200, body: { status: 'ok' } });
    expect((await fetch(`http://127.0.0.1:${port}/x`)).status).toBe(404);
    w.child.kill('SIGTERM');
    const { code } = await w.exited;
    expect(code).toBe(0);
    expect(await canBind(port)).toBe(true);
    process.stdout.write(`G6 ligado: early=${early.body.reason}; boot→200 em ${toReady} ms; ${JSON.stringify(pauseEvents)}; saída ${code}\n`);
  }, 120_000);

  it('desligado (WORKER_HEALTH_PORT vazio): nenhum socket em escuta, nenhum evento de health; SIGTERM → 0', async () => {
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG, WORKER_HEALTH_PORT: '' });
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.boot', 60_000);
    await new Promise((r) => setTimeout(r, 500));
    expect(listening(w.child.pid!)).toEqual([]);
    expect(w.lines.filter((l) => String(l.event).startsWith('worker.health'))).toEqual([]);
    w.child.kill('SIGTERM');
    expect((await w.exited).code).toBe(0);
  }, 120_000);

  it('porta ocupada (G6-C(i)): worker.health_error e saída 1 antes do boot e de qualquer claim', async () => {
    const port = await freePort();
    const b = net.createServer();
    await new Promise<void>((r) => b.listen(port, '0.0.0.0', () => r()));
    blockers.push(b);
    const id = await withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('jobs.cleanup', '{}', now() - interval '1 second') RETURNING id")).rows[0].id as string);
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG, WORKER_HEALTH_PORT: String(port) });
    children.push(w);
    expect((await w.exited).code).toBe(1);
    expect(ev(w, 'worker.health_error')[0]).toMatchObject({ phase: 'listen', port, code: 'EADDRINUSE' });
    expect(idx(w, 'worker.boot')).toBe(-1);
    expect(w.stderr()).toContain('boot interrompido (health)');
    const job = (await withDb(DB, (c) => c.query('SELECT status, attempts, lease_token FROM jobs WHERE id = $1', [id]))).rows[0];
    expect(job).toEqual({ status: 'queued', attempts: 0, lease_token: null });
  }, 120_000);

  it('timer G5: handler preso → /live 200 e /ready 503 shutting_down na drenagem; saída 1 pelo prazo total; porta liberada', async () => {
    const port = await freePort();
    const w = spawnWorker({ DATABASE_URL: dbUrl(DB), SHUTDOWN_GRACE_SECONDS: SG, WORKER_HEALTH_PORT: String(port) });
    children.push(w);
    await w.waitFor((l) => l.event === 'worker.boot', 60_000);
    // `jobs.cleanup` preso numa linha travada pelo teste (o mesmo caso do TG1 por processo, G4)
    const locker = new pg.Client({ connectionString: dbUrl(DB), application_name: 'tf_test_g6_lock' });
    await locker.connect(); lockers.push(locker);
    const old = (await locker.query("INSERT INTO jobs (type, status, finished_at) VALUES ('s02.g6_old', 'succeeded', now() - interval '30 days') RETURNING id")).rows[0].id;
    await locker.query('BEGIN');
    await locker.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [old]);
    const id = await withDb(DB, async (c) => (await c.query("INSERT INTO jobs (type, payload, run_at) VALUES ('jobs.cleanup', '{}', now() - interval '1 second') RETURNING id")).rows[0].id as string);
    await expect.poll(async () => (await withDb(DB, (c) => c.query("SELECT claimed_at < locked_at AS started FROM jobs WHERE id = $1 AND status = 'running'", [id]))).rows[0]?.started ?? false,
      { timeout: 60_000, interval: 200 }).toBe(true);
    w.child.kill('SIGTERM');
    await w.waitFor((l) => l.event === 'worker.shutdown', 10_000);
    const during: { live: number; ready: number; reason?: string }[] = [];
    for (let i = 0; i < 10; i++) {
      const [l, r] = await Promise.all([get(port, '/live'), get(port, '/ready')]);
      during.push({ live: l.status, ready: r.status, reason: r.body.reason });
      await new Promise((res) => setTimeout(res, 300));
    }
    expect(during.every((d) => d.live === 200 && d.ready === 503 && d.reason === 'shutting_down')).toBe(true);
    const { code } = await w.exited;
    expect(code).toBe(1);
    expect(ev(w, 'worker.shutdown_deadline')).toHaveLength(1);
    expect(await canBind(port)).toBe(true);
    process.stdout.write(`G6 timer: ${during.length} amostras na drenagem; saída ${code}\n`);
  }, 120_000);
});
