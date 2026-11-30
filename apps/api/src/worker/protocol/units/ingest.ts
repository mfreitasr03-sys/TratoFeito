import { releaseOrphanRunsForSource } from '../../bodies/run-orphans.js';
import { tx1Body } from '../../bodies/run-claim.js';
import { IngestUnitError, type JobIngestPort, type Tx0Outcome, type Tx1Request, type Tx1Result } from '../../../shared/ingest-port.js';
import type { UnitTx } from '../envelope.js';
import type { UnitKind } from '../unit-kinds.js';
import { execution, type UnitDeps } from './common.js';
import type { BeatTarget } from './heartbeat.js';
import { unitLimits } from './timeouts.js';

/**
 * Unidades TX0 e TX1 do caminho J (SYSTEM_ARCHITECTURE §3.1, §3.4 e §5.4; PR 4, H2), no canal "unidade do job"
 * (`job_unit`), com os timeouts da tabela da §3.4 (LT, ST, IT, CC; D4-6) pela abertura do envoltório. Os corpos ficam
 * no módulo de corpos (`bodies/`), compartilhados com o caminho D. **Uma execução cada, sem novas tentativas** (§3.4):
 * - TX0: qualquer desfecho que não seja `committed` desfaz só a limpeza e a coleta segue para a TX1;
 * - TX1: erro do corpo (409, `LeaseLostError`, `55P03`, `57014`…) chega ao handler como o erro original, depois do
 *   ROLLBACK; os demais desfechos não confirmados chegam como `IngestUnitError` (a execução única falha e o job segue a
 *   política de falha).
 *
 * O porto (`createIngestPort`) é o que o runtime injeta no `ctx` do handler (D4-8): o handler, em `src/modules`, não
 * importa o protocolo, e o token da posse nunca sai do porto.
 */
function spec<T>(d: UnitDeps, kind: UnitKind, body: (tx: UnitTx) => Promise<T>) {
  const lim = unitLimits(kind, d.params);
  return {
    kind,
    channel: lim.channel,
    timeouts: lim.timeouts,
    syncCommit: d.params.syncCommit,
    queryTimeoutMs: lim.queryTimeoutMs,
    acquireTimeoutMs: lim.acquireTimeoutMs,
    body,
  };
}

/** TX0: corpo da §8 restrito à fonte, em transação própria (só fontes não arquivo). Nunca lança. */
export async function runTx0(d: UnitDeps, t: BeatTarget, sourceId: string): Promise<Tx0Outcome> {
  const o = await d.envelope.run(spec(d, 'tx0', (tx) => releaseOrphanRunsForSource(tx, sourceId, d.params.recoveryGraceSeconds)));
  if (o.status === 'committed') return { kind: 'committed', ...o.value };
  const ex = execution(o);
  const sqlstate = ex.kind === 'error' ? ex.sqlstate : undefined;
  d.events('job.tx0_not_committed', 'warn', { job_id: t.jobId, source_id: sourceId, outcome: ex.kind, sqlstate, cause: 'cause' in ex ? String(ex.cause) : undefined });
  return sqlstate ? { kind: 'not_committed', outcome: ex.kind, sqlstate } : { kind: 'not_committed', outcome: ex.kind };
}

/** TX1 com os fences do caminho J e, em fonte não arquivo, a guarda F-03. */
export async function runTx1(d: UnitDeps, t: BeatTarget, req: Tx1Request): Promise<Tx1Result> {
  const o = await d.envelope.run(spec(d, 'tx1', (tx) => tx1Body(tx, {
    sourceId: req.sourceId, uploadId: req.uploadId, job: { id: t.jobId, token: t.token }, orphanGraceSeconds: d.params.recoveryGraceSeconds,
  })));
  if (o.status === 'committed') return o.value;
  if (o.status === 'body_failed' && !o.unknown) throw o.error;
  const ex = execution(o);
  throw new IngestUnitError('tx1', ex.kind, 'cause' in ex ? String(ex.cause) : undefined);
}

/** Porto do caminho J entregue ao handler pelo `ctx` (D4-8). */
export function createIngestPort(d: UnitDeps, t: BeatTarget): JobIngestPort {
  return Object.freeze({
    path: 'J' as const,
    jobId: t.jobId,
    tx0: (sourceId: string) => runTx0(d, t, sourceId),
    tx1: (req: Tx1Request) => runTx1(d, t, req),
  });
}
