import { one, query } from '../../../db/pool.js';
import { toCandidate, type StagedRow } from '../feed-values.js';
import { SourceUnavailableError, type CandidateListing, type MarketSourceAdapter, type Page } from './types.js';

const PAGE = 500;

/** Adaptador GENÉRICO de feed de parceiro: lê as linhas do arquivo pendente da fonte. Não conhece nenhum parceiro específico. */
export class PartnerFeedAdapter implements MarketSourceAdapter {
  constructor(readonly code: string) {}

  async fetchPage(cursor: string | null): Promise<Page> {
    const up = await one<{ id: string }>(
      `SELECT u.id FROM market_feed_uploads u JOIN market_sources s ON s.id = u.source_id
        WHERE s.code = $1 AND s.kind = 'partner_feed' AND u.status = 'ready' ORDER BY u.created_at DESC LIMIT 1`, [this.code]);
    if (!up) throw new SourceUnavailableError('nenhum arquivo pendente para esta fonte');
    const rows = await query<{ row_no: number; data: StagedRow }>('SELECT row_no, data FROM market_feed_rows WHERE upload_id = $1 AND row_no > $2 ORDER BY row_no LIMIT $3', [up.id, cursor ? Number(cursor) : 0, PAGE]);
    return { items: rows.map((r) => r.data), nextCursor: rows.length === PAGE ? String(rows[rows.length - 1].row_no) : null };
  }

  normalize(raw: unknown): CandidateListing { return toCandidate(raw as StagedRow); }
}
