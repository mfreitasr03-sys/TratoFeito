import { z } from 'zod';
import { query } from '../../db/pool.js';

/**
 * Política de créditos. TUDO é configurável pelo admin da plataforma (tabela `credit_settings`, `credit_actions`, `credit_plan_grants`);
 * o código só define os padrões abaixo e o catálogo de AÇÕES (código + rótulo), nunca preços.
 *
 *  mode = 'unlimited' (padrão, fase de validação): ninguém é cobrado nem bloqueado. Cada uso é REGISTRADO no extrato
 *         (kind 'metered', com o custo que teria), para medir o consumo real antes de definir preços.
 *  mode = 'enforced': a ação debita o saldo da loja e é recusada (402 insufficient_credits) se faltar saldo.
 *
 * Trocar de modo ou de valores não exige mudança de código nem de schema.
 */
export const CREDIT_ACTIONS = {
  'radar.deep_analysis': 'Análise aprofundada do Radar',
  'radar.export': 'Exportação de dados do Radar',
} as const;
export type CreditAction = keyof typeof CREDIT_ACTIONS;
export const labelOf = (c: string) => (c in CREDIT_ACTIONS ? CREDIT_ACTIONS[c as CreditAction] : c);
export const isCreditAction = (c: string): c is CreditAction => c in CREDIT_ACTIONS;

export const POLICY_DEFAULTS = {
  mode: 'unlimited' as 'unlimited' | 'enforced',
  monthlyGrant: 0, // créditos por período de assinatura quando o plano não define o seu (0 = sem concessão)
};
export type CreditPolicy = typeof POLICY_DEFAULTS;

export const policySchema = z.object({
  mode: z.enum(['unlimited', 'enforced']),
  monthlyGrant: z.number().int().min(0).max(1_000_000),
}).partial().refine((v) => Object.keys(v).length > 0, 'Informe ao menos um campo');

export async function getPolicy(): Promise<CreditPolicy> {
  const rows = await query<{ key: string; value: unknown }>('SELECT key, value FROM credit_settings');
  const out: Record<string, unknown> = { ...POLICY_DEFAULTS };
  for (const r of rows) if (r.key in POLICY_DEFAULTS) out[r.key] = r.value;
  return out as CreditPolicy;
}

export async function getActions() {
  const rows = await query<{ code: string; cost: number; enabled: boolean }>('SELECT code, cost, enabled FROM credit_actions');
  const map = new Map(rows.map((r) => [r.code, r]));
  return (Object.keys(CREDIT_ACTIONS) as CreditAction[]).map((code) => ({
    code, label: CREDIT_ACTIONS[code], cost: map.get(code)?.cost ?? 0, enabled: map.get(code)?.enabled ?? true,
  }));
}
