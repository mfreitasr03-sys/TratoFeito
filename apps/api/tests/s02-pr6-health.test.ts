/**
 * S0.2 PR 6 — observabilidade: `/api/admin/jobs/health`, detecção de trabalho não feito, F-02 e jobs lentos.
 *
 * - TV1: logs estruturados e `/api/admin/jobs/health` nos caminhos feliz e de fencing (a lista de reconciliações
 *   pendentes está em `s02-pr6-reconciliation.test.ts`; aqui, as demais seções do health).
 * - TC6: o health lista as evidências `pending`/`acknowledged` de `job_prestart_evidence` (inclusive de jobs
 *   já apagados); as ações administrativas mudam o estado por CAS e registram autor e data; o alerta dispara
 *   a cada evidência `prestart_limit` nova e por patamar de `o14_suspect`; complemento: jobs `dead` de
 *   `market.ingest` sem run da tentativa final (sem falso positivo para quem tem); retenção: resolvidos há
 *   mais de 365 dias são apagados pelo `jobs.cleanup` (SA §5.3; D6-11), abertos nunca.
 * - TC7: uploads `ready` sem job `queued`/`running` da fonte há mais que o prazo do PR 6 (15 min); sem listar
 *   uploads com job ativo; as duas consultas são somente leitura.
 * - F-02: classificação estruturada do `timeout` (pura + integrada ao health).
 * - R-SLOW (consumo): jobs lentos listados no health quando `JOB_SLOW_SECONDS` está definido.
 */
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyTimeoutRun } from '../src/modules/admin/timeout-classification.js';
import { O14_SUSPECT_ALERT_THRESHOLD, ORPHAN_UPLOAD_AFTER_MINUTES } from '../src/modules/admin/jobs-health.service.js';
import { registerCoreHandlers } from '../src/shared/job-handlers.js';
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
  await admin.query('DELETE FROM job_prestart_evidence');
  await admin.query('DELETE FROM market_ingestion_runs WHERE source_id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM market_sources WHERE id = ANY($1::uuid[])', [touched]);
  await admin.query('DELETE FROM jobs');
  await admin.end();
});
beforeEach(async () => {
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM job_reconciliations; DELETE FROM jobs');
});

async function sourceRow(kind: 'partner_feed' | 'internal' = 'partner_feed'): Promise<{ id: string; code: string }> {
  const code = `s02p6h-${++seq}-${Date.now() % 1_000_000}`;
  const id = (await admin.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
     VALUES ($1, 'S0.2 PR6', $2, 'unverified', 'contrato sintético de teste', '{"store":false,"display":true,"aggregate":true,"redistribute":false}', false) RETURNING id`,
    [code, kind])).rows[0].id;
  touched.push(id);
  return { id, code };
}
async function deadJob(code: string, o: { claimedAt?: string | null } = {}): Promise<string> {
  return (await admin.query(
    `INSERT INTO jobs (type, payload, status, attempts, max_attempts, claimed_at, finished_at)
     VALUES ('market.ingest', $1, 'dead', 5, 5, $2, clock_timestamp() - interval '30 days') RETURNING id`,
    [JSON.stringify({ source: code }), o.claimedAt === undefined ? new Date(Date.now() - 10 * 86400e3).toISOString() : o.claimedAt])).rows[0].id;
}
async function runRow(src: string, o: { status: string; errorCode?: string | null; errorMessage?: string | null; jobId?: string | null; startedAt?: string; finishedAt?: string; uploadId?: string | null }): Promise<string> {
  return (await admin.query(
    `INSERT INTO market_ingestion_runs (source_id, status, error_code, error_message, started_at, finished_at, job_id, job_lease_token, feed_upload_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [src, o.status, o.errorCode ?? null, o.errorMessage ?? null,
      o.startedAt ?? new Date(Date.now() - 9 * 86400e3).toISOString(),
      o.finishedAt ?? new Date(Date.now() - 9 * 86400e3).toISOString(),
      o.jobId ?? null, o.jobId ? '00000000-0000-0000-0000-000000000007' : null, o.uploadId ?? null])).rows[0].id;
}
async function evidenceRow(o: { jobId?: string; reason: string; state?: string; jobType?: string }): Promise<number> {
  return (await admin.query(
    `INSERT INTO job_prestart_evidence (job_id, job_type, reason, claim_token, claimed_at, attempts, max_attempts, prestart_returns, job_status_after, state)
     VALUES ($1, $2, $3, gen_random_uuid(), clock_timestamp(), 5, 5, 6, 'dead', $4) RETURNING id`,
    [o.jobId ?? '00000000-0000-4000-8000-000000000001', o.jobType ?? 'market.ingest', o.reason, o.state ?? 'pending'])).rows[0].id;
}
async function uploadRow(src: string, adminId: string, o: { status?: string; minutesAgo?: number } = {}): Promise<string> {
  return (await admin.query(
    `INSERT INTO market_feed_uploads (source_id, uploaded_by, filename, sha256, size_bytes, rows_total, rows_staged, status, created_at)
     VALUES ($1, $2, 'f.csv', 'h', 1, 1, 1, $3, clock_timestamp() - make_interval(mins => $4)) RETURNING id`,
    [src, adminId, o.status ?? 'ready', o.minutesAgo ?? 60])).rows[0].id;
}
const health = async (adm: Session) => api().get('/api/admin/jobs/health').set(auth(adm));
const cleanup = () => handlerFor('jobs.cleanup')!({}, undefined as never);
async function adminSession(): Promise<Session> {
  const s = await register('Admin PR6H');
  await makePlatformAdmin(s.id);
  return s;
}

/* ------------------------------------------------------------------------------------------------ F-02 pura */
describe('F-02 — classificação estruturada do timeout (função pura)', () => {
  const base = { runId: 'r1', sourceCode: 's', feedUploadId: null as string | null, startedAt: new Date('2026-01-01T00:00:00Z'), finishedAt: new Date('2026-01-01T00:00:40Z'), errorMessage: 'tx2: canceling statement due to statement timeout' };
  const limits = { statementTimeoutMs: 30000, batchTxMaxMs: 45000 };
  it('tx2 + mensagem do servidor ⇒ transação tx2, SQLSTATE 57014, decorrido comparado com ST/BT', () => {
    const c = classifyTimeoutRun(base, { ...limits, timeoutRunsForUpload: 1 });
    expect(c).toMatchObject({ transaction: 'tx2', stage: 'tx2', cause: 'statement_timeout_or_cancel', sqlstate: '57014', elapsedMs: 40000, elapsedVsStatementTimeout: 'at_or_above', elapsedVsBatchTx: 'below', repeatedTimeoutSignal: false });
  });
  it('prazo do cliente ⇒ deadline, transação do padrão, sem SQLSTATE', () => {
    const c = classifyTimeoutRun({ ...base, errorMessage: 'tx3: prazo total da transação tx3 esgotado (BT 45000 ms)' }, { ...limits, timeoutRunsForUpload: 0 });
    expect(c).toMatchObject({ transaction: 'tx3', stage: 'tx3', cause: 'deadline', sqlstate: null });
  });
  it('etapa fora de unidade ⇒ transação none; etapa desconhecida ⇒ unknown; sem carimbos ⇒ decorrido nulo', () => {
    expect(classifyTimeoutRun({ ...base, errorMessage: 'page: canceling statement due to statement timeout' }, { ...limits, timeoutRunsForUpload: 0 }).transaction).toBe('none');
    expect(classifyTimeoutRun({ ...base, errorMessage: 'outra coisa qualquer' }, { ...limits, timeoutRunsForUpload: 0 })).toMatchObject({ stage: 'unknown', transaction: 'unknown' });
    const c = classifyTimeoutRun({ ...base, startedAt: null, finishedAt: null }, { ...limits, timeoutRunsForUpload: 0 });
    expect(c).toMatchObject({ elapsedMs: null, elapsedVsStatementTimeout: 'unknown', elapsedVsBatchTx: 'unknown' });
  });
  it('sinal de repetição: 2 runs no mesmo upload; decorrido ≥ BT marca os dois limites', () => {
    const c = classifyTimeoutRun({ ...base, finishedAt: new Date('2026-01-01T00:01:00Z') }, { ...limits, timeoutRunsForUpload: 2 });
    expect(c).toMatchObject({ elapsedMs: 60000, elapsedVsStatementTimeout: 'at_or_above', elapsedVsBatchTx: 'at_or_above', repeatedTimeoutSignal: true });
  });
});

/* ------------------------------------------------------------------------------------------------ TC6 */
describe('TC6 — evidências job_prestart_evidence no health (CAS, alertas, complemento dead sem run final)', () => {
  it('lista pending/acknowledged inclusive de job apagado; resolved fora; alerta prestart_limit e patamar o14_suspect', async () => {
    const adm = await adminSession();
    const gone = '00000000-0000-4000-8000-000000000099'; // job já apagado pelo cleanup
    const e1 = await evidenceRow({ jobId: gone, reason: 'prestart_limit', state: 'pending' });
    const e2 = await evidenceRow({ reason: 'o14_suspect', state: 'acknowledged', jobType: 'market.ingest' });
    await evidenceRow({ reason: 'o14_suspect', state: 'pending', jobType: 'market.ingest' });
    await evidenceRow({ reason: 'o14_suspect', state: 'pending', jobType: 'market.ingest' });
    const resolved = await evidenceRow({ reason: 'prestart_limit', state: 'resolved_dismissed' });
    const res = await health(adm);
    expect(res.status).toBe(200);
    const ev = res.body.prestartEvidence as any[];
    expect(ev.map((e) => e.id)).toEqual(expect.arrayContaining([e1, e2])); // só as minhas (banco compartilhado)
    expect(ev.map((e) => e.id)).not.toContain(resolved); // resolved fora
    expect(ev.find((e) => e.id === e1)).toMatchObject({ jobId: gone, reason: 'prestart_limit', state: 'pending' });
    expect(res.body.alerts.newPrestartLimit).toBeGreaterThanOrEqual(1); // ≥1: pode haver outra prestart_limit pending de outro arquivo
    const o14 = (res.body.alerts.o14SuspectOverThreshold as any[]).find((a) => a.jobType === 'market.ingest');
    expect(o14).toMatchObject({ threshold: O14_SUSPECT_ALERT_THRESHOLD });
    expect(o14.count).toBeGreaterThanOrEqual(3); // ≥3: pode haver outra evidência o14_suspect de outro arquivo
    // prestartReturns é global e frágil no banco compartilhado: não afirmar valores exatos aqui.
  });

  it('ações por CAS: reconhecer, resolver com nota e audit_event; segunda resolução 409; transição inválida 409', async () => {
    const adm = await adminSession();
    const e1 = await evidenceRow({ reason: 'prestart_limit', state: 'pending' });
    const ack = await api().patch(`/api/admin/jobs/prestart-evidence/${e1}`).set(auth(adm)).send({ state: 'acknowledged' });
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ id: e1, state: 'acknowledged' });
    const row = (await admin.query('SELECT state_changed_by, resolution_note FROM job_prestart_evidence WHERE id = $1', [e1])).rows[0];
    expect(row).toMatchObject({ state_changed_by: adm.id, resolution_note: null });
    const noNote = await api().patch(`/api/admin/jobs/prestart-evidence/${e1}`).set(auth(adm)).send({ state: 'resolved_dismissed' });
    expect(noNote.status).toBe(400); // resolver exige nota
    const res = await api().patch(`/api/admin/jobs/prestart-evidence/${e1}`).set(auth(adm)).send({ state: 'resolved_dismissed', note: 'falso positivo apurado' });
    expect(res.status).toBe(200);
    const again = await api().patch(`/api/admin/jobs/prestart-evidence/${e1}`).set(auth(adm)).send({ state: 'resolved_reexecuted', note: 'de novo' });
    expect(again.status).toBe(409);
    const bad = await api().patch(`/api/admin/jobs/prestart-evidence/${e1}`).set(auth(adm)).send({ state: 'acknowledged' });
    expect(bad.status).toBe(409);
    const unknown = await api().patch('/api/admin/jobs/prestart-evidence/999999').set(auth(adm)).send({ state: 'acknowledged' });
    expect(unknown.status).toBe(404);
    const audit = await admin.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'jobs.prestart_evidence_updated' AND entity_id = $1`, [String(e1)]);
    expect(audit.rows[0].n).toBe(2);
  });

  it('complemento: dead sem run da tentativa final listado; com run final, não; claimed_at nulo é indeterminado', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const claimed = new Date(Date.now() - 10 * 86400e3).toISOString();
    const noFinal = await deadJob(code, { claimedAt: claimed });
    await runRow(src, { status: 'failed', errorCode: 'error', jobId: noFinal, startedAt: new Date(Date.now() - 11 * 86400e3).toISOString() });
    const withFinal = await deadJob(code, { claimedAt: claimed });
    await runRow(src, { status: 'failed', errorCode: 'error', jobId: withFinal, startedAt: new Date(Date.now() - 9 * 86400e3).toISOString() });
    const indeterminate = await deadJob(code, { claimedAt: null });
    const res = await health(adm);
    const list = res.body.deadJobsWithoutFinalRun as any[];
    expect(list.map((j) => j.jobId)).toEqual(expect.arrayContaining([noFinal, indeterminate]));
    expect(list.map((j) => j.jobId)).not.toContain(withFinal);
    expect(list.find((j) => j.jobId === indeterminate).finalAttemptIndeterminate).toBe(true);
    expect(list.find((j) => j.jobId === noFinal).finalAttemptIndeterminate).toBe(false);
  });

  it('retenção (SA §5.3; D6-11): resolvidos há +365 dias são apagados pelo jobs.cleanup; recentes e abertos, não', async () => {
    const old = await evidenceRow({ reason: 'prestart_limit', state: 'resolved_dismissed' });
    await admin.query(`UPDATE job_prestart_evidence SET state_changed_at = clock_timestamp() - interval '366 days' WHERE id = $1`, [old]);
    const recent = await evidenceRow({ reason: 'prestart_limit', state: 'resolved_reexecuted' });
    await admin.query(`UPDATE job_prestart_evidence SET state_changed_at = clock_timestamp() - interval '364 days' WHERE id = $1`, [recent]);
    const open = await evidenceRow({ reason: 'o14_suspect', state: 'pending' });
    await admin.query(`UPDATE job_prestart_evidence SET state_changed_at = clock_timestamp() - interval '366 days' WHERE id = $1`, [open]);
    const exists = async (id: number) => (await admin.query('SELECT 1 FROM job_prestart_evidence WHERE id = $1', [id])).rowCount === 1;
    await cleanup();
    expect(await exists(old)).toBe(false); // resolvido há +365 dias: apagado
    expect(await exists(recent)).toBe(true); // resolvido há -365 dias: fica
    expect(await exists(open)).toBe(true); // aberto nunca é apagado, por mais antigo que seja
  });
});

/* ------------------------------------------------------------------------------------------------ TC7 + F-02 integrada */
describe('TC7 — uploads ready órfãos; F-02 integrada ao health', () => {
  it('órfão antigo listado; recente e com job ativo, não; health não escreve (TC7, somente leitura)', async () => {
    const adm = await adminSession();
    // O critério do TC7 é por fonte: upload `ready` sem job `queued`/`running` da fonte. Fonte A sem job
    // ativo (órfão listado; recente, não); fonte B com job :manual ativo (nada dela é listado).
    const { id: srcA } = await sourceRow('partner_feed');
    const orphan = await uploadRow(srcA, adm.id, { minutesAgo: 60 });
    const recent = await uploadRow(srcA, adm.id, { minutesAgo: 5 });
    const { id: srcB, code: codeB } = await sourceRow('partner_feed');
    const withJob = await uploadRow(srcB, adm.id, { minutesAgo: 60 });
    await admin.query(`INSERT INTO jobs (type, payload, status, dedup_key) VALUES ('market.ingest', $1, 'queued', $2)`,
      [JSON.stringify({ source: codeB }), `market.ingest:${codeB}:manual`]);
    const snap = async () => ({
      jobs: Number((await admin.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n),
      runs: Number((await admin.query('SELECT count(*)::int AS n FROM market_ingestion_runs')).rows[0].n),
      uploads: Number((await admin.query('SELECT count(*)::int AS n FROM market_feed_uploads')).rows[0].n),
    });
    const before = await snap();
    const res = await health(adm);
    expect(res.status).toBe(200);
    const ids = (res.body.orphanUploads as any[]).map((u) => u.uploadId);
    expect(ids).toEqual(expect.arrayContaining([orphan]));
    expect(ids).not.toContain(recent);
    expect(ids).not.toContain(withJob);
    expect(res.body.orphanUploadAfterMinutes).toBe(ORPHAN_UPLOAD_AFTER_MINUTES);
    expect(await snap()).toEqual(before);
  });

  it('F-02 integrada: runs timeout classificadas; sinal de repetição por upload', async () => {
    const adm = await adminSession();
    const { id: src } = await sourceRow('partner_feed');
    const up = await uploadRow(src, adm.id, { status: 'failed' });
    const t0 = new Date('2026-01-01T00:00:00Z');
    const r1 = await runRow(src, { status: 'failed', errorCode: 'timeout', errorMessage: 'tx2: canceling statement due to statement timeout', uploadId: up, startedAt: t0.toISOString(), finishedAt: new Date(t0.getTime() + 40000).toISOString() });
    const r2 = await runRow(src, { status: 'failed', errorCode: 'timeout', errorMessage: 'tx3: prazo total da transação tx3 esgotado (BT 45000 ms)', uploadId: up, startedAt: t0.toISOString(), finishedAt: new Date(t0.getTime() + 50000).toISOString() });
    const res = await health(adm);
    const runs = (res.body.timeouts.runs as any[]).filter((r) => [r1, r2].includes(r.runId)); // só as minhas (banco compartilhado)
    expect(runs).toHaveLength(2);
    expect(runs.find((r) => r.transaction === 'tx2')).toMatchObject({ sqlstate: '57014', cause: 'statement_timeout_or_cancel', elapsedMs: 40000, repeatedTimeoutSignal: true });
    expect(runs.find((r) => r.transaction === 'tx3')).toMatchObject({ sqlstate: null, cause: 'deadline', elapsedMs: 50000, repeatedTimeoutSignal: true });
    expect(res.body.timeouts.repeatedSignalUploads).toEqual(expect.arrayContaining([{ feedUploadId: up, timeoutRuns: 2 }]));
  });
});

/* ------------------------------------------------------------------------------------------------ R-SLOW (consumo) */
describe('R-SLOW — jobs lentos no health', () => {
  it('lista jobs terminados acima do limiar do tipo; sem JOB_SLOW_SECONDS, lista vazia e limiares nulos', async () => {
    const adm = await adminSession();
    const { id: src, code } = await sourceRow('internal');
    const claimed = new Date('2026-01-01T00:00:00Z');
    const slow = await admin.query(
      `INSERT INTO jobs (type, payload, status, claimed_at, finished_at) VALUES ('market.ingest', $1, 'succeeded', $2, $3) RETURNING id`,
      [JSON.stringify({ source: code }), claimed.toISOString(), new Date(claimed.getTime() + 120000).toISOString()]);
    const fast = await admin.query(
      `INSERT INTO jobs (type, payload, status, claimed_at, finished_at) VALUES ('jobs.cleanup', '{}', 'succeeded', $1, $2) RETURNING id`,
      [claimed.toISOString(), new Date(claimed.getTime() + 5000).toISOString()]);
    const plain = await health(adm);
    expect(plain.body.slowJobs).toEqual([]);
    expect(plain.body.slowThresholds).toBeNull();
    expect(plain.body.workerParamsValid).toBe(true);
    process.env.JOB_SLOW_SECONDS = JSON.stringify({ 'market.ingest': 60, 'jobs.cleanup': 30 });
    try {
      const res = await health(adm);
      expect(res.body.slowThresholds).toEqual({ 'market.ingest': 60, 'jobs.cleanup': 30 });
      expect(res.body.slowJobs).toEqual(expect.arrayContaining([{
        jobId: slow.rows[0].id, type: 'market.ingest', claimedAt: expect.anything(), finishedAt: expect.anything(),
        durationSeconds: 120, thresholdSeconds: 60,
      }])); // só o meu lento (banco compartilhado pode ter outros)
      expect(res.body.slowJobs.map((j: any) => j.jobId)).not.toContain(fast.rows[0].id);
      expect(res.body.slowJobs.map((j: any) => j.jobId)).not.toContain(fast.rows[0].id);
    } finally { delete process.env.JOB_SLOW_SECONDS; }
  });
});
