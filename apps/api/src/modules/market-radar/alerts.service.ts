import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { conflict, notFound } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { notify } from '../../shared/notifications.js';
import { normalizeKey } from './normalize.js';
import { countBelowBand } from './opportunities.service.js';
import { segmentStats } from './queries.js';
import { demandByModel, demandView, keyOf, variations } from './radar.service.js';
import { getSettings, type MarketSettings } from './settings.js';
import { pctChange } from './stats.js';

/**
 * Alertas do Radar. Regras e alertas pertencem a UMA loja (store_id) e nunca são visíveis a outra.
 * Um alerta só nasce de indicador com amostra suficiente e privacidade respeitada (k-anonimato): sem dados suficientes, não há alerta.
 * Cada alerta carrega o indicador que o motivou. Não afirma venda, procura de mercado nem fraude.
 */
export const ALERT_TYPES = ['price_variation', 'interest_up', 'new_opportunities', 'supply_demand'] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

export const ruleSchema = z.object({
  type: z.enum(ALERT_TYPES),
  category: z.enum(['car', 'motorcycle']),
  brandKey: z.string().trim().min(1).max(80).transform(normalizeKey),
  modelKey: z.string().trim().min(1).max(120).transform(normalizeKey),
  state: z.string().trim().length(2).transform((v) => v.toUpperCase()).optional(),
  thresholdPct: z.number().positive().max(500).optional(),
});
export const rulePatchSchema = z.object({ enabled: z.boolean().optional(), thresholdPct: z.number().positive().max(500).nullable().optional() })
  .refine((v) => v.enabled !== undefined || v.thresholdPct !== undefined, 'Informe enabled ou thresholdPct');
export const alertsQuerySchema = z.object({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(100).optional() });

const ruleOut = (r: any) => ({
  id: r.id, type: r.type, category: r.category, brand: r.brand, model: r.model, brandKey: r.brand_key, modelKey: r.model_key, state: r.state,
  thresholdPct: r.threshold_pct == null ? null : Number(r.threshold_pct), enabled: r.enabled, lastEvaluatedAt: r.last_evaluated_at, createdAt: r.created_at,
});

export async function listRules(storeId: string) {
  const rows = await query<any>('SELECT * FROM market_alert_rules WHERE store_id = $1 ORDER BY created_at DESC', [storeId]);
  return { items: rows.map(ruleOut) };
}

export async function createRule(storeId: string, userId: string, input: z.infer<typeof ruleSchema>) {
  const s = await getSettings();
  const cat = await one<any>('SELECT brand, model FROM vehicle_catalog WHERE category = $1 AND brand_key = $2 AND model_key = $3', [input.category, input.brandKey, input.modelKey]);
  if (!cat) throw notFound('Modelo não encontrado no catálogo do Radar');
  const count = Number((await one<any>('SELECT count(*) AS c FROM market_alert_rules WHERE store_id = $1', [storeId]))!.c);
  if (count >= s.maxAlertRulesPerStore) throw conflict(`Limite de ${s.maxAlertRulesPerStore} regras de alerta por loja atingido`);
  const dup = await one('SELECT 1 FROM market_alert_rules WHERE store_id = $1 AND type = $2 AND category = $3 AND brand_key = $4 AND model_key = $5 AND COALESCE(state, \'\') = $6',
    [storeId, input.type, input.category, input.brandKey, input.modelKey, input.state ?? '']);
  if (dup) throw conflict('Já existe uma regra igual para este modelo e região');
  const r = await one<any>(
    `INSERT INTO market_alert_rules (store_id, created_by, type, category, brand_key, model_key, brand, model, state, threshold_pct)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [storeId, userId, input.type, input.category, input.brandKey, input.modelKey, cat.brand, cat.model, input.state ?? null, input.thresholdPct ?? null]);
  await audit({ actorId: userId, storeId, action: 'market.alert_rule_created', entityType: 'market_alert_rule', entityId: r!.id, data: { type: input.type, model: `${cat.brand} ${cat.model}`, state: input.state ?? null } });
  return ruleOut(r);
}

export async function updateRule(storeId: string, userId: string, id: string, patch: z.infer<typeof rulePatchSchema>) {
  const cur = await one<any>('SELECT * FROM market_alert_rules WHERE id = $1 AND store_id = $2', [id, storeId]).catch(() => null);
  if (!cur) throw notFound('Regra não encontrada');
  const enabled = patch.enabled ?? cur.enabled;
  const threshold = patch.thresholdPct === undefined ? cur.threshold_pct : patch.thresholdPct;
  const r = await one<any>('UPDATE market_alert_rules SET enabled = $3, threshold_pct = $4 WHERE id = $1 AND store_id = $2 RETURNING *', [id, storeId, enabled, threshold]);
  await audit({ actorId: userId, storeId, action: 'market.alert_rule_updated', entityType: 'market_alert_rule', entityId: id, data: { enabled, thresholdPct: threshold == null ? null : Number(threshold) } });
  return ruleOut(r);
}

export async function deleteRule(storeId: string, userId: string, id: string) {
  const r = await one<any>('DELETE FROM market_alert_rules WHERE id = $1 AND store_id = $2 RETURNING id, type', [id, storeId]).catch(() => null);
  if (!r) throw notFound('Regra não encontrada');
  await audit({ actorId: userId, storeId, action: 'market.alert_rule_deleted', entityType: 'market_alert_rule', entityId: id, data: { type: r.type } });
}

export async function listAlerts(storeId: string, q: z.infer<typeof alertsQuerySchema>) {
  const rows = await query<any>(
    `SELECT a.*, r.brand, r.model, r.state FROM market_alerts a JOIN market_alert_rules r ON r.id = a.rule_id
      WHERE a.store_id = $1 ${q.unread === 'true' ? 'AND a.read_at IS NULL' : ''} ORDER BY a.created_at DESC LIMIT $2`, [storeId, q.limit ?? 50]);
  const unread = Number((await one<any>('SELECT count(*) AS c FROM market_alerts WHERE store_id = $1 AND read_at IS NULL', [storeId]))!.c);
  return { unread, items: rows.map((a) => ({ id: a.id, ruleId: a.rule_id, type: a.type, title: a.title, body: a.body, payload: a.payload, vehicle: `${a.brand} ${a.model}`, state: a.state, read: !!a.read_at, createdAt: a.created_at })) };
}

export async function markRead(storeId: string, id: string) {
  const r = await one('UPDATE market_alerts SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND store_id = $2 RETURNING id', [id, storeId]).catch(() => null);
  if (!r) throw notFound('Alerta não encontrado');
}
export async function markAllRead(storeId: string) {
  await query('UPDATE market_alerts SET read_at = now() WHERE store_id = $1 AND read_at IS NULL', [storeId]);
}

// ---------------------------------------------------------------- avaliação

interface Rule { id: string; store_id: string; created_by: string; type: AlertType; category: string; brand_key: string; model_key: string; brand: string; model: string; state: string | null; threshold_pct: string | null }
interface Fire { title: string; body: string; dedupKey: string; payload: Record<string, unknown> }
type DemandCache = Map<string, Awaited<ReturnType<typeof demandByModel>>>;

const today = () => new Date().toISOString().slice(0, 10);
const pctTxt = (p: number) => `${p > 0 ? '+' : ''}${String(p).replace('.', ',')}%`;

/** Avalia uma regra e devolve o alerta a gerar, ou null (sem fato novo, amostra insuficiente ou privacidade). Sem efeitos colaterais. */
export async function evaluateRule(rule: Rule, s: MarketSettings, cache: DemandCache = new Map()): Promise<Fire | null> {
  const name = `${rule.brand} ${rule.model}${rule.state ? ` (${rule.state})` : ''}`;
  const region = rule.state ?? 'BR';
  const [row] = await segmentStats('model', { category: rule.category as 'car' | 'motorcycle', brandKey: rule.brand_key, modelKey: rule.model_key, state: rule.state ?? undefined }, s);
  const sampleOk = !!row && row.n >= s.minSampleForStats;
  if (!sampleOk && rule.type !== 'interest_up') return null;

  if (rule.type === 'price_variation') {
    const v = (await variations([{ category: rule.category, brand_key: rule.brand_key, model_key: rule.model_key, median: row.median, ok: true }], region, s)).get(keyOf({ category: rule.category, brand_key: rule.brand_key, model_key: rule.model_key }));
    const limit = rule.threshold_pct != null ? Number(rule.threshold_pct) : s.relevantVariationPct;
    if (!v?.available || v.pct == null || Math.abs(v.pct) < limit) return null;
    return {
      title: `Preço de ${name}: ${pctTxt(v.pct)} em ${v.windowDays} dias`,
      body: `A mediana dos preços anunciados passou de ${brl(v.fromCents)} para ${brl(v.toCents)} (${row.n} anúncios observados). É preço anunciado, não negociado.`,
      dedupKey: `price:${today()}`, payload: { kind: 'price_variation', region, sample: row.n, ...pick(v, ['pct', 'fromCents', 'toCents', 'baselineDate', 'windowDays']) },
    };
  }

  const demand = (cache.get(region) ?? cache.set(region, await demandByModel(s, rule.state ?? undefined)).get(region)!);
  const dv: any = demandView(demand.get(keyOf({ category: rule.category, brand_key: rule.brand_key, model_key: rule.model_key })), row?.n ?? 0, sampleOk, s);
  const limit = rule.threshold_pct != null ? Number(rule.threshold_pct) : s.alertDemandChangePct;

  if (rule.type === 'interest_up') {
    if (!dv.available || dv.changePct == null || dv.changePct < limit) return null;
    return {
      title: `Mais interesse em ${name}: ${pctTxt(dv.changePct)}`,
      body: `${dv.users} usuários distintos interagiram com anúncios deste modelo nos últimos ${dv.windowDays} dias (antes: ${dv.previousUsers}). É interesse na plataforma Trato Feito, não a procura do mercado nem vendas.`,
      dedupKey: `interest:${today()}`, payload: { kind: 'interest_up', region, users: dv.users, previousUsers: dv.previousUsers, changePct: dv.changePct, windowDays: dv.windowDays, sourceNote: dv.label },
    };
  }

  if (rule.type === 'supply_demand') {
    if (!dv.available || dv.previousUsers == null) return null;
    const v: any = (await variations([{ category: rule.category, brand_key: rule.brand_key, model_key: rule.model_key, median: row.median, ok: true }], region, s)).get(keyOf({ category: rule.category, brand_key: rule.brand_key, model_key: rule.model_key }));
    if (!v?.available || !v.baselineSample) return null; // sem oferta de referência real não há relação a comparar
    const now = dv.users / row.n; const before = dv.previousUsers / v.baselineSample;
    const change = pctChange(before, now);
    if (change == null || Math.abs(change) < limit) return null;
    return {
      title: `Relação interesse/oferta de ${name}: ${pctTxt(change)}`,
      body: `Interesse por anúncio observado: ${now.toFixed(2).replace('.', ',')} agora (${dv.users} usuários, ${row.n} anúncios) contra ${before.toFixed(2).replace('.', ',')} antes (${dv.previousUsers} usuários, ${v.baselineSample} anúncios). Interesse na plataforma, não procura de mercado.`,
      dedupKey: `supply_demand:${today()}`, payload: { kind: 'supply_demand', region, ratioNow: round2(now), ratioBefore: round2(before), changePct: change, users: dv.users, previousUsers: dv.previousUsers, listings: row.n, listingsBefore: v.baselineSample },
    };
  }

  // new_opportunities: anúncios externos abaixo da faixa que apareceram desde a última janela
  const c = await countBelowBand(rule.category, rule.brand_key, rule.model_key, rule.state, s, 24);
  if (!c.sufficient || c.newCount < 1) return null;
  return {
    title: `${c.newCount} ${c.newCount === 1 ? 'novo anúncio' : 'novos anúncios'} abaixo da faixa: ${name}`,
    body: `${c.newCount} ${c.newCount === 1 ? 'anúncio apareceu' : 'anúncios apareceram'} nas últimas 24 h com preço anunciado abaixo da faixa observada (${c.count} no total). Confira versão, quilometragem e estado antes de qualquer decisão.`,
    dedupKey: `opps:${today()}`, payload: { kind: 'new_opportunities', region, newCount: c.newCount, total: c.count, windowHours: 24 },
  };
}

const brl = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
const round2 = (n: number) => Math.round(n * 100) / 100;
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));

/** Avalia todas as regras ativas (lojas ativas) e grava os alertas novos. Idempotente por (regra, dedup_key). */
export async function evaluateAllRules() {
  const s = await getSettings();
  const rules = await query<Rule>(
    `SELECT r.* FROM market_alert_rules r JOIN stores st ON st.id = r.store_id WHERE r.enabled AND st.status = 'active' ORDER BY r.created_at`);
  const cache: DemandCache = new Map();
  let created = 0; let failed = 0;
  for (const rule of rules) {
    try {
      const fire = await evaluateRule(rule, s, cache);
      await query('UPDATE market_alert_rules SET last_evaluated_at = now() WHERE id = $1', [rule.id]);
      if (!fire) continue;
      const ins = await one<{ id: string }>(
        `INSERT INTO market_alerts (store_id, rule_id, type, title, body, payload, dedup_key) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (rule_id, dedup_key) DO NOTHING RETURNING id`,
        [rule.store_id, rule.id, rule.type, fire.title, fire.body, JSON.stringify(fire.payload), fire.dedupKey]);
      if (!ins) continue;
      created++;
      // avisa quem criou a regra, se ainda for membro ativo da loja
      const member = await one('SELECT 1 FROM store_members WHERE store_id = $1 AND user_id = $2 AND status = \'active\'', [rule.store_id, rule.created_by]);
      if (member) await notify({ userId: rule.created_by, storeId: rule.store_id, type: 'market.alert', title: fire.title, body: fire.body, data: { alertId: ins.id, ruleId: rule.id } });
    } catch (e) {
      failed++; // uma regra com problema não derruba as demais; o próximo ciclo tenta de novo
      logger.error({ err: e, ruleId: rule.id }, 'falha ao avaliar regra de alerta');
    }
  }
  return { evaluated: rules.length, created, failed };
}
