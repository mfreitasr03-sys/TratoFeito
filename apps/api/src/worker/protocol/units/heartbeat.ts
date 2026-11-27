import type { HeartbeatConnection } from '../dedicated-client.js';
import { HEARTBEAT_INITIAL_SQL, HEARTBEAT_REGULAR_SQL } from './sql.js';
import { execution, rows, type UnitDeps } from './common.js';
import { unitLimits } from './timeouts.js';

export interface BeatTarget {
  readonly jobId: string;
  readonly token: string;
}

/**
 * Desfecho de um batimento (SYSTEM_ARCHITECTURE §5 e §9):
 * - `renewed`: 1 linha e `COMMIT` confirmado sem aviso: a renovação vale; `h` é o instante (relógio do worker) em que o
 *   `UPDATE` foi enviado (o `BEGIN` e os `SET LOCAL` vêm antes e não entram em h; V365-10);
 * - `lost`: 0 linhas no `UPDATE`: posse perdida (não é erro; nenhuma nova tentativa, nenhuma escrita a partir daí);
 * - `failed`: `55P03`, `57014`, `25P03`, erro, resultado desconhecido (aviso, QT_HB, perda de conexão, canal
 *   bloqueado) ou aquisição/abertura sem sucesso: falha de batimento (conta para o auto-fence; o laço, no PR 2c-2,
 *   decide a próxima tentativa). Depois de um erro do corpo o envoltório faz `ROLLBACK` e a conexão dedicada é
 *   reaproveitada; depois de um resultado desconhecido ela é destruída e recriada no próximo batimento.
 */
export type BeatResult =
  | { readonly kind: 'renewed'; readonly leaseExpiresAt: Date; readonly h: number }
  | { readonly kind: 'lost'; readonly h: number }
  /** `h` presente se o `UPDATE` chegou a ser enviado: é o h_u da devolução graceful (prazo, §3.4). */
  | { readonly kind: 'failed'; readonly unknown: boolean; readonly sqlstate?: string; readonly cause: string; readonly h?: number };

export async function runHeartbeat(d: UnitDeps, connection: HeartbeatConnection, t: BeatTarget, beat: 'initial' | 'regular'): Promise<BeatResult> {
  const kind = beat === 'initial' ? 'heartbeat_initial' : 'heartbeat';
  const lim = unitLimits(kind, d.params);
  let h = 0;
  const outcome = await d.envelope.run<{ expires: Date | null }>({
    kind,
    channel: lim.channel,
    timeouts: lim.timeouts,
    syncCommit: d.params.syncCommit,
    queryTimeoutMs: lim.queryTimeoutMs,
    acquireTimeoutMs: lim.acquireTimeoutMs,
    connection,
    body: async (tx) => {
      h = d.clock.time.now();
      const r = await rows<{ lease_expires_at: Date }>(tx, beat === 'initial' ? HEARTBEAT_INITIAL_SQL : HEARTBEAT_REGULAR_SQL,
        [t.jobId, t.token, d.params.leaseSeconds]);
      return { expires: r[0]?.lease_expires_at ?? null };
    },
  });
  const ex = execution(outcome);
  if (ex.kind === 'committed') return ex.value.expires ? { kind: 'renewed', leaseExpiresAt: ex.value.expires, h } : { kind: 'lost', h };
  const sent = h ? { h } : {};
  if (ex.kind === 'unknown') return { kind: 'failed', unknown: true, cause: ex.cause, ...sent };
  if (ex.kind === 'error') return { kind: 'failed', unknown: false, sqlstate: ex.sqlstate, cause: ex.cause, ...sent };
  return { kind: 'failed', unknown: false, cause: 'rolled_back', ...sent };
}
