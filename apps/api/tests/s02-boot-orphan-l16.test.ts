/**
 * S0.2 PR 2c-2, F4 — L16 / TY3 (l4) por processo: worker real como processo filho, todas as conexões pelo proxy de teste, que segura o
 * `COMMIT` da primeira sonda, descarta o CancelRequest e retém as conexões de verificação (órfão não confirmado; o
 * portão fica fechado: nenhum claim, sonda ou recuperação depois dele). Critério revisto no PR 3, G7 (D-G7-1): nenhuma
 * unidade começa depois da entrada do órfão; a escrita de uma unidade iniciada antes pode confirmar depois.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { heldProbeProxy } from './support/worker-orphan.js';
import { createWorkerDb, dbUrl, events, spawnWorker, withDb, writes, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_f4l_test';
let admin: pg.Client;

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

describe('L16 — conjunto de órfãos não vazio por mais que TTL + G', () => {
  it('worker.orphan_unresolved com as identidades e saída 1; nenhum claim nem escrita do protocolo depois do órfão', async () => {
    const h = await heldProbeProxy();
    let w: WorkerChild | undefined;
    try {
      w = spawnWorker({ DATABASE_URL: dbUrl(DB, h.proxy) });
      await w.waitFor((l) => l.event === 'worker.boot', 30_000);
      await expect.poll(() => h.held(), { timeout: 60_000, interval: 200 }).toBe(true); // primeira sonda, depois da varredura limpa
      const heldAt = Date.now();
      await w.waitFor((l) => l.event === 'worker.containment_cancel', 10_000);
      // PR 3, G7 (D-G7-1): o órfão entra no conjunto (e o portão fecha) cerca de QT depois do COMMIT preso, antes do
      // worker.containment_cancel (que vem depois de mais CA). Uma unidade que passou pelo portão antes disso pode
      // confirmar depois (permitido; corrida reproduzida em s02-l16-race.test.ts). O critério é "nenhuma unidade começa
      // depois da entrada do órfão": BEGIN contados a partir daqui, e escritas contadas depois de as unidades em voo
      // terminarem (nenhuma sessão tfp1: com transação aberta além das consultas da varredura).
      const cancelSeenAt = Date.now();
      await expect.poll(async () => (await admin.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND application_name LIKE 'tfp1:%' AND xact_start IS NOT NULL AND query NOT ILIKE '%pg_stat_activity%'",
        [DB])).rows[0].n, { timeout: 10_000, interval: 50 }).toBe(0);
      await withDb(DB, (c) => c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}')"));
      const writesBefore = (await writes(DB)).filter((x) => x.app.startsWith('tfp1:')).length;
      const r = await w.exited;
      expect(r.code).toBe(1);
      expect(Date.now() - heldAt).toBeGreaterThanOrEqual(35_000 - 1000); // TTL + G = 35 s
      const ev = events(w, 'worker.orphan_unresolved');
      expect(ev).toHaveLength(1);
      expect(ev[0].orphans).toEqual([expect.objectContaining({ channel: 'probe', pid: expect.any(Number), bs: expect.stringMatching(/\+00$/) })]);
      expect(events(w, 'worker.shutdown')[0]).toMatchObject({ reason: 'orphan_unresolved', requested: 1 });
      expect(events(w, 'worker.stopped')[0]).toMatchObject({ code: 1 });
      expect(h.claimsAfterHold()).toBe(0);
      expect(h.beginsAfter(cancelSeenAt)).toBe(0); // nenhuma unidade começa depois da entrada do órfão
      expect((await writes(DB)).filter((x) => x.app.startsWith('tfp1:')).length).toBe(writesBefore);
      // o job inserido e o da agenda (enfileirado pela manutenção, fora do protocolo) continuam na fila
      const st = (await withDb(DB, (c) => c.query("SELECT status, attempts FROM jobs WHERE type = 'jobs.cleanup'"))).rows;
      expect(st.length).toBeGreaterThanOrEqual(1);
      expect(st.every((x) => x.status === 'queued' && x.attempts === 0)).toBe(true);
    } finally { w?.kill(); await w?.exited; h.release(); await h.proxy.close(); }
  }, 150_000);
});
