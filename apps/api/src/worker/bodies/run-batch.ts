/**
 * Corpo da TX2 — lote (SYSTEM_ARCHITECTURE §3.2; PR 4, H4; decisão D-H4-1), no **módulo de corpos**: compartilhado pelo
 * caminho J (unidade `tx2`, `units/ingest.ts`) e pelo caminho D (`withTransaction` de `db/pool.ts`, só em testes e
 * scripts, `market-radar/ingestion.direct.ts`). Não importa `pg` nem `db/pool.js` e não abre, confirma nem desfaz
 * transação (S3): retorno normal = COMMIT de quem chama; exceção = ROLLBACK de quem chama.
 *
 * Ordem fixa (SA §3.2; locks R → J → L, §2):
 * 1. fence da run, `FOR SHARE OF r` (`status='running'`, `job_id`, `job_lease_token`; D: `job_id IS NULL`): conflita com
 *    a finalização, a falha e a limpeza da run (`FOR NO KEY UPDATE`/`FOR UPDATE`) e força a espera (E2); 0 linhas →
 *    `LeaseLostError('run')`;
 * 2. caminho J: job `FOR KEY SHARE` com token e `status='running'` (compatível com o heartbeat, E4); 0 → `LeaseLostError('token')`;
 * 3. caminho J: prazo do lease com `clock_timestamp()`, numa instrução sem lock (E6); 0 → `LeaseLostError('deadline')`;
 * 4. o lote (o `processBatch` de sempre, com o `assignGroup`), com o SQL e a semântica da S0/S0.1 sem mudança.
 *
 * As três instruções do fence são separadas (TF5) e o lote **nunca** escreve na própria run (upgrade `SHARE` →
 * `NO KEY UPDATE` proibido, linha 18 da §2.1; TF7). Os contadores e a telemetria não são tocados aqui: o corpo devolve
 * os incrementos e as observações, que o módulo aplica só depois do `COMMIT` confirmado (D-H4-2: uma execução
 * desfeita ou refeita nunca conta duas vezes).
 *
 * `checkpoint`, quando presente, é chamado antes de cada item (fronteira de item; SA §3.2, "verificando `ctx.signal` e o
 * prazo total da transação antes de cada item"): ele lança para interromper o lote, que então é desfeito por inteiro.
 */
import crypto from 'node:crypto';
import { LeaseLostError, type Tx2Item, type Tx2Observation, type Tx2Request, type Tx2Result } from '../../shared/ingest-port.js';
import type { Tx1Job } from './run-claim.js';
import type { TxHandle } from './run-orphans.js';

export const TX2_RUN_FENCE_J_SQL =
  "SELECT r.id FROM market_ingestion_runs r WHERE r.id=$1 AND r.status='running' AND r.job_id=$2 AND r.job_lease_token=$3 FOR SHARE OF r";
export const TX2_RUN_FENCE_D_SQL =
  "SELECT r.id FROM market_ingestion_runs r WHERE r.id=$1 AND r.status='running' AND r.job_id IS NULL FOR SHARE OF r";
export const TX2_JOB_FENCE_SQL = "SELECT 1 FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR KEY SHARE";
export const TX2_LEASE_DEADLINE_SQL = 'SELECT 1 FROM jobs WHERE id=$1 AND lease_expires_at > clock_timestamp()';

/* SQL do lote: o mesmo de `processBatch`/`assignGroup` (S0/S0.1), sem mudança de texto relevante. */
export const BATCH_EXISTING_SQL = 'SELECT * FROM market_listings WHERE source_id = $1 AND external_id = ANY($2::text[])';
export const BATCH_CATALOG_SQL =
  'INSERT INTO vehicle_catalog (category, brand_key, model_key, brand, model) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING';
export const BATCH_INSERT_LISTING_SQL =
  `INSERT INTO market_listings (source_id, external_id, category, brand_key, model_key, version_key, brand, model, version, manufacture_year, model_year,
           mileage, fuel, transmission, state, city, seller_type, price_cents, observed_status, fingerprint, ref_vehicle_id, source_as_of, first_source_as_of)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::date,$22::date) RETURNING id`;
export const BATCH_FIRST_SEEN_SQL = `INSERT INTO market_listing_changes (listing_id, run_id, type, new_value) VALUES ($1,$2,'first_seen',$3)`;
export const BATCH_PRICE_CHANGE_SQL = `INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value) VALUES ($1,$2,'price',$3,$4)`;
export const BATCH_AVAILABILITY_CHANGE_SQL = `INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value) VALUES ($1,$2,'availability',$3,$4)`;
export const BATCH_ATTRIBUTES_CHANGE_SQL = `INSERT INTO market_listing_changes (listing_id, run_id, type, old_value, new_value) VALUES ($1,$2,'attributes',$3,$4)`;
export const BATCH_UPDATE_LISTING_SQL =
  `UPDATE market_listings SET category=$2, brand_key=$3, model_key=$4, version_key=$5, brand=$6, model=$7, version=$8, manufacture_year=$9, model_year=$10,
              mileage=$11, fuel=$12, transmission=$13, state=$14, city=$15, seller_type=$16, price_cents=$17, observed_status=$18, fingerprint=$19,
              ref_vehicle_id=COALESCE($20, ref_vehicle_id), missed_runs = CASE WHEN $21 THEN 0 ELSE missed_runs END,
              last_seen_at = CASE WHEN $21 THEN now() ELSE last_seen_at END, updated_at = CASE WHEN $22 THEN now() ELSE updated_at END,
              -- S0.1: referência da fonte. Atômica no SQL e monotônica: GREATEST ignora NULL (sem referência = sem efeito); a primeira nunca é trocada.
              -- Não altera updated_at nem gera histórico: gravar F não é "mudança" do anúncio.
              source_as_of = CASE WHEN $21 THEN GREATEST(source_as_of, $23::date) ELSE source_as_of END,
              first_source_as_of = CASE WHEN $21 THEN COALESCE(first_source_as_of, $23::date) ELSE first_source_as_of END
        WHERE id = $1`;
export const GROUP_OTHERS_SQL = 'SELECT id, duplicate_group_id FROM market_listings WHERE fingerprint = $1 AND source_id <> $2 LIMIT 50';
export const GROUP_CLEAR_SQL = 'UPDATE market_listings SET duplicate_group_id = NULL WHERE id = $1 AND duplicate_group_id IS NOT NULL';
export const GROUP_ASSIGN_SQL = 'UPDATE market_listings SET duplicate_group_id = $2 WHERE id = ANY($1::uuid[])';

export interface Tx2BodyInput extends Tx2Request {
  /** Posse do caminho J; `null` = caminho D (sem job, fence `job_id IS NULL`). */
  readonly job: Tx1Job | null;
  /** Fronteira de item: lança para interromper o lote (sinal do job ou prazo BT). */
  readonly checkpoint?: () => void;
}

const ATTRS = ['version', 'mileage', 'fuel', 'transmission', 'state', 'city', 'seller_type', 'manufacture_year', 'model_year'] as const;
const attrOf = (n: Tx2Item): Record<(typeof ATTRS)[number], unknown> => ({
  version: n.version, mileage: n.mileage, fuel: n.fuel, transmission: n.transmission, state: n.state, city: n.city,
  seller_type: n.sellerType, manufacture_year: n.manufactureYear, model_year: n.modelYear,
});

/** Agrupa PROVÁVEIS duplicados entre fontes diferentes (mesma impressão digital). Não funde nem apaga nada. */
async function assignGroup(tx: TxHandle, listingId: string, sourceId: string, fingerprint: string): Promise<void> {
  const others = (await tx.query(GROUP_OTHERS_SQL, [fingerprint, sourceId])).rows as { id: string; duplicate_group_id: string | null }[];
  if (!others.length) { await tx.query(GROUP_CLEAR_SQL, [listingId]); return; }
  const group = others.find((o) => o.duplicate_group_id)?.duplicate_group_id ?? crypto.randomUUID();
  await tx.query(GROUP_ASSIGN_SQL, [[listingId, ...others.map((o) => o.id)], group]);
}

/** Fence (1)–(3) da TX2, em três instruções separadas e nesta ordem (TF5). */
async function fence(tx: TxHandle, i: Tx2BodyInput): Promise<void> {
  if (i.job) {
    if (!(await tx.query(TX2_RUN_FENCE_J_SQL, [i.runId, i.job.id, i.job.token])).rowCount) throw new LeaseLostError('run');
    if (!(await tx.query(TX2_JOB_FENCE_SQL, [i.job.id, i.job.token])).rowCount) throw new LeaseLostError('token');
    if (!(await tx.query(TX2_LEASE_DEADLINE_SQL, [i.job.id])).rowCount) throw new LeaseLostError('deadline');
  } else if (!(await tx.query(TX2_RUN_FENCE_D_SQL, [i.runId])).rowCount) {
    throw new LeaseLostError('run');
  }
}

/**
 * TX2: fence e lote. A semântica do lote é a do `processBatch` da S0/S0.1 (mesmo SQL, mesma ordem, mesmas regras de
 * mudança de preço, disponibilidade e atributos, mesma referência da fonte e o mesmo agrupamento de duplicados).
 */
export async function tx2Body(tx: TxHandle, i: Tx2BodyInput): Promise<Tx2Result> {
  await fence(tx, i);
  const out = { created: 0, updated: 0, priceChanges: 0 };
  const observations: Tx2Observation[] = [];
  if (!i.items.length) return { ...out, observations };
  const existing = new Map<string, Record<string, any>>();
  for (const r of (await tx.query(BATCH_EXISTING_SQL, [i.sourceId, i.items.map((n) => n.externalId)])).rows) existing.set(r.external_id as string, r);

  for (const n of i.items) {
    i.checkpoint?.();
    await tx.query(BATCH_CATALOG_SQL, [n.category, n.brandKey, n.modelKey, n.brand, n.model]);
    const status = n.available ? 'observed' : 'not_seen';
    const cur = existing.get(n.externalId);
    if (!cur) {
      const row = (await tx.query(BATCH_INSERT_LISTING_SQL,
        // Referência da fonte (S0.1) só para observação disponível; sem referência declarada fica NULL (nunca inferida).
        [i.sourceId, n.externalId, n.category, n.brandKey, n.modelKey, n.versionKey, n.brand, n.model, n.version, n.manufactureYear, n.modelYear,
          n.mileage, n.fuel, n.transmission, n.state, n.city, n.sellerType, n.priceCents, status, n.fingerprint, n.refVehicleId, n.available ? i.sourceAsOf : null])).rows[0] as { id: string };
      await tx.query(BATCH_FIRST_SEEN_SQL, [row.id, i.runId, JSON.stringify({ priceCents: n.priceCents, observedStatus: status })]);
      await assignGroup(tx, row.id, i.sourceId, n.fingerprint);
      out.created++;
      observations.push({ kind: 'new' });
      continue;
    }

    // Telemetria: o estado ANTERIOR (cur) ainda não foi atualizado aqui; o instante da observação é registrado agora.
    observations.push({ kind: 'existing', prior: { last_seen_at: cur.last_seen_at, first_seen_at: cur.first_seen_at, observed_status: cur.observed_status }, available: n.available !== false, at: new Date() });
    let changed = false;
    if (Number(cur.price_cents) !== n.priceCents) {
      await tx.query(BATCH_PRICE_CHANGE_SQL, [cur.id, i.runId, JSON.stringify({ priceCents: Number(cur.price_cents) }), JSON.stringify({ priceCents: n.priceCents })]);
      out.priceChanges++; changed = true;
    }
    if (cur.observed_status !== status) {
      await tx.query(BATCH_AVAILABILITY_CHANGE_SQL,
        [cur.id, i.runId, JSON.stringify({ observedStatus: cur.observed_status }), JSON.stringify({ observedStatus: status, reason: n.available ? 'seen_again' : 'reported_unavailable_by_source' })]);
      changed = true;
    }
    const next = attrOf(n); const diffOld: Record<string, unknown> = {}; const diffNew: Record<string, unknown> = {};
    for (const k of ATTRS) if ((cur[k] ?? null) !== (next[k] ?? null)) { diffOld[k] = cur[k] ?? null; diffNew[k] = next[k] ?? null; }
    if (Object.keys(diffNew).length) {
      await tx.query(BATCH_ATTRIBUTES_CHANGE_SQL, [cur.id, i.runId, JSON.stringify(diffOld), JSON.stringify(diffNew)]);
      changed = true;
    }
    await tx.query(BATCH_UPDATE_LISTING_SQL,
      [cur.id, n.category, n.brandKey, n.modelKey, n.versionKey, n.brand, n.model, n.version, n.manufactureYear, n.modelYear, n.mileage, n.fuel,
        n.transmission, n.state, n.city, n.sellerType, n.priceCents, status, n.fingerprint, n.refVehicleId, n.available, changed, i.sourceAsOf]);
    if (cur.fingerprint !== n.fingerprint) await assignGroup(tx, cur.id as string, i.sourceId, n.fingerprint);
    if (changed) out.updated++;
  }
  return { ...out, observations };
}
