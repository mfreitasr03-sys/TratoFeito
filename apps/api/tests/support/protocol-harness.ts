/**
 * Montagem das suítes de componentes do protocolo (S0.2 PR 2b): pool do protocolo com a role de teste (direto ou
 * pelo proxy), conjunto de órfãos, envoltório de teste, eventos capturados e registro das entradas na pausa.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import type pg from 'pg';
import { appNameOf, generateWorkerId } from '../../src/worker/protocol/app-id.js';
import { OrphanRegistry } from '../../src/worker/protocol/channels.js';
import type { PauseEntryReason, SuspectCommit, UnitSpec, UnitTx } from '../../src/worker/protocol/envelope.js';
import { identityOf, InitDiagnostics, runInitQuery } from '../../src/worker/protocol/init-query.js';
import type { DerivedParams } from '../../src/worker/protocol/params.js';
import { buildProtocolConnectionConfig, createProtocolPool, type ProtocolConnectionConfig } from '../../src/worker/protocol/protocol-pool.js';
import { ManualClock } from './manual-clock.js';
import type { PgProxy } from './pg-proxy.js';
import { captureEvents, protocolUrl, smallParams, type ProtocolTestRole } from './protocol-env.js';
import { createTestEnvelope } from './protocol-test-factory.js';
import { ROLES } from './s02-provision.js';

export interface HarnessOptions {
  proxy?: PgProxy;
  role?: ProtocolTestRole;
  params?: DerivedParams;
  onRfqListenerInstall?: () => void;
  workerId?: string;
  contain?: (s: SuspectCommit) => void;
  onPauseEntry?: (r: PauseEntryReason) => void;
}

export function protocolHarness(o: HarnessOptions = {}) {
  const params = o.params ?? smallParams();
  const cap = captureEvents();
  const clock = new ManualClock();
  const workerId = o.workerId ?? generateWorkerId();
  const app = appNameOf(workerId);
  const diag = new InitDiagnostics(clock.time, cap.events);
  const config: ProtocolConnectionConfig = buildProtocolConnectionConfig(protocolUrl(o.role ?? ROLES.hostile, o.proxy), app, {}, cap.events);
  const pids: number[] = [];
  const pool = createProtocolPool(config, params, {
    onConnect: async (c) => { const id = await runInitQuery(c, app, params.lockTimeoutMs, diag, cap.events); pids.push(id.pid); },
    events: cap.events,
  });
  const orphans = new OrphanRegistry(clock.time, cap.events);
  const pauses: PauseEntryReason[] = [];
  const contained: SuspectCommit[] = [];
  const envelope = createTestEnvelope({
    pool, orphans, events: cap.events, clock, workerId,
    onPauseEntry: (r) => { pauses.push(r); o.onPauseEntry?.(r); },
    contain: (s) => { contained.push(s); o.contain?.(s); },
  }, { onRfqListenerInstall: o.onRfqListenerInstall });
  return { params, cap, clock, workerId, app, diag, config, pool, pids, orphans, pauses, contained, envelope, identityOf };
}

export type Harness = ReturnType<typeof protocolHarness>;

export const PROBE_LIKE_SQL = `INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ($1, clock_timestamp(), $2)
  ON CONFLICT (worker_id) DO UPDATE SET probed_at = EXCLUDED.probed_at, pause_generation = EXCLUDED.pause_generation`;

/** Unidade do tipo `probe` com o corpo da sonda, para os casos do envoltório (a sonda real vem em `probe.ts`). */
export function probeLikeSpec(h: Harness, g: number, body?: (tx: UnitTx) => Promise<unknown>): UnitSpec<unknown> & { calls: number } {
  const spec = {
    kind: 'probe' as const,
    channel: 'probe' as const,
    timeouts: { lockTimeoutMs: h.params.lockTimeoutMs, statementTimeoutMs: h.params.statementTimeoutMs, idleInTxTimeoutMs: h.params.idleInTxTimeoutMs, connectionCheckMs: h.params.connectionCheckMs },
    syncCommit: h.params.syncCommit,
    queryTimeoutMs: h.params.queryTimeoutMs,
    acquireTimeoutMs: h.params.acquireTimeoutMs,
    calls: 0,
    body: async (tx: UnitTx) => { spec.calls++; return body ? body(tx) : tx.query(PROBE_LIKE_SQL, [h.workerId, g]); },
  };
  return spec;
}

/** Espera a sessão sair de `pg_stat_activity` (conexão destruída no servidor). */
export async function waitGone(admin: pg.Client, pid: number, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0].n === 0) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}
