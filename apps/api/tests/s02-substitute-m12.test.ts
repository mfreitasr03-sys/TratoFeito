/**
 * S0.2 PR 2c-2, F5 — TY3 (m12) por processo: reinício rápido com órfão de menos de QT.
 *
 * Como no (m5), o primeiro worker fica com o `COMMIT` do claim preso e é morto por SIGKILL; aqui o substituto tem
 * QT = 5 s e A_t = 10 s (LT 1000, ST 4000) e começa logo depois da morte, com o órfão ainda mais novo que QT. Durante
 * toda a janela de boot o portão fica fechado (o órfão não é terminado: idade < A_t) e nada é escrito; ao fim da janela
 * o órfão é tratado pela regra normal — terminado pela varredura seguinte, depois de A_t e antes do ST do primeiro
 * (50 s) — e só então há sonda e claims. Parâmetros do primeiro: TTL 60, G 60, LT 1000, ST 50000, BT 50 (válidos pelo PR 4;
 * até o PR 3, G 10: com ST 50 s, R-BT exige BT ≥ 50 e C2 exige BT + 50 < TTL + G, impossível com TTL + G = 70; G 60 dá 120.
 * O primeiro worker morre com o claim sem confirmar, então TTL e G dele não entram no cenário; PR 4, H1, D4-3).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { createSubstituteDb, expectSingleExecution, runSubstitution } from './support/worker-substitute.js';
import { timedWrites, withDb } from './support/worker-process.js';

const DB = 'tratofeito_s02_f5m12_test';
const SUB_QT_MS = 5000;
const SUB_AT_MS = 10_000;
const FIRST_ST_MS = 50_000;
let admin: pg.Client;

beforeAll(async () => { admin = await adminClient(); await createSubstituteDb(admin, DB); }, 120_000);
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

describe('TY3 (m12) — reinício rápido com órfão de menos de QT', () => {
  it('janela de boot com portão fechado e nada escrito; término depois de A_t pela regra normal; só então sonda, claims e execução única', async () => {
    await withDb(DB, (c) => c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}')"));
    const sc = await runSubstitution(DB,
      { JOB_LEASE_SECONDS: '60', JOB_RECOVERY_GRACE_SECONDS: '60', WORKER_LOCK_TIMEOUT_MS: '1000', WORKER_STATEMENT_TIMEOUT_MS: String(FIRST_ST_MS),
        SHUTDOWN_GRACE_SECONDS: '60', // PR 3 (D3-7): R-SG exige SG ≥ ST/1000 + 5 = 55; o primeiro worker morre por SIGKILL
        BATCH_TX_MAX_SECONDS: '50' }, // PR 4 (H1, D4-3): R-BT (BT ≥ 50) e C2 (50 + 50 < 60 + 60)
      { WORKER_LOCK_TIMEOUT_MS: '1000', WORKER_STATEMENT_TIMEOUT_MS: '4000' });
    try {
      expect(sc.subSpawnedAt - sc.stuck.startedAt).toBeLessThan(SUB_QT_MS); // o substituto começa com o órfão mais novo que QT
      const subBoot = await sc.sub.waitFor((l) => l.event === 'worker.boot', 30_000);
      const subApp = `tfp1:${subBoot.worker_id as string}`;
      const bootSeenAt = Date.now();
      // fim da janela (QT a partir do boot) com o órfão vivo e sem nenhuma escrita do substituto
      await new Promise((r) => setTimeout(r, SUB_QT_MS + 1000));
      const alive = await withDb(DB, (c) => c.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [sc.stuck.pid]));
      expect(alive.rowCount).toBe(1);
      expect((await timedWrites(DB)).filter((w) => w.app === subApp)).toEqual([]);
      const goneAt = await sc.gone();
      const age = goneAt - sc.stuck.startedAt;
      console.log(`F5-m12: substituto iniciado ${sc.subSpawnedAt - sc.stuck.startedAt} ms depois do COMMIT preso; término com idade ${age} ms, ${goneAt - bootSeenAt} ms depois do boot`);
      expect(age).toBeGreaterThanOrEqual(SUB_AT_MS);
      expect(age).toBeLessThan(FIRST_ST_MS); // terminado pela varredura, não pelo statement_timeout
      expect(goneAt - bootSeenAt).toBeGreaterThan(SUB_QT_MS); // depois da janela
      expect(await sc.firstSessions()).toBeGreaterThan(0);
      await sc.sub.waitFor((l) => l.event === 'worker.claim_resume', 90_000);
      await expect.poll(async () => (await withDb(DB, (c) => c.query("SELECT count(*)::int AS n FROM jobs WHERE status <> 'succeeded'"))).rows[0].n, { timeout: 30_000, interval: 250 }).toBe(0);
      const subWrites = (await timedWrites(DB)).filter((w) => w.app === subApp);
      expect(subWrites.every((w) => w.at > goneAt)).toBe(true);
      // a sonda vem antes do primeiro claim. PR 3 (G3, D3-7): a manutenção (job_schedules, INSERT em jobs) também começa
      // com o portão aberto e pode escrever antes da sonda; a ordem exigida é a da sonda antes do claim (UPDATE em jobs)
      const firstProbe = subWrites.findIndex((w) => w.table_name === 'worker_commit_probe');
      const firstClaim = subWrites.findIndex((w) => w.table_name === 'jobs' && w.operation === 'UPDATE');
      expect(firstProbe).toBeGreaterThanOrEqual(0);
      expect(firstClaim).toBeGreaterThan(firstProbe);
      await expectSingleExecution(DB, sc);
      sc.sub.signal('SIGTERM');
      expect((await sc.sub.exited).code).toBe(0);
    } finally { await sc.close(); }
  }, 360_000);
});
