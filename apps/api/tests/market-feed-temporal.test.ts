import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { feedWatermark } from '../src/modules/market-radar/ingestion.service.js';
import { claimFeedRun, ingestPartnerFeed, runSource } from '../src/modules/market-radar/ingestion.direct.js';
import { registerAdapter, unregisterAdapter } from '../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, MarketSourceAdapter, Page } from '../src/modules/market-radar/sources/types.js';
import { D, counts, listingsOf, makeFeedSource, poison, row, runsOf, send, sendHttp, uploadsOf } from './feed-helpers.js';
import { api, auth, makePlatformAdmin, register, uniq, type Session } from './helpers.js';

// S0.1 — separação temporal dos feeds CSV. D(k) = k dias atrás: MENOR k = referência mais RECENTE.
let admin: Session;
beforeAll(async () => { admin = await register('Admin Plataforma'); await makePlatformAdmin(admin.id); });
afterEach(async () => { await poison(false); });

const runAll = async (code: string) => (await ingestPartnerFeed(code))!;
const audit = async (uploadId: string) => (await pool.query("SELECT data FROM audit_events WHERE action = 'market.feed_uploaded' AND data->>'uploadId' = $1", [uploadId])).rows[0]?.data;

describe('S0.1 — referência da fonte (as_of) separada do recebimento', () => {
  it('T1: as_of válido preenche F; execução e upload registram a referência; last_seen_at segue sendo recebimento', async () => {
    const s = await makeFeedSource(admin);
    const up = await send(admin, s.id, [row('A1'), row('A2')], D(1));
    expect(up).toMatchObject({ regressive: false, priorReference: null });
    const r = await runAll(s.code);
    expect(r.status).toBe('succeeded');
    const l = await listingsOf(s.id);
    expect(l.map((x) => [x.sa, x.fsa])).toEqual([[D(1), D(1)], [D(1), D(1)]]);
    expect(l[0].last_seen_at).toBeInstanceOf(Date); expect(l[0].first_seen_at).toBeInstanceOf(Date); // recebimento: timestamps reais, não a data da fonte
    const [run] = await runsOf(s.id); const [u] = await uploadsOf(s.id);
    expect(run).toMatchObject({ status: 'succeeded', sa: D(1), feed_upload_id: up.uploadId });
    expect(u).toMatchObject({ as_of: D(1), regressive: false, prior: null, run_id: run.id, status: 'ingested' });
  });

  it('T2: sem as_of nada é preenchido nem inferido (upload, execução e anúncios)', async () => {
    const s = await makeFeedSource(admin);
    const up = await send(admin, s.id, [row('B1')]);
    expect(up).toMatchObject({ regressive: false, priorReference: null });
    await runAll(s.code);
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: null, fsa: null });
    expect((await runsOf(s.id))[0]).toMatchObject({ sa: null, feed_upload_id: up.uploadId });
    expect((await uploadsOf(s.id))[0]).toMatchObject({ as_of: null, regressive: false, prior: null });
  });

  it('T3: data futura continua recusada como antes e nada é gravado', async () => {
    const s = await makeFeedSource(admin);
    await expect(send(admin, s.id, [row('C1')], D(-5))).rejects.toMatchObject({ status: 400 });
    expect(await counts(s.id)).toMatchObject({ uploads: 0, rows: 0, runs: 0 });
  });

  it('T4: arquivo antigo (acima de freshnessDays) continua recusado como antes', async () => {
    const s = await makeFeedSource(admin);
    await expect(send(admin, s.id, [row('C2')], D(60))).rejects.toMatchObject({ status: 400 });
    expect(await counts(s.id)).toMatchObject({ uploads: 0, runs: 0 });
  });

  it('T5: uploads crescentes — source_as_of acompanha, first_source_as_of fica; F não é "mudança" (updated_at, histórico, contadores)', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('D1')], D(3)); await runAll(s.code);
    const before = (await listingsOf(s.id))[0];
    const changes = async () => Number((await pool.query("SELECT count(*)::int AS n FROM market_listing_changes c JOIN market_listings l ON l.id = c.listing_id WHERE l.source_id = $1", [s.id])).rows[0].n);
    const c0 = await changes();
    await send(admin, s.id, [row('D1')], D(2)); await runAll(s.code);
    await send(admin, s.id, [row('D1')], D(1)); await runAll(s.code);
    const after = (await listingsOf(s.id))[0];
    expect(after).toMatchObject({ sa: D(1), fsa: D(3) });
    expect(after.last_seen_at.getTime()).toBeGreaterThan(before.last_seen_at.getTime());
    expect(after.updated_at.getTime()).toBe(before.updated_at.getTime()); // gravar F não toca updated_at
    expect(await changes()).toBe(c0);                                     // nem gera histórico
    expect((await runsOf(s.id)).every((r) => r.updated_count === 0)).toBe(true); // nem conta como atualização
  });

  it('T6: referência anterior à marca d\'água é ACEITA, marcada regressiva e auditada; F do anúncio não regride; as_of preservado', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('E1')], D(1)); await runAll(s.code);
    const up = await send(admin, s.id, [row('E1', { price: '9000000' })], D(2));
    expect(up).toMatchObject({ regressive: true, priorReference: D(1) });
    expect(await audit(up.uploadId)).toMatchObject({ asOf: D(2), regressive: true, priorReference: D(1) });
    await runAll(s.code);
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: D(1), fsa: D(1) });          // nunca regride
    const [r1, r2] = await runsOf(s.id);
    expect([r1.sa, r2.sa]).toEqual([D(1), D(2)]);                                        // a execução registra o DECLARADO
    const [u1, u2] = await uploadsOf(s.id);
    expect([u1.as_of, u2.as_of]).toEqual([D(1), D(2)]);                                  // trilha de auditoria preservada
    expect(u2).toMatchObject({ regressive: true, prior: D(1) });
    // a listagem administrativa expõe os mesmos campos (documentado em API_DOCUMENTATION)
    const list = await api().get(`/api/admin/market/sources/${s.id}/feed`).set(auth(admin));
    expect(list.status).toBe(200);
    expect(list.body.uploads.map((x: any) => [x.regressive, x.priorReference])).toEqual([[true, D(1)], [false, null]]);
  });

  it('T7: first_source_as_of é a PRIMEIRA referência conhecida, não a menor data cronológica', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('F1')], D(1)); await runAll(s.code);
    await send(admin, s.id, [row('F1')], D(3)); await runAll(s.code);   // data mais antiga chega depois
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: D(1), fsa: D(1) });
  });

  it('T8: anúncio ausente de uma coleta: ausência como hoje, F intocado e ausência não é venda', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('G1'), row('G2')], D(2)); await runAll(s.code);
    await send(admin, s.id, [row('G1')], D(1)); await runAll(s.code);
    const [g1, g2] = await listingsOf(s.id);
    expect(g1).toMatchObject({ sa: D(1), missed_runs: 0 });
    expect(g2).toMatchObject({ sa: D(2), fsa: D(2), missed_runs: 1, observed_status: 'observed' });
  });

  it('T9: F só avança para observação DISPONÍVEL; reencontro volta a observado e então F avança', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('H1', { avail: 'nao' })], D(2)); await runAll(s.code);
    expect((await listingsOf(s.id))[0]).toMatchObject({ observed_status: 'not_seen', sa: null, fsa: null });
    await send(admin, s.id, [row('H1', { avail: 'sim' })], D(1)); await runAll(s.code);
    expect((await listingsOf(s.id))[0]).toMatchObject({ observed_status: 'observed', sa: D(1), fsa: D(1) });
  });

  it('T10: upload sem as_of seguido de upload com as_of', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('I1')]); await runAll(s.code);
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: null, fsa: null });
    await send(admin, s.id, [row('I1')], D(1)); await runAll(s.code);
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: D(1), fsa: D(1) });
    expect((await runsOf(s.id)).map((r) => r.sa)).toEqual([null, D(1)]);
  });

  it('T11/T13/T14: upload B substitui o pendente A pela ordem de RECEBIMENTO; a execução registra só o as_of e o id de B', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('J1')], D(1));
    const b = await send(admin, s.id, [row('J2')], D(2));        // as_of mais antigo, recebido depois
    const ups = await uploadsOf(s.id);
    expect(ups.map((u) => [u.status, u.as_of])).toEqual([['superseded', D(1)], ['ready', D(2)]]); // as_of de A preservado
    expect(b).toMatchObject({ regressive: false, priorReference: null }); // nenhum sucesso prévio: pendente não é referência
    await runAll(s.code);
    const [run] = await runsOf(s.id);
    expect(run).toMatchObject({ sa: D(2), feed_upload_id: b.uploadId });
    expect(run.feed_upload_id).not.toBe(a.uploadId);
    expect((await listingsOf(s.id)).map((l) => [l.external_id, l.sa])).toEqual([['J2', D(2)]]); // nada de A foi misturado
  });

  it('T12: retry do mesmo upload — nova execução, mesmo upload e mesmo as_of; histórico completo por execução', async () => {
    const s = await makeFeedSource(admin);
    const up = await send(admin, s.id, [row('K1'), row('POISON')], D(1));
    await poison(true);
    await expect(ingestPartnerFeed(s.code)).rejects.toThrow();       // falha: upload continua pendente (retry do job)
    await poison(false);
    expect((await uploadsOf(s.id))[0]).toMatchObject({ status: 'ready' });
    const r = await runAll(s.code);                                    // retry
    expect(r.status).toBe('succeeded');
    const runs = await runsOf(s.id);
    expect(runs.map((x) => [x.status, x.sa, x.feed_upload_id])).toEqual([['failed', D(1), up.uploadId], ['succeeded', D(1), up.uploadId]]);
    expect((await uploadsOf(s.id))[0]).toMatchObject({ run_id: runs[1].id, status: 'ingested' }); // run_id = tentativa mais recente
  });

  it('T15: com coleta running o upload dá 409 SEM nenhum efeito colateral (upload anterior, linhas, execuções, auditoria, jobs)', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('L1')], D(1));                         // pendente
    await pool.query("UPDATE jobs SET status = 'succeeded' WHERE type = 'market.ingest' AND payload->>'source' = $1", [s.code]); // sem job ativo: um enqueue indevido seria visível na contagem
    await pool.query("INSERT INTO market_ingestion_runs (source_id) VALUES ($1)", [s.id]); // coleta em andamento
    const before = await counts(s.id); const upsBefore = await uploadsOf(s.id);
    const res = await sendHttp(admin, s.id, [row('L2')], `&asOf=${D(2)}`);
    expect(res.status).toBe(409);
    expect(res.body.error?.message ?? res.body.message ?? JSON.stringify(res.body)).toContain('Há uma coleta em andamento');
    expect(await counts(s.id)).toEqual(before);
    expect(await uploadsOf(s.id)).toEqual(upsBefore);                   // o pendente continua ready, com as suas linhas
    expect(upsBefore[0].status).toBe('ready');
  });

  it('T16: concluída/falha a coleta, o upload volta a ser aceito', async () => {
    const s = await makeFeedSource(admin);
    await pool.query("INSERT INTO market_ingestion_runs (source_id) VALUES ($1)", [s.id]);
    await expect(send(admin, s.id, [row('M1')])).rejects.toMatchObject({ status: 409 });
    await pool.query("UPDATE market_ingestion_runs SET status='failed', finished_at=now() WHERE source_id=$1", [s.id]);
    await expect(send(admin, s.id, [row('M1')])).resolves.toMatchObject({ dryRun: false });
  });

  it('T17: execução órfã bloqueia uploads até ser marcada stale; a limpeza ocorre na próxima reivindicação', async () => {
    const s = await makeFeedSource(admin);
    const up = await send(admin, s.id, [row('N1')], D(1));
    await pool.query("INSERT INTO market_ingestion_runs (source_id, started_at) VALUES ($1, now() - interval '2 hours')", [s.id]);
    await expect(send(admin, s.id, [row('N2')])).rejects.toMatchObject({ status: 409 });   // o upload NÃO limpa a órfã
    expect((await runsOf(s.id))[0].status).toBe('running');
    const r = await runAll(s.code);                                                              // a reivindicação limpa e coleta
    expect(r.status).toBe('succeeded');
    expect((await runsOf(s.id)).map((x) => x.status)).toEqual(['failed', 'succeeded']);
    expect((await pool.query("SELECT error_code FROM market_ingestion_runs WHERE source_id=$1 AND status='failed'", [s.id])).rows[0].error_code).toBe('stale');
    expect(up.uploadId).toBeTruthy();
    await expect(send(admin, s.id, [row('N3')])).resolves.toMatchObject({ dryRun: false });     // liberado
  });

  it('T18: dryRun não é bloqueado durante coleta running e não grava nada', async () => {
    const s = await makeFeedSource(admin);
    await pool.query("INSERT INTO market_ingestion_runs (source_id) VALUES ($1)", [s.id]);
    const before = await counts(s.id);
    const res = await sendHttp(admin, s.id, [row('O1')], '&dryRun=true');
    expect(res.status).toBe(200); expect(res.body.dryRun).toBe(true);
    expect(await counts(s.id)).toEqual(before);
  });

  it('T19: upload A falha e B chega depois — A não é referência de sucesso; B não é regressivo', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('P1'), row('POISON')], D(1));
    await poison(true);
    await expect(ingestPartnerFeed(s.code)).rejects.toThrow();
    await poison(false);
    expect(await feedWatermark(s.id, pool)).toBeNull();
    const b = await send(admin, s.id, [row('P2')], D(3));               // mais antigo que o A que falhou
    expect(b).toMatchObject({ regressive: false, priorReference: null });
  });

  it('T27: lote que falha no meio não deixa F parcial (a linha anterior do MESMO lote também reverte)', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('Q1'), row('Q2'), row('POISON')], D(1));
    await poison(true);
    await expect(ingestPartnerFeed(s.code)).rejects.toThrow();
    expect(await listingsOf(s.id)).toEqual([]);                          // nada de Q1/Q2, nem F
    expect((await runsOf(s.id))[0].status).toBe('failed');
  });

  it('T28: falha na página 3 — páginas 1–2 mantêm F, a execução não entra na marca d\'água (exemplo aprovado)', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('R0')], D(3)); await runAll(s.code);   // sucesso com referência mais antiga: marca d'água D(3)
    const rows = Array.from({ length: 1200 }, (_, i) => row(`R${String(i + 1).padStart(4, '0')}`)); rows.push(row('POISON'));
    const failing = await send(admin, s.id, rows, D(1));                // referência MAIS recente, mas a execução vai falhar
    await poison(true);
    await expect(ingestPartnerFeed(s.code)).rejects.toThrow();
    await poison(false);
    const l = await listingsOf(s.id);
    const withF = l.filter((x) => x.sa === D(1)).length;
    expect(withF).toBe(1000);                                            // páginas 1 e 2 (500 + 500) confirmadas; a 3ª reverteu inteira
    expect(l.filter((x) => x.external_id !== 'R0' && x.sa === null)).toHaveLength(0);
    expect(l.length).toBe(1001);                                         // R0 + 1000
    expect(await feedWatermark(s.id, pool)).toBe(D(3));                  // a execução falha NÃO avança a marca d'água
    const next = await send(admin, s.id, [row('R0')], D(2));             // entre a marca (D3) e a referência da execução que falhou (D1)
    expect(next).toMatchObject({ regressive: false, priorReference: D(3) });
    expect(failing.uploadId).toBeTruthy();
  }, 60_000);

  it('T29: reprocessar o mesmo conteúdo e a mesma referência é idempotente (F, contadores, histórico)', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('S1')], D(1)); await runAll(s.code);
    const a = (await listingsOf(s.id))[0];
    await send(admin, s.id, [row('S1')], D(1)); await runAll(s.code);
    const b = (await listingsOf(s.id))[0];
    expect([b.sa, b.fsa, b.updated_at.getTime()]).toEqual([a.sa, a.fsa, a.updated_at.getTime()]);
    expect((await runsOf(s.id)).map((r) => r.updated_count)).toEqual([0, 0]);
  });

  it('T30/D5: marca d\'água = MAIOR referência de execuções succeeded (não a mais recente); failed/partial/stale/running nunca contam', async () => {
    const s = await makeFeedSource(admin);
    const ins = (status: string, d: string) => pool.query("INSERT INTO market_ingestion_runs (source_id, status, source_as_of, finished_at) VALUES ($1,$2,$3::date, CASE WHEN $2 = 'running' THEN NULL ELSE now() END)", [s.id, status, d]);
    await ins('failed', D(0)); await ins('partial', D(0));
    expect(await feedWatermark(s.id, pool)).toBeNull();
    await ins('succeeded', D(1)); await ins('succeeded', D(3));        // a MAIS RECENTE concluída tem D(3), o máximo é D(1)
    expect(await feedWatermark(s.id, pool)).toBe(D(1));
    await pool.query("UPDATE market_ingestion_runs SET status='failed', error_code='stale' WHERE source_id=$1 AND source_as_of=$2::date", [s.id, D(1)]);
    expect(await feedWatermark(s.id, pool)).toBe(D(3));                // run virou stale/failed: sai do máximo
    // upload com a mesma referência da marca não é regressivo; um dia antes é
    expect(await send(admin, s.id, [row('T1')], D(3))).toMatchObject({ regressive: false, priorReference: D(3) });
    expect(await send(admin, s.id, [row('T2')], D(4))).toMatchObject({ regressive: true, priorReference: D(3) });
  });

  it('T31: reivindicar upload já substituído devolve null e não cria execução', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('U1')], D(1));
    await send(admin, s.id, [row('U2')], D(1));                        // substitui A
    expect(await claimFeedRun({ id: s.id }, a.uploadId)).toBeNull();
    expect(await runsOf(s.id)).toEqual([]);
    expect(await ingestPartnerFeed(s.code)).not.toBeNull();             // o pendente vigente (B) é coletado normalmente
  });

  it('T32: excluir upload — execuções permanecem, vínculo vira NULL, referência declarada e F intactos', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('V1')], D(1)); await runAll(s.code);
    await pool.query('DELETE FROM market_feed_uploads WHERE source_id = $1', [s.id]);
    expect((await runsOf(s.id))[0]).toMatchObject({ status: 'succeeded', sa: D(1), feed_upload_id: null });
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: D(1), fsa: D(1) });
  });

  it('T33: excluir execução apontada pelo upload — upload.run_id vira NULL (FK circular preservada)', async () => {
    const s = await makeFeedSource(admin);
    const up = await send(admin, s.id, [row('W1')], D(1));
    const run = (await pool.query("INSERT INTO market_ingestion_runs (source_id, status, feed_upload_id, finished_at) VALUES ($1,'failed',$2, now()) RETURNING id", [s.id, up.uploadId])).rows[0].id;
    await pool.query('UPDATE market_feed_uploads SET run_id = $2 WHERE id = $1', [up.uploadId, run]);
    await pool.query('DELETE FROM market_ingestion_runs WHERE id = $1', [run]);
    expect((await uploadsOf(s.id))[0]).toMatchObject({ run_id: null, status: 'ready' });
  });

  it('AF11 CORRIGIDA (S0.2 PR 5; ajuste autorizado pela TEST_STRATEGY, D5-1): com o job do upload anterior ATIVO, o novo upload ganha o seu próprio job (dedupKey por upload)', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('Y1')], D(1));
    expect(a.queued).toBe(true);
    await pool.query("UPDATE jobs SET status = 'running' WHERE type = 'market.ingest' AND payload->>'source' = $1", [s.code]); // o job de A já está em execução
    const b = await send(admin, s.id, [row('Y2')], D(1));
    expect(b.queued).toBe(true);                                         // dedupKey por upload: B ganha job mesmo com o de A ativo
    expect((await uploadsOf(s.id)).map((u) => u.status)).toEqual(['superseded', 'ready']); // B pendente, agora COM job
    const jobs = (await pool.query("SELECT dedup_key FROM jobs WHERE type = 'market.ingest' AND payload->>'source' = $1 ORDER BY created_at, id", [s.code])).rows;
    expect(jobs.map((j) => j.dedup_key)).toEqual([`market.ingest:${s.code}:upload:${a.uploadId}`, `market.ingest:${s.code}:upload:${b.uploadId}`]);
  });

  it('JANELA DE FINALIZAÇÃO (fechada pela TX3, S0.2 PR 4): execução concluída e upload `ingested` na mesma transação; novo upload aceito; F e marca d\'água não são afetados', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('Z1')], D(2));
    const r = await runSource(s.code, { upload: { id: a.uploadId } });  // TX3: run, upload e linhas brutas fecham juntos (não existe run `succeeded` com upload `ready`)
    expect(r.status).toBe('succeeded');
    expect((await uploadsOf(s.id))[0]).toMatchObject({ status: 'ingested', run_id: r.runId });
    expect((await pool.query('SELECT ingested_at IS NOT NULL AS ok FROM market_feed_uploads WHERE id = $1', [a.uploadId])).rows[0].ok).toBe(true);
    expect(Number((await pool.query('SELECT count(*) AS n FROM market_feed_rows WHERE upload_id = $1', [a.uploadId])).rows[0].n)).toBe(0);
    const b = await send(admin, s.id, [row('Z2')], D(1));                // não há coleta running: aceito
    expect(b).toMatchObject({ regressive: false, priorReference: D(2) }); // a marca d'água já considera a execução concluída
    expect((await uploadsOf(s.id)).map((u) => u.status)).toEqual(['ingested', 'ready']); // A não é mais `ready`: nada a substituir
    expect((await listingsOf(s.id))[0]).toMatchObject({ sa: D(2), fsa: D(2) });
  });

  it('fonte que NÃO é feed de arquivo: caminho de sempre — F e vínculo permanecem NULL', async () => {
    const code = `t-${uniq('n')}`.slice(0, 38);
    await pool.query(`INSERT INTO market_sources (code, name, kind, terms_status, terms_reference, allowed_uses, enabled) VALUES ($1,$1,'api_provider','approved','contrato de teste',$2,true)`,
      [code, JSON.stringify({ store: true, display: true, aggregate: true, redistribute: false })]);
    const adapter: MarketSourceAdapter = {
      code,
      async fetchPage(): Promise<Page> { return { items: [{ externalId: 'X1' }], nextCursor: null }; },
      normalize(raw: unknown): CandidateListing { return { externalId: (raw as any).externalId, category: 'car', brand: 'Marca', model: 'Modelo', manufactureYear: 2020, modelYear: 2021, mileage: 1000, priceCents: 5_000_000 }; },
    };
    registerAdapter(code, () => adapter);
    try {
      const r = await runSource(code);
      expect(r.status).toBe('succeeded');
      const src = (await pool.query('SELECT id FROM market_sources WHERE code = $1', [code])).rows[0].id;
      expect((await listingsOf(src))[0]).toMatchObject({ sa: null, fsa: null });
      expect((await runsOf(src))[0]).toMatchObject({ sa: null, feed_upload_id: null });
    } finally { unregisterAdapter(code); }
  });
});
