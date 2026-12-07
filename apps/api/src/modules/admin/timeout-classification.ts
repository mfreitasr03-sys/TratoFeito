/**
 * Classificação estruturada do `timeout` (F-02; SYSTEM_ARCHITECTURE §3.4; decisão D-H7-2: o formato é
 * desenhado aqui, junto do seu consumo — o `/admin/jobs/health` do PR 6). Formato legível por máquina,
 * sem depender de texto livre do servidor, do idioma do servidor nem de mensagem truncada — e sem
 * mudança de schema (a especificação não a propõe): tudo é derivado dos dados já persistidos da run.
 *
 * Fontes (todas estruturadas ou de vocabulário fechado do nosso próprio código):
 * - `error_code = 'timeout'`: a TX-F só grava esse código para `57014` ou `TxDeadlineExceeded`
 *   (`txfCodeFor`, `ingestion.service.ts`) — logo, `timeout` e não-prazo ⇒ SQLSTATE `57014`
 *   (que cobre também cancelamento manual: `57014` não distingue os dois, e a classificação diz isso).
 * - `error_message`: a TX-F grava `${stage}: ${mensagem}` (TO10). `stage` é um prefixo de vocabulário
 *   fechado gerado pelo nosso código (nunca texto do servidor) e fica no início, antes do corte de 500
 *   caracteres — portanto legível por máquina. A mensagem do `TxDeadlineExceededError` também é gerada
 *   pelo nosso código, em formato fixo (`prazo total da transação tx2|tx3 esgotado (BT N ms)`).
 * - `started_at`/`finished_at`: carimbos do relógio do servidor; o decorrido é a diferença entre eles.
 * - Limites ST/BT: os parâmetros vigentes do worker (`readWorkerParams`; defaults ST 30 s, BT 45 s).
 *
 * Limites honestos do formato (documentados, não escondidos):
 * - o decorrido é o da RUN inteira, não o da unidade (TX2/TX3): a comparação com ST/BT é um SINAL
 *   (decorrido ≥ ST torna o `statement_timeout` plausível; decorrido ≥ BT, o prazo total), nunca prova.
 * - `sqlstate: '57014'` afirma o código do erro, não a causa humana (volume, carga transitória ou
 *   cancelamento manual são indistinguíveis nos dados persistidos — SA §3.4, P2-7).
 * - duas ou mais runs do mesmo `feed_upload_id` com `timeout` continuam sendo um SINAL OPERACIONAL
 *   para encaminhar à análise (campo `repeatedTimeoutSignal`), não um diagnóstico causal.
 */
export const TIMEOUT_STAGES = ['setup', 'observed_before', 'aliases', 'page', 'fetch', 'normalize', 'tx2', 'observed_after', 'tx3'] as const;
export type TimeoutStage = (typeof TIMEOUT_STAGES)[number];

/** Transação em que o prazo estourou, derivada da etapa: TX2, TX3, fora de unidade (`none`) ou indeterminada. */
export type TimeoutTransaction = 'tx2' | 'tx3' | 'none' | 'unknown';
/** Causa estrutural: prazo total do cliente (sem SQLSTATE) ou cancelamento/statement timeout do servidor (`57014`). */
export type TimeoutCause = 'deadline' | 'statement_timeout_or_cancel';

export interface TimeoutRunInput {
  readonly runId: string;
  readonly sourceCode: string | null;
  readonly feedUploadId: string | null;
  readonly startedAt: Date | string | null;
  readonly finishedAt: Date | string | null;
  /** `error_message` da run (prefixo `${stage}: ...`, TO10); nulo quando ausente. */
  readonly errorMessage: string | null;
}

export interface TimeoutClassification {
  readonly runId: string;
  readonly sourceCode: string | null;
  readonly feedUploadId: string | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  /** Decorrido da run em ms (relógio do servidor); nulo sem os dois carimbos. */
  readonly elapsedMs: number | null;
  readonly stage: TimeoutStage | 'unknown';
  readonly transaction: TimeoutTransaction;
  readonly cause: TimeoutCause;
  /** SQLSTATE quando determinado (`57014`); nulo no prazo do cliente (não há SQLSTATE). */
  readonly sqlstate: '57014' | null;
  readonly limits: { readonly statementTimeoutMs: number; readonly batchTxMaxMs: number };
  readonly elapsedVsStatementTimeout: 'below' | 'at_or_above' | 'unknown';
  readonly elapsedVsBatchTx: 'below' | 'at_or_above' | 'unknown';
  /** ≥ 2 runs com `timeout` no mesmo upload (sinal operacional P2-7, não diagnóstico). */
  readonly repeatedTimeoutSignal: boolean;
}

const DEADLINE_RE = /^[^:]+: prazo total da transação (tx2|tx3) esgotado \(BT \d+ ms\)/;

const toDate = (v: Date | string | null): Date | null => {
  if (v === null) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** Classifica uma run com `error_code = 'timeout'` (outros códigos não entram aqui). */
export function classifyTimeoutRun(
  run: TimeoutRunInput,
  opts: { statementTimeoutMs: number; batchTxMaxMs: number; timeoutRunsForUpload: number },
): TimeoutClassification {
  const startedAt = toDate(run.startedAt);
  const finishedAt = toDate(run.finishedAt);
  const elapsedMs = startedAt && finishedAt ? finishedAt.getTime() - startedAt.getTime() : null;
  const message = run.errorMessage ?? '';
  const stageRaw = message.split(':')[0]?.trim() ?? '';
  const stage: TimeoutStage | 'unknown' = (TIMEOUT_STAGES as readonly string[]).includes(stageRaw)
    ? (stageRaw as TimeoutStage) : 'unknown';
  const deadline = DEADLINE_RE.exec(message);
  const cause: TimeoutCause = deadline ? 'deadline' : 'statement_timeout_or_cancel';
  const transaction: TimeoutTransaction = deadline
    ? (deadline[1] as 'tx2' | 'tx3')
    : stage === 'tx2' ? 'tx2'
    : stage === 'tx3' ? 'tx3'
    : stage === 'unknown' ? 'unknown' : 'none';
  const cmp = (limit: number): 'below' | 'at_or_above' | 'unknown' =>
    elapsedMs === null ? 'unknown' : elapsedMs >= limit ? 'at_or_above' : 'below';
  return {
    runId: run.runId,
    sourceCode: run.sourceCode,
    feedUploadId: run.feedUploadId,
    startedAt,
    finishedAt,
    elapsedMs,
    stage,
    transaction,
    cause,
    sqlstate: cause === 'deadline' ? null : '57014',
    limits: { statementTimeoutMs: opts.statementTimeoutMs, batchTxMaxMs: opts.batchTxMaxMs },
    elapsedVsStatementTimeout: cmp(opts.statementTimeoutMs),
    elapsedVsBatchTx: cmp(opts.batchTxMaxMs),
    repeatedTimeoutSignal: opts.timeoutRunsForUpload >= 2,
  };
}
