import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, notFound } from '../../shared/errors.js';
import { enqueue } from '../../shared/jobs.js';
import { isRunnable, type SourceRow } from './ingestion.service.js';
import { hasPendingUpload } from './partner-feed.service.js';
import { getSettings, SETTING_DEFAULTS, settingsSchema } from './settings.js';
import { getAdapterFor, isFileFeed } from './sources/registry.js';

const mapSource = (s: any) => ({
  id: s.id, code: s.code, name: s.name, kind: s.kind, termsStatus: s.terms_status, termsReference: s.terms_reference,
  termsApprovedAt: s.terms_approved_at, allowedUses: s.allowed_uses, enabled: s.enabled,
  ingestIntervalSeconds: s.ingest_interval_seconds, missedRunsThreshold: s.missed_runs_threshold,
  runnable: isRunnable(s), adapterAvailable: Boolean(getAdapterFor(s)),
});

export async function listSources() {
  const rows = await query<any>('SELECT * FROM market_sources ORDER BY created_at');
  const out = [];
  for (const s of rows) {
    const last = await one<any>('SELECT status, complete, started_at, finished_at, seen_count, error_code FROM market_ingestion_runs WHERE source_id = $1 ORDER BY started_at DESC LIMIT 1', [s.id]);
    const counts = await one<any>("SELECT count(*)::int AS total, count(*) FILTER (WHERE observed_status='observed')::int AS observed FROM market_listings WHERE source_id = $1", [s.id]);
    out.push({ ...mapSource(s), listings: counts, lastRun: last && { status: last.status, complete: last.complete, startedAt: last.started_at, finishedAt: last.finished_at, seen: last.seen_count, errorCode: last.error_code } });
  }
  return { sources: out };
}

export const sourceUpdateSchema = z.object({
  termsStatus: z.enum(['unverified', 'approved', 'restricted']).optional(),
  termsReference: z.string().trim().min(5).max(500).optional(),
  allowedUses: z.object({ store: z.boolean(), display: z.boolean(), aggregate: z.boolean(), redistribute: z.boolean() }).optional(),
  enabled: z.boolean().optional(),
  ingestIntervalSeconds: z.number().int().min(60).max(7 * 86400).optional(),
  missedRunsThreshold: z.number().int().min(1).max(30).optional(),
}).refine((v) => Object.keys(v).length > 0, { message: 'Nada para alterar' });

export async function updateSource(actorId: string, id: string, input: z.infer<typeof sourceUpdateSchema>) {
  const cur = await one<any>('SELECT * FROM market_sources WHERE id = $1', [id]);
  if (!cur) throw notFound('Fonte não encontrada');
  const termsStatus = input.termsStatus ?? cur.terms_status;
  const reference = input.termsReference ?? cur.terms_reference;
  const uses = input.allowedUses ?? cur.allowed_uses;
  let enabled = input.enabled ?? cur.enabled;
  // Aprovar termos exige a referência documental (contrato/aceite) — fica auditado quem aprovou e quando.
  if (termsStatus === 'approved' && !reference) throw badRequest('Informe a referência do contrato/termos para aprovar a fonte.');
  if (termsStatus !== 'approved') enabled = false;
  if (enabled && !uses.store) throw badRequest('Para habilitar a coleta, o contrato deve permitir armazenar os dados (allowedUses.store).');
  const approving = termsStatus === 'approved' && cur.terms_status !== 'approved';
  const row = await one<any>(
    `UPDATE market_sources SET terms_status=$2, terms_reference=$3, allowed_uses=$4, enabled=$5,
            ingest_interval_seconds=COALESCE($6, ingest_interval_seconds), missed_runs_threshold=COALESCE($7, missed_runs_threshold),
            terms_approved_by = CASE WHEN $8 THEN $9::uuid WHEN $2 <> 'approved' THEN NULL ELSE terms_approved_by END,
            terms_approved_at = CASE WHEN $8 THEN now() WHEN $2 <> 'approved' THEN NULL ELSE terms_approved_at END,
            updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id, termsStatus, reference, JSON.stringify(uses), enabled, input.ingestIntervalSeconds ?? null, input.missedRunsThreshold ?? null, approving, actorId]);
  await audit({ actorId, action: 'market.source_updated', entityType: 'market_source', entityId: id, data: { code: cur.code, before: { termsStatus: cur.terms_status, enabled: cur.enabled, allowedUses: cur.allowed_uses }, after: { termsStatus, enabled, allowedUses: uses }, termsReference: reference } });
  return mapSource(row);
}

/** Pede uma coleta agora. A trava de termos é reaplicada na execução (nunca confiamos só no pedido). */
export async function triggerRun(actorId: string, id: string) {
  const s = await one<SourceRow>('SELECT * FROM market_sources WHERE id = $1', [id]);
  if (!s) throw notFound('Fonte não encontrada');
  if (!isRunnable(s)) throw badRequest('Fonte desabilitada ou sem termos aprovados para armazenamento.');
  if (!getAdapterFor(s)) throw badRequest('Esta fonte não possui adaptador instalado.');
  if (isFileFeed(s) && !(await hasPendingUpload(s.id))) throw badRequest('Não há arquivo pendente: envie um arquivo novo do parceiro para coletar.');
  const jobId = await enqueue('market.ingest', { source: s.code }, { dedupKey: `market.ingest:${s.code}:manual` });
  await audit({ actorId, action: 'market.run_requested', entityType: 'market_source', entityId: id, data: { code: s.code } });
  return { queued: Boolean(jobId) };
}

export async function listRuns(sourceId?: string, limit = 30) {
  const rows = await query<any>(
    `SELECT r.*, s.code FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id
      WHERE ($1::uuid IS NULL OR r.source_id = $1) ORDER BY r.started_at DESC LIMIT $2`, [sourceId ?? null, Math.min(limit, 100)]);
  return { runs: rows.map((r) => ({ id: r.id, source: r.code, status: r.status, complete: r.complete, startedAt: r.started_at, finishedAt: r.finished_at,
    seen: r.seen_count, created: r.created_count, updated: r.updated_count, priceChanges: r.price_changes, rejected: r.rejected_count, errorCode: r.error_code, errorMessage: r.error_message })) };
}

export async function readSettings() {
  return { settings: await getSettings(), defaults: SETTING_DEFAULTS, note: 'Valores iniciais conservadores, sem validação estatística com dados reais.' };
}

export async function updateSettings(actorId: string, raw: unknown) {
  const input = settingsSchema.refine((v) => Object.keys(v).length > 0, { message: 'Nada para alterar' }).parse(raw);
  const before = await getSettings();
  const next = { ...before, ...input };
  if (next.minSampleForHighConfidence < next.minSampleForStats) throw badRequest('minSampleForHighConfidence não pode ser menor que minSampleForStats.');
  for (const [k, v] of Object.entries(input)) {
    await query(`INSERT INTO market_settings (key, value, updated_by, updated_at) VALUES ($1,$2,$3,now())
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, JSON.stringify(v), actorId]);
  }
  await audit({ actorId, action: 'market.settings_updated', entityType: 'market_settings', data: { before: Object.fromEntries(Object.keys(input).map((k) => [k, (before as any)[k]])), after: input } });
  return readSettings();
}

export async function triggerAggregate(actorId: string) {
  const jobId = await enqueue('market.aggregate', {}, { dedupKey: 'market.aggregate:manual' });
  await audit({ actorId, action: 'market.aggregate_requested', entityType: 'market_aggregates' });
  return { queued: Boolean(jobId) };
}
