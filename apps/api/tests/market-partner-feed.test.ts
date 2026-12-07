import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { parseCsv, detectDelimiter, decodeBytes } from '../src/modules/market-radar/csv.js';
import { syncMarketSchedules } from '../src/modules/market-radar/jobs.js';
import { parseDecimal } from '../src/modules/market-radar/partner-feed.service.js';
import { ingestPartnerFeed } from '../src/modules/market-radar/ingestion.direct.js';
import { api, auth, makePlatformAdmin, register, uniq, type Session } from './helpers.js';

// Parceiros e arquivos SINTÉTICOS: existem só nestes testes. Dois layouts diferentes provam que a camada é genérica.
let admin: Session;
beforeAll(async () => { admin = await register('Admin Plataforma'); await makePlatformAdmin(admin.id); });
const A = () => ({ ...auth(admin) });

const MAP_PT = { externalId: 'Código', brand: 'Montadora', model: 'Modelo', version: 'Versão', years: 'Ano Fab/Mod', mileage: 'KM', price: 'Preço', fuel: 'Combustível', transmission: 'Câmbio', state: 'UF', city: 'Cidade', available: 'Disponível' };
const MAP_EN = { externalId: 'id', category: 'type', brand: 'make', model: 'model', manufactureYear: 'year', modelYear: 'model_year', mileage: 'odometer', price: 'price_cents' };
const PT_HEAD = 'Código;Montadora;Modelo;Versão;Ano Fab/Mod;KM;Preço;Combustível;Câmbio;UF;Cidade;Disponível;Telefone vendedor';
const ptRow = (id: string, over: Partial<Record<string, string>> = {}) => {
  const r = { id, brand: 'Marca Feed', model: `Modelo ${id}`, ver: '1.0 Flex', years: '2021/2022', km: '45.000', price: 'R$ 89.900,50', fuel: 'Flex', trans: 'Automático', uf: 'rj', city: 'Niterói', avail: 'Sim', ...over };
  return [r.id, r.brand, r.model, r.ver, r.years, r.km, r.price, r.fuel, r.trans, r.uf, r.city, r.avail, '21999990000'].join(';');
};
const csv = (head: string, ...rows: string[]) => [head, ...rows].join('\r\n') + '\r\n';

async function partner(layout: 'pt' | 'en' = 'pt', over: { approve?: boolean; threshold?: number } = {}) {
  const code = `p-${uniq('x')}`.slice(0, 38).toLowerCase();
  const c = await api().post('/api/admin/market/sources').set(A()).send({ code, name: `Parceiro ${code}` });
  expect(c.status).toBe(201); const id = c.body.source.id as string;
  const cfg = await api().put(`/api/admin/market/sources/${id}/feed`).set(A()).send(layout === 'pt'
    ? { delimiter: 'auto', mapping: MAP_PT, defaults: { category: 'car', sellerType: 'dealer' }, priceUnit: 'reais' }
    : { delimiter: ',', mapping: MAP_EN, defaults: {}, priceUnit: 'cents' });
  expect(cfg.status).toBe(200);
  if (over.approve !== false) {
    const ap = await api().patch(`/api/admin/market/sources/${id}`).set(A()).send({ termsStatus: 'approved', termsReference: 'contrato sintético de teste', allowedUses: { store: true, display: true, aggregate: true, redistribute: false }, enabled: true, missedRunsThreshold: over.threshold ?? 1 });
    expect(ap.status).toBe(200);
  }
  return { id, code };
}
const upload = (id: string, body: string | Buffer, qs = '') => api().post(`/api/admin/market/sources/${id}/feed/uploads?filename=estoque.csv${qs}`).set(A()).set('Content-Type', 'text/csv').send(Buffer.isBuffer(body) ? body : Buffer.from(body));
const listings = async (code: string) => (await pool.query(`SELECT l.* FROM market_listings l JOIN market_sources s ON s.id = l.source_id WHERE s.code = $1 ORDER BY l.external_id`, [code])).rows;

describe('feeds de parceiros', () => {
  it('é genérico: dois parceiros com layouts diferentes entram pelo mesmo caminho e são normalizados', async () => {
    const a = await partner('pt');
    const up = await upload(a.id, csv(PT_HEAD, ptRow('A1'), ptRow('A2', { price: '75000', km: '12000', fuel: 'Gasolina', trans: 'Manual', uf: 'SP', avail: 'Não', years: '2019/2019' })));
    expect(up.status).toBe(202); expect(up.body).toMatchObject({ rowsTotal: 2, accepted: 2, skipped: 0 });
    const r = await ingestPartnerFeed(a.code);
    expect(r).toMatchObject({ status: 'succeeded', complete: true, counters: { seen: 2, created: 2, rejected: 0 } });
    const l = await listings(a.code);
    expect(l[0]).toMatchObject({ external_id: 'A1', category: 'car', brand_key: 'marca feed', manufacture_year: 2021, model_year: 2022, mileage: 45000, price_cents: 8990050, fuel: 'flex', transmission: 'automatic', state: 'RJ', seller_type: 'dealer', observed_status: 'observed' });
    expect(l[1]).toMatchObject({ price_cents: 7500000, fuel: 'gasoline', transmission: 'manual', state: 'SP', observed_status: 'not_seen' });

    const b = await partner('en');
    const up2 = await upload(b.id, csv('id,type,make,model,year,model_year,odometer,price_cents,notes', 'X1,Moto,Outra Marca,Mod X,2020,2020,8000,2500000,"obs, com vírgula"'));
    expect(up2.status).toBe(202);
    expect((await ingestPartnerFeed(b.code))!.counters.created).toBe(1);
    expect((await listings(b.code))[0]).toMatchObject({ category: 'motorcycle', price_cents: 2500000, mileage: 8000, seller_type: 'unknown' });
  });

  it('lê arquivos em Windows-1252 (planilhas brasileiras)', async () => {
    const p = await partner('pt');
    const text = csv(PT_HEAD, ptRow('L1', { city: 'São Gonçalo', brand: 'Citroën' }));
    const up = await upload(p.id, Buffer.from(text, 'latin1'));
    expect(up.status).toBe(202);
    await ingestPartnerFeed(p.code);
    expect((await listings(p.code))[0]).toMatchObject({ city: 'São Gonçalo', brand: 'Citroën' });
  });

  it('validação sem gravar (dryRun): mostra amostra e linhas rejeitadas com o motivo; colunas faltando são recusadas', async () => {
    const p = await partner('pt', { approve: false }); // antes da aprovação, só validar
    const d = await upload(p.id, csv(PT_HEAD, ptRow('D1'), ptRow('D2', { price: 'abc' }), ptRow('D3', { years: 'xx' }), ptRow('D1')), '&dryRun=true');
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ dryRun: true, rowsTotal: 4, accepted: 1, skipped: 3, duplicates: 1, delimiter: ';' });
    expect(d.body.rejectedExamples.map((x: any) => x.reason).join('|')).toMatch(/preço inválido.*anos inválidos|anos inválidos.*preço inválido|preço inválido/s);
    expect(d.body.sample[0]).toMatchObject({ externalId: 'D1', priceCents: 8990050 });
    expect((await pool.query('SELECT count(*)::int AS n FROM market_feed_uploads WHERE source_id = $1', [p.id])).rows[0].n).toBe(0);
    const miss = await upload(p.id, csv('a;b', '1;2'), '&dryRun=true');
    expect(miss.status).toBe(400); expect(miss.body.error.message ?? miss.body.message).toMatch(/Colunas mapeadas que não existem/);
  });

  it('trava de termos: sem contrato aprovado nada é gravado; colunas não mapeadas nunca são guardadas', async () => {
    const p = await partner('pt', { approve: false });
    const body = csv(PT_HEAD, ptRow('T1'));
    const blocked = await upload(p.id, body);
    expect(blocked.status).toBe(400);
    expect((await pool.query('SELECT count(*)::int AS n FROM market_feed_rows r JOIN market_feed_uploads u ON u.id = r.upload_id WHERE u.source_id = $1', [p.id])).rows[0].n).toBe(0);
    await api().patch(`/api/admin/market/sources/${p.id}`).set(A()).send({ termsStatus: 'approved', termsReference: 'contrato sintético de teste', allowedUses: { store: true, display: true, aggregate: true, redistribute: false }, enabled: true });
    expect((await upload(p.id, body)).status).toBe(202);
    const rows = (await pool.query('SELECT data FROM market_feed_rows r JOIN market_feed_uploads u ON u.id = r.upload_id WHERE u.source_id = $1', [p.id])).rows;
    expect(JSON.stringify(rows)).not.toContain('21999990000'); // "Telefone vendedor" não está mapeado
  });

  it('cada arquivo é processado uma vez; o arquivo bruto é apagado; arquivo idêntico pendente e arquivo antigo são recusados', async () => {
    const p = await partner('pt');
    const f1 = csv(PT_HEAD, ptRow('U1'));
    expect((await upload(p.id, f1)).status).toBe(202);
    expect((await upload(p.id, f1)).status).toBe(409);
    const f2 = csv(PT_HEAD, ptRow('U1'), ptRow('U2'));
    expect((await upload(p.id, f2)).status).toBe(202); // substitui o anterior ainda não processado
    const st = (await pool.query('SELECT status, (SELECT count(*)::int FROM market_feed_rows r WHERE r.upload_id = u.id) AS rows FROM market_feed_uploads u WHERE source_id = $1 ORDER BY created_at', [p.id])).rows;
    expect(st.map((s) => s.status)).toEqual(['superseded', 'ready']); expect(st[0].rows).toBe(0);
    expect((await ingestPartnerFeed(p.code))!.counters.created).toBe(2);
    const seen = (await listings(p.code))[0].last_seen_at;
    expect(await ingestPartnerFeed(p.code)).toBeNull(); // sem arquivo novo não há coleta: não renova "visto em"
    expect((await listings(p.code))[0].last_seen_at).toEqual(seen);
    expect((await pool.query("SELECT status, (SELECT count(*)::int FROM market_feed_rows r WHERE r.upload_id = u.id) AS rows FROM market_feed_uploads u WHERE id = (SELECT id FROM market_feed_uploads WHERE source_id = $1 AND status='ingested')", [p.id])).rows[0]).toMatchObject({ status: 'ingested', rows: 0 });
    const old = new Date(Date.now() - 20 * 86400_000).toISOString().slice(0, 10);
    const stale = await upload(p.id, csv(PT_HEAD, ptRow('U9')), `&asOf=${old}`);
    expect(stale.status).toBe(400); expect(JSON.stringify(stale.body)).toMatch(/mais de \d+ dias/);
    const fut = await upload(p.id, csv(PT_HEAD, ptRow('U9')), `&asOf=${new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10)}`);
    expect(fut.status).toBe(400);
  });

  it('retrato completo: preço novo gera histórico e anúncio ausente deixa de ser observado (sem virar "venda")', async () => {
    const p = await partner('pt', { threshold: 1 });
    await upload(p.id, csv(PT_HEAD, ptRow('S1'), ptRow('S2'))); await ingestPartnerFeed(p.code);
    await upload(p.id, csv(PT_HEAD, ptRow('S1', { price: '80.000,00' })));
    const r = await ingestPartnerFeed(p.code);
    expect(r!.counters.priceChanges).toBe(1);
    const l = await listings(p.code);
    expect(l.find((x) => x.external_id === 'S1')).toMatchObject({ price_cents: 8000000, observed_status: 'observed' });
    expect(l.find((x) => x.external_id === 'S2')).toMatchObject({ observed_status: 'not_seen' });
    expect(JSON.stringify(l)).not.toMatch(/sold|vendid/i);
  });

  it('mapeamento inválido é recusado; só administrador da plataforma; parceiros não têm agendamento nem coleta sem arquivo', async () => {
    const p = await partner('pt');
    const bad = await api().put(`/api/admin/market/sources/${p.id}/feed`).set(A()).send({ mapping: { brand: 'M' }, defaults: {} });
    expect(bad.status).toBeGreaterThanOrEqual(400); expect(bad.status).toBeLessThan(500);
    expect(JSON.stringify(bad.body)).toMatch(/externalId|obrigatório/);
    const dup = await api().put(`/api/admin/market/sources/${p.id}/feed`).set(A()).send({ mapping: { ...MAP_EN, brand: 'id' }, priceUnit: 'cents' });
    expect(dup.status).toBeGreaterThanOrEqual(400);
    const user = await register();
    expect((await api().get(`/api/admin/market/sources/${p.id}/feed`).set(auth(user))).status).toBe(403);
    expect((await api().get(`/api/admin/market/sources/${p.id}/feed`)).status).toBe(401);
    expect((await api().post('/api/admin/market/sources').set(auth(user)).send({ code: 'zzz-x', name: 'Zzz' })).status).toBe(403);
    expect((await api().post(`/api/admin/market/sources/${p.id}/run`).set(A())).status).toBe(400); // sem arquivo pendente
    await syncMarketSchedules();
    const sch = await pool.query('SELECT enabled FROM job_schedules WHERE name = $1', [`market.ingest:${p.code}`]);
    expect(sch.rows.every((x) => x.enabled === false)).toBe(true);
    expect((await api().post('/api/admin/market/sources').set(A()).send({ code: p.code, name: 'Repetido' })).status).toBe(409);
  });

  it('novo parceiro nasce sem termos e desabilitado; auditoria registra envio e mapeamento', async () => {
    const p = await partner('pt', { approve: false });
    const s = (await pool.query('SELECT terms_status, enabled FROM market_sources WHERE id = $1', [p.id])).rows[0];
    expect(s).toEqual({ terms_status: 'unverified', enabled: false });
    const a = await pool.query("SELECT action FROM audit_events WHERE entity_id = $1 AND action LIKE 'market.%'", [p.id]);
    expect(a.rows.map((x) => x.action)).toEqual(expect.arrayContaining(['market.source_created', 'market.feed_config_saved']));
  });
});

describe('CSV e números', () => {
  it('parser: aspas, vírgulas e quebras de linha dentro de campo, CRLF, BOM e detecção de separador', () => {
    const t = 'a;b;c\r\n1;"x;y";"linha1\nlinha2"\r\n2;"aspas ""duplas""";z';
    expect(detectDelimiter(t)).toBe(';');
    expect(parseCsv(t, ';')).toEqual([['a', 'b', 'c'], ['1', 'x;y', 'linha1\nlinha2'], ['2', 'aspas "duplas"', 'z']]);
    expect(detectDelimiter('a,b,c\n1,2,3')).toBe(',');
    expect(() => parseCsv('a,b\n"aberta,1', ',')).toThrow(/aspas/);
    expect(decodeBytes(Buffer.from('﻿nome;idade'))).toBe('nome;idade');
    expect(decodeBytes(Buffer.from('São', 'latin1'))).toBe('São');
  });
  it('parseDecimal: formatos brasileiro e internacional', () => {
    expect(parseDecimal('R$ 89.900,50')).toBe(89900.5); expect(parseDecimal('89900.50')).toBe(89900.5); expect(parseDecimal('45.000 km')).toBe(45000);
    expect(parseDecimal('1,234.56')).toBe(1234.56); expect(parseDecimal('1.234.567')).toBe(1234567); expect(parseDecimal('75000')).toBe(75000);
    expect(parseDecimal('abc')).toBeNull(); expect(parseDecimal('')).toBeNull();
  });
});
