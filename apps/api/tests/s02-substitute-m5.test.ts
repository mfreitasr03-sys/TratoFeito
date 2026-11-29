/**
 * S0.2 PR 2c-2, F5 — TY3 (m5) por processo: morte do processo com `COMMIT` preso.
 *
 * O primeiro worker (produção, pelo proxy que descarta o CancelRequest e mantém o lado do servidor) fica com o `COMMIT`
 * do claim preso em `pg_sleep` e é morto por SIGKILL. O substituto (varredura com o predicado `PgSleep`, parâmetros
 * reduzidos: QT 600 ms, A_t 1,6 s) começa em pausa, vê o órfão, termina-o depois de A_t (antes do ST do primeiro, 15 s:
 * o término é da varredura, não do servidor), não escreve nada enquanto ele existe e só depois de uma varredura limpa
 * roda a sonda e retoma os claims. Invariantes: identidade (só a sessão presa é terminada; as ociosas do primeiro
 * continuam), posse (o claim preso nunca confirmou; o job é reivindicado pelo substituto com uma tentativa) e nenhuma
 * execução duplicada.
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminClient } from './support/s02-db.js';
import { createSubstituteDb, expectSingleExecution, runSubstitution } from './support/worker-substitute.js';
import { events, timedWrites, withDb } from './support/worker-process.js';

const DB = 'tratofeito_s02_f5m5_test';
let admin: pg.Client;

beforeAll(async () => { admin = await adminClient(); await createSubstituteDb(admin, DB); }, 120_000);
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

describe('TY3 (m5) — substituto depois de SIGKILL com COMMIT preso', () => {
  it('pausa de boot, órfão visto e terminado depois de A_t, nenhuma escrita enquanto existe, depois sonda, retomada e execução única', async () => {
    await withDb(DB, (c) => c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}')"));
    const sc = await runSubstitution(DB, { WORKER_LOCK_TIMEOUT_MS: '1000', WORKER_STATEMENT_TIMEOUT_MS: '15000' }, {});
    try {
      const subBoot = await sc.sub.waitFor((l) => l.event === 'worker.boot', 30_000);
      expect(subBoot.worker_id).not.toBe(sc.firstId);
      expect((await sc.sub.waitFor((l) => l.event === 'worker.claim_pause', 10_000)).reason).toBe('boot');
      const goneAt = await sc.gone();
      const age = goneAt - sc.stuck.startedAt;
      expect(age).toBeGreaterThanOrEqual(1600); // A_t do substituto = QT + B_c
      expect(age).toBeLessThan(15_000); // antes do statement_timeout do primeiro: terminado pela varredura
      console.log(`F5-m5: idade do órfão no término ${age} ms; substituto iniciado ${sc.subSpawnedAt - sc.stuck.startedAt} ms depois do COMMIT preso`);
      expect(await sc.firstSessions()).toBeGreaterThan(0); // as outras sessões do primeiro (ociosas) não foram terminadas
      // retomada: sonda (a) e claims só depois de uma varredura limpa
      await sc.sub.waitFor((l) => l.event === 'worker.claim_resume', 60_000);
      // PR 3 (G7): as agendas vencidas são enfileiradas pelo schedules_enqueue (unidade da manutenção, com o portão) só
      // depois da retomada; sem esperar por ele, a espera abaixo podia terminar antes e a leitura seguinte encontrar um job
      // recém-enfileirado. Espera-se primeiro que nenhuma agenda habilitada continue sem enfileiramento.
      await expect.poll(async () => (await withDb(DB, (c) => c.query('SELECT count(*)::int AS n FROM job_schedules WHERE enabled AND last_enqueued_at IS NULL'))).rows[0].n, { timeout: 60_000, interval: 250 }).toBe(0);
      await expect.poll(async () => (await withDb(DB, (c) => c.query("SELECT count(*)::int AS n FROM jobs WHERE status <> 'succeeded'"))).rows[0].n, { timeout: 30_000, interval: 250 }).toBe(0);
      const subApp = `tfp1:${subBoot.worker_id as string}`;
      const subWrites = (await timedWrites(DB)).filter((w) => w.app === subApp);
      expect(subWrites.length).toBeGreaterThan(0);
      expect(subWrites.every((w) => w.at > goneAt)).toBe(true); // nenhuma escrita (sonda, claim, recuperação) enquanto o órfão existia
      // a sonda vem antes do primeiro claim. PR 3 (G3, D3-7): a manutenção (job_schedules, INSERT em jobs) também começa
      // com o portão aberto e pode escrever antes da sonda; a ordem exigida é a da sonda antes do claim (UPDATE em jobs)
      const firstProbe = subWrites.findIndex((w) => w.table_name === 'worker_commit_probe');
      const firstClaim = subWrites.findIndex((w) => w.table_name === 'jobs' && w.operation === 'UPDATE');
      expect(firstProbe).toBeGreaterThanOrEqual(0);
      expect(firstClaim).toBeGreaterThan(firstProbe);
      await expectSingleExecution(DB, sc);
      expect(events(sc.sub, 'worker.orphan_unresolved')).toEqual([]);
      sc.sub.signal('SIGTERM');
      expect((await sc.sub.exited).code).toBe(0);
    } finally { await sc.close(); }
  }, 240_000);
});
