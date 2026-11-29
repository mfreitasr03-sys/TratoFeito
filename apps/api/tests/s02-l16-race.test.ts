/**
 * S0.2 PR 3 (G7, decisão D-G7-1) — corrida do L16, reproduzida de forma determinística no próprio processo
 * (`bootWorker` real, todas as conexões pelo proxy de teste).
 *
 * O órfão entra no conjunto (e o portão fecha) no passo 1 da contenção, cerca de QT depois do `COMMIT` preso. Uma
 * unidade da manutenção que passou pelo portão antes disso pode confirmar depois: a SA proíbe trabalho **novo** com o
 * órfão no conjunto (SYSTEM_ARCHITECTURE §3.4, "Portão de trabalho novo"), não o término do que já começou. Por isso o
 * critério do L16 é "nenhuma unidade começa depois da entrada do órfão", não "nenhuma escrita depois de uma leitura".
 *
 * Aqui o proxy segura a instrução do `schedules_enqueue` já iniciado (BEGIN enviado, portão aberto), o teste põe um
 * órfão no conjunto, solta a instrução e confere: (1) a escrita da unidade em voo aparece depois da entrada do órfão
 * (a corrida acontece e é permitida); (2) nenhuma unidade começa (`BEGIN`) depois disso, durante vários ciclos da
 * manutenção. A mutação G3-M8 (passos sem o portão) faz (2) falhar.
 */
import os from 'node:os';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { systemClock } from '../src/shared/clock.js';
import { OPEN_MODE_A } from '../src/worker/protocol/envelope.js';
import { bootWorker, type BootDeps, type WorkerProcess } from '../src/worker/protocol/runtime/boot.js';
import { SCHEDULES_ENQUEUE_SQL } from '../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { captureEvents, protocolUrl, smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';

const SCHEDULE = 's02.g7_race';
let admin: pg.Client;
const cleanups: (() => Promise<unknown>)[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) await f().catch(() => undefined);
  await admin.query('DELETE FROM job_schedules WHERE name = $1', [SCHEDULE]);
  await admin.query("DELETE FROM jobs WHERE dedup_key = 'schedule:' || $1", [SCHEDULE]);
});

it('unidade da manutenção iniciada antes do órfão confirma depois dele; nenhuma unidade começa depois da entrada do órfão', async () => {
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  // a única agenda vencida é a deste teste: as outras ficam com last_enqueued_at no futuro até o fim (restaurado depois)
  const saved = (await admin.query('SELECT name, last_enqueued_at FROM job_schedules WHERE name <> $1', [SCHEDULE])).rows as { name: string; last_enqueued_at: Date | null }[];
  cleanups.push(async () => { for (const r of saved) await admin.query('UPDATE job_schedules SET last_enqueued_at = $2 WHERE name = $1', [r.name, r.last_enqueued_at]); });
  await admin.query("UPDATE job_schedules SET last_enqueued_at = clock_timestamp() + interval '1 hour' WHERE name <> $1", [SCHEDULE]);
  await admin.query("INSERT INTO job_schedules (name, type, payload, interval_seconds) VALUES ($1, 's02.g7_race', '{}', 3600)", [SCHEDULE]);

  // proxy: registra cada BEGIN de unidade (conexões tfp1:) e segura a instrução do schedules_enqueue quando armado
  const tfp1 = new Set<number>();
  const begins: number[] = [];
  let armed = true;
  let arrived!: () => void;
  const atStatement = new Promise<void>((r) => { arrived = r; });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const px: PgProxy = await startPgProxy(testDbTarget(), {
    onConnection: (conn, startup) => { if (startup.bytes.includes('tfp1:')) tfp1.add(conn.id); },
    onClientMessage: async (conn, _m, text) => {
      if (tfp1.has(conn.id) && text === OPEN_MODE_A) begins.push(Date.now());
      if (armed && text === SCHEDULES_ENQUEUE_SQL) { armed = false; arrived(); await released; }
      return 'pass' as const;
    },
  });
  cleanups.push(() => px.close());

  const cap = captureEvents();
  const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  appPool.on('error', () => {});
  const { syncCommit: _sc, ...params } = smallParams({ heartbeatSeconds: 1, leaseSeconds: 4, recoveryGraceSeconds: 1, selfFenceSeconds: 3,
    heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 700, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000 });
  const deps: BootDeps = {
    params, databaseUrl: protocolUrl('app', px), connectionEnv: {}, appPool, events: cap.events, clock: systemClock,
    host: { hostname: os.hostname(), pid: process.pid }, handlers: () => undefined, registerJobs: async () => {},
    exit: () => {}, seams: { pollMs: 100, maintenanceEveryMs: 300 }, shutdownGraceSeconds: 6,
  };
  const w: WorkerProcess = await bootWorker(deps);
  const identity = { processID: 1, secretKey: 1, pid: 1, bs: '2026-11-29 00:00:00+00' };
  cleanups.push(async () => { if (!w.runtime.orphans.isEmpty) w.runtime.orphans.confirm('probe', identity); await w.shutdown(0, 'cleanup'); });

  // portão aberto (janela de boot passada e varredura limpa): a manutenção começa a rodar os passos
  await expect.poll(() => w.runtime.gate.inBootWindow(), { timeout: 5000, interval: 50 }).toBe(false);
  await expect.poll(async () => { try { await w.runtime.sweep.runOnce(); } catch { /* varredura agendada em curso */ } return w.runtime.gate.isOpen(); },
    { timeout: 10_000, interval: 100 }).toBe(true);

  // 1. o schedules_enqueue passou pelo portão e abriu a transação; a instrução está segura no proxy
  await atStatement;
  const enqueued = async () => (await admin.query("SELECT count(*)::int AS n FROM jobs WHERE dedup_key = 'schedule:' || $1", [SCHEDULE])).rows[0].n as number;
  expect(await enqueued()).toBe(0);
  // 2. entrada do órfão: o portão fecha
  w.runtime.orphans.add('probe', identity);
  const orphanAt = Date.now();
  expect(w.runtime.gate.isOpen()).toBe(false);
  // 3. a unidade em voo continua e confirma depois da entrada do órfão (permitido: começou antes)
  release();
  await expect.poll(enqueued, { timeout: 5000, interval: 50 }).toBe(1);
  const doneAt = Date.now();
  // 4. vários ciclos da manutenção (300 ms) com o órfão no conjunto: nenhuma unidade começa
  await sleep(2500);
  const after = begins.filter((t) => t > orphanAt);
  process.stdout.write(`L16 corrida: BEGINs antes do órfão ${begins.length - after.length}; depois ${after.length}; escrita confirmada ${doneAt - orphanAt} ms depois do órfão\n`);
  expect(after).toEqual([]);
}, 60_000);
