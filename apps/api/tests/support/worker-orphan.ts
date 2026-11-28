/**
 * Órfão de processo para os testes da L16 e do SIGTERM com órfão (S0.2 PR 2c-2, F4; TY3 (l4) por processo): o proxy
 * segura a resposta do `COMMIT` da primeira sonda do worker filho, descarta o CancelRequest e, depois disso, descarta a
 * retém toda conexão nova do protocolo (`tfp1:`, pela mensagem de início): a verificação da contenção não abre e o órfão fica no
 * conjunto não confirmado. As conexões do `db/pool.ts` continuam passando.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import { PROBE_SQL } from '../../src/worker/protocol/probe.js';
import { CLAIM_SQL } from '../../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget, type PgProxy } from './pg-proxy.js';

export async function heldProbeProxy(): Promise<{ proxy: PgProxy; held: () => boolean; claimsAfterHold: () => number; release: () => void }> {
  const marked = new Set<number>();
  let held: number | undefined;
  let claims = 0;
  const proxy = await startPgProxy(testDbTarget(), {
    // depois do COMMIT segurado: conexões novas do protocolo retidas (o cliente desiste em CA)
    onConnection: (_conn, startup) => (held !== undefined && startup.bytes.includes('tfp1:') ? new Promise<void>(() => {}) : undefined),
    onClientMessage: (conn, _m, text) => {
      if (held === undefined && text === PROBE_SQL) marked.add(conn.id);
      if (held === undefined && text === 'COMMIT' && marked.has(conn.id)) held = conn.id;
      if (held !== undefined && text === CLAIM_SQL) claims++;
      return 'pass';
    },
    onServerMessage: (conn, m, ctx) => (conn.id === held && ctx.pendingQuery === 'COMMIT' ? [] : [m.bytes]),
    onClientEnd: (conn) => (conn.id === held ? 'hold' : 'close'),
    onCancel: () => 'drop',
  });
  return { proxy, held: () => held !== undefined, claimsAfterHold: () => claims, release: () => undefined };
}
