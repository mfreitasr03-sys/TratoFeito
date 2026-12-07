/**
 * S0.2 PR 6 — reconciliação de jobs `dead` com trabalho confirmado (SYSTEM_ARCHITECTURE §5.3; proposta P12).
 * Estado persistido conferido em todos os casos (jobs, runs, uploads, registros, audit_events).
 *
 * - TC2: classificação RC-1/RC-2/RC-3, anomalia de upload incoerente e de feed de arquivo com `feed_upload_id`
 *   nulo, no máximo uma run por tentativa, ordem determinística.
 * - TC3: registro idempotente (duas execuções do cleanup geram um único registro; criado na primeira execução
 *   depois de o job ficar `dead`, sem condição de idade, antes do DELETE, na mesma transação; nada muda em
 *   jobs, runs, uploads ou anúncios).
 * - TC4: mudança de estado do registro por CAS (criando o registro antes quando ainda não existe); segunda
 *   resolução sem efeito; `em_analise`/`resolvido` registram usuário, data e `audit_event`; reexecução só pela
 *   ação existente, sem job duplicado e sem reprocessar upload confirmado.
 * - TC5: retenção — com registro, o job antigo é apagado e o registro permanece; sem registro, a guarda o mantém.
 * - TV1 (parcial, aqui): `/api/admin/jobs/health` lista as reconciliações pendentes (o restante do TV1 — evidências,
 *   complementos, F-02 e jobs lentos — está em `s02-pr6-health.test.ts`).
 */
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOBS_CLEANUP_SQL, registerCoreHandlers } from '../src/shared/job-handlers.js';
import { clearHandlers, handlerFor } from '../src/shared/jobs.js';
import { api, auth, makePlatformAdmin, register, type Session } from './helpers.js';
import { adminClient } from './support/s02-db.js';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let admin: pg.Client;
const touched: string[] = [];
let seq = 0;

beforeAll(async () => { admin = await adminClient(); clearHandlers(); registerCoreHandlers(); });
afterAll(async () => {
  clearHandlers();
  await admin.query('DELETE FROM job_reconciliations');
  await admin.query('DELETE FROM market_ingestion_runs WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources WHERE id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => {
  await admin.query('DELETE FROM job_reconciliations; DELETE FROM jobs');
});

async function sourceRow(kind: 'partner_feed' | 'internal' = 'partner_feed'): Promise<{ id: string; code: string }> {
  const code = `s02p6-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 PR6', $2, 'unverified', 'contrato sintético de teste', '{"store":false,"display":true,"aggregate":true,"redistribute":false}', false) RETURNING id`,
    [code, kind])).rows[0].id;
  touched.push(id);
  return { id, code };
}
/** Job `dead` de `market.ingest` com payload de fonte e `claimed_at` controlável. */
async function deadJob(code: string, o: { claimedAt?: string | null; daysAgo?: number } = {}): Promise<string> {
  return (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, max_attempts, claimed_at, finished_at)
     VALUES ('market.ingest', $1, 'dead', 5, 5, $2, clock_timestamp() - make_interval(days => $3)) RETURNING id`,
    [JSON.stringify({ source: code }), o.claimedAt === undefined ? new Date(Date.now() - 10 * 86400e3).toISOString() : o.claimedAt, o.daysAgo ?? 30])).rows[0].id;
}
async function runRow(src: string, o: { status: string; errorCode?: string | null; jobId?: string | null; token?: string | null; startedAt?: string; uploadId?: string | null }): Promise<string> {
  return (await admin.query(
    `INSERT INTO market_ingestion_runs (source_id, status, error_code, started_at, finished_at, job_id, job_lease_token, feed_upload_id)
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7) RETURNING id`,
    [src, o.status, o.errorCode ?? null, o.startedAt ?? new Date(Date.now() - 9 * 86400e3).toISOString(), o.jobId ?? null, o.token ?? (o.jobId ? '00000000-0000-0000-0000-000000000007' : null), o.uploadId ?? null])).rows[0].id;
}
async function uploadRow(src: string, adminId: string, o: { status?: string; runId?: string | null } = {}): Promise<string> {
  return (await admin.query(
    `INSERT INTO market_feed_uploads (source_id, uploaded_by, filename, sha256, size_bytes, rows_total, rows_staged, status, run_id)
     VALUES ($1, $2, 'f.csv', 'h', 1, 1, 1, $3, $4) RETURNING id`,
    [src, adminId, o.status ?? 'ready', o.runId ?? null])).rows[0].id;
}
const cleanup = () => handlerFor('jobs.cleanup')!({}, undefined as never);
const jobExists = async (id: string) => (await admin.query('SELECT 1 FROM jobs WHERE id = $1', [id])).rowCount === 1;
const recordOf = async (jobId: string) => (await admin.query('SELECT * FROM job_reconciliations WHERE job_id = $1', [jobId])).rows[0] ?? null;
const health = async (adm: Session) => api().get('/api/admin/jobs/health').set(auth(adm));
async function adminSession(): Promise<Session> {
  const s = await register('Admin PR6');
  await makePlatformAdmin(s.id);
  return s;
}

const CONFIRMED: [string, string | null][] = [['succeeded', null], ['partial', 'page_limit'], ['partial', 'rate_limited'], ['failed', 'all_rejected'], ['failed', 'empty_response']];

/* ------------------------------------------------------------------------------------------------ TC2 */
describe('TC2 — classificação da consulta (RC-1/RC-2/RC-3, anomalias, ordem determinística)', () => {
  it('RC-1: run confirmada da tentativa final; RC-2: só de tentativa anterior; RC-2 com claimed_at nulo', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const claimed = new Date(Date.now() - 10 * 86400e3);
    const finalAt = new Date(claimed.getTime() + 3600e3).toISOString();
    const priorAt = new Date(claimed.getTime() - 3600e3).toISOString();
    const j1 = await deadJob(code, { claimedAt: claimed.toISOString() });
    const r1 = await runRow(src, { status: 'succeeded', jobId: j1, startedAt: finalAt });
    const j2 = await deadJob(code, { claimedAt: claimed.toISOString() });
    const r2 = await runRow(src, { status: 'failed', errorCode: 'all_rejected', jobId: j2, startedAt: priorAt });
    await runRow(src, { status: 'failed', errorCode: 'error', jobId: j2, token: '00000000-0000-0000-0000-000000000008', startedAt: finalAt }); // final sem confirmação
    const j3 = await deadJob(code, { claimedAt: null });
    const r3 = await runRow(src, { status: 'succeeded', jobId: j3 });

    const res = await health(adm);
    expect(res.status).toBe(200);
    const recs = res.body.reconciliations as any[];
    const byJob = new Map(recs.map((r) => [r.jobId, r]));
    expect(byJob.get(j1)).toMatchObject({ categoria: 'RC-1', finalRunId: r1, confirmedRunIds: [r1] });
    expect(byJob.get(j1).runs[0]).toMatchObject({ runId: r1, tentativaFinal: true });
    expect(byJob.get(j2)).toMatchObject({ categoria: 'RC-2', finalRunId: null, confirmedRunIds: [r2] });
    expect(byJob.get(j3)).toMatchObject({ categoria: 'RC-2', finalRunId: null });
    expect(byJob.get(j3).runs[0]).toMatchObject({ tentativaFinal: null });
    // ordem determinística por job_id
    const ids = recs.map((r) => r.jobId);
    expect([...ids].sort()).toEqual(ids);
  });

  it('RC-3: dead sem run confirmada não entra na lista; cada estado do conjunto fechado classifica', async () => {
    const adm = await adminSession();
    const mine: string[] = [];
    for (const [status, code] of CONFIRMED) {
      const { id: src, code: sc } = await sourceRow('internal');
      const job = await deadJob(sc);
      await runRow(src, { status, errorCode: code, jobId: job });
      mine.push(job);
    }
    const { id: src3, code: sc3 } = await sourceRow('internal');
    const rc3 = await deadJob(sc3);
    // estado excluído E de tentativa anterior (started_at < claimed_at): sem run da tentativa final
    await runRow(src3, { status: 'failed', errorCode: 'timeout', jobId: rc3, startedAt: new Date(Date.now() - 11 * 86400e3).toISOString() });
    const res = await health(adm);
    expect(res.status).toBe(200);
    const recs = res.body.reconciliations as any[];
    expect(recs.map((r) => r.jobId)).toEqual(expect.arrayContaining(mine)); // só os meus (banco compartilhado)
    expect(recs.map((r) => r.jobId)).not.toContain(rc3);
    expect(res.body.deadJobsWithoutFinalRun.map((j: any) => j.jobId)).toContain(rc3);
  });

  it('anomalias: upload incoerente e feed de arquivo com feed_upload_id nulo; fonte não arquivo sem upload não é anomalia', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('partner_feed');
    const other = await runRow(src, { status: 'succeeded' }); // run de outro job, para o run_id divergente
    const up = await uploadRow(src, adm.id, { status: 'failed', runId: other }); // run_id ≠ run confirmada
    const j1 = await deadJob(code);
    await runRow(src, { status: 'succeeded', jobId: j1, uploadId: up });
    const j2 = await deadJob(code);
    await runRow(src, { status: 'succeeded', jobId: j2, uploadId: null }); // feed de arquivo, upload apagado
    const { id: srcNf, code: codeNf } = await sourceRow('internal');
    const j3 = await deadJob(codeNf);
    await runRow(srcNf, { status: 'succeeded', jobId: j3, uploadId: null }); // fonte não arquivo: sem upload, sem anomalia

    const res = await health(adm);
    const byJob = new Map((res.body.reconciliations as any[]).map((r) => [r.jobId, r]));
    expect(byJob.get(j1).uploadCoerente).toBe(false);
    expect(byJob.get(j1).anomalies).toContain('upload_incoerente');
    expect(byJob.get(j2).uploadCoerente).toBe(true); // vacuidade da §5.3
    expect(byJob.get(j2).anomalies).toContain('upload_apagado');
    expect(byJob.get(j3).anomalies).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------ TC3 */
describe('TC3 — registro idempotente no jobs.cleanup (sem idade, antes do DELETE, mesma transação)', () => {
  it('duas execuções geram um único registro; job recente não é apagado; nada muda em jobs/runs/uploads', async () => {
    const { id: src, code } = await sourceRow('internal');
    const job = await deadJob(code, { daysAgo: 0 }); // dead recente: fora da retenção de 14 dias
    const run = await runRow(src, { status: 'succeeded', jobId: job });
    const snap = async () => ({
      jobs: (await admin.query('SELECT to_jsonb(j) AS r FROM jobs j WHERE id = $1', [job])).rows[0]?.r ?? null,
      runs: (await admin.query('SELECT to_jsonb(r) AS r FROM market_ingestion_runs r WHERE id = $1', [run])).rows[0]?.r ?? null,
      nJobs: Number((await admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n),
      nRuns: Number((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs')).rows[0].n),
      nUploads: Number((await admin.query('SELECT count(*)::int AS n FROM market_feed_uploads')).rows[0].n),
      nListings: Number((await admin.query('SELECT count(*)::int AS n FROM market_listings')).rows[0].n),
    });
    const before = await snap();
    await cleanup();
    const rec1 = await recordOf(job);
    expect(rec1).toMatchObject({ job_id: job, categoria: 'RC-1', estado: 'pendente', upload_coerente: true });
    expect(rec1.confirmed_run_ids).toEqual([run]);
    expect(await jobExists(job)).toBe(true);
    await cleanup();
    expect((await admin.query('SELECT count(*)::int AS n FROM job_reconciliations WHERE job_id = $1', [job])).rows[0].n).toBe(1);
    expect(await recordOf(job)).toEqual(rec1); // o mesmo registro, sem segunda linha nem alteração
    expect(await snap()).toEqual(before);
  });
});

/* ------------------------------------------------------------------------------------------------ TC4 */
describe('TC4 — mudança de estado do registro por CAS; reexecução só pela ação existente', () => {
  it('cria o registro antes do CAS; em_analise e resolvido registram autor, data e audit_event; segunda resolução é 409', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const job = await deadJob(code);
    await runRow(src, { status: 'succeeded', jobId: job });
    expect(await recordOf(job)).toBeNull();

    const ack = await api().patch(`/api/admin/jobs/reconciliations/${job}`).set(auth(adm)).send({ estado: 'em_analise' });
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ jobId: job, estado: 'em_analise' });
    expect((await recordOf(job)).estado).toBe('em_analise');

    const res = await api().patch(`/api/admin/jobs/reconciliations/${job}`).set(auth(adm)).send({ estado: 'resolvido', resolucao: 'encerrado', nota: 'trabalho confirmado; encerrar' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ estado: 'resolvido', resolucao: 'encerrado' });
    const rec = await recordOf(job);
    expect(rec.resolvido_por).toBe(adm.id);
    expect(rec.resolvido_em).not.toBeNull();
    expect(rec.nota).toBe('trabalho confirmado; encerrar');
    const audit = await admin.query(`SELECT action, actor_id FROM audit_events WHERE action = 'jobs.reconciliation_updated' AND entity_id = $1 ORDER BY created_at`, [job]);
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows.every((r) => r.actor_id === adm.id)).toBe(true);

    const again = await api().patch(`/api/admin/jobs/reconciliations/${job}`).set(auth(adm)).send({ estado: 'resolvido', resolucao: 'encerrado', nota: 'de novo' });
    expect(again.status).toBe(409);
    expect((await recordOf(job)).nota).toBe('trabalho confirmado; encerrar'); // sem efeito
  });

  it('transições inválidas e casos sem reconciliação: 400/404; resolver exige resolucao e nota', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const job = await deadJob(code);
    await runRow(src, { status: 'succeeded', jobId: job });
    const noNote = await api().patch(`/api/admin/jobs/reconciliations/${job}`).set(auth(adm)).send({ estado: 'resolvido', resolucao: 'encerrado' });
    expect(noNote.status).toBe(400);
    const withRes = await api().patch(`/api/admin/jobs/reconciliations/${job}`).set(auth(adm)).send({ estado: 'em_analise', resolucao: 'encerrado' });
    expect(withRes.status).toBe(400);
    const unknown = await api().patch('/api/admin/jobs/reconciliations/00000000-0000-4000-8000-000000000000').set(auth(adm)).send({ estado: 'em_analise' });
    expect(unknown.status).toBe(404);
    // job dead sem run confirmada não é caso de reconciliação
    const rc3 = await deadJob(code);
    const rc3res = await api().patch(`/api/admin/jobs/reconciliations/${rc3}`).set(auth(adm)).send({ estado: 'em_analise' });
    expect(rc3res.status).toBe(404);
  });

  it('resolver não altera jobs, runs nem uploads; reexecução usa a ação existente (queued:false com job ativo; 400 sem upload ready)', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('partner_feed');
    // fonte de arquivo elegível para a ação: termos aprovados + habilitada + store permitido (isRunnable)
    await admin.query(`UPDATE market_sources SET terms_status = 'approved', enabled = true,
      allowed_uses = '{"store":true,"display":true,"aggregate":true,"redistribute":false}' WHERE id = $1`, [src]);
    const up = await uploadRow(src, adm.id, { status: 'ready' });
    const job = await deadJob(code);
    const run = await runRow(src, { status: 'succeeded', jobId: job, uploadId: up });
    await admin.query('UPDATE market_feed_uploads SET run_id = $1, status = $2 WHERE id = $3', [run, 'failed', up]);
    // upload confirmado (failed): a ação não reprocessa — primeiro, um upload ready novo para o caminho 202
    const up2 = await uploadRow(src, adm.id, { status: 'ready' });
    const snapJobs = Number((await admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n);
    const snapRuns = Number((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs')).rows[0].n);
    const r1 = await api().post(`/api/admin/market/sources/${src}/run`).set(auth(adm)).send();
    expect(r1.status).toBe(202);
    expect(r1.body).toMatchObject({ queued: true });
    const r2 = await api().post(`/api/admin/market/sources/${src}/run`).set(auth(adm)).send();
    expect(r2.status).toBe(202);
    expect(r2.body).toMatchObject({ queued: false }); // job :manual já ativo: nada duplicado
    // sem upload ready, a ação devolve 400 e nada é enfileirado
    await admin.query(`UPDATE market_feed_uploads SET status = 'superseded' WHERE id IN ($1, $2)`, [up, up2]);
    const r3 = await api().post(`/api/admin/market/sources/${src}/run`).set(auth(adm)).send();
    expect(r3.status).toBe(400);
    expect(Number((await admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n)).toBe(snapJobs + 1); // só o :manual
    expect(Number((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs')).rows[0].n)).toBe(snapRuns);
  });
});

/* ------------------------------------------------------------------------------------------------ TC5 */
describe('TC5 — retenção com registro: apaga com registro, mantém sem registro', () => {
  it('DELETE sem o passo de registro mantém o job (guarda); cleanup completo registra, apaga o job e o registro permanece', async () => {
    const { id: src, code } = await sourceRow('internal');
    const job = await deadJob(code); // 30 dias, com run confirmada, sem registro
    await runRow(src, { status: 'succeeded', jobId: job });
    // só o DELETE (sem o INSERT do registro): a guarda mantém o job
    const del = await admin.query(JOBS_CLEANUP_SQL, ['14']);
    expect(del.rows.map((r) => r.id)).not.toContain(job);
    expect(await jobExists(job)).toBe(true);
    // cleanup completo: registra e apaga na mesma execução; o registro sobrevive ao job
    await cleanup();
    expect(await jobExists(job)).toBe(false);
    const rec = await recordOf(job);
    expect(rec).toMatchObject({ job_id: job, estado: 'pendente' });
    await cleanup();
    expect(await recordOf(job)).toEqual(rec);
  });
});

/* ------------------------------------------------------------------------------------------------ TV1 */
describe('TV1 — /admin/jobs/health lista as reconciliações pendentes (feliz e fencing)', () => {
  it('happy path: reconciliação pendente listada; sem login 401; não-admin 403', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const job = await deadJob(code);
    await runRow(src, { status: 'succeeded', jobId: job });
    const res = await health(adm);
    expect(res.status).toBe(200);
    expect(res.body.reconciliations.map((r: any) => r.jobId)).toContain(job);
    expect(res.body.reconciliations.find((r: any) => r.jobId === job).registro).toBeNull(); // ainda sem registro
    const noAuth = await api().get('/api/admin/jobs/health');
    expect(noAuth.status).toBe(401);
    const user = await register('Comum');
    const forbidden = await api().get('/api/admin/jobs/health').set(auth(user));
    expect(forbidden.status).toBe(403);
  });

  it('fencing: morte por lease_lost depois de run confirmada anterior aparece como RC-2', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const claimed = new Date(Date.now() - 10 * 86400e3);
    const job = await deadJob(code, { claimedAt: claimed.toISOString() });
    await admin.query(`UPDATE jobs SET last_error = 'lease_lost' WHERE id = $1`, [job]);
    const confirmed = await runRow(src, { status: 'succeeded', jobId: job, startedAt: new Date(claimed.getTime() - 3600e3).toISOString() });
    // a run da tentativa final (lease_lost) NÃO é confirmada: a consulta da §5.3 lista só runs confirmadas
    await runRow(src, { status: 'failed', errorCode: 'lease_lost', jobId: job, token: '00000000-0000-0000-0000-000000000009', startedAt: new Date(claimed.getTime() + 3600e3).toISOString() });
    const res = await health(adm);
    const rec = (res.body.reconciliations as any[]).find((r) => r.jobId === job);
    expect(rec).toMatchObject({ categoria: 'RC-2', finalRunId: null, lastError: 'lease_lost' });
    expect(rec.runs).toHaveLength(1);
    expect(rec.runs[0]).toMatchObject({ runId: confirmed, tentativaFinal: false });
  });
});
