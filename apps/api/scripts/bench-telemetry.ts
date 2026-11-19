/**
 * Medição reproduzível do custo da telemetria (S0). SOMENTE contra banco de teste (aborta se a URL não contiver "test").
 *
 *   TEST_DATABASE_URL=postgres://.../tratofeito_test JWT_SECRET=x NODE_ENV=test npx tsx scripts/bench-telemetry.ts [itens] [repetições]
 *
 * O banco de teste precisa já ter o schema (rode `npx vitest run` antes). Dados sintéticos; o script não toca em banco de desenvolvimento.
 * Mede: (1) tempo de uma coleta com e sem coletor, (2) memória/tempo do coletor isolado, (3) custo da consulta do retrato diário e do endpoint,
 * (4) tamanho real das linhas gravadas. Nada é estimado "de cabeça": todo número impresso vem de uma execução.
 */
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

const url = process.env.TEST_DATABASE_URL ?? 'postgres://tratofeito:tratofeito_dev@localhost:5432/tratofeito_test';
if (!/test/.test(new URL(url).pathname)) throw new Error('bench-telemetry só roda contra banco de teste');
process.env.DATABASE_URL = url; process.env.NODE_ENV ??= 'test'; process.env.LOG_LEVEL = 'silent';
process.env.JWT_SECRET ??= 'bench-secret-bench-secret-bench-secret-bench-secret';

const N = Number(process.argv[2] ?? 20_000);
const REPS = Number(process.argv[3] ?? 5);
const PAGE = 500;

const { pool } = await import('../src/db/pool.js');
const { runSource } = await import('../src/modules/market-radar/ingestion.service.js');
const { registerAdapter, unregisterAdapter } = await import('../src/modules/market-radar/sources/registry.js');
const { captureFreshnessSnapshots, getTelemetry } = await import('../src/modules/market-radar/telemetry.service.js');
const { RunProbe } = await import('../src/modules/market-radar/telemetry.js');

const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const fmt = (ms: number) => `${ms.toFixed(1)} ms`;

class Fake {
  coverage = 'full' as const;
  constructor(public code: string, private brand: string) {}
  async fetchPage(cursor: string | null) {
    const from = cursor ? Number(cursor) : 0;
    const items = Array.from({ length: Math.min(PAGE, N - from) }, (_, i) => ({ id: `B${from + i}`, price: 5_000_000 + ((from + i) % 400) * 10_000 }));
    return { items, nextCursor: from + PAGE < N ? String(from + PAGE) : null };
  }
  normalize(raw: any) {
    return { externalId: raw.id, category: 'car' as const, brand: this.brand, model: `Modelo ${(Number(raw.id.slice(1)) % 25)}`, version: 'Base', manufactureYear: 2020, modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: raw.price };
  }
}

async function mkSource(tagName: string) {
  const code = `bench-${tagName}-${crypto.randomUUID().slice(0, 8)}`;
  await pool.query(`INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled, missed_runs_threshold)
    VALUES ($1,$1,'partner_feed','approved','bench','{"store":true,"display":true,"aggregate":true,"redistribute":false}',true,3)`, [code]);
  registerAdapter(code, () => new Fake(code, `marcabench${tagName}`) as any);
  return code;
}

console.log(`itens por coleta: ${N} (${Math.ceil(N / PAGE)} páginas) · repetições: ${REPS} · banco: ${new URL(url).pathname}`);

// (1) Coleta: mesma carga, coletor desligado x ligado. Fase "nova" (INSERT) e fase "reencontro" (UPDATE), em fontes separadas e idênticas.
const off = await mkSource('off'); const on = await mkSource('on');
const t = async (code: string, telemetry: boolean) => { const s = performance.now(); await runSource(code, { telemetry }); return performance.now() - s; };
const insOff = await t(off, false); const insOn = await t(on, true);
console.log(`\n(1) coleta com anúncios NOVOS      desligada: ${fmt(insOff)}   ligada: ${fmt(insOn)}   diferença: ${fmt(insOn - insOff)} (${(((insOn - insOff) / insOff) * 100).toFixed(1)}%)`);
// Reencontro: MESMA fonte, alternando desligado/ligado e invertendo a ordem a cada par (anula viés de ordem, de cache e de fonte).
const reOff: number[] = []; const reOn: number[] = [];
for (let i = 0; i < REPS; i++) {
  if (i % 2 === 0) { reOff.push(await t(off, false)); reOn.push(await t(off, true)); } else { reOn.push(await t(off, true)); reOff.push(await t(off, false)); }
}
const mOff = median(reOff); const mOn = median(reOn);
const spread = (a: number[]) => `${fmt(Math.min(...a))} a ${fmt(Math.max(...a))}`;
console.log(`    coleta com REENCONTRO (mediana de ${REPS}, mesma fonte, ordem alternada) desligada: ${fmt(mOff)}   ligada: ${fmt(mOn)}   diferença: ${fmt(mOn - mOff)} (${(((mOn - mOff) / mOff) * 100).toFixed(1)}%)`);
console.log(`    amplitude desligada: ${spread(reOff)}   ligada: ${spread(reOn)}   (ruído entre repetições da MESMA configuração: ${(((Math.max(...reOff) - Math.min(...reOff)) / mOff) * 100).toFixed(1)}%)`);

// Custo isolado das duas operações extras por execução (COUNT inicial e INSERT final), medido diretamente.
{
  const srcId = (await pool.query('SELECT id FROM market_sources WHERE code = $1', [off])).rows[0].id;
  const c: number[] = []; for (let i = 0; i < REPS; i++) { const x = performance.now(); await pool.query("SELECT count(*)::int FROM market_listings WHERE source_id = $1 AND observed_status = 'observed'", [srcId]); c.push(performance.now() - x); }
  console.log(`    custo isolado do COUNT inicial (base anterior, ${N} observados): mediana ${fmt(median(c))}`);
}

// (2) Coletor isolado: tempo por chamada e memória (vetor fixo de contadores).
{
  const probe = new RunProbe(new Date(Date.now() - 60_000));
  const prior = { last_seen_at: new Date(Date.now() - 5 * 3_600_000), first_seen_at: new Date(Date.now() - 99 * 3_600_000), observed_status: 'observed' };
  global.gc?.(); const h0 = process.memoryUsage().heapUsed;
  const CALLS = 1_000_000; const s = performance.now();
  for (let i = 0; i < CALLS; i++) probe.existing(prior, true);
  const el = performance.now() - s; global.gc?.(); const h1 = process.memoryUsage().heapUsed;
  console.log(`\n(2) coletor isolado: ${CALLS.toLocaleString('pt-BR')} chamadas em ${fmt(el)} (${((el / CALLS) * 1000).toFixed(3)} µs/chamada) · faixas retidas: ${probe.counts.length} · variação de heap: ${((h1 - h0) / 1024).toFixed(0)} KiB${global.gc ? '' : ' (sem --expose-gc: valor indicativo)'}`);
}

// (3) Consulta do retrato e do endpoint, com volume maior (gerado por SQL; fontes próprias, sem histórico, removidas ao final).
{
  const BIG = Number(process.argv[4] ?? 200_000);
  const ids: string[] = [];
  for (let k = 0; k < 3; k++) {
    const code = `bench-big-${k}-${crypto.randomUUID().slice(0, 6)}`;
    const r = await pool.query(`INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled) VALUES ($1,$1,'partner_feed','approved','bench','{"store":true,"display":true,"aggregate":true,"redistribute":false}',$2) RETURNING id`, [code, k !== 2]);
    ids.push(r.rows[0].id);
    await pool.query(
      `INSERT INTO market_listings (source_id, external_id, category, brand_key, model_key, brand, model, manufacture_year, model_year, mileage, state, price_cents, fingerprint, observed_status, last_seen_at)
       SELECT $1::uuid, 'g' || g, 'car', 'benchbig', 'm' || (g % 50), 'benchbig', 'm' || (g % 50), 2020, 2021, 40000, 'RJ', 5000000 + g, md5(g::text || ($1::uuid)::text),
              CASE WHEN g % 10 = 0 THEN 'not_seen' ELSE 'observed' END, now() - (random() * 60 * 24 || ' hours')::interval
         FROM generate_series(1, $2::int) g`, [r.rows[0].id, Math.floor(BIG / 3)]);
  }
  await pool.query('ANALYZE market_listings');
  const snap: number[] = []; const api: number[] = [];
  for (let i = 0; i < REPS; i++) {
    let s = performance.now(); await captureFreshnessSnapshots(); snap.push(performance.now() - s);
    s = performance.now(); await getTelemetry({ snapshotDays: 30, runs: 30 }); api.push(performance.now() - s);
  }
  const total = (await pool.query('SELECT count(*)::int AS n FROM market_listings')).rows[0].n;
  console.log(`\n(3) volume total na tabela de anúncios: ${total.toLocaleString('pt-BR')} (fontes de apoio: ${BIG.toLocaleString('pt-BR')})`);
  console.log(`    retrato diário (todas as fontes)  mediana: ${fmt(median(snap))}  amostras: ${snap.map(fmt).join(', ')}`);
  console.log(`    endpoint GET /admin/market/telemetry (serviço, sem HTTP)  mediana: ${fmt(median(api))}  amostras: ${api.map(fmt).join(', ')}`);
  const plan = (await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) SELECT count(*) FROM market_listings l WHERE l.source_id = $1 AND l.observed_status = 'observed'`, [ids[0]])).rows.map((r) => r['QUERY PLAN']);
  console.log(`    plano de uma contagem por fonte (referência):\n      ${plan.slice(0, 4).join('\n      ')}`);
  await pool.query('DELETE FROM market_freshness_snapshots WHERE source_id = ANY($1::uuid[])', [ids]);
  await pool.query('DELETE FROM market_sources WHERE id = ANY($1::uuid[])', [ids]);
}

// (4) Tamanho real das linhas gravadas.
{
  const a = (await pool.query('SELECT count(*)::int AS n, round(avg(pg_column_size(t.*)))::int AS bytes FROM market_run_metrics t')).rows[0];
  const b = (await pool.query('SELECT count(*)::int AS n, round(avg(pg_column_size(t.*)))::int AS bytes FROM market_freshness_snapshots t')).rows[0];
  console.log(`\n(4) market_run_metrics: ${a.n} linhas, ${a.bytes} bytes/linha (média, sem índices) · market_freshness_snapshots: ${b.n} linhas, ${b.bytes} bytes/linha`);
  console.log(`    projeção anual = linhas/dia × 365 × bytes/linha. Exemplo HIPOTÉTICO (não é previsão): 10 fontes × 4 coletas/dia = ${((10 * 4 * 365 * a.bytes) / 1024 / 1024).toFixed(1)} MiB/ano de métricas e 10 fontes × 365 = ${((10 * 365 * b.bytes) / 1024 / 1024).toFixed(1)} MiB/ano de retratos (sem índices).`);
}

unregisterAdapter(off); unregisterAdapter(on);
await pool.end();
