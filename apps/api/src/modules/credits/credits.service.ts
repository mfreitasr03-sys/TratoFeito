import type { PoolClient } from 'pg';
import { one, query, withTransaction } from '../../db/pool.js';
import { conflict, forbidden, HttpError, notFound } from '../../shared/errors.js';
import { getActions, getPolicy, isCreditAction, labelOf, CREDIT_ACTIONS, type CreditAction } from './policy.js';

export interface ConsumeResult { entryId: string; mode: 'unlimited' | 'enforced'; charged: number; wouldCost: number; balance: number; replayed: boolean }

const q = (c: PoolClient, text: string, params: unknown[] = []) => c.query(text, params).then((r) => r.rows);
const lockWallet = async (c: PoolClient, storeId: string): Promise<number> => {
  await c.query('INSERT INTO credit_wallets (store_id) VALUES ($1) ON CONFLICT DO NOTHING', [storeId]);
  const [w] = await q(c, 'SELECT balance FROM credit_wallets WHERE store_id = $1 FOR UPDATE', [storeId]);
  return Number(w.balance);
};
const setBalance = (c: PoolClient, storeId: string, balance: number) =>
  c.query('UPDATE credit_wallets SET balance = $2, updated_at = now() WHERE store_id = $1', [storeId, balance]);

/**
 * Usa uma ação de crédito. No modo `unlimited` só REGISTRA (sem cobrar nem bloquear); no `enforced` debita ou recusa (402).
 * Idempotente por `idempotencyKey` (repetir devolve o mesmo resultado, sem nova cobrança). Ação desabilitada pelo admin é recusada em qualquer modo.
 */
export async function consume(storeId: string, userId: string | null, action: string, o: { idempotencyKey?: string; metadata?: Record<string, unknown> } = {}): Promise<ConsumeResult> {
  if (!isCreditAction(action)) throw new HttpError(500, 'Ação de crédito desconhecida', 'internal');
  const [policy, actions] = await Promise.all([getPolicy(), getActions()]);
  const def = actions.find((a) => a.code === action)!;
  if (!def.enabled) throw forbidden('Este recurso está indisponível no momento');
  return withTransaction(async (c) => {
    const balance = await lockWallet(c, storeId);
    if (o.idempotencyKey) {
      const [prev] = await q(c, 'SELECT id, kind, amount, would_cost, balance_after FROM credit_ledger WHERE store_id = $1 AND idempotency_key = $2', [storeId, o.idempotencyKey]);
      if (prev) return { entryId: prev.id, mode: policy.mode, charged: -Number(prev.amount), wouldCost: prev.would_cost ?? 0, balance: Number(prev.balance_after), replayed: true };
    }
    const meta = JSON.stringify(o.metadata ?? {});
    if (policy.mode === 'unlimited' || def.cost === 0) {
      const [e] = await q(c, `INSERT INTO credit_ledger (store_id, kind, amount, would_cost, action, user_id, idempotency_key, metadata, balance_after)
        VALUES ($1,'metered',0,$2,$3,$4,$5,$6,$7) RETURNING id`, [storeId, def.cost, action, userId, o.idempotencyKey ?? null, meta, balance]);
      return { entryId: e.id, mode: policy.mode, charged: 0, wouldCost: def.cost, balance, replayed: false };
    }
    if (balance < def.cost) throw new HttpError(402, `Créditos insuficientes: a ação custa ${def.cost} e o saldo é ${balance}`, 'insufficient_credits', { balance, cost: def.cost, action });
    const after = balance - def.cost;
    const [e] = await q(c, `INSERT INTO credit_ledger (store_id, kind, amount, would_cost, action, user_id, idempotency_key, metadata, balance_after)
      VALUES ($1,'consume',$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [storeId, -def.cost, def.cost, action, userId, o.idempotencyKey ?? null, meta, after]);
    await setBalance(c, storeId, after);
    return { entryId: e.id, mode: policy.mode, charged: def.cost, wouldCost: def.cost, balance: after, replayed: false };
  });
}

/** Devolve ao saldo uma cobrança (uma única vez). Registros apenas medidos (modo ilimitado) não têm o que devolver. */
export async function refund(storeId: string, entryId: string, reason: string, actorId: string | null = null) {
  return withTransaction(async (c) => {
    const balance = await lockWallet(c, storeId);
    const [orig] = await q(c, 'SELECT * FROM credit_ledger WHERE id = $1 AND store_id = $2', [entryId, storeId]);
    if (!orig) throw notFound('Lançamento não encontrado');
    if (orig.kind !== 'consume') return { refunded: 0, balance };
    const [done] = await q(c, 'SELECT 1 FROM credit_ledger WHERE refund_of = $1', [entryId]);
    if (done) return { refunded: 0, balance };
    const amount = -Number(orig.amount); const after = balance + amount;
    await c.query(`INSERT INTO credit_ledger (store_id, kind, amount, action, user_id, reason, refund_of, balance_after) VALUES ($1,'refund',$2,$3,$4,$5,$6,$7)`,
      [storeId, amount, orig.action, actorId, reason, entryId, after]);
    await setBalance(c, storeId, after);
    return { refunded: amount, balance: after };
  });
}

/** Executa `fn` após reservar o crédito; se `fn` falhar, devolve a cobrança. Forma recomendada para rotas que consomem créditos. */
export async function withCredits<T>(storeId: string, userId: string, action: CreditAction, fn: (r: ConsumeResult) => Promise<T>, o: { idempotencyKey?: string; metadata?: Record<string, unknown> } = {}): Promise<T> {
  const r = await consume(storeId, userId, action, o);
  try { return await fn(r); }
  catch (e) { if (r.charged > 0 && !r.replayed) await refund(storeId, r.entryId, 'Falha ao executar a ação'); throw e; }
}

/** Concessão (grant) ou ajuste manual (adjustment, ± créditos). Idempotente por chave. Saldo nunca fica negativo. */
export async function addCredits(storeId: string, amount: number, o: { kind: 'grant' | 'adjustment'; reason: string; actorId?: string | null; idempotencyKey?: string; metadata?: Record<string, unknown> }) {
  if (!Number.isInteger(amount) || amount === 0) throw new HttpError(400, 'Informe uma quantidade inteira diferente de zero', 'bad_request');
  return withTransaction(async (c) => {
    const balance = await lockWallet(c, storeId);
    if (o.idempotencyKey) {
      const [prev] = await q(c, 'SELECT id, balance_after FROM credit_ledger WHERE store_id = $1 AND idempotency_key = $2', [storeId, o.idempotencyKey]);
      if (prev) return { entryId: prev.id as string, balance: Number(prev.balance_after), applied: false };
    }
    const after = balance + amount;
    if (after < 0) throw conflict(`O ajuste deixaria o saldo negativo (saldo atual: ${balance})`);
    const [e] = await q(c, `INSERT INTO credit_ledger (store_id, kind, amount, user_id, idempotency_key, reason, metadata, balance_after)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`, [storeId, o.kind, amount, o.actorId ?? null, o.idempotencyKey ?? null, o.reason, JSON.stringify(o.metadata ?? {}), after]);
    await setBalance(c, storeId, after);
    return { entryId: e.id as string, balance: after, applied: true };
  });
}

/**
 * Concessão por período de assinatura: para cada assinatura ativa/em teste, concede os créditos do plano (ou a concessão padrão da política)
 * UMA vez por período (chave `monthly:<assinatura>:<início do período>`). Renovar o período gera nova concessão; reexecutar não duplica.
 */
export async function runMonthlyGrants() {
  const policy = await getPolicy();
  const subs = await query<{ id: string; store_id: string; plan_id: string; start: Date; credits: number | null }>(
    `SELECT s.id, s.store_id, s.plan_id, s.current_period_start AS start, g.credits
       FROM subscriptions s JOIN stores st ON st.id = s.store_id LEFT JOIN credit_plan_grants g ON g.plan_id = s.plan_id
      WHERE s.status IN ('active','trialing') AND st.status = 'active'`);
  let granted = 0;
  for (const s of subs) {
    const credits = s.credits ?? policy.monthlyGrant;
    if (credits <= 0) continue;
    const r = await addCredits(s.store_id, credits, { kind: 'grant', reason: 'Concessão do período da assinatura', idempotencyKey: `monthly:${s.id}:${new Date(s.start).toISOString()}`, metadata: { subscriptionId: s.id, planId: s.plan_id } });
    if (r.applied) granted++;
  }
  return { subscriptions: subs.length, granted };
}

export async function getWallet(storeId: string, ledgerLimit = 30) {
  const [policy, actions] = await Promise.all([getPolicy(), getActions()]);
  const w = await one<{ balance: string }>('SELECT balance FROM credit_wallets WHERE store_id = $1', [storeId]);
  const usage = await query<{ action: string; uses: string; charged: string; would_cost: string }>(
    `SELECT action, count(*) AS uses, COALESCE(sum(-amount) FILTER (WHERE kind = 'consume'), 0) AS charged, COALESCE(sum(would_cost), 0) AS would_cost
       FROM credit_ledger WHERE store_id = $1 AND kind IN ('consume','metered') AND created_at >= date_trunc('month', now()) GROUP BY action ORDER BY action`, [storeId]);
  const ledger = await query<any>('SELECT id, kind, amount, would_cost, action, reason, balance_after, created_at FROM credit_ledger WHERE store_id = $1 ORDER BY created_at DESC, id LIMIT $2', [storeId, ledgerLimit]);
  const sub = await one<{ credits: number | null; name: string }>(
    `SELECT COALESCE(g.credits, $2::int) AS credits, p.name FROM subscriptions s JOIN plans p ON p.id = s.plan_id LEFT JOIN credit_plan_grants g ON g.plan_id = s.plan_id
      WHERE s.store_id = $1 AND s.status IN ('active','trialing')`, [storeId, policy.monthlyGrant]);
  return {
    mode: policy.mode, unlimited: policy.mode === 'unlimited', balance: Number(w?.balance ?? 0),
    monthlyGrant: sub ? { credits: Number(sub.credits ?? 0), plan: sub.name } : null,
    actions: actions.map((a) => ({ ...a, label: CREDIT_ACTIONS[a.code] })),
    usageThisMonth: usage.map((u) => ({ action: u.action, label: labelOf(u.action), uses: Number(u.uses), charged: Number(u.charged), wouldCost: Number(u.would_cost) })),
    ledger: ledger.map((l) => ({ id: l.id, kind: l.kind, amount: Number(l.amount), wouldCost: l.would_cost, action: l.action, reason: l.reason, balanceAfter: Number(l.balance_after), createdAt: l.created_at })),
    note: policy.mode === 'unlimited'
      ? 'Período de validação: o uso é ilimitado e nada é cobrado. Os usos são apenas registrados para medir o consumo; os custos mostrados são de referência.'
      : 'O saldo é debitado a cada uso das ações abaixo.',
  };
}

