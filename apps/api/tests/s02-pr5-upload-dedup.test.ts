import { beforeAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { enqueue } from '../src/shared/jobs.js';
import { ingestPartnerFeed } from '../src/modules/market-radar/ingestion.direct.js';
import { D, makeFeedSource, row, send, uploadsOf } from './feed-helpers.js';
import { makePlatformAdmin, register, type Session } from './helpers.js';

// S0.2 PR 5 — correção da AF11 (TEST_STRATEGY, catálogo do PR 5): `dedupKey` por upload; nenhum upload `ready` fica sem job.
// Antes (AF11): a chave era por fonte (`market.ingest:<code>:upload`); com um job `:upload` ativo, o job de um upload novo
// era descartado (`ON CONFLICT … DO NOTHING`) e, se o job ativo terminasse sem processá-lo (conclusão normal ou `dead`),
// o upload novo ficava `ready` sem job e sem processamento automático (SA §5.1/N-03; feeds de arquivo não têm agendamento).
let admin: Session;
beforeAll(async () => { admin = await register('Admin Plataforma PR5'); await makePlatformAdmin(admin.id); });

const jobsOf = async (code: string) =>
  (await pool.query("SELECT id, status, dedup_key FROM jobs WHERE type = 'market.ingest' AND payload->>'source' = $1 ORDER BY created_at, id", [code])).rows;
const keyOf = (code: string, uploadId: string) => `market.ingest:${code}:upload:${uploadId}`;
/** Uploads `ready` da fonte sem job ativo com a SUA chave (o invariante que a AF11 violava). */
const readyWithoutJob = async (sourceId: string, code: string) =>
  (await pool.query(
    `SELECT u.id FROM market_feed_uploads u WHERE u.source_id = $1 AND u.status = 'ready'
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'market.ingest' AND j.status IN ('queued','running')
                         AND j.dedup_key = 'market.ingest:' || $2 || ':upload:' || u.id::text)`,
    [sourceId, code])).rows;

describe('S0.2 PR 5 — AF11: dedupKey por upload (TU1–TU2)', () => {
  it('TU1: cada upload ganha o seu próprio job, com a sua chave, mesmo com jobs anteriores ativos (queued e running); a deduplicação do MESMO upload continua valendo', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('P1')], D(1));
    expect(a.queued).toBe(true);
    // B chega com o job de A ainda `queued`: antes era descartado.
    const b = await send(admin, s.id, [row('P2')], D(1));
    expect(b.queued).toBe(true);
    // C chega com o job de A `running` (e o de B `queued`): antes era descartado.
    await pool.query("UPDATE jobs SET status = 'running' WHERE dedup_key = $1", [keyOf(s.code, a.uploadId)]);
    const c = await send(admin, s.id, [row('P3')], D(1));
    expect(c.queued).toBe(true);
    const jobs = await jobsOf(s.code);
    expect(jobs.map((j) => j.dedup_key)).toEqual([keyOf(s.code, a.uploadId), keyOf(s.code, b.uploadId), keyOf(s.code, c.uploadId)]);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(3);
    // A deduplicação não foi removida: enfileirar de novo a MESMA chave (o mesmo upload) com job ativo não cria outro job.
    expect(await enqueue('market.ingest', { source: s.code }, { dedupKey: keyOf(s.code, c.uploadId) })).toBeNull();
    expect(await jobsOf(s.code)).toHaveLength(3);
    // Só o upload vigente está `ready` (A e B foram substituídos) e ele tem job.
    expect((await uploadsOf(s.id)).map((u) => u.status)).toEqual(['superseded', 'superseded', 'ready']);
    expect(await readyWithoutJob(s.id, s.code)).toEqual([]);
  });

  it('TU2: cenário de perda da SA §5.1 — o job ativo já fechou a run de A e conclui sem processar B: B tem o seu próprio job e é processado por ele', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('Q1')], D(2));
    expect(a.queued).toBe(true);
    // J (job de A) fecha a run de A (TX3: run e upload fecham juntos) mas ainda NÃO conclui: continua `running` na fila.
    const r = (await ingestPartnerFeed(s.code))!;
    expect(r.status).toBe('succeeded');
    expect((await uploadsOf(s.id))[0]).toMatchObject({ status: 'ingested' });
    await pool.query("UPDATE jobs SET status = 'running' WHERE dedup_key = $1", [keyOf(s.code, a.uploadId)]);
    // B chega nesse intervalo: com a chave por fonte, o job de B era descartado aqui (AF11).
    const b = await send(admin, s.id, [row('Q2')], D(1));
    expect(b.queued).toBe(true);
    expect(await readyWithoutJob(s.id, s.code)).toEqual([]);
    // J conclui normalmente SEM processar B (a perda clássica): B continua com o seu job ativo.
    await pool.query("UPDATE jobs SET status = 'succeeded', finished_at = now() WHERE dedup_key = $1", [keyOf(s.code, a.uploadId)]);
    const jobs = await jobsOf(s.code);
    expect(jobs.find((j) => j.dedup_key === keyOf(s.code, b.uploadId))).toMatchObject({ status: 'queued' });
    expect(await readyWithoutJob(s.id, s.code)).toEqual([]);
    // O job de B processa B: upload ingerido, nenhum `ready` restante.
    const rb = (await ingestPartnerFeed(s.code))!;
    expect(rb.status).toBe('succeeded');
    expect((await uploadsOf(s.id)).map((u) => u.status)).toEqual(['ingested', 'ingested']);
    expect(await readyWithoutJob(s.id, s.code)).toEqual([]);
  });

  it('TU2 (variante `dead`): o job de A morre sem processar; o upload novo B, que o substitui, tem o seu próprio job', async () => {
    const s = await makeFeedSource(admin);
    const a = await send(admin, s.id, [row('R1')], D(1));
    expect(a.queued).toBe(true);
    // O job de A esgota as tentativas e morre sem nunca processar A.
    await pool.query("UPDATE jobs SET status = 'dead', finished_at = now() WHERE dedup_key = $1", [keyOf(s.code, a.uploadId)]);
    const b = await send(admin, s.id, [row('R2')], D(1));
    expect(b.queued).toBe(true);
    // A foi substituído por B (não está mais `ready`); B está `ready` COM job — nenhum `ready` sem job.
    expect((await uploadsOf(s.id)).map((u) => u.status)).toEqual(['superseded', 'ready']);
    expect(await readyWithoutJob(s.id, s.code)).toEqual([]);
    const rb = (await ingestPartnerFeed(s.code))!;
    expect(rb.status).toBe('succeeded');
    expect((await uploadsOf(s.id)).map((u) => u.status)).toEqual(['superseded', 'ingested']);
  });
});
