import { afterEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { runSource } from '../src/modules/market-radar/ingestion.service.js';
import { normalizeKey, fingerprintOf } from '../src/modules/market-radar/normalize.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import { RateLimitedError, SourceUnavailableError, TermsNotApprovedError, type CandidateListing, type MarketSourceAdapter, type Page } from '../src/modules/market-radar/sources/types.js';
import { api, auth, makePlatformAdmin, makeStore, publishVehicle, register, uniq } from './helpers.js';

// Fontes e anúncios abaixo são SINTÉTICOS, existem só nestes testes.
type Item = Partial<CandidateListing> & { externalId: string };
const base = (o: Item): CandidateListing => ({
  category: 'car', brand: 'Marca Teste', model: 'Modelo Teste', version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000,
  fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...o,
});

/** Adaptador de teste: devolve `pages` (lista de páginas); `failAt` lança erro na página indicada. */
class FakeAdapter implements MarketSourceAdapter {
  pages: unknown[][] = [[]];
  failAt: { page: number; error: Error } | null = null;
  constructor(public code: string) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor ? Number(cursor) : 0;
    if (this.failAt?.page === i) throw this.failAt.error;
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown) { return base(raw as Item); }
}

const created: string[] = [];
async function makeSource(over: Record<string, unknown> = {}) {
  const code = `t-${uniq('s')}`.slice(0, 38);
  const o = { terms: 'approved', enabled: true, store: true, threshold: 3, ...over };
  await pool.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled, missed_runs_threshold)
     VALUES ($1,$1,'partner_feed',$2,'contrato de teste',$3,$4,$5)`,
    [code, o.terms, JSON.stringify({ store: o.store, display: true, aggregate: true, redistribute: false }), o.enabled, o.threshold]);
  const adapter = new FakeAdapter(code);
  registerAdapter(code, () => adapter);
  created.push(code);
  return { code, adapter };
}
afterEach(() => { while (created.length) unregisterAdapter(created.pop()!); });

const listing = async (code: string, externalId: string) =>
  (await pool.query('SELECT l.* FROM market_listings l JOIN market_sources s ON s.id = l.source_id WHERE s.code = $1 AND l.external_id = $2', [code, externalId])).rows[0];
const changes = async (listingId: string, type?: string) =>
  (await pool.query('SELECT * FROM market_listing_changes WHERE listing_id = $1 AND ($2::text IS NULL OR type = $2) ORDER BY id', [listingId, type ?? null])).rows;

describe('normalização', () => {
  it('chaves ignoram acento, caixa e pontuação; impressão digital agrupa por faixa de 5.000 km', () => {
    expect(normalizeKey('  Citroën  C4-Cactus ')).toBe('citroen c4 cactus');
    const a = fingerprintOf({ category: 'car', brandKey: 'a', modelKey: 'b', versionKey: null, manufactureYear: 2020, modelYear: 2021, mileage: 40100, state: 'RJ', city: 'Rio' });
    const b = fingerprintOf({ category: 'car', brandKey: 'a', modelKey: 'b', versionKey: null, manufactureYear: 2020, modelYear: 2021, mileage: 44900, state: 'RJ', city: 'rio' });
    expect(a).toBe(b); // mesma faixa de 5.000 km
  });
});

describe('trava de termos', () => {
  it('fonte sem termos aprovados, desabilitada ou sem permissão de armazenar NÃO coleta (e fica auditado)', async () => {
    for (const over of [{ terms: 'unverified' }, { enabled: false }, { store: false }, { terms: 'restricted' }]) {
      const { code, adapter } = await makeSource(over);
      adapter.pages = [[{ externalId: 'a' }]];
      await expect(runSource(code)).rejects.toBeInstanceOf(TermsNotApprovedError);
      expect(await listing(code, 'a')).toBeUndefined();
      const a = await pool.query("SELECT 1 FROM audit_events WHERE action = 'market.ingest_blocked' AND data->>'code' = $1", [code]);
      expect(a.rowCount).toBe(1);
    }
  });
});

describe('pipeline de coleta', () => {
  it('cria anúncios, normaliza, rejeita itens inválidos e é idempotente numa segunda coleta igual', async () => {
    const { code, adapter } = await makeSource();
    adapter.pages = [[{ externalId: 'a', brand: 'Citroën', model: 'C4  Cactus' }, { externalId: 'ruim', priceCents: -5 }, { externalId: 'b', fuel: 'vapor', transmission: 'telepatica' }]];
    const r1 = await runSource(code);
    expect(r1).toMatchObject({ status: 'succeeded', complete: true });
    expect(r1.counters).toMatchObject({ seen: 3, created: 2, rejected: 1 });
    const a = await listing(code, 'a');
    expect(a).toMatchObject({ brand_key: 'citroen', model_key: 'c4 cactus', observed_status: 'observed' });
    expect(await listing(code, 'ruim')).toBeUndefined();
    // vocabulário desconhecido vira nulo, nunca é inventado
    expect(await listing(code, 'b')).toMatchObject({ fuel: null, transmission: null });
    expect((await changes(a.id, 'first_seen'))).toHaveLength(1);
    const cat = await pool.query("SELECT 1 FROM vehicle_catalog WHERE brand_key = 'citroen' AND model_key = 'c4 cactus'");
    expect(cat.rowCount).toBe(1);

    const r2 = await runSource(code);
    expect(r2.counters).toMatchObject({ created: 0, updated: 0, priceChanges: 0 });
    expect((await changes(a.id))).toHaveLength(1);
  });

  it('registra mudança de preço e de atributos com valor antigo e novo', async () => {
    const { code, adapter } = await makeSource();
    adapter.pages = [[{ externalId: 'a' }]];
    await runSource(code);
    adapter.pages = [[{ externalId: 'a', priceCents: 4_500_000, mileage: 41000 }]];
    const r = await runSource(code);
    expect(r.counters).toMatchObject({ updated: 1, priceChanges: 1 });
    const a = await listing(code, 'a');
    const p = await changes(a.id, 'price');
    expect(p[0].old_value).toEqual({ priceCents: 5_000_000 });
    expect(p[0].new_value).toEqual({ priceCents: 4_500_000 });
    const at = await changes(a.id, 'attributes');
    expect(at[0].old_value).toEqual({ mileage: 40000 });
    expect(at[0].new_value).toEqual({ mileage: 41000 });
    expect(Number(a.price_cents)).toBe(4_500_000);
  });

  it('"não observado" só após o nº configurado de coletas COMPLETAS sem ver o anúncio; reaparecer volta a observado', async () => {
    const { code, adapter } = await makeSource({ threshold: 2 });
    adapter.pages = [[{ externalId: 'a' }, { externalId: 'b' }]];
    await runSource(code);
    adapter.pages = [[{ externalId: 'b' }]];
    await runSource(code);
    let a = await listing(code, 'a');
    expect(a).toMatchObject({ observed_status: 'observed', missed_runs: 1 });
    await runSource(code);
    a = await listing(code, 'a');
    expect(a.observed_status).toBe('not_seen');
    const av = await changes(a.id, 'availability');
    expect(av[0].new_value).toMatchObject({ observedStatus: 'not_seen', reason: 'not_seen_in_complete_runs' });
    expect((await listing(code, 'b')).observed_status).toBe('observed');
    // nada aqui afirma "vendido"
    expect(JSON.stringify(av)).not.toMatch(/sold|vendid/i);
    adapter.pages = [[{ externalId: 'a' }, { externalId: 'b' }]];
    await runSource(code);
    a = await listing(code, 'a');
    expect(a).toMatchObject({ observed_status: 'observed', missed_runs: 0 });
  });

  it('coleta incompleta ou com falha NUNCA marca anúncios como não observados', async () => {
    const { code, adapter } = await makeSource({ threshold: 1 });
    adapter.pages = [[{ externalId: 'a' }], [{ externalId: 'b' }]];
    await runSource(code);
    // 1) limite de páginas: parcial
    adapter.pages = [[{ externalId: 'a' }], [{ externalId: 'b' }]];
    const partial = await runSource(code, { maxPages: 1 });
    expect(partial).toMatchObject({ status: 'partial', complete: false });
    expect((await listing(code, 'b')).observed_status).toBe('observed');
    // 2) fonte fora do ar na página 2
    adapter.failAt = { page: 1, error: new SourceUnavailableError() };
    await expect(runSource(code)).rejects.toBeInstanceOf(SourceUnavailableError);
    const failed = (await pool.query("SELECT status, error_code FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id WHERE s.code = $1 ORDER BY started_at DESC LIMIT 1", [code])).rows[0];
    expect(failed).toMatchObject({ status: 'failed', error_code: 'unavailable' });
    adapter.failAt = null;
    // 3) resposta vazia com anúncios existentes
    adapter.pages = [[]];
    const empty = await runSource(code);
    expect(empty.status).toBe('failed');
    // 4) tudo rejeitado (formato mudou)
    adapter.pages = [[{ externalId: 'x', priceCents: -1 }, { externalId: 'y', priceCents: -1 }]];
    expect((await runSource(code)).status).toBe('failed');
    for (const id of ['a', 'b']) expect(await listing(code, id)).toMatchObject({ observed_status: 'observed', missed_runs: 0 });
  });

  it('limite de consultas: salva o que veio, encerra como parcial e reagenda com espera', async () => {
    const { code, adapter } = await makeSource();
    adapter.pages = [[{ externalId: 'a' }], [{ externalId: 'b' }]];
    adapter.failAt = { page: 1, error: new RateLimitedError(120) };
    const r = await runSource(code);
    expect(r).toMatchObject({ status: 'partial', requeued: true });
    expect(await listing(code, 'a')).toBeTruthy();
    const job = (await pool.query("SELECT run_at FROM jobs WHERE dedup_key = $1 AND status = 'queued'", [`market.ingest:${code}:retry`])).rows[0];
    expect(new Date(job.run_at).getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it('só uma coleta ativa por fonte', async () => {
    const { code } = await makeSource();
    await pool.query("INSERT INTO market_ingestion_runs (source_id) SELECT id FROM market_sources WHERE code = $1", [code]);
    await expect(runSource(code)).rejects.toMatchObject({ status: 409 });
    // coleta "running" antiga (worker morto) é recuperada
    await pool.query("UPDATE market_ingestion_runs SET started_at = now() - interval '2 hours' WHERE status = 'running' AND source_id = (SELECT id FROM market_sources WHERE code = $1)", [code]);
    await expect(runSource(code)).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('prováveis duplicados entre fontes são agrupados sem fundir registros; apelidos do catálogo valem', async () => {
    const s1 = await makeSource(); const s2 = await makeSource(); const s3 = await makeSource();
    s1.adapter.pages = [[{ externalId: '1', brand: 'Brand X', model: 'Alfa', priceCents: 5_000_000 }]];
    s2.adapter.pages = [[{ externalId: '9', brand: 'brand x', model: 'ALFA', priceCents: 4_900_000, mileage: 41000 }]];
    s3.adapter.pages = [[{ externalId: '5', brand: 'Brand X', model: 'Alfa', mileage: 90000 }]];
    await runSource(s1.code); await runSource(s2.code); await runSource(s3.code);
    const a = await listing(s1.code, '1'); const b = await listing(s2.code, '9'); const c = await listing(s3.code, '5');
    expect(a.duplicate_group_id).toBeTruthy();
    expect(a.duplicate_group_id).toBe(b.duplicate_group_id);
    expect(c.duplicate_group_id).toBeNull();
    expect(a.id).not.toBe(b.id);

    await pool.query("INSERT INTO catalog_aliases (kind, alias_key, canonical_key) VALUES ('brand','bx teste','brand x')");
    const s4 = await makeSource();
    s4.adapter.pages = [[{ externalId: '7', brand: 'BX-Teste', model: 'Alfa' }]];
    await runSource(s4.code);
    expect(await listing(s4.code, '7')).toMatchObject({ brand_key: 'brand x' });
    await pool.query("DELETE FROM catalog_aliases WHERE alias_key = 'bx teste'");
  });

  it('histórico de mudanças é append-only', async () => {
    const { code, adapter } = await makeSource();
    adapter.pages = [[{ externalId: 'a' }]];
    await runSource(code);
    const a = await listing(code, 'a');
    await expect(pool.query('UPDATE market_listing_changes SET type = $2 WHERE listing_id = $1', [a.id, 'price'])).rejects.toThrow(/append-only/);
  });
});

describe('fonte interna (anúncios do Trato Feito)', () => {
  it('importa publicados sem expor loja; veículo vendido passa a "não observado" por declaração da fonte', async () => {
    const owner = await register(); const storeId = await makeStore(owner);
    const vehicleId = await publishVehicle(owner, storeId, { brand: 'Marca Interna', model: 'Modelo Interno' });
    const r = await runSource('tratofeito');
    expect(r.status).toBe('succeeded');
    const l = await listing('tratofeito', vehicleId);
    expect(l).toMatchObject({ ref_vehicle_id: vehicleId, seller_type: 'dealer', observed_status: 'observed', state: 'RJ' });
    expect(Object.keys(l)).not.toContain('store_id');
    expect(Number(l.price_cents)).toBe(12_000_000);

    await pool.query("UPDATE vehicles SET price_cents = 11500000 WHERE id = $1", [vehicleId]);
    await runSource('tratofeito');
    expect((await changes(l.id, 'price'))[0].new_value).toEqual({ priceCents: 11_500_000 });

    await pool.query("UPDATE vehicles SET status = 'sold', sold_at = now() WHERE id = $1", [vehicleId]);
    await runSource('tratofeito');
    const after = await listing('tratofeito', vehicleId);
    expect(after.observed_status).toBe('not_seen');
    expect((await changes(l.id, 'availability')).at(-1).new_value).toMatchObject({ reason: 'reported_unavailable_by_source' });
  });
});

describe('administração das fontes', () => {
  it('só admin da plataforma; aprovar exige referência; habilitar exige permissão de armazenar; tudo auditado', async () => {
    const admin = await register('Admin'); await makePlatformAdmin(admin.id);
    const owner = await register(); const storeId = await makeStore(owner);
    const { code } = await makeSource({ terms: 'unverified', enabled: false, store: false });
    const src = (await pool.query('SELECT id FROM market_sources WHERE code = $1', [code])).rows[0].id as string;

    expect((await api().get('/api/admin/market/sources').set(auth(owner, storeId))).status).toBe(403);
    expect((await api().get('/api/admin/market/sources')).status).toBe(401);
    const list = await api().get('/api/admin/market/sources').set(auth(admin));
    expect(list.body.sources.find((s: any) => s.code === 'tratofeito')).toMatchObject({ runnable: true, kind: 'internal' });

    // não habilita sem termos aprovados / sem referência
    expect((await api().patch(`/api/admin/market/sources/${src}`).set(auth(admin)).send({ termsStatus: 'approved', termsReference: '' })).status).toBe(400);
    await pool.query("UPDATE market_sources SET terms_reference = NULL WHERE id = $1", [src]);
    expect((await api().patch(`/api/admin/market/sources/${src}`).set(auth(admin)).send({ termsStatus: 'approved' })).status).toBe(400);
    // aprovada, mas o contrato não permite armazenar → não pode habilitar
    const noStore = await api().patch(`/api/admin/market/sources/${src}`).set(auth(admin)).send({ termsStatus: 'approved', termsReference: 'Contrato 123/2026', enabled: true, allowedUses: { store: false, display: true, aggregate: true, redistribute: false } });
    expect(noStore.status).toBe(400);
    const ok = await api().patch(`/api/admin/market/sources/${src}`).set(auth(admin)).send({ termsStatus: 'approved', termsReference: 'Contrato 123/2026', enabled: true, allowedUses: { store: true, display: true, aggregate: true, redistribute: false } });
    expect(ok.status).toBe(200);
    expect(ok.body.source).toMatchObject({ runnable: true, termsStatus: 'approved' });
    const row = (await pool.query('SELECT terms_approved_by FROM market_sources WHERE id = $1', [src])).rows[0];
    expect(row.terms_approved_by).toBe(admin.id);

    // coleta manual: enfileira uma vez (dedup) e a trava continua valendo
    expect((await api().post(`/api/admin/market/sources/${src}/run`).set(auth(admin))).body.queued).toBe(true);
    expect((await api().post(`/api/admin/market/sources/${src}/run`).set(auth(admin))).body.queued).toBe(false);
    // revogar: restrito desliga a coleta automaticamente
    const rev = await api().patch(`/api/admin/market/sources/${src}`).set(auth(admin)).send({ termsStatus: 'restricted' });
    expect(rev.body.source).toMatchObject({ enabled: false, runnable: false });
    expect((await api().post(`/api/admin/market/sources/${src}/run`).set(auth(admin))).status).toBe(400);

    const aud = await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action = 'market.source_updated' AND entity_id = $1", [src]);
    expect(aud.rows[0].n).toBe(2);
    const runs = await api().get('/api/admin/market/runs').set(auth(admin));
    expect(runs.status).toBe(200);
  });
});
