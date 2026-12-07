/**
 * Lista fechada de `unitKind` (SYSTEM_ARCHITECTURE §3.4, inventário). A S4 exige que este conjunto seja igual aos
 * tipos do inventário com PR menor ou igual ao corrente: no PR 2c, `probe` (2b) e os nove tipos do 2c ("2c (completa
 * no 3)" entra no 2c).
 *
 * PR 4 (decisão do responsável no H2, "incremental"): os tipos do PR 4 entram por etapa, à medida que cada unidade
 * existe; a S4 compara com o inventário do PR ≤ 3 mais a lista explícita dos tipos do PR 4 já entregues
 * (`PR4_DELIVERED_KINDS`), e o R4 exige observar todos. Ao fim do PR 4, os 20 tipos.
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
  // PR 4 (H2): unidades de dados do market.ingest (canal job_unit)
  'tx0',
  'tx1',
  // PR 4 (H4): lote com fence da run
  'tx2',
  // PR 4 (H3): finalização atômica
  'tx3',
  // PR 4 (H5): TX-F, fechamento por exceção, abort, shutdown ou lease_lost
  'txf',
  // PR 4 (H6): métricas da run (transação própria, fora da TX3) e auditoria do bloqueio da fonte — inventário completo, 20/20
  'run_metrics',
  'ingest_blocked_audit',
] as const);
export type UnitKind = (typeof UNIT_KINDS)[number];

export function isUnitKind(v: unknown): v is UnitKind {
  return typeof v === 'string' && (UNIT_KINDS as readonly string[]).includes(v);
}

/** Tipos do PR 4 já entregues (H2: TX0 e TX1; H3: TX3; H4: TX2; H5: TX-F; H6: run_metrics e ingest_blocked_audit — o PR 4 fecha o inventário). A S4 confere cada um contra o inventário com PR 4. */
export const PR4_DELIVERED_KINDS: readonly UnitKind[] = Object.freeze(['tx0', 'tx1', 'tx2', 'tx3', 'txf', 'run_metrics', 'ingest_blocked_audit'] as const);
