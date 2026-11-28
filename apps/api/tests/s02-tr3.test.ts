/**
 * S0.2 PR 2c-2, F1 (achado F0-2) — TR3 (TEST_STRATEGY, linha "TR1–TR3, TR5"): um heartbeat que confirma **depois do
 * início** do (R-a) não é recuperado.
 *
 * **Limite declarado pelo TS:** a janela só é reproduzível com a forma da instrução atrasada por `pg_sleep` (como no
 * EXP-R3), não contra a instrução de produção sem gancho; a garantia de produção depende do PostgreSQL. A forma de
 * teste é derivada do texto de produção (`RECOVERY_RA_SQL`) por uma única inserção — um filtro sem correlação com
 * `pg_sleep`, que o planejador avalia uma vez antes da varredura (filtro de execução única) — de modo que o instantâneo
 * da instrução é tirado antes do batimento e a leitura das linhas acontece depois dele. Em READ COMMITTED, o
 * `FOR UPDATE` encontra a versão mais nova da linha (o batimento confirmado) e reavalia o `WHERE` nela: o lease já não
 * está vencido e a linha sai do resultado.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { RECOVERY_RA_SQL } from '../src/worker/protocol/units/sql.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { ageLease, insertJob, jobRow, unitsHarness, type UnitsHarness } from './support/units-harness.js';

const ANCHOR = "WHERE status='running'";
/** Forma de teste do (R-a): o texto de produção com o atraso inserido logo depois do `WHERE`. $3 = segundos. */
const RA_DELAYED_SQL = RECOVERY_RA_SQL.replace(ANCHOR, `${ANCHOR}\n   AND (SELECT true FROM pg_sleep($3::float8))`);

let admin: pg.Client;
let h: UnitsHarness;
const extra: pg.Client[] = [];

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
beforeEach(async () => {
  await admin.query('DELETE FROM job_prestart_evidence'); await admin.query('DELETE FROM jobs');
  h = unitsHarness({ params: smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5, heartbeatLockTimeoutMs: 300, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15 }) });
});
afterEach(async () => { for (const c of extra.splice(0)) await c.end().catch(() => {}); await h.close(); });

/** Job reivindicado, com batimento inicial confirmado e lease envelhecido além do grace (candidato da recuperação). */
async function expiredRunningJob(): Promise<{ id: string; token: string }> {
  const id = await insertJob(admin);
  const c = await runClaim({ ...h.deps, workerId: h.workerId });
  if (c.kind !== 'claimed') throw new Error(c.kind);
  expect((await runHeartbeat(h.deps, h.hb, { jobId: id, token: c.job.lease_token }, 'initial')).kind).toBe('renewed');
  await ageLease(admin, id, h.params.recoveryGraceSeconds + 60);
  return { id, token: c.job.lease_token };
}

/** Inicia o (R-a) atrasado numa sessão de teste e devolve a promessa do resultado, depois de a sessão entrar no sono. */
async function startDelayedRa(sleepS: number, sql = RA_DELAYED_SQL): Promise<{ c: pg.Client; result: Promise<pg.QueryResult> }> {
  const c = await adminClient('tf_test_tr3');
  extra.push(c);
  await c.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  const pid = (await c.query('SELECT pg_backend_pid() AS p')).rows[0].p as number;
  const result = c.query(sql, [h.params.recoveryGraceSeconds, null, sleepS]);
  await expect.poll(async () => (await admin.query("SELECT wait_event FROM pg_stat_activity WHERE pid = $1", [pid])).rows[0]?.wait_event, { timeout: 5000, interval: 25 }).toBe('PgSleep');
  return { c, result };
}

describe('TR3 — heartbeat confirmado depois do início do (R-a) não é recuperado (forma com pg_sleep)', () => {
  it('a forma de teste é o texto de produção com uma única inserção', () => {
    expect(RECOVERY_RA_SQL.split(ANCHOR)).toHaveLength(2);
    expect(RA_DELAYED_SQL.replace(`\n   AND (SELECT true FROM pg_sleep($3::float8))`, '')).toBe(RECOVERY_RA_SQL);
  });

  it('o atraso é um filtro de execução única antes da varredura (o instantâneo da instrução precede o batimento)', async () => {
    const plan = (await admin.query(`EXPLAIN ${RA_DELAYED_SQL}`, [5, null, 0])).rows.map((x) => x['QUERY PLAN']).join('\n');
    expect(plan).toMatch(/One-Time Filter/);
    expect(plan).toMatch(/LockRows/);
  });

  it('controle: sem batimento durante o sono, o (R-a) atrasado seleciona a linha vencida', async () => {
    const { id } = await expiredRunningJob();
    const { c, result } = await startDelayedRa(1);
    const rows = (await result).rows;
    await c.query('ROLLBACK');
    expect(rows.map((x) => x.id)).toEqual([id]);
  });

  it('batimento regular confirmado durante o sono do (R-a): a linha não é selecionada nem recuperada; o dono segue com o lease', async () => {
    const { id, token } = await expiredRunningJob();
    const { c, result } = await startDelayedRa(1.5);
    // o (R-a) já começou (instantâneo tirado) e ainda não leu as linhas; o batimento não espera lock
    const t = Date.now();
    const beat = await runHeartbeat(h.deps, h.hb, { jobId: id, token }, 'regular');
    expect(beat.kind).toBe('renewed');
    expect(Date.now() - t).toBeLessThan(1000);
    expect((await admin.query("SELECT state FROM pg_stat_activity WHERE application_name = 'tf_test_tr3'")).rows[0]?.state).toBe('active');
    const rows = (await result).rows;
    await c.query('ROLLBACK');
    expect(rows).toEqual([]);
    expect(await jobRow(admin, id)).toMatchObject({ status: 'running', lease_token: token, attempts: 1 });
    expect(new Date((await jobRow(admin, id)).lease_expires_at).getTime()).toBeGreaterThan(Date.now());
  }, 20_000);

  it('discriminação: o mesmo cenário sem o FOR UPDATE (só o instantâneo) seleciona a linha — a exclusão vem da reavaliação da linha travada', async () => {
    const { id, token } = await expiredRunningJob();
    const noLock = RA_DELAYED_SQL.replace(' FOR UPDATE SKIP LOCKED', '');
    expect(noLock).not.toBe(RA_DELAYED_SQL);
    const { c, result } = await startDelayedRa(1.5, noLock);
    expect((await runHeartbeat(h.deps, h.hb, { jobId: id, token }, 'regular')).kind).toBe('renewed');
    const rows = (await result).rows;
    await c.query('ROLLBACK');
    expect(rows.map((x) => x.id)).toEqual([id]);
  }, 20_000);
});
