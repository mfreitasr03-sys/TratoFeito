import { afterEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { listRuns } from '../src/modules/market-radar/admin.service.js';
import { runSource } from '../src/modules/market-radar/ingestion.service.js';
import { getAdapterFor, registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import { RateLimitedError, SourceUnavailableError, type CandidateListing, type MarketSourceAdapter, type Page, type SourceCoverage } from '../src/modules/market-radar/sources/types.js';
import { uniq } from './helpers.js';

// Cobertura da fonte: "full" (retrato completo) x "sample" (amostra). Fontes e anúncios SINTÉTICOS, só destes testes.
type Item = Partial<CandidateListing> & { externalId: string };
const base = (o: Item): CandidateListing => ({
  category: 'car', brand: 'Marca Cobertura', model: 'Modelo Cobertura', version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000,
  fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...o,
});

class FakeAdapter implements MarketSourceAdapter {
  pages: unknown[][] = [[]];
  failAt: { page: number; error: Error } | null = null;
  constructor(public code: string, public coverage?: SourceCoverage) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor ? Number(cursor) : 0;
    if (this.failAt?.page === i) throw this.failAt.error;
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown) { return base(raw as Item); }
}

const created: string[] = [];
async function makeSource(coverage: SourceCoverage | undefined, threshold = 1) {
  const code = `c-${uniq('s')}`.slice(0, 38);
  await pool.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled, missed_runs_threshold)
     VALUES ($1,$1,'partner_feed','approved','contrato de teste','{"store":true,"display":true,"aggregate":true,"redistribute":false}',true,$2)`, [code, threshold]);
  const adapter = new FakeAdapter(code, coverage);
  registerAdapter(code, () => adapter);
  created.push(code);
  return { code, adapter };
}
afterEach(() => { while (created.length) unregisterAdapter(created.pop()!); });

const row = async (code: string, id: string) =>
  (await pool.query('SELECT l.* FROM market_listings l JOIN market_sources s ON s.id = l.source_id WHERE s.code = $1 AND l.external_id = $2', [code, id])).rows[0];
const availabilityChanges = async (listingId: string) => (await pool.query("SELECT * FROM market_listing_changes WHERE listing_id = $1 AND type = 'availability'", [listingId])).rows;
const runRow = async (id: string) => (await pool.query('SELECT status, complete, error_code FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];

/** Duas anúncios vistos numa primeira coleta bem-sucedida. */
async function seeded(coverage: SourceCoverage | undefined, threshold = 1) {
  const s = await makeSource(coverage, threshold);
  s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
  await runSource(s.code);
  return s;
}

describe('cobertura completa (full): comportamento preservado', () => {
  for (const cov of [undefined, 'full'] as const) {
    it(`cobertura ${cov ?? 'omitida (padrão)'}: ausência só conta em coletas completas e só vira "não observado" ao atingir o limite`, async () => {
      const s = await seeded(cov, 2);
      s.adapter.pages = [[{ externalId: 'A' }]];
      const r1 = await runSource(s.code);
      expect(r1).toMatchObject({ status: 'succeeded', complete: true, coverage: 'full' });
      expect(await runRow(r1.runId)).toMatchObject({ status: 'succeeded', complete: true });
      expect(await row(s.code, 'B')).toMatchObject({ missed_runs: 1, observed_status: 'observed' });
      await runSource(s.code);
      const b = await row(s.code, 'B');
      expect(b).toMatchObject({ missed_runs: 2, observed_status: 'not_seen' });
      const ch = await availabilityChanges(b.id);
      expect(ch).toHaveLength(1); expect(ch[0].new_value).toMatchObject({ observedStatus: 'not_seen', reason: 'not_seen_in_complete_runs', threshold: 2 });
      expect(JSON.stringify(ch)).not.toMatch(/sold|vendid/i);
      expect(await row(s.code, 'A')).toMatchObject({ missed_runs: 0, observed_status: 'observed' });
    });
  }

  it('fonte interna e parceiro de arquivo continuam "full" (sem propriedade de cobertura)', () => {
    expect(getAdapterFor({ code: 'tratofeito', kind: 'internal' })?.coverage ?? 'full').toBe('full');
    expect(getAdapterFor({ code: `qualquer-${uniq('p')}`.slice(0, 30), kind: 'partner_feed' })?.coverage ?? 'full').toBe('full');
  });
});

describe('fonte de amostra (sample): nunca gera ausência', () => {
  it('coleta concluída sem erro: complete = false, nenhuma ausência contada, nenhuma mudança de disponibilidade', async () => {
    const s = await seeded('sample', 1); // limite 1: com cobertura full, B sumiria já na primeira coleta sem ele
    const lastSeenB = (await row(s.code, 'B')).last_seen_at;
    for (let i = 0; i < 3; i++) {
      s.adapter.pages = [[{ externalId: 'A' }]];
      const r = await runSource(s.code);
      expect(r).toMatchObject({ status: 'succeeded', complete: false, coverage: 'sample' });
      expect(await runRow(r.runId)).toMatchObject({ status: 'succeeded', complete: false, error_code: null });
    }
    const b = await row(s.code, 'B');
    expect(b).toMatchObject({ missed_runs: 0, observed_status: 'observed' });
    expect(b.last_seen_at).toEqual(lastSeenB); // não visto ≠ renovado nem removido
    expect(await availabilityChanges(b.id)).toHaveLength(0);
  });

  it('a coleta de amostra continua útil: novos anúncios, mudança de preço e histórico são registrados', async () => {
    const s = await seeded('sample');
    s.adapter.pages = [[{ externalId: 'A', priceCents: 4_800_000 }, { externalId: 'C' }]];
    const r = await runSource(s.code);
    expect(r.counters).toMatchObject({ seen: 2, created: 1, priceChanges: 1 });
    const a = await row(s.code, 'A');
    expect(Number(a.price_cents)).toBe(4_800_000); expect(a.observed_status).toBe('observed');
    expect(await row(s.code, 'C')).toBeTruthy();
    expect((await pool.query("SELECT count(*)::int AS n FROM market_listing_changes WHERE listing_id = $1 AND type = 'price'", [(await row(s.code, 'A')).id])).rows[0].n).toBe(1);
  });

  it('a própria fonte declarando que o anúncio saiu do ar continua valendo (evidência explícita, não "não encontrado")', async () => {
    const s = await seeded('sample');
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B', available: false }]];
    await runSource(s.code);
    const b = await row(s.code, 'B');
    expect(b.observed_status).toBe('not_seen');
    expect((await availabilityChanges(b.id))[0].new_value).toMatchObject({ reason: 'reported_unavailable_by_source' });
  });
});

describe('falhas, interrupções e respostas parciais nunca geram ausência (full e sample)', () => {
  for (const cov of [undefined, 'sample'] as const) {
    const label = cov ?? 'full';
    const untouched = async (code: string) => {
      for (const id of ['A', 'B']) expect(await row(code, id)).toMatchObject({ missed_runs: 0, observed_status: 'observed' });
    };

    it(`${label}: erro no meio da coleta`, async () => {
      const s = await seeded(cov, 1);
      s.adapter.pages = [[{ externalId: 'A' }], [{ externalId: 'X' }]];
      s.adapter.failAt = { page: 1, error: new SourceUnavailableError() };
      await expect(runSource(s.code)).rejects.toThrow(SourceUnavailableError);
      expect((await pool.query("SELECT status, complete FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id WHERE s.code = $1 ORDER BY started_at DESC LIMIT 1", [s.code])).rows[0]).toEqual({ status: 'failed', complete: false });
      await untouched(s.code);
    });

    it(`${label}: limite de consultas (429) encerra como parcial`, async () => {
      const s = await seeded(cov, 1);
      s.adapter.pages = [[{ externalId: 'A' }], [{ externalId: 'X' }]];
      s.adapter.failAt = { page: 1, error: new RateLimitedError(60) };
      const r = await runSource(s.code);
      expect(r).toMatchObject({ status: 'partial', complete: false, requeued: true });
      await untouched(s.code);
    });

    it(`${label}: teto de páginas (resposta parcial) encerra como parcial`, async () => {
      const s = await seeded(cov, 1);
      s.adapter.pages = [[{ externalId: 'A' }], [{ externalId: 'B' }]];
      const r = await runSource(s.code, { maxPages: 1 });
      expect(r).toMatchObject({ status: 'partial', complete: false });
      expect(await runRow(r.runId)).toMatchObject({ status: 'partial', error_code: 'page_limit' });
      await untouched(s.code);
    });

    it(`${label}: resposta vazia e resposta toda rejeitada falham sem remover nada`, async () => {
      const s = await seeded(cov, 1);
      s.adapter.pages = [[]];
      const empty = await runSource(s.code);
      expect(empty).toMatchObject({ status: 'failed', complete: false });
      expect(await runRow(empty.runId)).toMatchObject({ error_code: 'empty_response' });
      s.adapter.pages = [[{ externalId: 'A', priceCents: -1 }, { externalId: 'B', priceCents: -1 }]];
      const bad = await runSource(s.code);
      expect(bad).toMatchObject({ status: 'failed', complete: false });
      expect(await runRow(bad.runId)).toMatchObject({ error_code: 'all_rejected' });
      await untouched(s.code);
    });
  }
});

describe('resposta vazia e invariantes da amostra (revisão pré-merge)', () => {
  const snap = async (code: string) => (await pool.query(
    `SELECT l.external_id, l.observed_status, l.missed_runs, l.last_seen_at, l.updated_at FROM market_listings l JOIN market_sources x ON x.id = l.source_id WHERE x.code = $1 ORDER BY 1`, [code])).rows;
  const changeCount = async (code: string) => (await pool.query(
    `SELECT count(*)::int AS n FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id JOIN market_sources x ON x.id = l.source_id WHERE x.code = $1`, [code])).rows[0].n;

  it('amostra vazia COM anúncios observados: falha registrada; nenhum anúncio e nenhum histórico mudam', async () => {
    const s = await seeded('sample', 1);
    const before = await snap(s.code); const changesBefore = await changeCount(s.code);
    s.adapter.pages = [[]];
    const r = await runSource(s.code);
    expect(r).toMatchObject({ status: 'failed', complete: false });
    expect(await runRow(r.runId)).toMatchObject({ status: 'failed', complete: false, error_code: 'empty_response' });
    expect(await snap(s.code)).toEqual(before);
    expect(await changeCount(s.code)).toBe(changesBefore);
  });

  it('amostra vazia SEM anúncios observados: conclui sem nenhum efeito', async () => {
    const s = await makeSource('sample', 1);
    s.adapter.pages = [[]];
    const r = await runSource(s.code);
    expect(r).toMatchObject({ status: 'succeeded', complete: false, counters: { seen: 0, created: 0, updated: 0 } });
    expect(await snap(s.code)).toEqual([]);
  });

  it('invariante: após uma sequência de coletas de amostra (parcial, falha, 429, vazia), nunca há ausência contada nem histórico "not_seen_in_complete_runs"; as execuções expõem complete = false', async () => {
    const s = await seeded('sample', 1);
    s.adapter.pages = [[{ externalId: 'A' }]]; await runSource(s.code);
    s.adapter.pages = [[{ externalId: 'A' }], [{ externalId: 'B' }]]; await runSource(s.code, { maxPages: 1 });
    s.adapter.failAt = { page: 0, error: new RateLimitedError(60) }; await runSource(s.code); s.adapter.failAt = null;
    s.adapter.failAt = { page: 0, error: new SourceUnavailableError() }; await expect(runSource(s.code)).rejects.toThrow(); s.adapter.failAt = null;
    s.adapter.pages = [[]]; await runSource(s.code);
    const src = (await pool.query('SELECT id FROM market_sources WHERE code = $1', [s.code])).rows[0].id;
    expect((await pool.query("SELECT count(*)::int AS n FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id WHERE l.source_id = $1 AND c.new_value->>'reason' = 'not_seen_in_complete_runs'", [src])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT max(missed_runs)::int AS m FROM market_listings WHERE source_id = $1', [src])).rows[0].m).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM market_listings WHERE source_id = $1 AND observed_status = 'not_seen'", [src])).rows[0].n).toBe(0);
    const { runs } = await listRuns(src);
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every((r) => r.complete === false)).toBe(true); // nenhuma execução de amostra é exposta como completa
  });
});
