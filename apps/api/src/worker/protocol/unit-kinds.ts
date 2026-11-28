/**
 * Lista fechada de `unitKind` (SYSTEM_ARCHITECTURE §3.4, inventário). A S4 exige que este conjunto seja igual aos
 * tipos do inventário com PR menor ou igual ao corrente: no PR 2c, `probe` (2b) e os nove tipos do 2c ("2c (completa
 * no 3)" entra no 2c).
 */
export const UNIT_KINDS = Object.freeze([
  'probe',
  'claim',
  'claim_release',
  'prestart_return_graceful',
  'heartbeat_initial',
  'heartbeat',
  'revoke_complete',
  'revoke_fail',
  'revoke_graceful',
  'recovery',
  // PR 3: passos da manutenção (canal maintenance)
  'orphan_release',
  'schedules_enqueue',
  'probe_cleanup',
] as const);
export type UnitKind = (typeof UNIT_KINDS)[number];

export function isUnitKind(v: unknown): v is UnitKind {
  return typeof v === 'string' && (UNIT_KINDS as readonly string[]).includes(v);
}
