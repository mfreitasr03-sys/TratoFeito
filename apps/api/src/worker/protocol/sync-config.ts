import type pg from 'pg';
import type { ProtocolEvents } from './events.js';
import { SYNC_COMMIT_LEVELS, type SyncCommitLevel } from './params.js';

/**
 * Verificação de `synchronous_commit`, `synchronous_standby_names` e `pg_stat_replication` (SYSTEM_ARCHITECTURE §3.4,
 * "Conexões `tfp1:` que não executam unidade"; DEPLOYMENT, "Verificação no boot do worker"). Só leitura, em
 * autocommit, numa conexão do pool do protocolo.
 *
 * No boot (ligação no PR 2c): `synchronous_commit` fora de `on`/`remote_apply` é violação; sem réplica síncrona,
 * aviso. No início de cada pausa (decisão L15): só registro em log; nunca saída nem mudança do `<sc>` validado.
 */
export const SYNC_CONFIG_SQL = "SELECT current_setting('synchronous_commit') AS sc, current_setting('synchronous_standby_names') AS ssn, "
  + "(SELECT count(*)::int FROM pg_stat_replication WHERE sync_state IN ('sync', 'quorum')) AS sync_replicas, "
  + '(SELECT count(*)::int FROM pg_stat_replication WHERE sync_state IS NULL) AS hidden';

export interface SyncConfig {
  readonly synchronousCommit: string;
  readonly standbyNames: string;
  /** Número de réplicas síncronas visíveis; `null` quando não verificável (sem `pg_read_all_stats`). */
  readonly syncReplicas: number | null;
}

export async function readSyncConfig(pool: pg.Pool, timeoutMs: number): Promise<SyncConfig> {
  const r = (await pool.query({ text: SYNC_CONFIG_SQL, query_timeout: timeoutMs } as pg.QueryConfig)).rows[0];
  const verifiable = r.hidden === 0;
  return Object.freeze({ synchronousCommit: r.sc, standbyNames: r.ssn, syncReplicas: verifiable ? r.sync_replicas : null });
}

export function syncCommitAccepted(sc: string): sc is SyncCommitLevel {
  return (SYNC_COMMIT_LEVELS as readonly string[]).includes(sc);
}

/** Registro da verificação (boot ou início da pausa). Não decide nada além do nível do evento. */
export function logSyncConfig(c: SyncConfig, phase: 'boot' | 'pause_start', events: ProtocolEvents): void {
  events('worker.sync_config', syncCommitAccepted(c.synchronousCommit) ? (c.syncReplicas === 0 ? 'warn' : 'info') : 'error', {
    phase, synchronous_commit: c.synchronousCommit, synchronous_standby_names: c.standbyNames,
    sync_replicas: c.syncReplicas, replica_verifiable: c.syncReplicas !== null,
  });
}
