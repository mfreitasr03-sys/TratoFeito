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

/** Unidades da coleta oferecidas ao handler. No caminho J, implementado pelo runtime (`units/ingest.ts`). */
export interface IngestClaimPort {
  /** TX0 (só fontes não arquivo). Nunca lança: o desfecho não confirmado é devolvido e a coleta segue. */
  tx0(sourceId: string): Promise<Tx0Outcome>;
  /** TX1. Exceções (409, posse perdida, `55P03`, `57014`, resultado desconhecido) chegam como erro, depois do ROLLBACK. */
  tx1(req: Tx1Request): Promise<Tx1Result>;
}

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

/** Fence do caminho J na TX1: o job já não tem aquele token com `status='running'`, ou o lease venceu (§3.1). */
export class LeaseLostError extends Error {
  constructor(readonly fence: 'token' | 'deadline') { super(`posse do job perdida (fence ${fence})`); this.name = 'LeaseLostError'; }
}

/** A unidade não confirmou por um desfecho do envoltório sem erro do corpo (resultado desconhecido, aquisição, abertura). */
export class IngestUnitError extends Error {
  constructor(readonly unit: 'tx1', readonly outcome: string, readonly detail?: string) {
    super(`unidade ${unit} não confirmada (${outcome}${detail ? `: ${detail}` : ''})`);
    this.name = 'IngestUnitError';
  }
}
