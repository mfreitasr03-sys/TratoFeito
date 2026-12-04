import { query } from '../../db/pool.js';
import { registerHandler, registerSchedule } from '../../shared/jobs.js';
import { logger } from '../../shared/logger.js';
import { isRunnable, runSourceForJob, type SourceRow } from './ingestion.service.js';
import { ingestPartnerFeedForJob } from './partner-feed.service.js';
import { evaluateAllRules } from './alerts.service.js';
import { snapshotAggregates } from './snapshot.js';
import { getAdapterFor, isFileFeed } from './sources/registry.js';
import { TermsNotApprovedError } from './sources/types.js';
import { captureFreshnessSnapshots } from './telemetry.service.js';

export function registerMarketHandlers() {
  // Caminho J (SA §1; PR 4, H2–H4): TX0–TX3 pelas unidades do protocolo, pelo porto do `ctx` (D4-8), e o `ctx.signal` antes de cada
  // página; o caminho D (`ingestion.direct.ts`) nunca é alcançado daqui (S5, TJD1).
  registerHandler('market.ingest', async (payload: { source: string }, ctx) => {
    if (!ctx?.ingest) throw new Error('market.ingest exige o contexto do job (caminho J)');
    try {
      const src = await query<{ code: string; kind: string }>('SELECT code, kind FROM market_sources WHERE code = $1', [payload.source]);
      // Parceiros de arquivo só coletam quando há arquivo novo; as demais fontes seguem o agendamento.
      if (src[0] && isFileFeed(src[0])) await ingestPartnerFeedForJob(payload.source, ctx.ingest, ctx.signal); else await runSourceForJob(payload.source, ctx.ingest, { signal: ctx.signal });
    }
    // Fonte desabilitada/sem termos aprovados não é erro a repetir: a trava funcionou. Fica registrada em audit_events.
    catch (e) { if (e instanceof TermsNotApprovedError) { logger.warn({ source: payload.source }, e.message); return; } throw e; }
  });
  registerHandler('market.aggregate', async () => { await snapshotAggregates(); });
  registerHandler('market.alerts', async () => { await evaluateAllRules(); });
  // Telemetria S0: somente leitura sobre os anúncios; a falha propaga para o mecanismo de jobs (retentativa e log) e fica observável.
  registerHandler('market.freshness_snapshot', async () => { await captureFreshnessSnapshots(); });
  registerHandler('market.sync_schedules', async () => { await syncMarketSchedules(); });
}

/**
 * Mantém um agendamento de coleta por fonte ELEGÍVEL (habilitada, termos aprovados, com adaptador).
 * Fontes que deixam de ser elegíveis têm o agendamento desligado. Roda no boot do worker e a cada 5 min,
 * então aprovar/desabilitar uma fonte no admin vale sem reiniciar o worker.
 */
export async function syncMarketSchedules() {
  const sources = await query<SourceRow>('SELECT * FROM market_sources');
  for (const s of sources) {
    const name = `market.ingest:${s.code}`;
    // Feeds de parceiros (arquivo) não têm agendamento: cada envio de arquivo dispara a sua própria coleta.
    if (isRunnable(s) && !isFileFeed(s) && getAdapterFor(s)) {
      await registerSchedule(name, 'market.ingest', s.ingest_interval_seconds, { source: s.code });
      await query('UPDATE job_schedules SET enabled = true WHERE name = $1', [name]);
    } else {
      await query('UPDATE job_schedules SET enabled = false WHERE name = $1', [name]);
    }
  }
}

export async function registerMarketSchedules() {
  await registerSchedule('market.sync_schedules', 'market.sync_schedules', 300);
  await registerSchedule('market.aggregate', 'market.aggregate', 24 * 3600);
  await registerSchedule('market.alerts', 'market.alerts', 6 * 3600);
  // Um retrato por dia (agendamento por intervalo, como market.aggregate); reexecuções no mesmo dia apenas atualizam (UPSERT).
  await registerSchedule('market.freshness_snapshot', 'market.freshness_snapshot', 24 * 3600);
  await syncMarketSchedules();
}
