/**
 * S0.2 PR 4, H7 — guarda de retenção do `jobs.cleanup` (P12; SYSTEM_ARCHITECTURE §5.3) e TA4 (métricas sem posse).
 * Estado persistido conferido em todos os casos (jobs, runs, uploads, métricas).
 *
 * - TC1 (PR 6, D6-10; SA §5.3 "o job fica retido até o PR 6 criar o registro"): com `finished_at` envelhecido por SQL
 *   além dos 14 dias, o `jobs.cleanup` REGISTRA e depois APAGA o job `dead` de `market.ingest` com run confirmada
 *   pela TX3 (um caso para cada estado do conjunto fechado da §5.3): o registro em `job_reconciliations` é o
 *   retrato do caso (categoria RC-2 aqui — `claimed_at` nulo —, `confirmed_run_ids` com a run, `final_run_id`
 *   nulo, `upload_coerente` verdadeiro) e o job sai na mesma execução. O `jobs.cleanup` APAGA job `dead` sem run
 *   confirmada (sem run, ou com run em estado excluído, ou com a run confirmada de OUTRO job), job `succeeded`
 *   antigo sem run confirmada e jobs de outros tipos. A guarda é pela run confirmada do próprio job (o `DELETE`
 *   já é restrito a `succeeded`/`dead`): um `succeeded` antigo COM run confirmada NÃO é guardado — a guarda
 *   do DELETE na §5.3 é só para `dead` (`NOT (j.status = 'dead' AND ...)`), e o registro só existe para `dead`;
 *   o trabalho confirmado de um `succeeded` não é anomalia, então ele segue a retenção normal de 14 dias (a
 *   guarda mais ampla do PR 4, sem o `status = 'dead'`, o reteria para sempre sem caminho de liberação no PR 6).
 *   Nenhuma run, upload ou anúncio é alterado pela limpeza. A guarda sozinha
 *   (DELETE direto, sem o INSERT do registro) é coberta pelo TC5 do PR 6 (`s02-pr6-reconciliation`).
 * - TA4: métricas sem posse não são gravadas — pelo porto do `ctx` (a fronteira que o módulo usa): token trocado
 *   ou job fora de `running` depois da TX1 → `runMetrics` devolve `false` e nenhuma linha em `market_run_metrics`;
 *   com a posse intacta, grava (controle positivo). O nível da unidade está no H6 (`s02-h6-units`).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCoreHandlers } from '../src/shared/job-handlers.js';
import { clearHandlers, handlerFor } from '../src/shared/jobs.js';
import type { RunMetricsRequest } from '../src/shared/ingest-port.js';
import { createIngestPort, runTx1 } from '../src/worker/protocol/units/ingest.js';
import { makeFeedSource, send } from './feed-helpers.js';
import { makePlatformAdmin, register, type Session } from './helpers.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { unitsHarness, type UnitsHarness } from './support/units-harness.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const closers: { close(): Promise<void> }[] = [];
const touched: string[] = [];
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });
const units = (params = P()) => { const h = unitsHarness({ params }); closers.push(h); return h; };

beforeAll(async () => { admin = await adminClient(); clearHandlers(); registerCoreHandlers(); });
afterAll(async () => {
  clearHandlers();
  await admin.query("UPDATE market_ingestion_runs SET status = 'failed', error_code = 'error', finished_at = clock_timestamp() WHERE status = 'running' AND source_id = ANY($1::uuid[])", [touched]);
  await admin.query('UPDATE market_ingestion_runs SET job_id = NULL, job_lease_token = NULL WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources s WHERE s.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.source_id = s.id)', [touched]);
  await admin.query('DELETE FROM job_reconciliations; DELETE FROM job_prestart_evidence; DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => { await admin.query('DELETE FROM job_reconciliations; DELETE FROM job_prestart_evidence; DELETE FROM jobs'); });
afterEach(async () => { for (const h of closers.splice(0).reverse()) await h.close(); });

/* ------------------------------------------------------------------------------------------------ fixtures */
let seq = 0;
async function sourceRow(): Promise<string> {
  const code = `s02h7-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 H7', 'partner_feed', 'unverified', 'contrato sintético de teste', '{"store":false,"display":true,"aggregate":true,"redistribute":false}', false) RETURNING id`,
    [code])).rows[0].id;
  touched.push(id);
  return id;
}
/** Job terminal envelhecido por SQL (30 dias > retenção de 14). */
async function agedJob(o: { type?: string; status: string; days?: number }): Promise<string> {
  return (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, max_attempts, finished_at)
     VALUES ($1, '{}', $2, 5, 5, clock_timestamp() - make_interval(days => $3)) RETURNING id`,
    [o.type ?? 'market.ingest', o.status, o.days ?? 30])).rows[0].id;
}
async function runRow(src: string, o: { status: string; errorCode?: string | null; jobId?: string | null; uploadId?: string | null }): Promise<string> {
  return (await admin.query(
    `INSERT INTO market_ingestion_runs (source_id, status, error_code, started_at, finished_at, job_id, job_lease_token, feed_upload_id)
     VALUES ($1, $2, $3, clock_timestamp() - interval '30 days', clock_timestamp() - interval '30 days', $4, $5, $6) RETURNING id`,
    [src, o.status, o.errorCode ?? null, o.jobId ?? null, o.jobId ? '00000000-0000-0000-0000-000000000007' : null, o.uploadId ?? null])).rows[0].id;
}
const exists = async (id: string) => (await admin.query('SELECT 1 FROM jobs WHERE id = $1', [id])).rowCount === 1;
const cleanup = () => handlerFor('jobs.cleanup')!({}, undefined as never);

const CONFIRMED: [string, string | null][] = [['succeeded', null], ['partial', 'page_limit'], ['partial', 'rate_limited'], ['failed', 'all_rejected'], ['failed', 'empty_response']];

/* ------------------------------------------------------------------------------------------------ TC1 (PR 6) */
describe('TC1 — guarda de retenção do jobs.cleanup (P12) + registro do PR 6: run confirmada gera registro e o job é apagado depois de registrado; o resto segue a retenção', () => {
  const recordOf = async (jobId: string) => (await admin.query('SELECT * FROM job_reconciliations WHERE job_id = $1', [jobId])).rows[0];
  it('cada estado do conjunto fechado gera registro e o job é apagado depois de registrado; run e upload intactos', async () => {
    const cases: { job: string; run: string }[] = [];
    for (const [status, code] of CONFIRMED) {
      const src = await sourceRow();
      const job = await agedJob({ status: 'dead' });
      const run = await runRow(src, { status, errorCode: code, jobId: job });
      cases.push({ job, run });
      expect(await exists(job)).toBe(true);
      expect((await admin.query('SELECT status, error_code, job_id FROM market_ingestion_runs WHERE id = $1', [run])).rows[0])
        .toMatchObject({ status, error_code: code, job_id: job });
    }
    // upload vinculado a uma run confirmada também não é tocado (a limpeza nunca escreve em runs/uploads)
    const adm: Session = await register('Admin H7'); await makePlatformAdmin(adm.id);
    const f = await makeFeedSource(adm); touched.push(f.id);
    const up = (await send(adm, f.id, [['U1', 'car', 'Marca Feed', 'Modelo U1', '2021', '2022', '45000', '8990050', 'sim'].join(',')])).uploadId as string;
    await admin.query("UPDATE market_feed_uploads SET status = 'ingested' WHERE id = $1", [up]);
    const job = await agedJob({ status: 'dead' });
    const run = await runRow(f.id, { status: 'succeeded', jobId: job, uploadId: up });
    await admin.query('UPDATE market_feed_uploads SET run_id = $1 WHERE id = $2', [run, up]);
    cases.push({ job, run });

    await cleanup();
    for (const { job, run } of cases) {
      expect(await exists(job), job).toBe(false); // apagado depois de registrado, na mesma execução (§5.3)
      expect(await recordOf(job)).toMatchObject({ categoria: 'RC-2', confirmed_run_ids: [run], final_run_id: null,
        upload_coerente: true, estado: 'pendente' });
    }
    expect((await admin.query('SELECT status, run_id FROM market_feed_uploads WHERE id = $1', [up])).rows[0]).toEqual({ status: 'ingested', run_id: run });
    expect((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = ANY($1::uuid[])', [touched])).rows[0].n).toBe(CONFIRMED.length + 1);
  });

  it('apaga: dead sem run, dead com run em estado excluído, dead com a confirmada de outro job, succeeded antigo sem confirmada, outro tipo', async () => {
    const src = await sourceRow();
    const noRun = await agedJob({ status: 'dead' });
    const excluded = await agedJob({ status: 'dead' });
    await runRow(src, { status: 'failed', errorCode: 'error', jobId: excluded });
    await runRow(src, { status: 'failed', errorCode: 'timeout', jobId: excluded });
    const foreign = await agedJob({ status: 'dead' });
    const otherJob = await agedJob({ status: 'dead', days: 1 }); // recente: fica, mas a sua run não protege `foreign`
    await runRow(src, { status: 'succeeded', jobId: otherJob });
    const succOld = await agedJob({ status: 'succeeded' });
    const otherType = await agedJob({ status: 'dead', type: 'market.aggregate' });
    const recent = await agedJob({ status: 'dead', days: 1 });

    await cleanup();
    for (const job of [noRun, excluded, foreign, succOld, otherType]) expect(await exists(job), job).toBe(false);
    expect(await exists(otherJob)).toBe(true); // dentro da retenção
    expect(await exists(recent)).toBe(true);
  });

  it('succeeded antigo COM run confirmada segue a retenção normal (sem registro: registros são só de dead)', async () => {
    const src = await sourceRow();
    const job = await agedJob({ status: 'succeeded' });
    const run = await runRow(src, { status: 'succeeded', jobId: job });
    await cleanup();
    expect(await exists(job)).toBe(false); // a guarda do DELETE na §5.3 é só para dead; succeeded segue os 14 dias
    expect(await recordOf(job)).toBeUndefined(); // sem registro: elegibilidade é só job dead
    expect((await admin.query('SELECT status, error_code, job_id FROM market_ingestion_runs WHERE id = $1', [run])).rows[0])
      .toMatchObject({ status: 'succeeded', error_code: null, job_id: job }); // run intacta
  });
});

/* ------------------------------------------------------------------------------------------------ TA4 */
describe('TA4 — métricas sem posse não são gravadas (porto do ctx)', () => {
  const M = (runId: string): RunMetricsRequest => ({ runId, coverage: 'full', observedBefore: 10, matched: 4, reappeared: 1, created: 3,
    duplicates: 2, gapBuckets: JSON.stringify({ counts: Array(16).fill(0), negative: 0, invalid: 0 }), pages: 2, intervalSeconds: 3600,
    finishedCleanly: true, schemeVersion: 1 });
  const metricsOf = async (runId: string) => (await admin.query('SELECT run_id FROM market_run_metrics WHERE run_id = $1', [runId])).rows;
  async function ownedJob(): Promise<{ jobId: string; token: string }> {
    const r = (await admin.query(
      `INSERT INTO jobs (type, payload, status, attempts, lease_token, lease_expires_at, claimed_at, locked_at, locked_by)
       VALUES ('market.ingest', '{}', 'running', 1, gen_random_uuid(), clock_timestamp() + interval '60 seconds', clock_timestamp(), clock_timestamp(), 'h7')
       RETURNING id, lease_token`)).rows[0];
    return { jobId: r.id, token: r.lease_token };
  }
  async function jRun(h: UnitsHarness) {
    const job = await ownedJob();
    const src = await sourceRow();
    const r = await runTx1(h.deps, job, { sourceId: src, uploadId: null });
    if (r.kind !== 'created') throw new Error(r.kind);
    return { job, run: r.run };
  }

  it('controle: com a posse intacta, o porto grava as métricas', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    const port = createIngestPort(h.deps, job).port;
    expect(await port.runMetrics(M(run.id))).toBe(true);
    expect(await metricsOf(run.id)).toHaveLength(1);
  });

  it('token trocado depois da TX1 (zumbi): devolve false e nenhuma métrica é gravada', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [job.jobId]);
    const port = createIngestPort(h.deps, job).port;
    expect(await port.runMetrics(M(run.id))).toBe(false);
    expect(await metricsOf(run.id)).toEqual([]);
  });

  it('job fora de running depois da TX1 (concluído por outro): devolve false e nenhuma métrica é gravada', async () => {
    const h = units();
    const { job, run } = await jRun(h);
    await admin.query("UPDATE jobs SET status = 'succeeded', lease_token = NULL WHERE id = $1", [job.jobId]);
    const port = createIngestPort(h.deps, job).port;
    expect(await port.runMetrics(M(run.id))).toBe(false);
    expect(await metricsOf(run.id)).toEqual([]);
  });
});
