import { z } from 'zod';
import { one, query } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { notFound } from '../../shared/errors.js';
import { addCredits, runMonthlyGrants } from './credits.service.js';
import { CREDIT_ACTIONS, getActions, getPolicy, isCreditAction, labelOf, policySchema, POLICY_DEFAULTS } from './policy.js';

export const actionSchema = z.object({ cost: z.number().int().min(0).max(1_000_000).optional(), enabled: z.boolean().optional() })
  .refine((v) => v.cost !== undefined || v.enabled !== undefined, 'Informe cost ou enabled');
export const planGrantSchema = z.object({ credits: z.number().int().min(0).max(1_000_000) });
export const adjustSchema = z.object({
  storeId: z.string().uuid(),
  amount: z.number().int().refine((n) => n !== 0, 'A quantidade não pode ser zero'),
  reason: z.string().trim().min(3).max(300),
  idempotencyKey: z.string().trim().min(8).max(120).optional(),
});
export const usageQuerySchema = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() });

export async function readPolicy() {
  return { policy: await getPolicy(), defaults: POLICY_DEFAULTS, actions: await getActions() };
}

export async function updatePolicy(actorId: string, patch: z.infer<typeof policySchema>) {
  const before = await getPolicy();
  for (const [k, v] of Object.entries(patch)) {
    await query(`INSERT INTO credit_settings (key, value, updated_by) VALUES ($1,$2,$3)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`, [k, JSON.stringify(v), actorId]);
  }
  const after = await getPolicy();
  await audit({ actorId, action: 'credits.policy_updated', entityType: 'credit_policy', data: { before, after } });
  return after;
}

export async function updateAction(actorId: string, code: string, patch: z.infer<typeof actionSchema>) {
  if (!isCreditAction(code)) throw notFound('Ação de crédito desconhecida');
  const cur = (await getActions()).find((a) => a.code === code)!;
  const cost = patch.cost ?? cur.cost; const enabled = patch.enabled ?? cur.enabled;
  await query(`INSERT INTO credit_actions (code, cost, enabled, updated_by) VALUES ($1,$2,$3,$4)
    ON CONFLICT (code) DO UPDATE SET cost = EXCLUDED.cost, enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`, [code, cost, enabled, actorId]);
  await audit({ actorId, action: 'credits.action_updated', entityType: 'credit_action', data: { code, before: { cost: cur.cost, enabled: cur.enabled }, after: { cost, enabled } } });
  return { code, label: CREDIT_ACTIONS[code], cost, enabled };
}

export async function listPlanGrants() {
  const rows = await query<any>('SELECT p.id, p.code, p.name, g.credits FROM plans p LEFT JOIN credit_plan_grants g ON g.plan_id = p.id ORDER BY p.price_cents, p.name');
  return { items: rows.map((r) => ({ planId: r.id, code: r.code, name: r.name, credits: r.credits })) };
}
export async function setPlanGrant(actorId: string, planId: string, credits: number | null) {
  const plan = await one<any>('SELECT id, code FROM plans WHERE id = $1', [planId]).catch(() => null);
  if (!plan) throw notFound('Plano não encontrado');
  if (credits === null) await query('DELETE FROM credit_plan_grants WHERE plan_id = $1', [planId]);
  else await query(`INSERT INTO credit_plan_grants (plan_id, credits, updated_by) VALUES ($1,$2,$3)
    ON CONFLICT (plan_id) DO UPDATE SET credits = EXCLUDED.credits, updated_by = EXCLUDED.updated_by, updated_at = now()`, [planId, credits, actorId]);
  await audit({ actorId, action: 'credits.plan_grant_updated', entityType: 'plan', entityId: planId, data: { code: plan.code, credits } });
  return { planId, credits };
}

export async function adjust(actorId: string, input: z.infer<typeof adjustSchema>) {
  const store = await one<any>('SELECT id, name FROM stores WHERE id = $1', [input.storeId]);
  if (!store) throw notFound('Loja não encontrada');
  const r = await addCredits(input.storeId, input.amount, { kind: input.amount > 0 ? 'grant' : 'adjustment', reason: input.reason, actorId, idempotencyKey: input.idempotencyKey, metadata: { manual: true } });
  if (r.applied) await audit({ actorId, storeId: input.storeId, action: 'credits.adjusted', entityType: 'store', entityId: input.storeId, data: { amount: input.amount, reason: input.reason, balance: r.balance } });
  return r;
}

/** Consumo por ação no mês (medido + cobrado). Base para decidir preços na fase de validação. */
export async function usage(q: z.infer<typeof usageQuerySchema>) {
  const month = q.month ?? new Date().toISOString().slice(0, 7);
  const rows = await query<any>(
    `SELECT action, count(*) AS uses, count(DISTINCT store_id) AS stores, count(DISTINCT user_id) AS users,
            COALESCE(sum(would_cost), 0) AS would_cost, COALESCE(sum(-amount) FILTER (WHERE kind = 'consume'), 0) AS charged
       FROM credit_ledger WHERE kind IN ('consume','metered') AND to_char(created_at, 'YYYY-MM') = $1 GROUP BY action ORDER BY uses DESC`, [month]);
  const perStore = await query<any>(
    `SELECT store_id, count(*) AS uses FROM credit_ledger WHERE kind IN ('consume','metered') AND to_char(created_at, 'YYYY-MM') = $1 GROUP BY store_id ORDER BY uses DESC LIMIT 100`, [month]);
  const ordered = perStore.map((r) => Number(r.uses)).sort((a, b) => a - b);
  const pct = (p: number) => (ordered.length ? ordered[Math.min(ordered.length - 1, Math.floor(p * ordered.length))] : null);
  return {
    month, policy: await getPolicy(),
    byAction: rows.map((r) => ({ action: r.action, label: labelOf(r.action), uses: Number(r.uses), stores: Number(r.stores), users: Number(r.users), wouldCost: Number(r.would_cost), charged: Number(r.charged) })),
    usesPerStore: { stores: ordered.length, median: pct(0.5), p90: pct(0.9), max: ordered.length ? ordered[ordered.length - 1] : null },
    note: 'Usos por loja considerando as 100 lojas mais ativas do mês. "wouldCost" é o custo que teria pela política vigente (não cobrado no modo ilimitado).',
  };
}

export async function runGrantsNow(actorId: string) {
  const r = await runMonthlyGrants();
  await audit({ actorId, action: 'credits.grants_run', entityType: 'credit_policy', data: r });
  return r;
}
