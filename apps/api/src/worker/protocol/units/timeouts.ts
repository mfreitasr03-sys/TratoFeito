import type { ChannelId } from '../channels.js';
import type { UnitTimeouts } from '../envelope.js';
import {
  RECOVERY_IDLE_IN_TX_TIMEOUT_MS, RECOVERY_LOCK_TIMEOUT_MS, RECOVERY_QUERY_TIMEOUT_MS, RECOVERY_STATEMENT_TIMEOUT_MS,
  type DerivedParams,
} from '../params.js';
import type { UnitKind } from '../unit-kinds.js';

/**
 * Timeouts, `query_timeout`, prazo de aquisição e canal de cada `unitKind` do PR 2: a tabela de timeouts da
 * SYSTEM_ARCHITECTURE §3.4 (com a coluna CC, A-1), o inventário de unidades (canal) e os limites no cliente.
 * Fonte única: toda unidade (inclusive a sonda) monta a sua abertura daqui.
 *
 * | Tipo | lock_timeout | statement_timeout | idle_in_transaction | CC | QT | CA | Canal |
 * | probe | LT | ST | IT | CC | ST+LT | LT | probe |
 * | claim | — (padrão do servidor) | ST | IT | CC | ST+LT | LT | job_unit |
 * | claim_release | LT | ST | IT | CC | ST+LT | LT | job_unit (imediata) / deferred_release (adiada) |
 * | prestart_return_graceful, revoke_graceful | LT | ST | IT | CC | ST+LT | LT | graceful |
 * | revoke_complete, revoke_fail | LT | ST | IT | CC | ST+LT | LT | job_unit |
 * | heartbeat_initial, heartbeat | HBL | HBQ | HBQ | CC | HBQ+HBL (QT_HB) | HBQ (criação da dedicada) | heartbeat |
 * | recovery | 2 s | 10 s | 10 s | CC | 12 s | LT | maintenance (laço de manutenção, desde o PR 3; no PR 2, job_unit) |
 * | orphan_release | — (`SKIP LOCKED`) | ST | IT | CC | ST+LT | LT | maintenance (PR 3) |
 * | schedules_enqueue, probe_cleanup | LT | ST | IT | CC | ST+LT | LT | maintenance (PR 3) |
 * | tx0, tx1, tx2, tx3, txf | LT | ST | IT | CC (D4-6) | ST+LT | LT | job_unit (PR 4) |
 * | run_metrics, ingest_blocked_audit | LT | ST | IT | CC (D4-6) | ST+LT | LT | job_unit (PR 4, H6) |
 */
export interface UnitLimits {
  readonly timeouts: UnitTimeouts;
  readonly queryTimeoutMs: number;
  readonly acquireTimeoutMs: number;
  readonly channel: ChannelId;
}

export function unitLimits(kind: UnitKind, p: DerivedParams, channelOverride?: ChannelId): UnitLimits {
  const cc = p.connectionCheckMs;
  const std = { lockTimeoutMs: p.lockTimeoutMs, statementTimeoutMs: p.statementTimeoutMs, idleInTxTimeoutMs: p.idleInTxTimeoutMs, connectionCheckMs: cc };
  const pool = (timeouts: UnitTimeouts, channel: ChannelId): UnitLimits =>
    ({ timeouts, queryTimeoutMs: p.queryTimeoutMs, acquireTimeoutMs: p.acquireTimeoutMs, channel: channelOverride ?? channel });
  switch (kind) {
    case 'probe': return pool(std, 'probe');
    case 'claim': return pool({ ...std, lockTimeoutMs: null }, 'job_unit');
    case 'claim_release': return pool(std, 'job_unit');
    case 'prestart_return_graceful': return pool(std, 'graceful');
    case 'revoke_graceful': return pool(std, 'graceful');
    case 'revoke_complete':
    case 'revoke_fail': return pool(std, 'job_unit');
    case 'heartbeat_initial':
    case 'heartbeat':
      return {
        timeouts: { lockTimeoutMs: p.heartbeatLockTimeoutMs, statementTimeoutMs: p.heartbeatQueryTimeoutMs, idleInTxTimeoutMs: p.heartbeatQueryTimeoutMs, connectionCheckMs: cc },
        queryTimeoutMs: p.heartbeatQueryTimeoutTotalMs,
        acquireTimeoutMs: p.heartbeatQueryTimeoutMs,
        channel: 'heartbeat',
      };
    case 'orphan_release': return pool({ ...std, lockTimeoutMs: null }, 'maintenance');
    case 'schedules_enqueue':
    case 'probe_cleanup': return pool(std, 'maintenance');
    case 'tx0':
    case 'tx1':
    case 'tx2':
    case 'tx3':
    case 'txf':
    case 'run_metrics':
    case 'ingest_blocked_audit': return pool(std, 'job_unit');
    case 'recovery':
      return {
        timeouts: { lockTimeoutMs: RECOVERY_LOCK_TIMEOUT_MS, statementTimeoutMs: RECOVERY_STATEMENT_TIMEOUT_MS, idleInTxTimeoutMs: RECOVERY_IDLE_IN_TX_TIMEOUT_MS, connectionCheckMs: cc },
        queryTimeoutMs: RECOVERY_QUERY_TIMEOUT_MS,
        acquireTimeoutMs: p.acquireTimeoutMs,
        channel: channelOverride ?? 'maintenance',
      };
  }
}
