import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { runSource } from '../src/modules/market-radar/ingestion.service.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import { RateLimitedError, SourceUnavailableError, type CandidateListing, type MarketSourceAdapter, type Page, type SourceCoverage } from '../src/modules/market-radar/sources/types.js';
import { captureFreshnessSnapshots, computeFreshness, saveRunMetrics } from '../src/modules/market-radar/telemetry.service.js';
import {
  BUCKET_COUNT, BUCKET_EDGES_HOURS, RunProbe, bucketLabel, classifyIntervalHours, coverageOf, hoursBetween,
} from '../src/modules/market-radar/telemetry.js';
import { api, auth, makeMarketSource, makePlatformAdmin, makeStore, register, seedMarketListings, uniq, type Session } from './helpers.js';

// Telemetria do Radar (S0). Fontes e anúncios SINTÉTICOS, só destes testes. A telemetria é observacional: nada aqui pode alterar a coleta.
const tag = () => uniq('t').toLowerCase();

/* ------------------------------ funções puras ------------------------------ */

describe('classificação logarítmica de intervalos (base 2, em horas)', () => {
  it('intervalos conhecidos caem nas faixas esperadas (faixa i = [2^(i-1), 2^i) h)', () => {
    const cases: [number, number][] = [[0.5, 0], [0.9999, 0], [1, 1], [1.999, 1], [2, 2], [3.9, 2], [4, 3], [5, 3], [8, 4], [15.9, 4], [16, 5], [30, 5], [32, 6], [64, 7], [100, 7], [128, 8], [16383, 14], [16384, 15]];
    for (const [h, b] of cases) expect(classifyIntervalHours(h), `${h}h`).toEqual({ bucket: b });
  });

  it('intervalo zero é válido e vai para a primeira faixa', () => { expect(classifyIntervalHours(0)).toEqual({ bucket: 0 }); });

  it('intervalo negativo é registrado à parte e nunca entra em uma faixa', () => {
    expect(classifyIntervalHours(-1)).toEqual({ invalid: 'negative' });
    expect(classifyIntervalHours(-0.0001)).toEqual({ invalid: 'negative' });
  });

  it('valor ausente, não numérico, NaN ou infinito é inválido (nunca vira zero)', () => {
    for (const v of [null, undefined, NaN, Infinity, -Infinity, '5', {}]) expect(classifyIntervalHours(v), String(v)).toEqual({ invalid: 'invalid' });
  });

  it('intervalo extremamente longo cai na última faixa, aberta (sem expirar nada)', () => {
    expect(classifyIntervalHours(1e9)).toEqual({ bucket: BUCKET_COUNT - 1 });
    expect(classifyIntervalHours(Number.MAX_VALUE)).toEqual({ bucket: BUCKET_COUNT - 1 });
  });

  it('rótulos e limites são coerentes e a escala tem 16 faixas', () => {
    expect(BUCKET_EDGES_HOURS).toHaveLength(BUCKET_COUNT - 1);
    expect(BUCKET_EDGES_HOURS[0]).toBe(1); expect(BUCKET_EDGES_HOURS[14]).toBe(16384);
    expect(bucketLabel(0)).toBe('<1h'); expect(bucketLabel(1)).toBe('1-2h'); expect(bucketLabel(15)).toBe('>=16384h');
  });

  it('hoursBetween devolve null para ausente ou inválido, e negativo para data futura', () => {
    const now = new Date('2026-01-10T12:00:00Z');
    expect(hoursBetween(null, now)).toBeNull(); expect(hoursBetween(undefined, now)).toBeNull(); expect(hoursBetween('lixo', now)).toBeNull();
    expect(hoursBetween('2026-01-10T00:00:00Z', now)).toBe(12);
    expect(hoursBetween(new Date('2026-01-10T11:00:00Z'), now)).toBe(1);
    expect(hoursBetween('2026-01-10T14:00:00Z', now)).toBe(-2);
  });

  it('a função em JavaScript concorda com o width_bucket do SQL usado nos retratos', async () => {
    for (const h of [0, 0.3, 1, 1.5, 2, 7.99, 8, 64, 100, 16383.9, 16384, 50_000]) {
      const sql = (await pool.query('SELECT width_bucket($1::float8, $2::float8[]) AS b', [h, BUCKET_EDGES_HOURS])).rows[0].b;
      expect(classifyIntervalHours(h), `${h}h`).toEqual({ bucket: sql });
    }
  });
});

describe('cobertura da execução (independente do sucesso técnico)', () => {
  it('só esgotar a fonte com resultado confiável gera full/sample; parcial nunca é completa', () => {
    expect(coverageOf('exhausted', 'full')).toBe('full');
    expect(coverageOf('exhausted', 'sample')).toBe('sample');
    expect(coverageOf('stopped_early', 'full')).toBe('incomplete');
    expect(coverageOf('stopped_early', 'sample')).toBe('incomplete');
    expect(coverageOf('untrusted', 'full')).toBe('unknown');
    expect(coverageOf('untrusted', 'sample')).toBe('unknown');
  });
});

describe('coletor em memória (RunProbe)', () => {
  const started = new Date('2026-01-10T12:00:00Z');
  const now = () => new Date('2026-01-10T12:30:00Z');
  const prior = (lastSeen: string | null, status = 'observed', first = '2026-01-01T00:00:00Z') => ({ last_seen_at: lastSeen, first_seen_at: first, observed_status: status });

  it('mede intervalo, reaparecimento e ignora indisponível; repetição na execução não conta', () => {
    const p = new RunProbe(started, now);
    p.existing(prior('2026-01-10T07:30:00Z'), true);                 // 5h → faixa 3
    p.existing(prior('2026-01-09T06:30:00Z', 'not_seen'), true);     // 30h, reaparece → faixa 5
    p.existing(prior('2026-01-10T07:30:00Z'), false);                // fonte disse indisponível: não renova, não conta
    p.existing(prior('2026-01-10T12:10:00Z'), true);                 // já tocado nesta execução → repetição
    expect(p).toMatchObject({ matched: 2, reappeared: 1, duplicates: 1, negative: 0, invalid: 0, degraded: false });
    expect(p.counts[3]).toBe(1); expect(p.counts[5]).toBe(1);
  });

  it('timestamp ausente ou inválido vira "invalid"; relógio da aplicação atrás do banco vira "negative"; nada é inventado', () => {
    const p = new RunProbe(started, now);
    p.existing(prior(null), true); p.existing(prior('lixo'), true);
    expect(p).toMatchObject({ matched: 2, invalid: 2, negative: 0 });
    const skewed = new RunProbe(started, () => new Date('2026-01-10T11:00:00Z'));   // app 1h atrás do banco
    skewed.existing(prior('2026-01-10T11:59:00Z'), true);                           // anterior ao início da execução, porém "no futuro" para a app
    expect(skewed).toMatchObject({ matched: 1, negative: 1, invalid: 0 });
    expect(p.counts.reduce((a, b) => a + b, 0) + skewed.counts.reduce((a, b) => a + b, 0)).toBe(0);
  });

  it('nunca lança: erro interno apenas marca "degraded"', () => {
    const p = new RunProbe(started, now);
    const bad: any = { get last_seen_at() { throw new Error('boom'); }, first_seen_at: null, observed_status: 'observed' };
    expect(() => p.existing(bad, true)).not.toThrow();
    expect(p.degraded).toBe(true);
  });

  it('memória O(1): o vetor de faixas nunca cresce, por mais anúncios que passem', () => {
    const p = new RunProbe(started, now);
    for (let i = 0; i < 100_000; i++) p.existing(prior('2026-01-10T07:30:00Z', 'observed', '2026-01-01T00:00:00Z'), true);
    expect(p.counts).toHaveLength(BUCKET_COUNT); expect(p.matched).toBe(100_000);
  });
});

/* ------------------------------ coletor na ingestão ------------------------------ */

type Item = Partial<CandidateListing> & { externalId: string; bad?: boolean };
class FakeAdapter implements MarketSourceAdapter {
  pages: unknown[][] = [[]];
  failAt: { page: number; error: Error } | null = null;
  constructor(public code: string, public brand: string, public coverage?: SourceCoverage) {}
  async fetchPage(cursor: string | null): Promise<Page> {
    const i = cursor ? Number(cursor) : 0;
    if (this.failAt?.page === i) throw this.failAt.error;
    return { items: this.pages[i] ?? [], nextCursor: i + 1 < this.pages.length ? String(i + 1) : null };
  }
  normalize(raw: unknown): CandidateListing {
    const o = raw as Item;
    if (o.bad) throw new Error('item inválido');
    const { bad: _b, ...rest } = o;
    return { category: 'car', brand: this.brand, model: 'Modelo Tel', version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000, ...rest };
  }
}

const created: string[] = [];
async function makeSource(coverage?: SourceCoverage, o: { threshold?: number; enabled?: boolean; brand?: string } = {}) {
  const code = `tl-${uniq('s')}`.slice(0, 38);
  await pool.query(
    `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled, missed_runs_threshold)
     VALUES ($1,$1,'partner_feed','approved','contrato de teste','{"store":true,"display":true,"aggregate":true,"redistribute":false}',$2,$3)`, [code, o.enabled ?? true, o.threshold ?? 1]);
  const adapter = new FakeAdapter(code, o.brand ?? `marcatel${tag()}`, coverage);
  registerAdapter(code, () => adapter);
  created.push(code);
  return { code, adapter };
}
afterEach(() => { while (created.length) unregisterAdapter(created.pop()!); });

const metrics = async (runId: string) => (await pool.query('SELECT * FROM market_run_metrics WHERE run_id = $1', [runId])).rows[0];
const setLastSeen = (code: string, ext: string, hoursAgo: number) =>
  pool.query(`UPDATE market_listings SET last_seen_at = now() - ($3 || ' hours')::interval WHERE external_id = $2 AND source_id = (SELECT id FROM market_sources WHERE code = $1)`, [code, ext, String(hoursAgo)]);
const listing = async (code: string, ext: string) =>
  (await pool.query('SELECT l.* FROM market_listings l JOIN market_sources s ON s.id = l.source_id WHERE s.code = $1 AND l.external_id = $2', [code, ext])).rows[0];
const runRow = async (id: string) => (await pool.query('SELECT status, complete, error_code, seen_count, created_count, updated_count, price_changes, rejected_count FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];

describe('coletor de métricas na ingestão', () => {
  it('anúncio novo: created, base anterior zero, páginas, intervalo agendado e execução limpa', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    const r = await runSource(s.code);
    const m = await metrics(r.runId);
    expect(m).toMatchObject({ coverage: 'full', observed_before: 0, matched: 0, reappeared_after_absence: 0, created: 2, duplicates_in_run: 0, pages: 1, ingest_interval_seconds: 21600, finished_cleanly: true, scheme_version: 1 });
    expect(m.gap_buckets).toEqual({ counts: new Array(16).fill(0), negative: 0, invalid: 0 });
  });

  it('anúncio reencontrado: o intervalo é medido ANTES de atualizar last_seen_at', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    await runSource(s.code);
    await setLastSeen(s.code, 'A', 5); await setLastSeen(s.code, 'B', 100);
    const r = await runSource(s.code);
    const m = await metrics(r.runId);
    expect(m).toMatchObject({ observed_before: 2, matched: 2, created: 0, reappeared_after_absence: 0, finished_cleanly: true });
    expect(m.gap_buckets.counts[3]).toBe(1);   // 5h  → [4,8)
    expect(m.gap_buckets.counts[7]).toBe(1);   // 100h → [64,128). Se medido depois da atualização, cairia na faixa 0.
    expect(m.gap_buckets.counts[0]).toBe(0);
    // e a ingestão fez o que sempre fez: last_seen_at renovado
    expect((await pool.query("SELECT count(*)::int AS n FROM market_listings l JOIN market_sources s ON s.id = l.source_id WHERE s.code = $1 AND l.last_seen_at > now() - interval '1 minute'", [s.code])).rows[0].n).toBe(2);
  });

  it('anúncio que reaparece depois de "not_seen" é contado, e a base anterior só tem os observados', async () => {
    const s = await makeSource('full', { threshold: 1 });
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    await runSource(s.code);
    s.adapter.pages = [[{ externalId: 'A' }]];
    await runSource(s.code);
    expect(await listing(s.code, 'B')).toMatchObject({ observed_status: 'not_seen' });
    await setLastSeen(s.code, 'B', 30);
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    const r = await runSource(s.code);
    const m = await metrics(r.runId);
    expect(m).toMatchObject({ observed_before: 1, matched: 2, reappeared_after_absence: 1 });
    expect(m.gap_buckets.counts[5]).toBe(1);   // B: 30h → [16,32)
    expect(await listing(s.code, 'B')).toMatchObject({ observed_status: 'observed' });
  });

  it('duplicatas do mesmo external_id na execução não inflam "matched" (na mesma página, entre páginas e em anúncio novo)', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'N' }, { externalId: 'N' }]];
    const r1 = await runSource(s.code);
    expect(await metrics(r1.runId)).toMatchObject({ created: 1, matched: 0, duplicates_in_run: 1 });
    expect(await runRow(r1.runId)).toMatchObject({ seen_count: 2, created_count: 1 });   // contadores originais intactos

    await setLastSeen(s.code, 'N', 3);
    s.adapter.pages = [[{ externalId: 'N' }], [{ externalId: 'N' }]];   // entre páginas
    const r2 = await runSource(s.code);
    expect(await metrics(r2.runId)).toMatchObject({ matched: 1, duplicates_in_run: 1, created: 0 });

    await setLastSeen(s.code, 'N', 3);
    s.adapter.pages = [[{ externalId: 'N' }, { externalId: 'N' }]];     // na mesma página
    const r3 = await runSource(s.code);
    expect(await metrics(r3.runId)).toMatchObject({ matched: 1, duplicates_in_run: 1 });
  });

  it('coleta full: cobertura "full"; coleta sample: cobertura "sample", sem ausência e sem sugerir ausência confirmada', async () => {
    const f = await makeSource('full');
    f.adapter.pages = [[{ externalId: 'A' }]];
    const rf = await runSource(f.code);
    expect(await metrics(rf.runId)).toMatchObject({ coverage: 'full', finished_cleanly: true });
    expect(await runRow(rf.runId)).toMatchObject({ complete: true });

    const s = await makeSource('sample');
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    await runSource(s.code);
    s.adapter.pages = [[{ externalId: 'A' }]];
    const rs = await runSource(s.code);
    expect(await metrics(rs.runId)).toMatchObject({ coverage: 'sample', finished_cleanly: true, matched: 1, observed_before: 2 });
    expect(await runRow(rs.runId)).toMatchObject({ status: 'succeeded', complete: false });
    expect(await listing(s.code, 'B')).toMatchObject({ missed_runs: 0, observed_status: 'observed' });   // sample nunca conta ausência
  });

  it('parcial por rate limit: cobertura "incomplete", execução não limpa, páginas parciais', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }], [{ externalId: 'B' }]];
    s.adapter.failAt = { page: 1, error: new RateLimitedError(60) };
    const r = await runSource(s.code);
    expect(r).toMatchObject({ status: 'partial', requeued: true });
    expect(await metrics(r.runId)).toMatchObject({ coverage: 'incomplete', finished_cleanly: false, pages: 1, created: 1 });
  });

  it('limite de páginas: parcial, cobertura "incomplete" (nunca full), sem ausência', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }], [{ externalId: 'B' }]];
    const r = await runSource(s.code, { maxPages: 1 });
    expect(await runRow(r.runId)).toMatchObject({ status: 'partial', error_code: 'page_limit', complete: false });
    expect(await metrics(r.runId)).toMatchObject({ coverage: 'incomplete', finished_cleanly: false, pages: 1 });
  });

  it('resposta vazia (com anúncios observados): falha, cobertura "unknown"', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }]];
    await runSource(s.code);
    s.adapter.pages = [[]];
    const r = await runSource(s.code);
    expect(await runRow(r.runId)).toMatchObject({ status: 'failed', error_code: 'empty_response' });
    expect(await metrics(r.runId)).toMatchObject({ coverage: 'unknown', finished_cleanly: false, observed_before: 1, matched: 0 });
    expect(await listing(s.code, 'A')).toMatchObject({ observed_status: 'observed', missed_runs: 0 });
  });

  it('todos os registros rejeitados: falha, cobertura "unknown"', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'x', bad: true }, { externalId: 'y', bad: true }]];
    const r = await runSource(s.code);
    expect(await runRow(r.runId)).toMatchObject({ status: 'failed', error_code: 'all_rejected', rejected_count: 2 });
    expect(await metrics(r.runId)).toMatchObject({ coverage: 'unknown', finished_cleanly: false });
  });

  it('falha de integração: o erro real é propagado e as métricas ficam registradas como "incomplete"', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }]];
    s.adapter.failAt = { page: 0, error: new SourceUnavailableError('fora do ar') };
    await expect(runSource(s.code)).rejects.toThrow(/fora do ar/);
    const run = (await pool.query("SELECT r.id FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id WHERE s.code = $1 ORDER BY started_at DESC LIMIT 1", [s.code])).rows[0];
    expect(await runRow(run.id)).toMatchObject({ status: 'failed', error_code: 'unavailable' });
    expect(await metrics(run.id)).toMatchObject({ coverage: 'incomplete', finished_cleanly: false, pages: 0 });
  });

  it('feed de arquivo (sem agendamento) registra intervalo agendado nulo: desconhecido, não inventado', async () => {
    const code = `tl-file-${uniq('f')}`.slice(0, 38);
    await pool.query(
      `INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled)
       VALUES ($1,$1,'partner_feed','approved','contrato de teste','{"store":true,"display":true,"aggregate":true,"redistribute":false}',true)`, [code]);
    await expect(runSource(code)).rejects.toThrow();   // sem arquivo pendente → fonte indisponível
    const run = (await pool.query("SELECT r.id FROM market_ingestion_runs r JOIN market_sources s ON s.id = r.source_id WHERE s.code = $1", [code])).rows[0];
    expect((await metrics(run.id)).ingest_interval_seconds).toBeNull();
  });

  it('a falha na gravação das métricas NÃO derruba a coleta nem altera seu resultado', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    await pool.query('ALTER TABLE market_run_metrics RENAME TO market_run_metrics_off');
    let r;
    try { r = await runSource(s.code); } finally { await pool.query('ALTER TABLE market_run_metrics_off RENAME TO market_run_metrics'); }
    expect(r).toMatchObject({ status: 'succeeded', complete: true });
    expect(await runRow(r.runId)).toMatchObject({ status: 'succeeded', complete: true, created_count: 2 });
    expect(await listing(s.code, 'A')).toBeTruthy(); expect(await listing(s.code, 'B')).toBeTruthy();
    expect(await metrics(r.runId)).toBeUndefined();   // ficou sem métricas, sem erro
  });

  it('idempotência por run_id: a segunda gravação não duplica nem altera', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }]];
    const r = await runSource(s.code);
    const before = await metrics(r.runId);
    const other = new RunProbe(new Date()); other.matched = 999;
    expect(await saveRunMetrics({ runId: r.runId, coverage: 'unknown', probe: other, pages: 9, intervalSeconds: 1, succeeded: false })).toBe(false);
    expect(await metrics(r.runId)).toEqual(before);
    expect((await pool.query('SELECT count(*)::int AS n FROM market_run_metrics WHERE run_id = $1', [r.runId])).rows[0].n).toBe(1);
  });

  it('saveRunMetrics NUNCA lança: com a tabela indisponível devolve false (contrato isolado da camada de ingestão, que tem a sua própria proteção)', async () => {
    const probe = new RunProbe(new Date()); probe.matched = 3;
    await pool.query('ALTER TABLE market_run_metrics RENAME TO market_run_metrics_off');
    try {
      await expect(saveRunMetrics({ runId: crypto.randomUUID(), coverage: 'full', probe, pages: 1, intervalSeconds: null, succeeded: true })).resolves.toBe(false);
    } finally { await pool.query('ALTER TABLE market_run_metrics_off RENAME TO market_run_metrics'); }
  });

  it('telemetria desligada não grava métricas', async () => {
    const s = await makeSource('full');
    s.adapter.pages = [[{ externalId: 'A' }]];
    const r = await runSource(s.code, { telemetry: false });
    expect(await metrics(r.runId)).toBeUndefined();
  });
});

/* ------------------------------ equivalência: telemetria ligada x desligada ------------------------------ */

describe('equivalência funcional: a telemetria não altera nada do que a coleta faz', () => {
  const baseBrand = `marcaeqv${tag()}`;
  const admin: { s?: Session } = {};
  let lojista: Session; let storeId: string;
  beforeAll(async () => { lojista = await register(); storeId = await makeStore(lojista); admin.s = await register(); await makePlatformAdmin(admin.s.id); });

  // Cada rodada usa a SUA marca (o histórico market_listing_changes é append-only: nem a fonte pode ser apagada depois). As marcas são normalizadas na comparação.
  async function scenario(telemetry: boolean) {
    const brand = `${baseBrand}${telemetry ? 'on' : 'off'}`;
    const s = await makeSource('full', { threshold: 2, brand });
    const items = (ids: string[], f: (i: number) => Partial<Item> = () => ({})): Item[] => ids.map((id, i) => ({ externalId: id, priceCents: 8_000_000 + i * 100_000, ...f(i) }));
    const ids = Array.from({ length: 12 }, (_, i) => `E${i}`);
    const results = [];
    s.adapter.pages = [items(ids.slice(0, 6)), items(ids.slice(6))];
    results.push(await runSource(s.code, { telemetry }));
    // 2ª: preço muda, um indisponível explícito, um duplicado, um ausente, um novo, um atributo muda
    s.adapter.pages = [[...items(ids.slice(0, 5), (i) => (i === 0 ? { priceCents: 7_000_000 } : {})), { externalId: 'E0', priceCents: 7_000_000 }, { externalId: 'E5', available: false, priceCents: 8_500_000 }, { externalId: 'E6', mileage: 41000, priceCents: 9_000_000 }],
      [...items(ids.slice(7, 11)), { externalId: 'N1', priceCents: 8_800_000 }]];
    results.push(await runSource(s.code, { telemetry }));
    // 3ª: E11 segue ausente (2 coletas completas → not_seen), E5 volta
    s.adapter.pages = [[...items(ids.slice(0, 11)), { externalId: 'N1', priceCents: 8_800_000 }]];
    results.push(await runSource(s.code, { telemetry }));

    const listings = (await pool.query(
      `SELECT external_id, category, brand_key, model_key, version_key, manufacture_year, model_year, mileage, fuel, transmission, state, city, seller_type,
              price_cents::text, observed_status, missed_runs FROM market_listings l JOIN market_sources src ON src.id = l.source_id WHERE src.code = $1 ORDER BY external_id`, [s.code])).rows;
    const changes = (await pool.query(
      `SELECT l.external_id, c.type, c.old_value, c.new_value FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id JOIN market_sources src ON src.id = l.source_id
        WHERE src.code = $1 ORDER BY c.id`, [s.code])).rows;
    const runs = (await pool.query(
      `SELECT status, complete, error_code, seen_count, created_count, updated_count, price_changes, rejected_count FROM market_ingestion_runs r JOIN market_sources src ON src.id = r.source_id
        WHERE src.code = $1 ORDER BY r.started_at`, [s.code])).rows;
    const norm = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(s.code, '<src>').replaceAll(brand, '<brand>').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ts>').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>'));
    const radar = {
      compare: norm((await api().get(`/api/radar/compare?category=car&brandKey=${brand}&modelKey=modelo-tel`).set(auth(lojista, storeId))).body),
      regions: norm((await api().get(`/api/radar/regions?category=car&brandKey=${brand}&modelKey=modelo-tel`).set(auth(lojista, storeId))).body),
    };
    const out = { listings: norm(listings), changes: norm(changes), runs, radar, counters: results.map((r) => ({ status: r.status, complete: r.complete, counters: r.counters })) };
    const metricRows = (await pool.query('SELECT count(*)::int AS n FROM market_run_metrics m JOIN market_ingestion_runs r ON r.id = m.run_id JOIN market_sources src ON src.id = r.source_id WHERE src.code = $1', [s.code])).rows[0].n;
    return { out, metricRows };
  }

  it('mesma FakeAdapter com telemetria desligada e ligada: anúncios, histórico, execuções, contadores e respostas do Radar idênticos', async () => {
    const off = await scenario(false);
    const on = await scenario(true);
    expect(off.metricRows).toBe(0); expect(on.metricRows).toBe(3);   // a única diferença: registros exclusivos de telemetria
    expect(on.out.listings.length).toBeGreaterThanOrEqual(12);
    expect(on.out.radar.compare.indicator.sample.n).toBeGreaterThan(0);   // o cenário realmente exercita o Radar
    expect(on.out.changes.some((c: any) => c.type === 'availability')).toBe(true);
    expect(on.out.changes.some((c: any) => c.type === 'price')).toBe(true);
    expect(on.out).toEqual(off.out);
  });
});

/* ------------------------------ retratos diários ------------------------------ */

const snap = async (sourceId: string) => (await pool.query('SELECT * FROM market_freshness_snapshots WHERE source_id = $1 AND snapshot_date = current_date', [sourceId])).rows;

describe('retrato diário de frescor', () => {
  it('fonte DESABILITADA entra no retrato; armazenado ≠ observado; faixas, percentis e parâmetro global coerentes', async () => {
    const src = await makeMarketSource();   // enabled = false
    const ids = await seedMarketListings(src.id, `marcasnap${tag()}`, 'mod', [1_000_000, 1_100_000, 1_200_000, 1_300_000, 1_400_000, 1_500_000]);
    await pool.query("UPDATE market_listings SET last_seen_at = now() - interval '10 days' WHERE id = ANY($1::uuid[])", [ids.slice(0, 2)]);   // fora de freshnessDays (7)
    await pool.query("UPDATE market_listings SET last_seen_at = now() - interval '2 hours' WHERE id = $1", [ids[2]]);
    await pool.query("UPDATE market_listings SET observed_status = 'not_seen' WHERE id = $1", [ids[3]]);                                    // armazenado, não observado
    await pool.query("UPDATE market_listings SET last_seen_at = now() + interval '3 hours' WHERE id = $1", [ids[4]]);                       // futuro (relógio)
    await captureFreshnessSnapshots();
    const [r] = await snap(src.id);
    expect(r).toMatchObject({ source_enabled: false, stored: 6, observed: 5, observed_without_timestamp: 0, observed_future_timestamp: 1, freshness_days_used: 7, within_freshness: 2, outside_freshness: 2, scheme_version: 1 });
    expect(r.age_buckets).toHaveLength(16);
    expect(r.age_buckets.reduce((a: number, b: number) => a + b, 0)).toBe(4);   // observados com timestamp válido (o futuro e o not_seen ficam de fora)
    expect(r.age_hours_p25).toBeLessThanOrEqual(r.age_hours_p50); expect(r.age_hours_p50).toBeLessThanOrEqual(r.age_hours_p75);
    expect(r.age_hours_p75).toBeLessThanOrEqual(r.age_hours_p95); expect(r.age_hours_p95).toBeLessThanOrEqual(r.age_hours_max);
    expect(r.age_hours_max).toBeGreaterThan(239);   // ~240h (10 dias)
  });

  it('valores exatos: idades conhecidas caem nas faixas esperadas; percentis, máximo, dentro/fora e exclusões batem com o cálculo manual', async () => {
    const src = await makeMarketSource();
    const ids = await seedMarketListings(src.id, `marcaexato${tag()}`, 'mod', Array.from({ length: 9 }, (_, i) => 1_000_000 + i * 100_000));
    const hours = [0.5, 1.5, 3, 6, 20, 100, 300];   // sempre longe das bordas das faixas (1, 2, 4, 8, 16, 32, 64, 128, 256, 512 h)
    for (let i = 0; i < hours.length; i++) await pool.query("UPDATE market_listings SET last_seen_at = now() - ($2 || ' hours')::interval WHERE id = $1", [ids[i], String(hours[i])]);
    await pool.query("UPDATE market_listings SET observed_status = 'not_seen', last_seen_at = now() - interval '50 hours' WHERE id = $1", [ids[7]]);   // armazenado, fora de tudo
    await pool.query("UPDATE market_listings SET last_seen_at = now() + interval '5 hours' WHERE id = $1", [ids[8]]);                                    // futuro
    const [f] = await computeFreshness(7, src.id);
    expect(f).toMatchObject({ stored: 9, observed: 8, observedWithoutTimestamp: 0, observedFutureTimestamp: 1, within: 6, outside: 1 });   // 7 dias = 168 h; 300 h fica fora
    expect(f.ageBuckets).toEqual([1, 1, 1, 1, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0]);   // 0.5→0, 1.5→1, 3→2, 6→3, 20→5, 100→7, 300→9
    expect(f.ageHours.p50!).toBeCloseTo(6, 1);        // mediana dos 7 valores válidos
    expect(f.ageHours.p25!).toBeCloseTo(2.25, 1);     // percentile_cont: entre 1.5 (idx 1) e 3 (idx 2) a 0.5 do caminho → 2.25
    expect(f.ageHours.p75!).toBeCloseTo(60, 0);       // entre 20 e 100 a 0.5 → 60
    expect(f.ageHours.max!).toBeCloseTo(300, 1);
    // fonte inexistente no filtro: nada; sem filtro a fonte aparece uma única vez
    expect(await computeFreshness(7, crypto.randomUUID())).toEqual([]);
    expect((await computeFreshness(7)).filter((x) => x.sourceId === src.id)).toHaveLength(1);
  });

  it('fonte sem anúncios: linha explícita com zeros e valores nulos (nada preenchido)', async () => {
    const src = await makeMarketSource();
    await captureFreshnessSnapshots();
    const [r] = await snap(src.id);
    expect(r).toMatchObject({ stored: 0, observed: 0, within_freshness: 0, outside_freshness: 0, age_buckets: null, age_hours_p25: null, age_hours_p50: null, age_hours_p75: null, age_hours_p90: null, age_hours_p95: null, age_hours_max: null });
  });

  it('idempotente por (snapshot_date, source_id): reexecutar no mesmo dia atualiza, não duplica', async () => {
    const src = await makeMarketSource();
    const ids = await seedMarketListings(src.id, `marcaidem${tag()}`, 'mod', [1_000_000, 1_100_000]);
    await captureFreshnessSnapshots();
    const first = (await snap(src.id))[0];
    await captureFreshnessSnapshots();
    expect(await snap(src.id)).toHaveLength(1);
    await pool.query("UPDATE market_listings SET last_seen_at = now() - interval '30 days' WHERE id = $1", [ids[0]]);
    await captureFreshnessSnapshots();
    const rows = await snap(src.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].outside_freshness).toBe(first.outside_freshness + 1);
    expect(new Date(rows[0].captured_at).getTime()).toBeGreaterThanOrEqual(new Date(first.captured_at).getTime());
  });

  it('não altera anúncios nem execuções (somente leitura sobre os dados de mercado)', async () => {
    const src = await makeMarketSource();
    await seedMarketListings(src.id, `marcaro${tag()}`, 'mod', [1_000_000, 1_100_000, 1_200_000]);
    const dump = async () => JSON.stringify((await pool.query('SELECT * FROM market_listings ORDER BY id')).rows) + JSON.stringify((await pool.query('SELECT * FROM market_ingestion_runs ORDER BY id')).rows)
      + JSON.stringify((await pool.query('SELECT * FROM market_listing_changes ORDER BY id')).rows);
    const before = await dump();
    await captureFreshnessSnapshots();
    expect(await dump()).toBe(before);
  });
});

/* ------------------------------ endpoint administrativo ------------------------------ */

describe('GET /admin/market/telemetry', () => {
  let admin: Session; let lojista: Session; let storeId: string;
  beforeAll(async () => { admin = await register(); await makePlatformAdmin(admin.id); lojista = await register(); storeId = await makeStore(lojista); });

  it('administrador da plataforma: contrato completo, somente leitura, sem dados pessoais', async () => {
    const s = await makeSource('sample');
    s.adapter.pages = [[{ externalId: 'A' }, { externalId: 'B' }]];
    const r1 = await runSource(s.code);
    await setLastSeen(s.code, 'A', 5);
    await runSource(s.code);
    await pool.query('ALTER TABLE market_run_metrics RENAME TO market_run_metrics_off'); // execução sem métricas
    const r3 = await runSource(s.code);
    await pool.query('ALTER TABLE market_run_metrics_off RENAME TO market_run_metrics');
    await captureFreshnessSnapshots();
    const src = (await pool.query('SELECT id FROM market_sources WHERE code = $1', [s.code])).rows[0].id;

    const before = (await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n;
    const res = await api().get(`/api/admin/market/telemetry?sourceId=${src}&days=7&runs=10`).set(auth(admin));
    expect(res.status).toBe(200);
    expect(res.body.note).toMatch(/NÃO é indicador de mercado/); expect(res.body.note).toMatch(/não significa vendido/i);
    expect(res.body.bucketScheme).toMatchObject({ version: 1, unit: 'hours' }); expect(res.body.bucketScheme.labels).toHaveLength(16);
    const [source] = res.body.sources;
    expect(res.body.sources).toHaveLength(1);
    expect(source).toMatchObject({ code: s.code, coverage: { declared: 'sample' }, listings: { stored: 2, observed: 2 }, runs: { total: 3, succeeded: 3, failed: 0 } });
    expect(source.freshness).toMatchObject({ freshnessDays: 7, within: 2, outside: 0, withinPct: 100, outsidePct: 0 });
    expect(source.age.buckets).toHaveLength(16); expect(source.age.p50).toBeGreaterThanOrEqual(0);
    expect(source.shareOfObserved.pct).toBeGreaterThan(0);
    expect(source.sufficiency).toMatchObject({ insufficient: true }); expect(source.sufficiency.reasons.join(' ')).toMatch(/amostragem/);
    expect(res.body.snapshots[0]).toMatchObject({ source: s.code, stored: 2, observed: 2 });
    const byId = new Map(res.body.runs.map((x: any) => [x.runId, x]));
    expect((byId.get(r1.runId) as any).metrics).toMatchObject({ coverage: 'sample', created: 2, finishedCleanly: true });
    expect((byId.get(r1.runId) as any).metrics.gapBuckets.buckets).toHaveLength(16);
    expect((byId.get(r3.runId) as any).metrics).toBeNull();
    expect((byId.get(r3.runId) as any).metricsUnavailableReason).toMatch(/sem métricas/);
    const { note: _n, bucketScheme: _b, ...data } = res.body;
    expect(JSON.stringify(data)).not.toMatch(/email|password|phone|telefone|vendido|removido|sold/i);   // só a nota explicativa cita "vendido/removido", e para negar
    expect((await pool.query('SELECT count(*)::int AS n FROM audit_events')).rows[0].n).toBe(before);   // leitura pura: nada auditado/escrito
  });

  it('fonte sem execução nem anúncio: estado explícito de indisponibilidade, não zero inventado', async () => {
    const src = await makeMarketSource();
    const res = await api().get(`/api/admin/market/telemetry?sourceId=${src.id}`).set(auth(admin));
    const [s] = res.body.sources;
    expect(s.age).toMatchObject({ buckets: null, available: false }); expect(s.age.reason).toMatch(/sem anúncios/);
    expect(s.freshness).toMatchObject({ withinPct: null, outsidePct: null }); expect(s.shareOfObserved).toMatchObject({ pct: 0 });
    expect(s.sufficiency.reasons).toContain('nenhuma execução registrada');
    expect(s.runs).toMatchObject({ total: 0, lastSucceededAt: null, lastPartialAt: null });
  });

  it('parâmetros inválidos recebem 400', async () => {
    expect((await api().get('/api/admin/market/telemetry?days=0').set(auth(admin))).status).toBe(400);
    expect((await api().get('/api/admin/market/telemetry?sourceId=abc').set(auth(admin))).status).toBe(400);
    expect((await api().get('/api/admin/market/telemetry?runs=1000').set(auth(admin))).status).toBe(400);
  });

  it('usuário B2B (proprietário de loja) recebe 403; sem login, 401', async () => {
    expect((await api().get('/api/admin/market/telemetry').set(auth(lojista, storeId))).status).toBe(403);
    expect((await api().get('/api/admin/market/telemetry').set(auth(lojista))).status).toBe(403);
    expect((await api().get('/api/admin/market/telemetry')).status).toBe(401);
  });

  it('não altera o contrato atual de listSources', async () => {
    const res = await api().get('/api/admin/market/sources').set(auth(admin));
    expect(res.status).toBe(200);
    const s = res.body.sources[0];
    expect(Object.keys(s).sort()).toEqual(['adapterAvailable', 'allowedUses', 'code', 'enabled', 'id', 'ingestIntervalSeconds', 'kind', 'lastRun', 'listings', 'missedRunsThreshold', 'name', 'runnable', 'termsApprovedAt', 'termsReference', 'termsStatus']);
  });
});

/* ------------------------------ garantias estáticas (aditivo e isolado) ------------------------------ */

describe('S0 é aditivo e nenhuma regra do Radar lê a telemetria', () => {
  const root = path.resolve(__dirname, '../src');
  it('a migration 012 só cria tabelas e índices (nenhuma tabela existente é alterada)', () => {
    const up = fs.readFileSync(path.join(root, 'db/migrations/012_market_telemetry.sql'), 'utf8').replace(/--.*$/gm, '').replace(/ON (DELETE|UPDATE) (CASCADE|SET NULL|RESTRICT)/gi, '');
    expect(up).not.toMatch(/\b(ALTER|UPDATE|DELETE|INSERT|DROP|TRUNCATE)\b/i);
    const statements = up.split(';').map((x) => x.trim()).filter(Boolean);
    for (const st of statements) expect(st).toMatch(/^CREATE (TABLE|INDEX)\b/i);
    const down = fs.readFileSync(path.join(root, 'db/migrations/012_market_telemetry.down.sql'), 'utf8');
    expect(down).toMatch(/DROP TABLE IF EXISTS market_freshness_snapshots/); expect(down).toMatch(/DROP TABLE IF EXISTS market_run_metrics/);
  });

  it('nenhum arquivo do Radar (além da telemetria) referencia as tabelas de telemetria', () => {
    const dir = path.join(root, 'modules/market-radar');
    const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.ts') && !/^telemetry/.test(path.basename(f)));
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toMatch(/market_run_metrics|market_freshness_snapshots/);
  });

  it('as colunas das tabelas existentes não ganharam nada com o S0', async () => {
    const cols = async (t: string) => (await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position", [t])).rows.map((r) => r.column_name);
    expect(await cols('market_ingestion_runs')).toEqual(['id', 'source_id', 'status', 'complete', 'started_at', 'finished_at', 'seen_count', 'created_count', 'updated_count', 'price_changes', 'rejected_count', 'error_code', 'error_message', 'source_as_of', 'feed_upload_id', 'job_id', 'job_lease_token']);  // S0.1 (013): source_as_of, feed_upload_id; S0.2 (014): job_id, job_lease_token — exatamente estas, nenhuma outra
    expect(await cols('market_listing_changes')).toEqual(['id', 'listing_id', 'run_id', 'type', 'old_value', 'new_value', 'observed_at']);
  });

  it('agenda o retrato diário sem tocar nos agendamentos de coleta', async () => {
    const { registerMarketSchedules, syncMarketSchedules } = await import('../src/modules/market-radar/jobs.js');
    await registerMarketSchedules();
    const sch = async () => (await pool.query("SELECT name, interval_seconds, enabled FROM job_schedules WHERE name = 'market.freshness_snapshot'")).rows;
    expect(await sch()).toEqual([{ name: 'market.freshness_snapshot', interval_seconds: 86400, enabled: true }]);
    await syncMarketSchedules();   // roda a cada 5 min: só gerencia "market.ingest:<fonte>" e não pode desligar o retrato diário
    expect(await sch()).toEqual([{ name: 'market.freshness_snapshot', interval_seconds: 86400, enabled: true }]);
  });
});
