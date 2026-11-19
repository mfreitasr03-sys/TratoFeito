import pg from 'pg';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { claimFeedRun } from '../src/modules/market-radar/ingestion.service.js';
import { D, counts, makeFeedSource, row, runsOf, send, uploadsOf } from './feed-helpers.js';
import { makePlatformAdmin, register, type Session } from './helpers.js';

/**
 * S0.1 — concorrência REAL: conexões PostgreSQL independentes, sem mocks. A ordem é determinística: uma sessão de teste segura o bloqueio da
 * fonte (o MESMO que upload e reivindicação usam), cada operação é disparada e só se avança depois de PROVAR (pg_stat_activity) que ela está
 * esperando o bloqueio. Não há sleep como sincronização; a fila de bloqueios do PostgreSQL é FIFO para o mesmo modo.
 */
let admin: Session;
const connString = process.env.DATABASE_URL!;
beforeAll(async () => { admin = await register('Admin Plataforma'); await makePlatformAdmin(admin.id); });

const waiting = async () => Number((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FOR NO KEY UPDATE%'")).rows[0].n);
async function waitUntilBlocked(n: number) {
  const t0 = Date.now();
  while ((await waiting()) < n) { if (Date.now() - t0 > 15_000) throw new Error(`esperava ${n} operações bloqueadas no lock da fonte; há ${await waiting()}`); await new Promise((r) => setImmediate(r)); }
}
async function holdLock(sourceId: string) {
  const c = new pg.Client({ connectionString: connString }); await c.connect();
  await c.query('BEGIN'); await c.query('SELECT id FROM market_sources WHERE id = $1 FOR NO KEY UPDATE', [sourceId]);
  return { release: async () => { await c.query('COMMIT'); await c.end(); } };
}
const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e: e as { status?: number; message: string } }));

afterEach(async () => { await pool.query("DELETE FROM jobs WHERE type = 'market.ingest' AND status IN ('queued')"); });

describe('S0.1 — serialização por fonte entre upload e reivindicação (PostgreSQL real)', () => {
  it('T20: reivindicação na frente do upload → a coleta fica running e o upload recebe 409 sem NENHUM efeito colateral', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('A1')], D(1));
    await pool.query("UPDATE jobs SET status = 'succeeded' WHERE type = 'market.ingest' AND payload->>'source' = $1", [s.code]); // sem job ativo: um enqueue indevido apareceria
    const before = await counts(s.id); const upsBefore = await uploadsOf(s.id);
    const lock = await holdLock(s.id);
    const claim = settle(claimFeedRun({ id: s.id }, a.uploadId)); await waitUntilBlocked(1);
    const upload = settle(send(admin, s.id, [row('B1')], D(2)));  await waitUntilBlocked(2);   // as duas comprovadamente esperando, nesta ordem
    await lock.release();
    const [c, u] = await Promise.all([claim, upload]);
    expect(c.ok && c.v).toBeTruthy();
    expect(u).toMatchObject({ ok: false, e: { status: 409 } });
    const runs = await runsOf(s.id);
    expect(runs).toHaveLength(1); expect(runs[0]).toMatchObject({ status: 'running', feed_upload_id: a.uploadId, sa: D(1) });
    const after = await counts(s.id);
    expect(after).toEqual({ ...before, runs: 1 });                       // upload, linhas, auditoria e jobs idênticos; só a execução nova
    expect((await uploadsOf(s.id))[0]).toMatchObject({ id: upsBefore[0].id, status: 'ready', run_id: runs[0].id }); // A intacto (só o vínculo)
  });

  it('T21: upload na frente da reivindicação → B vira o pendente, A é substituído e a reivindicação de A aborta sem criar execução', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('A1')], D(1));
    const lock = await holdLock(s.id);
    const upload = settle(send(admin, s.id, [row('B1')], D(2)));  await waitUntilBlocked(1);
    const claim = settle(claimFeedRun({ id: s.id }, a.uploadId)); await waitUntilBlocked(2);
    await lock.release();
    const [u, c] = await Promise.all([upload, claim]);
    expect(u.ok).toBe(true);
    expect(c).toEqual({ ok: true, v: null });
    expect(await runsOf(s.id)).toEqual([]);
    expect((await uploadsOf(s.id)).map((x) => x.status)).toEqual(['superseded', 'ready']);
  });

  it('T23: dois uploads simultâneos (referências diferentes) são serializados; um só pendente; nenhum é regressivo sem sucesso prévio', async () => {
    const s = await makeFeedSource(admin);
    const lock = await holdLock(s.id);
    const u1 = settle(send(admin, s.id, [row('A1')], D(1))); await waitUntilBlocked(1);
    const u2 = settle(send(admin, s.id, [row('B1')], D(2))); await waitUntilBlocked(2);
    await lock.release();
    const [r1, r2] = await Promise.all([u1, u2]);
    expect(r1.ok && r2.ok).toBe(true);
    const ups = await uploadsOf(s.id);
    expect(ups.map((x) => [x.status, x.as_of, x.regressive, x.prior])).toEqual([['superseded', D(1), false, null], ['ready', D(2), false, null]]);
    expect(ups.filter((x) => x.status === 'ready')).toHaveLength(1);
  });

  it('T24: duas reivindicações simultâneas da mesma fonte — uma conclui, a outra 409; o índice parcial único segue como defesa', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('A1')], D(1));
    const lock = await holdLock(s.id);
    const c1 = settle(claimFeedRun({ id: s.id }, a.uploadId)); await waitUntilBlocked(1);
    const c2 = settle(claimFeedRun({ id: s.id }, a.uploadId)); await waitUntilBlocked(2);
    await lock.release();
    const [r1, r2] = await Promise.all([c1, c2]);
    expect(r1.ok).toBe(true); expect(r2).toMatchObject({ ok: false, e: { status: 409 } });
    expect(await runsOf(s.id)).toHaveLength(1);
    // defesa: mesmo fora do caminho com bloqueio, o banco recusa a segunda execução running da fonte
    await expect(pool.query("INSERT INTO market_ingestion_runs (source_id) VALUES ($1)", [s.id])).rejects.toMatchObject({ code: '23505' });
  });

  it('T25: GREATEST/COALESCE concorrentes (sessões independentes, ordens variadas) convergem para o máximo e a primeira referência não muda', async () => {
    const s = await makeFeedSource(admin);
    await send(admin, s.id, [row('A1')], D(5)); await (await import('../src/modules/market-radar/partner-feed.service.js')).ingestPartnerFeed(s.code);
    const id = (await pool.query('SELECT id FROM market_listings WHERE source_id = $1', [s.id])).rows[0].id;
    const sql = `UPDATE market_listings SET source_as_of = GREATEST(source_as_of, $2::date), first_source_as_of = COALESCE(first_source_as_of, $2::date) WHERE id = $1`; // mesma expressão do processBatch
    for (let i = 0; i < 200; i++) {
      await pool.query('UPDATE market_listings SET source_as_of = $2::date, first_source_as_of = $2::date WHERE id = $1', [id, D(5)]);
      const days = [D(1 + (i % 4)), D(2), D(3 + (i % 3)), D(1)];
      if (i % 2) days.reverse();
      await Promise.all(days.map((d) => pool.query(sql, [id, d])));
      const r = (await pool.query('SELECT source_as_of::text AS sa, first_source_as_of::text AS fsa FROM market_listings WHERE id = $1', [id])).rows[0];
      expect(r).toEqual({ sa: D(1), fsa: D(5) });
    }
  }, 60_000);

  it('T26: a marca d\'água recalculada na reivindicação coincide com a do upload (regressive/prior_reference não mudam)', async () => {
    const s = await makeFeedSource(admin);
    await pool.query("INSERT INTO market_ingestion_runs (source_id, status, source_as_of, finished_at) VALUES ($1,'succeeded',$2::date, now())", [s.id, D(1)]);
    const up = await send(admin, s.id, [row('A1')], D(2));
    expect(up).toMatchObject({ regressive: true, priorReference: D(1) });
    const claim = await claimFeedRun({ id: s.id }, up.uploadId);
    expect(claim).toMatchObject({ regressive: true, priorReference: D(1), asOf: D(2) });
    expect((await uploadsOf(s.id))[0]).toMatchObject({ regressive: true, prior: D(1), as_of: D(2) });
  });

  it('T22 (complemento): 60 corridas upload × reivindicação com jitter — sempre exatamente UM vence; nunca dois pendentes nem duas execuções running', async () => {
    const s = await makeFeedSource(admin);
    let uploadWins = 0, claimWins = 0;
    for (let i = 0; i < 60; i++) {
      await pool.query("UPDATE market_ingestion_runs SET status='failed', finished_at=now() WHERE source_id=$1 AND status='running'", [s.id]);
      await pool.query("UPDATE market_feed_uploads SET status='failed' WHERE source_id=$1 AND status='ready'", [s.id]);
      const a = await send(admin, s.id, [row(`A${i}`)], D(1));
      const jitter = (m: number) => new Promise((r) => setTimeout(r, Math.floor(Math.random() * m)));
      const [u, c] = await Promise.all([
        jitter(4).then(() => settle(send(admin, s.id, [row(`B${i}`)], D(2)))),
        jitter(4).then(() => settle(claimFeedRun({ id: s.id }, a.uploadId))),
      ]);
      const uploadOk = u.ok, claimOk = c.ok && c.v !== null;
      expect(uploadOk !== claimOk, `iteração ${i}: upload=${uploadOk} claim=${claimOk}`).toBe(true);   // XOR
      if (!u.ok) expect(u.e.status).toBe(409);
      uploadOk ? uploadWins++ : claimWins++;
      const ups = await uploadsOf(s.id); const runs = await runsOf(s.id);
      expect(ups.filter((x) => x.status === 'ready').length).toBeLessThanOrEqual(1);
      expect(runs.filter((x) => x.status === 'running').length).toBeLessThanOrEqual(1);
    }
    expect(uploadWins + claimWins).toBe(60);
  }, 120_000);
});
