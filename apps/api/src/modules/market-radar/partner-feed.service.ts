import crypto from 'node:crypto';
import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, notFound } from '../../shared/errors.js';
import { enqueue } from '../../shared/jobs.js';
import { logger } from '../../shared/logger.js';
import { CsvError, decodeBytes, detectDelimiter, parseCsv, type Delimiter } from './csv.js';
import { UPLOAD_BLOCKED_MESSAGE, UploadNotClaimableError, feedWatermark, hasRunningRun, isRegressive, isRunnable, lockSource, runSourceForJob, type RunOptions, type RunResult, type SourceRow } from './ingestion.service.js';
import type { JobIngestPort } from '../../shared/ingest-port.js';
import { configSchema, FIELD_HELP, toCandidate, type Field, type FeedConfig, type StagedRow } from './feed-values.js';
import { normalizeCandidate, normalizeKey } from './normalize.js';
import { getSettings } from './settings.js';

/**
 * Feeds de parceiros: camada GENÉRICA. Cada parceiro é uma fonte `partner_feed` com o seu próprio mapeamento de colunas;
 * nada aqui conhece um parceiro específico. Cada arquivo enviado é um retrato COMPLETO do estoque do parceiro:
 * anúncios ausentes só deixam de ser "observados" depois de coletas completas seguidas (regra comum a todas as fontes).
 */

/* ------------------------------ análise do arquivo ------------------------------ */

export { configSchema, parseDecimal, toCandidate, FIELDS, type FeedConfig, type StagedRow } from './feed-values.js';

const reasonOf = (e: unknown) => e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.') || 'linha'}: ${i.message}`).join('; ').slice(0, 200) : (e as Error).message.slice(0, 200);

export interface Analysis {
  headers: string[]; total: number; staged: { rowNo: number; data: StagedRow }[]; skipped: number; duplicates: number;
  rejectedExamples: { line: number; reason: string }[]; sample: unknown[]; missingHeaders: string[]; delimiter: Delimiter;
}

export function analyzeFile(bytes: Buffer, config: FeedConfig): Analysis {
  const text = decodeBytes(bytes);
  const delimiter: Delimiter = config.delimiter === 'auto' ? detectDelimiter(text) : config.delimiter;
  const rows = parseCsv(text, delimiter);
  if (rows.length < 2) throw badRequest('O arquivo precisa ter o cabeçalho e ao menos uma linha de dados.');
  const headers = rows[0].map((h) => h.trim());
  const index = new Map<string, number>();
  for (const [i, h] of headers.entries()) { const key = normalizeKey(h); if (key) { if (index.has(key)) throw badRequest(`Cabeçalho repetido no arquivo: "${h}".`); index.set(key, i); } }
  const cols = new Map<Field, number>(); const missingHeaders: string[] = [];
  for (const [f, header] of Object.entries(config.mapping) as [Field, string][]) {
    const i = index.get(normalizeKey(header));
    if (i == null) missingHeaders.push(header); else cols.set(f, i);
  }
  const out: Analysis = { headers, total: rows.length - 1, staged: [], skipped: 0, duplicates: 0, rejectedExamples: [], sample: [], missingHeaders, delimiter };
  if (missingHeaders.length) return out;
  const seen = new Set<string>();
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]; const data: StagedRow = { priceUnit: config.priceUnit };
    for (const [f, i] of cols) { const v = (row[i] ?? '').trim(); if (v) data[f] = v.slice(0, 300); }
    for (const f of ['category', 'sellerType', 'state'] as const) if (!data[f] && config.defaults[f]) data[f] = config.defaults[f];
    try {
      if (!data.externalId) throw new Error('sem identificador do anúncio');
      const norm = normalizeCandidate(toCandidate(data));
      if (seen.has(norm.externalId)) { out.duplicates++; out.skipped++; if (out.rejectedExamples.length < 5) out.rejectedExamples.push({ line: r + 1, reason: 'identificador repetido no arquivo (mantida a primeira ocorrência)' }); continue; }
      seen.add(norm.externalId);
      out.staged.push({ rowNo: r, data });
      if (out.sample.length < 3) out.sample.push({ externalId: norm.externalId, brand: norm.brand, model: norm.model, version: norm.version, manufactureYear: norm.manufactureYear, modelYear: norm.modelYear, mileage: norm.mileage, priceCents: norm.priceCents, fuel: norm.fuel, transmission: norm.transmission, state: norm.state, category: norm.category, sellerType: norm.sellerType, available: norm.available });
    } catch (e) { out.skipped++; if (out.rejectedExamples.length < 5) out.rejectedExamples.push({ line: r + 1, reason: reasonOf(e) }); }
  }
  return out;
}

/* ------------------------------ fontes, mapeamento e envio ------------------------------ */

const mapConfig = (c: any) => c && { delimiter: c.delimiter, mapping: c.mapping, defaults: c.defaults, priceUnit: c.price_unit, updatedAt: c.updated_at };
const mapUpload = (u: any) => ({ id: u.id, filename: u.filename, status: u.status, asOf: u.as_of, rowsTotal: u.rows_total, rowsStaged: u.rows_staged, rowsSkipped: u.rows_skipped, errorMessage: u.error_message, createdAt: u.created_at, ingestedAt: u.ingested_at, runId: u.run_id, regressive: u.regressive, priorReference: u.prior_reference_text ?? null });

export const createSourceSchema = z.object({ code: z.string().trim().regex(/^[a-z0-9_-]{2,40}$/, 'Use de 2 a 40 caracteres: letras minúsculas, números, hífen ou sublinhado.'), name: z.string().trim().min(2).max(120) });

/** Cadastra um parceiro: nasce SEM termos aprovados e desabilitado. Nada é coletado até um admin aprovar o contrato. */
export async function createPartnerSource(actorId: string, input: z.infer<typeof createSourceSchema>) {
  try {
    const s = await one<any>(`INSERT INTO market_sources (code, name, kind) VALUES ($1,$2,'partner_feed') RETURNING id, code, name, kind, terms_status, enabled`, [input.code, input.name]);
    await audit({ actorId, action: 'market.source_created', entityType: 'market_source', entityId: s.id, data: { code: input.code, kind: 'partner_feed' } });
    return { source: { id: s.id, code: s.code, name: s.name, kind: s.kind, termsStatus: s.terms_status, enabled: s.enabled } };
  } catch (e) { if ((e as any).code === '23505') throw conflict('Já existe uma fonte com este código.'); throw e; }
}

async function feedSource(id: string): Promise<SourceRow> {
  const s = await one<SourceRow>('SELECT * FROM market_sources WHERE id = $1', [id]);
  if (!s) throw notFound('Fonte não encontrada');
  if (s.kind !== 'partner_feed') throw badRequest('Esta fonte não é um feed de parceiro.');
  return s;
}

export async function getFeed(id: string) {
  await feedSource(id);
  const config = await one<any>('SELECT * FROM market_feed_configs WHERE source_id = $1', [id]);
  const uploads = await query<any>('SELECT *, prior_reference::text AS prior_reference_text FROM market_feed_uploads WHERE source_id = $1 ORDER BY created_at DESC LIMIT 15', [id]);
  return { config: mapConfig(config), uploads: uploads.map(mapUpload), fields: FIELD_HELP,
    note: 'Cada arquivo deve conter o estoque COMPLETO do parceiro. Anúncios que somem de coletas completas seguidas deixam de ser "observados"; isso não indica venda.' };
}

export async function saveConfig(actorId: string, id: string, raw: unknown) {
  await feedSource(id);
  const c = configSchema.parse(raw);
  const row = await one<any>(
    `INSERT INTO market_feed_configs (source_id, delimiter, mapping, defaults, price_unit, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (source_id) DO UPDATE SET delimiter=EXCLUDED.delimiter, mapping=EXCLUDED.mapping, defaults=EXCLUDED.defaults, price_unit=EXCLUDED.price_unit, updated_by=EXCLUDED.updated_by, updated_at=now()
     RETURNING *`, [id, c.delimiter, JSON.stringify(c.mapping), JSON.stringify(c.defaults), c.priceUnit, actorId]);
  await audit({ actorId, action: 'market.feed_config_saved', entityType: 'market_source', entityId: id, data: { mapping: c.mapping, defaults: c.defaults, priceUnit: c.priceUnit, delimiter: c.delimiter } });
  return { config: mapConfig(row) };
}

const asOfSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a data no formato AAAA-MM-DD.');

export async function uploadFeed(actorId: string, id: string, f: { bytes: Buffer; filename: string; asOf?: string; dryRun: boolean }) {
  const source = await feedSource(id);
  const cfgRow = await one<any>('SELECT * FROM market_feed_configs WHERE source_id = $1', [id]);
  if (!cfgRow) throw badRequest('Defina o mapeamento de colunas deste parceiro antes de enviar arquivos.');
  if (!f.bytes.length) throw badRequest('Arquivo vazio.');
  const config = configSchema.parse({ delimiter: cfgRow.delimiter, mapping: cfgRow.mapping, defaults: cfgRow.defaults, priceUnit: cfgRow.price_unit });
  let a: Analysis;
  try { a = analyzeFile(f.bytes, config); } catch (e) { if (e instanceof CsvError) throw badRequest(e.message); throw e; }
  if (a.missingHeaders.length) throw badRequest(`Colunas mapeadas que não existem no arquivo: ${a.missingHeaders.join(', ')}. Colunas encontradas: ${a.headers.join(', ')}.`);
  const preview = { headers: a.headers, delimiter: a.delimiter, rowsTotal: a.total, accepted: a.staged.length, skipped: a.skipped, duplicates: a.duplicates, rejectedExamples: a.rejectedExamples, sample: a.sample };
  if (f.dryRun) return { dryRun: true as const, ...preview };

  // Trava de termos: nenhum dado do parceiro é guardado antes da aprovação do contrato (validação sem gravar é permitida).
  if (!isRunnable(source)) throw badRequest('Fonte desabilitada ou sem termos aprovados para armazenamento: aprove o contrato antes de enviar arquivos.');
  if (!a.staged.length) throw badRequest(`Nenhuma linha válida no arquivo. Exemplos de problemas: ${a.rejectedExamples.map((r) => `linha ${r.line}: ${r.reason}`).join(' | ')}`);
  let asOf: string | null = null;
  if (f.asOf) {
    asOf = asOfSchema.parse(f.asOf);
    const age = (Date.now() - new Date(`${asOf}T12:00:00Z`).getTime()) / 86_400_000;
    const { freshnessDays } = await getSettings();
    if (age < -1) throw badRequest('A data do arquivo está no futuro.');
    if (age > freshnessDays) throw badRequest(`Arquivo com mais de ${freshnessDays} dias: dados antigos não são aceitos, pois seriam exibidos como atuais.`);
  }
  const sha = crypto.createHash('sha256').update(f.bytes).digest('hex');
  if (await one('SELECT 1 FROM market_feed_uploads WHERE source_id = $1 AND sha256 = $2 AND status = \'ready\'', [id, sha])) throw conflict('Este mesmo arquivo já está aguardando processamento.');

  // S0.1: o MESMO bloqueio da fonte que a reivindicação da coleta usa. Dentro dele: (1) recusa se há coleta em andamento (nada é gravado: o
  // rollback desfaz tudo e auditoria/job só existem depois do commit); (2) marca d'água de sucesso; (3) grava o upload já com `regressive`.
  // Referência anterior à marca d'água é ACEITA e marcada; a substituição do pendente segue a ordem de RECEBIMENTO (não compara `as_of`).
  let regressive = false; let priorReference: string | null = null;
  const uploadId = await withTransaction(async (db) => {
    await lockSource(db, id);
    if (await hasRunningRun(id, db)) throw conflict(UPLOAD_BLOCKED_MESSAGE);
    if (asOf !== null) { const wm = await feedWatermark(id, db); regressive = isRegressive(asOf, wm); priorReference = wm; }
    const u = (await one<{ id: string }>(
      `INSERT INTO market_feed_uploads (source_id, uploaded_by, filename, sha256, size_bytes, as_of, rows_total, rows_staged, rows_skipped, regressive, prior_reference)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date) RETURNING id`, [id, actorId, f.filename.slice(0, 200), sha, f.bytes.length, asOf, a.total, a.staged.length, a.skipped, regressive, priorReference], db))!;
    for (let i = 0; i < a.staged.length; i += 1000) {
      const chunk = a.staged.slice(i, i + 1000);
      await query('INSERT INTO market_feed_rows (upload_id, row_no, data) SELECT $1, n, d FROM unnest($2::int[], $3::jsonb[]) AS t(n, d)', [u.id, chunk.map((r) => r.rowNo), chunk.map((r) => JSON.stringify(r.data))], db);
    }
    // Retrato completo mais novo substitui os anteriores ainda não processados.
    const old = await query<{ id: string }>(`UPDATE market_feed_uploads SET status='superseded' WHERE source_id=$1 AND status='ready' AND id <> $2 RETURNING id`, [id, u.id], db);
    if (old.length) await query('DELETE FROM market_feed_rows WHERE upload_id = ANY($1::uuid[])', [old.map((o) => o.id)], db);
    return u.id;
  });
  await audit({ actorId, action: 'market.feed_uploaded', entityType: 'market_source', entityId: id, data: { code: source.code, uploadId, filename: f.filename, sha256: sha, rows: a.staged.length, skipped: a.skipped, asOf, regressive, priorReference } });
  // AF11 (S0.2 PR 5): a chave de deduplicação é POR UPLOAD (`:upload:<uploadId>`), não por fonte. Com a chave por fonte,
  // o job de um upload novo era descartado enquanto o job do upload anterior estava ativo (`queued`/`running`) e, se esse
  // job terminasse sem processá-lo, o upload novo ficava `ready` sem job e sem processamento automático (SA §5.1, N-03).
  // Por upload, cada envio ganha o seu próprio job; a deduplicação continua valendo para o MESMO upload (a mesma chave
  // não cria um segundo job ativo). Os demais sufixos (`:manual`, `:retry`, agendados) não mudam.
  const jobId = await enqueue('market.ingest', { source: source.code }, { dedupKey: `market.ingest:${source.code}:upload:${uploadId}` });
  return { dryRun: false as const, uploadId, queued: Boolean(jobId), regressive, priorReference, ...preview };
}

/* ------------------------------ coleta ------------------------------ */

export const hasPendingUpload = async (sourceId: string) => Boolean(await one("SELECT 1 FROM market_feed_uploads WHERE source_id = $1 AND status = 'ready'", [sourceId]));

/**
 * Caminho J (PR 4, H2–H4): o arquivo pendente pelo pipeline comum, com as unidades do protocolo pelo porto do `ctx` (D4-8) e o
 * `ctx.signal` verificado antes de cada página. A guarda F-03 não se aplica. O caminho D (testes e scripts) fica em
 * `ingestion.direct.ts` (S5): este módulo não o importa nem o expõe.
 */
export function ingestPartnerFeedForJob(code: string, port: JobIngestPort, signal?: AbortSignal) {
  return ingestPartnerFeedWith(code, async (c, o) => {
    const r = await runSourceForJob(c, port, { ...o, signal });
    if (r.status === 'already_confirmed') throw new Error('guarda F-03 em feed de arquivo'); // impossível: o corpo só a aplica sem upload
    return r;
  });
}

/**
 * Núcleo do feed de arquivo: processa o arquivo pendente de um parceiro pela coleta recebida (`run`, sempre explícita). Cada arquivo é
 * processado UMA vez: reprocessar o mesmo arquivo renovaria a data de "visto em" de anúncios que o parceiro talvez já tenha retirado.
 * Sem arquivo novo, não há coleta.
 */
export async function ingestPartnerFeedWith(code: string, run: (code: string, opts: RunOptions) => Promise<RunResult>) {
  const source = await one<SourceRow>('SELECT * FROM market_sources WHERE code = $1', [code]);
  if (!source) throw notFound('Fonte não encontrada');
  const up = await one<{ id: string }>("SELECT id FROM market_feed_uploads WHERE source_id = $1 AND status = 'ready' ORDER BY created_at DESC LIMIT 1", [source.id]);
  if (!up) { logger.info({ source: code }, 'feed sem arquivo novo: nada a coletar'); return null; }
  // S0.1: a execução é vinculada a ESTE upload (reivindicação atômica). Se ele foi substituído entre a escolha e a reivindicação, nada é criado:
  // o upload mais novo tem o seu próprio job.
  let res;
  try { res = await run(code, { upload: { id: up.id } }); }
  catch (e) {
    if (e instanceof UploadNotClaimableError) { logger.info({ source: code, uploadId: up.id }, 'upload substituído antes da reivindicação: nada a coletar'); return null; }
    throw e;
  }
  // Upload (`ingested` ou `failed`) e linhas brutas fecham na TX3, junto com a run (SA §3.3 e §3.5; PR 4, H3): não existe
  // mais run `succeeded` com upload `ready`. Exceção antes ou na TX3: upload `ready` e linhas preservadas (nova tentativa).
  return res;
}
