/**
 * S0.2 PR 2c-2, F4 — SIGTERM com órfão por processo: worker real como processo filho, todas as conexões pelo proxy de teste, que segura o
 * `COMMIT` da primeira sonda, descarta o CancelRequest e retém as conexões de verificação (órfão não confirmado; o
 * portão fica fechado: nenhum claim, sonda ou recuperação depois dele).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { heldProbeProxy } from './support/worker-orphan.js';
import { createWorkerDb, dbUrl, events, spawnWorker, withDb, writes, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_f4s_test';
let admin: pg.Client;

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

describe('SIGTERM com órfão não confirmado', () => {
  it('encerramento do PR 2c com a contenção esperada → saída 1 (worker.stopped com o órfão), antes do teto', async () => {
    const h = await heldProbeProxy();
    let w: WorkerChild | undefined;
    try {
      w = spawnWorker({ DATABASE_URL: dbUrl(DB, h.proxy) });
      await w.waitFor((l) => l.event === 'worker.boot', 30_000);
      await expect.poll(() => h.held(), { timeout: 60_000, interval: 200 }).toBe(true);
      await w.waitFor((l) => l.event === 'worker.containment_cancel', 10_000);
      const t0 = Date.now();
      w.signal('SIGTERM');
      const r = await w.exited;
      expect(r.code).toBe(1);
      expect(Date.now() - t0).toBeLessThan(20_000);
      expect(events(w, 'worker.shutdown')[0]).toMatchObject({ reason: 'SIGTERM', requested: 0 });
      expect(events(w, 'worker.stopped')[0]).toMatchObject({ code: 1, orphans: 1 });
      expect(events(w, 'worker.shutdown_deadline')).toEqual([]); // PR 3 (G5): o timer substitui o teto
      expect(h.claimsAfterHold()).toBe(0);
    } finally { w?.kill(); await w?.exited; h.release(); await h.proxy.close(); }
  }, 150_000);
});
