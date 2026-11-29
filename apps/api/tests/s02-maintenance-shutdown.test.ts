/**
 * S0.2 PR 3 (G7, P2-1) — SIGTERM durante um passo da manutenção, por processo (`src/worker.ts` real, banco descartável,
 * todas as conexões pelo proxy de teste).
 *
 * O proxy segura a primeira instrução da recuperação (1º passo do ciclo, com o portão aberto). O teste manda SIGTERM,
 * espera o `worker.shutdown` e solta a instrução. Esperado: a recuperação termina normalmente (`COMMIT` dela depois da
 * soltura); nenhum passo seguinte do ciclo começa (`orphan_release`, `schedules_enqueue`, `probe_cleanup`) e nenhuma
 * recuperação nova; saída 0 pela ordem do encerramento (sem `worker.shutdown_deadline`), dentro de T.
 * ST maior que o dos outros testes de processo (1000 ms; R-SG exige SG ≥ ST/1000 + 5) para a instrução segura ficar abaixo do QT (1200 ms).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { ORPHAN_RUNS_SELECT_SKIP_SQL } from '../src/worker/bodies/run-orphans.js';
import { PROBE_CLEANUP_SQL, RECOVERY_RA_SQL, SCHEDULES_ENQUEUE_SQL } from '../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, spawnWorker, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_g7m_test';
const SG = 6;
// T = SG + LT + HBQ + LT com os parâmetros dos testes de processo (LT 200, HBQ 1000)
const T_MS = SG * 1000 + 200 + 1000 + 200;
let admin: pg.Client;
const children: WorkerChild[] = [];
const proxies: PgProxy[] = [];

beforeAll(async () => { admin = await adminClient(); await createWorkerDb(admin, DB); }, 120_000);
afterEach(async () => {
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  for (const p of proxies.splice(0)) await p.close().catch(() => undefined);
});
afterAll(async () => { await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`); await admin.end(); }, 60_000);

it('SIGTERM durante a recuperação: o passo termina, nenhum passo seguinte começa, saída 0 dentro de T', async () => {
  const later = [ORPHAN_RUNS_SELECT_SKIP_SQL, SCHEDULES_ENQUEUE_SQL, PROBE_CLEANUP_SQL, RECOVERY_RA_SQL];
  const seen: { sql: string; at: number }[] = [];
  let heldConn: number | undefined;
  let commitAfterRelease = false;
  let releasedAt = Infinity;
  let arrived!: () => void;
  const atStatement = new Promise<void>((r) => { arrived = r; });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const px = await startPgProxy(testDbTarget(), {
    onClientMessage: async (conn, _m, text) => {
      if (text !== undefined && later.includes(text)) seen.push({ sql: text.slice(0, 40), at: Date.now() });
      if (heldConn === undefined && text === RECOVERY_RA_SQL) { heldConn = conn.id; arrived(); await released; }
      else if (conn.id === heldConn && text === 'COMMIT' && Date.now() >= releasedAt) commitAfterRelease = true;
      return 'pass' as const;
    },
  });
  proxies.push(px);
  const w = spawnWorker({ DATABASE_URL: dbUrl(DB, px), SHUTDOWN_GRACE_SECONDS: String(SG), WORKER_STATEMENT_TIMEOUT_MS: '1000' });
  children.push(w);
  await w.waitFor((l) => l.event === 'worker.boot', 60_000);
  // a recuperação só roda com o portão aberto (depois da janela de boot e de uma varredura limpa)
  await Promise.race([atStatement, w.exited.then(() => { throw new Error(`saiu antes: ${w.stderr()}`); })]);
  const sigtermAt = Date.now();
  w.signal('SIGTERM');
  await w.waitFor((l) => l.event === 'worker.shutdown', 5000);
  await new Promise((r) => setTimeout(r, 150)); // o drain já pediu a parada da manutenção e espera o passo
  releasedAt = Date.now();
  release();
  const { code } = await w.exited;
  const elapsed = Date.now() - sigtermAt;
  const after = seen.filter((s) => s.at > sigtermAt);
  process.stdout.write(`P2-1: instruções da manutenção depois do SIGTERM ${JSON.stringify(after.map((s) => s.sql))}; COMMIT da recuperação depois da soltura ${commitAfterRelease}; saída ${code} em ${elapsed} ms (T = ${T_MS} ms)\n`);
  expect(commitAfterRelease).toBe(true); // o passo em andamento terminou normalmente
  expect(after).toEqual([]); // nenhum passo seguinte nem recuperação nova
  expect(code).toBe(0);
  expect(elapsed).toBeLessThan(T_MS);
  expect(w.lines.filter((l) => l.event === 'worker.shutdown_deadline')).toEqual([]);
  const order = ['worker.shutdown', 'worker.stopped'].map((e) => w.lines.findIndex((l) => l.event === e));
  expect(order[0]).toBeGreaterThanOrEqual(0);
  expect(order[0]).toBeLessThan(order[1]);
}, 150_000);
