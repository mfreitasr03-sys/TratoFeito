/**
 * Porto das unidades de dados do `market.ingest` (S0.2 PR 4, H2; decisão D4-8): o runtime do protocolo entrega ao handler,
 * pelo `ctx`, as unidades TX0 e TX1 do caminho J (SYSTEM_ARCHITECTURE §1 e §3.1), com o `jobId` e o token da posse
 * guardados dentro do porto. O handler (em `src/modules`) usa só este contrato e nunca importa o protocolo; o caminho D
 * (testes e scripts) implementa o mesmo contrato com o `withTransaction` de `db/pool.ts`. As instruções SQL ficam no
 * módulo de corpos (`src/worker/bodies/`), compartilhadas pelos dois caminhos.
 *
 * Só tipos e classes de erro: nada aqui importa `pg`, `db/pool.ts` nem o protocolo.
 */

/** Resultado do corpo da §8 (liberação de runs órfãs e limpeza legada). */
export interface OrphanRunsResult {
  /** Runs travadas por esta execução (na manutenção, as que outro processo segurava foram puladas). */
  readonly locked: number;
  /** Liberadas pela regra (a), `lease_lost`. */
  readonly leaseLost: number;
  /** Liberadas pela regra (b), `stale`. */
  readonly stale: number;
}

/**
 * Desfecho da TX0 (§3.1): uma execução, sem novas tentativas (§3.4). Qualquer desfecho que não seja `committed`
 * (`55P03` e os demais erros, resultado desconhecido) desfaz só a limpeza e a coleta segue para a TX1.
 */
export type Tx0Outcome =
  | ({ readonly kind: 'committed' } & OrphanRunsResult)
  | { readonly kind: 'not_committed'; readonly outcome: string; readonly sqlstate?: string };

/** Pedido da TX1. `uploadId` presente = feed de arquivo (corpo da §8 dentro da TX1, CAS do upload, sem guarda F-03). */
export interface Tx1Request {
  readonly sourceId: string;
  readonly uploadId: string | null;
}

/**
 * Resultado normal (COMMIT) da TX1:
 * - `created`: run criada (no caminho J com `job_id` e `job_lease_token`; no D com os dois nulos);
 * - `already_confirmed`: guarda F-03 (só fonte não arquivo, caminho J): o job já tem run confirmada; nenhuma run criada,
 *   nenhuma escrita (D4-10);
 * - `upload_not_claimable`: feed de arquivo com upload que já não está `ready`; nenhuma run criada, a limpeza feita na
 *   mesma TX1 é confirmada (TO5; S0.1-T31).
 */
export type Tx1Result =
  | {
      readonly kind: 'created';
      readonly run: { readonly id: string; readonly started_at: Date };
      readonly asOf: string | null;
      readonly regressive: boolean;
      readonly priorReference: string | null;
    }
  | { readonly kind: 'already_confirmed' }
  | { readonly kind: 'upload_not_claimable' };

/**
 * Pedido das métricas da run (SA §3.3): os valores já calculados da telemetria (S0), na forma plana que o corpo grava.
 * `gapBuckets` é o JSON de sempre (`{counts, negative, invalid}`); `coverage` é o `RunCoverage` da telemetria.
 */
export interface RunMetricsRequest {
  readonly runId: string;
  readonly coverage: string;
  readonly observedBefore: number | null;
  readonly matched: number;
  readonly reappeared: number;
  readonly created: number;
  readonly duplicates: number;
  readonly gapBuckets: string;
  readonly pages: number | null;
  readonly intervalSeconds: number | null;
  readonly finishedCleanly: boolean;
  readonly schemeVersion: number;
}

/**
 * Pedido da auditoria de bloqueio da fonte (SA §3.4): o registro `market.ingest_blocked` de sempre, gravado antes de
 * qualquer run quando a fonte não é executável. Mesmos campos do `audit()` (`shared/audit-sql.ts`).
 */
export interface BlockedAuditRequest {
  readonly actorId?: string | null;
  readonly action: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly data?: Record<string, unknown>;
}

/** Contadores da run gravados pela TX3 (os mesmos de sempre). */
export interface RunCounters {
  readonly seen: number;
  readonly created: number;
  readonly updated: number;
  readonly priceChanges: number;
  readonly rejected: number;
}

/**
 * Pedido da TX3 (SA §3.3 e §3.5): só desfechos de **negócio** (sucesso, `page_limit`, `rate_limited`, `all_rejected`,
 * `empty_response`). Exceção, abort, `shutdown` e `lease_lost` nunca usam a TX3.
 */
export interface Tx3Request {
  readonly runId: string;
  readonly status: 'succeeded' | 'partial' | 'failed';
  readonly complete: boolean;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly counters: RunCounters;
  /** Feed de arquivo: `ingested` = sucesso (`ingested` + `ingested_at`); senão `failed` com a mensagem da run. */
  readonly upload: { readonly id: string; readonly ingested: boolean } | null;
  /** Coleta completa: ausências (`missed_runs`/disponibilidade) com o SQL de sempre. */
  readonly absences: { readonly sourceId: string; readonly startedAt: Date; readonly threshold: number } | null;
  /** `rate_limited`: job de retry, enfileirado só se o CAS da run afetar 1 linha (mesmo SQL e deduplicação do `enqueue()`). */
  readonly retry: { readonly type: string; readonly payload: unknown; readonly runAt: Date; readonly dedupKey: string } | null;
}

/**
 * Item de um lote (TX2): o anúncio normalizado, como o módulo o produz (estrutural; `NormalizedListing` o satisfaz).
 * Os campos são os que o corpo do lote grava, sem mudança de semântica.
 */
export interface Tx2Item {
  readonly externalId: string;
  readonly category: string;
  readonly brandKey: string;
  readonly modelKey: string;
  readonly versionKey: string | null;
  readonly brand: string;
  readonly model: string;
  readonly version?: string | null;
  readonly manufactureYear: number;
  readonly modelYear: number;
  readonly mileage: number;
  readonly fuel: string | null;
  readonly transmission: string | null;
  readonly state: string | null;
  readonly city?: string | null;
  readonly sellerType: string;
  readonly priceCents: number;
  readonly available: boolean;
  readonly fingerprint: string;
  readonly refVehicleId?: string | null;
}

/** Pedido da TX2 (SA §3.2): um lote, isto é, uma página já normalizada. */
export interface Tx2Request {
  readonly runId: string;
  readonly sourceId: string;
  readonly items: readonly Tx2Item[];
  /** Referência da fonte (S0.1) gravada nas observações disponíveis; nula sem referência declarada. */
  readonly sourceAsOf: string | null;
}

/** Estado anterior de um anúncio já conhecido, para a telemetria (o mesmo `PriorListing` de sempre). */
export interface Tx2PriorListing {
  readonly last_seen_at: Date | string | null;
  readonly first_seen_at: Date | string | null;
  readonly observed_status: string;
}

/**
 * Observação de telemetria feita pelo corpo do lote, devolvida só com o `COMMIT` confirmado e aplicada pelo módulo
 * depois dele (contadores e telemetria nunca incluem um lote desfeito nem contam duas vezes um lote refeito; D-H4-2).
 * `at` é o instante da observação (o mesmo que a telemetria mediria se observasse ali).
 */
export type Tx2Observation =
  | { readonly kind: 'new' }
  | { readonly kind: 'existing'; readonly prior: Tx2PriorListing; readonly available: boolean; readonly at: Date };

/** Resultado da TX2 confirmada: os incrementos dos contadores e as observações do lote. */
export interface Tx2Result {
  readonly created: number;
  readonly updated: number;
  readonly priceChanges: number;
  readonly observations: readonly Tx2Observation[];
}

/** TX3 confirmada: pelo `COMMIT` confirmado ou pelo caso (i) da releitura (SA §3.3). */
export interface Tx3Result {
  readonly kind: 'confirmed';
  readonly via: 'committed' | 'reread';
}

/** Códigos da TX-F (SA §3.5, conjunto fechado): nunca um código da TX3. */
export type TxfCode = 'error' | 'unavailable' | 'timeout' | 'lease_lost' | 'shutdown';

/**
 * Pedido da TX-F (SA §3.5; PR 4, H5): fecha a run por exceção, abort, `shutdown` ou `lease_lost`. Nunca toca o upload nem as
 * linhas brutas. `counters` são os contadores confirmados do módulo (D-H5-2).
 */
export interface TxfRequest {
  readonly runId: string;
  readonly code: TxfCode;
  readonly message: string;
  readonly counters: RunCounters;
}

/**
 * Desfecho da TX-F:
 * - `closed`: `COMMIT` confirmado; `rows` = 1 (run fechada por este dono) ou 0 (a run já não era `running` deste dono: nada a fazer);
 * - `lost`: o fence do job (2) devolveu 0: ROLLBACK, nada escrito (sem posse; sem nova execução);
 * - `gave_up`: orçamento esgotado (ou uma execução no SIGTERM) sem confirmar: nada escrito; a run fica para a regra (a) da §8.
 */
export type TxfResult =
  | { readonly kind: 'closed'; readonly rows: 0 | 1 }
  | { readonly kind: 'lost' }
  | { readonly kind: 'gave_up'; readonly detail: string };

/**
 * Motivo tipado do abort do `ctx.signal` (D-H5-3), definido pelo ciclo do job: `shutdown` (SIGTERM) ou `lease_lost` (perda de
 * posse: batimento com 0 linhas ou auto-fence). O primeiro abort vale (semântica do `AbortSignal`): um abort posterior não o troca.
 * O motivo só escolhe o código da TX-F; a posse é decidida pelo fence SQL.
 */
export class JobAbortReason extends Error {
  constructor(readonly kind: 'shutdown' | 'lease_lost') { super(`job abortado (${kind})`); this.name = 'JobAbortReason'; }
}

/** Código da TX-F para um abort: o motivo tipado do sinal; sem motivo tipado, `lease_lost` (abort por auto-fence, SA §3.5). */
export const abortCode = (signal: AbortSignal | undefined): 'shutdown' | 'lease_lost' =>
  signal?.reason instanceof JobAbortReason ? signal.reason.kind : 'lease_lost';

/** Unidades da coleta oferecidas ao handler. No caminho J, implementado pelo runtime (`units/ingest.ts`). */
export interface IngestClaimPort {
  /** TX0 (só fontes não arquivo). Nunca lança: o desfecho não confirmado é devolvido e a coleta segue. */
  tx0(sourceId: string): Promise<Tx0Outcome>;
  /** TX1. Exceções (409, posse perdida, `55P03`, `57014`, resultado desconhecido) chegam como erro, depois do ROLLBACK. */
  tx1(req: Tx1Request): Promise<Tx1Result>;
  /**
   * TX2 (SA §3.2): fence da run (e, no caminho J, do job e do prazo do lease) e o lote, numa transação. Retorno =
   * confirmada. Posse perdida → `LeaseLostError`; abort → `IngestAbortedError`; prazo BT → `TxDeadlineExceededError`;
   * demais desfechos → o erro original do corpo ou `IngestUnitError` (resultado desconhecido nunca é refeito; SA §3.4).
   */
  tx2(req: Tx2Request): Promise<Tx2Result>;
  /**
   * TX3. Retorno = confirmada. No caminho J, qualquer outro desfecho chega como `Tx3NotConfirmedError` (não confirmada,
   * posse perdida ou indeterminada); no caminho D, o erro original, depois do ROLLBACK.
   */
  tx3(req: Tx3Request): Promise<Tx3Result>;
  /**
   * TX-F (SA §3.5): CAS da run (`running` deste dono) e, no caminho J, fence do job; nunca lança por desfecho do banco (o
   * resultado é devolvido). No caminho J, recusada (`IngestPortClosedError`) com o porto fechado ou com a TX3 confirmada.
   */
  txf(req: TxfRequest): Promise<TxfResult>;
  /**
   * Métricas da run (SA §3.3; PR 4, H6): transação própria, **fora** da TX3, que no caminho J primeiro confere a posse
   * do job (instrução (2) da §3.3, sem prazo do lease); sem posse, nada é gravado. **Nunca lança**: devolve se gravou.
   */
  runMetrics(req: RunMetricsRequest): Promise<boolean>;
  /**
   * Auditoria `market.ingest_blocked` (SA §3.4; PR 4, H6): uma execução, antes de qualquer run. No caminho J, um
   * desfecho não confirmado chega como erro (o erro original do corpo, ou `IngestUnitError` nos demais casos), como
   * na TX1; no caminho D, o erro original do `audit()` de sempre.
   */
  ingestBlockedAudit(req: BlockedAuditRequest): Promise<void>;
  /**
   * Contadores confirmados até aqui (D-H5-2), publicados pelo módulo depois de cada lote confirmado: o ciclo os usa se precisar
   * fechar a run sem o handler (SG vencido). No caminho D, sem efeito.
   */
  report(counters: RunCounters): void;
}

/**
 * Estado da TX3 guardado pelo porto do caminho J (decisão D-H3-4): é ele, e não o sinal nem o modo como o handler
 * terminou, que decide a escrita final do job (regras A, B e C da SA §5.4).
 * - `none`: a TX3 não foi tentada;
 * - `confirmed`: `COMMIT` confirmado ou releitura (i);
 * - `not_confirmed`: resultado conhecido sem confirmação (erro do corpo, `57014`, orçamento esgotado, pausa interrompida);
 * - `lost`: releitura (iii) ou fence do job com 0 linhas (posse perdida);
 * - `indeterminate`: resultado desconhecido com releitura impossível (nada mais é escrito).
 */
export type Tx3State = 'none' | 'confirmed' | 'not_confirmed' | 'lost' | 'indeterminate';

/** Porto do caminho J: o mesmo contrato, ligado à posse de um job (o token fica dentro do porto). */
export interface JobIngestPort extends IngestClaimPort {
  readonly path: 'J';
  readonly jobId: string;
}

/** Já existe run `running` na fonte (ou o índice parcial único recusou o `INSERT`): ROLLBACK e 409 (§3.1). */
export class RunConflictError extends Error {
  readonly status = 409;
  constructor(message = 'Já existe uma coleta em andamento para esta fonte.') { super(message); this.name = 'RunConflictError'; }
}

/** A fonte não existe (o lock de S não encontrou a linha). */
export class SourceMissingError extends Error {
  readonly status = 404;
  constructor() { super('Fonte não encontrada'); this.name = 'SourceMissingError'; }
}

/**
 * Posse perdida (§3.1, §3.2): na TX1 e na TX2, o job já não tem aquele token com `status='running'` (`token`) ou o lease
 * venceu (`deadline`); na TX2, também a run já não é `running` deste dono (`run`). ROLLBACK, sem `fail()` (D-H4-3).
 */
export class LeaseLostError extends Error {
  constructor(readonly fence: 'token' | 'deadline' | 'run') { super(`posse do job perdida (fence ${fence})`); this.name = 'LeaseLostError'; }
}

/**
 * `ctx.signal` abortado (posse perdida ou SIGTERM): nenhuma instrução de negócio nova; o lote em curso é desfeito
 * (D-H4-3). `where` indica a fronteira em que o abort foi visto.
 */
export class IngestAbortedError extends Error {
  constructor(readonly where: 'page' | 'batch' | 'pause') { super(`coleta interrompida pelo sinal do job (${where})`); this.name = 'IngestAbortedError'; }
}

/** Prazo total BT da transação esgotado antes de uma instrução (SA §6.2; D-H4-4): ROLLBACK, sem nova tentativa. */
export class TxDeadlineExceededError extends Error {
  constructor(readonly unit: 'tx2' | 'tx3', readonly limitMs: number) { super(`prazo total da transação ${unit} esgotado (BT ${limitMs} ms)`); this.name = 'TxDeadlineExceededError'; }
}

/** A TX3 não confirmou no caminho J (estado do porto ≠ `confirmed`). */
export class Tx3NotConfirmedError extends Error {
  constructor(readonly state: Exclude<Tx3State, 'none' | 'confirmed'>, readonly detail?: string) {
    super(`TX3 não confirmada (${state}${detail ? `: ${detail}` : ''})`);
    this.name = 'Tx3NotConfirmedError';
  }
}

/** O porto foi fechado pelo ciclo (decisão final do job em curso) ou a TX3 já confirmou: nenhuma unidade nova. */
export class IngestPortClosedError extends Error {
  constructor(readonly reason: 'closed' | 'tx3_confirmed' | 'tx3_unresolved') { super(`porto de ingestão fechado (${reason})`); this.name = 'IngestPortClosedError'; }
}

/** O fence da run na TX3 (instrução (1)) devolveu 0 linhas: no caminho J leva à releitura; no D, é erro. */
export class RunFenceMissError extends Error {
  constructor() { super('fence da run na TX3 com 0 linhas'); this.name = 'RunFenceMissError'; }
}

/** CAS do upload ou da run na TX3 sem exatamente 1 linha: ROLLBACK de tudo. */
export class Tx3CasError extends Error {
  constructor(readonly target: 'upload' | 'run', readonly rows: number) { super(`CAS da TX3 em ${target} com ${rows} linhas`); this.name = 'Tx3CasError'; }
}

/** A unidade não confirmou por um desfecho do envoltório sem erro do corpo (resultado desconhecido, aquisição, abertura). */
export class IngestUnitError extends Error {
  constructor(readonly unit: 'tx1' | 'tx2' | 'ingest_blocked_audit', readonly outcome: string, readonly detail?: string) {
    super(`unidade ${unit} não confirmada (${outcome}${detail ? `: ${detail}` : ''})`);
    this.name = 'IngestUnitError';
  }
}
