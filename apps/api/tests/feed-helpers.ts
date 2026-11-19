import { expect } from 'vitest';
import { pool } from '../src/db/pool.js';
import { uploadFeed } from '../src/modules/market-radar/partner-feed.service.js';
import { api, auth, uniq, type Session } from './helpers.js';

// Parceiros e arquivos SINTÉTICOS (S0.1): existem só nos testes.
export const MAP = { externalId: 'id', category: 'type', brand: 'make', model: 'model', manufactureYear: 'year', modelYear: 'model_year', mileage: 'odometer', price: 'price_cents', available: 'avail' };
export const HEAD = 'id,type,make,model,year,model_year,odometer,price_cents,avail';

/** Data AAAA-MM-DD de `k` dias atrás (UTC). Menor k = mais recente. */
export const D = (k: number) => new Date(Date.now() - k * 86_400_000).toISOString().slice(0, 10);

export const row = (id: string, over: Partial<Record<'price' | 'avail', string>> = {}) =>
  [id, 'car', 'Marca Feed', `Modelo ${id}`, '2021', '2022', '45000', over.price ?? '8990050', over.avail ?? 'sim'].join(',');
export const csv = (...rows: string[]) => [HEAD, ...rows].join('\r\n') + '\r\n';

export async function makeFeedSource(admin: Session) {
  const code = `p-${uniq('x')}`.slice(0, 38).toLowerCase();
  const A = auth(admin);
  const c = await api().post('/api/admin/market/sources').set(A).send({ code, name: `Parceiro ${code}` });
  expect(c.status).toBe(201); const id = c.body.source.id as string;
  expect((await api().put(`/api/admin/market/sources/${id}/feed`).set(A).send({ delimiter: ',', mapping: MAP, defaults: { sellerType: 'dealer' }, priceUnit: 'cents' })).status).toBe(200);
  expect((await api().patch(`/api/admin/market/sources/${id}`).set(A).send({ termsStatus: 'approved', termsReference: 'contrato sintético de teste', allowedUses: { store: true, display: true, aggregate: true, redistribute: false }, enabled: true })).status).toBe(200);
  return { id, code };
}

/** Envia pelo serviço (sem HTTP). Conteúdo diferente a cada chamada pelo `salt`, para não colidir com o "mesmo arquivo pendente". */
export const send = (admin: Session, sourceId: string, rows: string[], asOf?: string) =>
  uploadFeed(admin.id, sourceId, { bytes: Buffer.from(csv(...rows)), filename: 'estoque.csv', asOf, dryRun: false }) as Promise<any>;

export const sendHttp = (admin: Session, sourceId: string, rows: string[], qs = '') =>
  api().post(`/api/admin/market/sources/${sourceId}/feed/uploads?filename=estoque.csv${qs}`).set(auth(admin)).set('Content-Type', 'text/csv').send(Buffer.from(csv(...rows)));

export const listingsOf = async (sourceId: string) =>
  (await pool.query(`SELECT external_id, observed_status, missed_runs, updated_at, last_seen_at, first_seen_at, source_as_of::text AS sa, first_source_as_of::text AS fsa
                       FROM market_listings WHERE source_id = $1 ORDER BY external_id`, [sourceId])).rows;
export const runsOf = async (sourceId: string) =>
  (await pool.query(`SELECT id, status, complete, source_as_of::text AS sa, feed_upload_id, updated_count FROM market_ingestion_runs WHERE source_id = $1 ORDER BY started_at, id`, [sourceId])).rows;
export const uploadsOf = async (sourceId: string) =>
  (await pool.query(`SELECT id, status, as_of::text AS as_of, regressive, prior_reference::text AS prior, run_id FROM market_feed_uploads WHERE source_id = $1 ORDER BY created_at, id`, [sourceId])).rows;
export const counts = async (sourceId: string) => {
  const q = async (sql: string, p: unknown[] = [sourceId]) => Number((await pool.query(sql, p)).rows[0].n);
  return {
    uploads: await q('SELECT count(*)::int AS n FROM market_feed_uploads WHERE source_id = $1'),
    rows: await q('SELECT count(*)::int AS n FROM market_feed_rows r JOIN market_feed_uploads u ON u.id = r.upload_id WHERE u.source_id = $1'),
    runs: await q('SELECT count(*)::int AS n FROM market_ingestion_runs WHERE source_id = $1'),
    audits: await q("SELECT count(*)::int AS n FROM audit_events WHERE action = 'market.feed_uploaded' AND entity_id = $1::text"),
    jobs: await q("SELECT count(*)::int AS n FROM jobs WHERE type = 'market.ingest' AND payload->>'source' = (SELECT code FROM market_sources WHERE id = $1)"),
  };
};

/** Gatilho de teste (SÓ no banco de teste): faz falhar o INSERT/UPDATE do anúncio 'POISON', simulando falha no meio de um lote. */
export async function poison(on: boolean) {
  if (on) {
    await pool.query(`CREATE OR REPLACE FUNCTION tf_poison() RETURNS trigger AS $$ BEGIN IF NEW.external_id = 'POISON' THEN RAISE EXCEPTION 'falha injetada no teste'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await pool.query('DROP TRIGGER IF EXISTS tf_poison_t ON market_listings');
    await pool.query('CREATE TRIGGER tf_poison_t BEFORE INSERT OR UPDATE ON market_listings FOR EACH ROW EXECUTE FUNCTION tf_poison()');
  } else {
    await pool.query('DROP TRIGGER IF EXISTS tf_poison_t ON market_listings');
  }
}
