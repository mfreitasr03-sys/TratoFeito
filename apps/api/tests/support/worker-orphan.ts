/**
 * Órfão de processo para os testes da L16 e do SIGTERM com órfão (S0.2 PR 2c-2, F4; TY3 (l4) por processo): o proxy
 * segura a resposta do `COMMIT` da primeira sonda do worker filho, descarta o CancelRequest e, depois disso, descarta a
 * retém toda conexão nova do protocolo (`tfp1:`, pela mensagem de início): a verificação da contenção não abre e o órfão fica no
 * conjunto não confirmado. As conexões do `db/pool.ts` continuam passando.
 * Registra também o instante (relógio do teste) de cada `BEGIN` de unidade nas conexões `tfp1:` (PR 3, G7, D-G7-1):
 * o critério da L16 é "nenhuma unidade começa depois da entrada do órfão".
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import { OPEN_MODE_A } from '../../src/worker/protocol/envelope.js';
import { PROBE_SQL } from '../../src/worker/protocol/probe.js';
import { CLAIM_SQL } from '../../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget, type PgProxy } from './pg-proxy.js';

export async function heldProbeProxy(): Promise<{ proxy: PgProxy; held: () => boolean; claimsAfterHold: () => number; beginsAfter: (t: number) => number; release: () => void }> {
  const marked = new Set<number>();
  const tfp1 = new Set<number>();
  const begins: number[] = [];
  let held: number | undefined;
  let claims = 0;
  const proxy = await startPgProxy(testDbTarget(), {
    // depois do COMMIT segurado: conexões novas do protocolo retidas (o cliente desiste em CA)
    onConnection: (conn, startup) => {
      if (!startup.bytes.includes('tfp1:')) return undefined;
      tfp1.add(conn.id);
      return held !== undefined ? new Promise<void>(() => {}) : undefined;
    },
    onClientMessage: (conn, _m, text) => {
      if (text === OPEN_MODE_A && tfp1.has(conn.id)) begins.push(Date.now());
      if (held === undefined && text === PROBE_SQL) marked.add(conn.id);
      if (held === undefined && text === 'COMMIT' && marked.has(conn.id)) held = conn.id;
      if (held !== undefined && text === CLAIM_SQL) claims++;
      return 'pass';
    },
    onServerMessage: (conn, m, ctx) => (conn.id === held && ctx.pendingQuery === 'COMMIT' ? [] : [m.bytes]),
    onClientEnd: (conn) => (conn.id === held ? 'hold' : 'close'),
    onCancel: () => 'drop',
  });
  return { proxy, held: () => held !== undefined, claimsAfterHold: () => claims, beginsAfter: (t) => begins.filter((x) => x > t).length, release: () => undefined };
}
