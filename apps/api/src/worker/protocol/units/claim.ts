import type { UnitOutcome } from '../envelope.js';
import type { PauseController } from '../pause-controller.js';
import { CLAIM_SQL } from './sql.js';
import { rows, type UnitDeps } from './common.js';
import { unitLimits } from './timeouts.js';

/** Linha devolvida pelo claim; `payload_text` só é interpretado depois do batimento inicial (§5, V368-03). */
export interface ClaimedJob {
  readonly id: string;
  readonly type: string;
  readonly payload_text: string;
  readonly attempts: number;
  readonly max_attempts: number;
  readonly lease_token: string;
  readonly lease_expires_at: Date;
}

/**
 * Desfecho do claim (§5):
 * - `claimed`: `COMMIT` confirmado com uma linha (o worker tem a posse; segue para o batimento inicial);
 * - `empty`: `COMMIT` confirmado sem linha;
 * - `release_needed`: `COMMIT` enviado com resultado desconhecido: o handler **não** executa; segue a liberação do claim
 *   numa conexão nova, com o `id` e o token devolvidos pelo `UPDATE` (a pausa de reivindicação já foi acionada pelo
 *   envoltório);
 * - `not_claimed`: nada foi confirmado e não há o que liberar (erro antes do `COMMIT`, `COMMIT` não confirmado, falha de
 *   abertura ou de aquisição, canal bloqueado): o job continua `queued`, sem tentativa consumida.
 */
export type ClaimResult =
  /** `h`: envio do `UPDATE` do claim (relógio do worker); base do auto-fence do batimento inicial (h + SF, §5). */
  | { readonly kind: 'claimed'; readonly job: ClaimedJob; readonly h: number }
  | { readonly kind: 'empty' }
  | { readonly kind: 'release_needed'; readonly jobId: string; readonly token: string; readonly t0: number }
  | { readonly kind: 'not_claimed'; readonly outcome: UnitOutcome<ClaimedJob | null>['status'] };

export interface ClaimDeps extends UnitDeps {
  readonly workerId: string;
  /** Contagem do grupo 3 na abertura do claim (TY3 (m19)(iii)(j) e (l)). */
  readonly streak?: ClaimOpenStreak;
}

export async function runClaim(d: ClaimDeps): Promise<ClaimResult> {
  const lim = unitLimits('claim', d.params);
  let t0 = 0;
  let h = 0;
  const outcome = await d.envelope.run<ClaimedJob | null>({
    kind: 'claim',
    channel: lim.channel,
    timeouts: lim.timeouts,
    syncCommit: d.params.syncCommit,
    queryTimeoutMs: lim.queryTimeoutMs,
    acquireTimeoutMs: lim.acquireTimeoutMs,
    body: async (tx) => {
      h = d.clock.time.now(); // envio do UPDATE do claim: o lease inicial é gravado nele (§5, "No claim, h é…")
      const r = await rows<ClaimedJob & Record<string, unknown>>(tx, CLAIM_SQL, [d.workerId, d.params.leaseSeconds]);
      t0 = d.clock.time.now(); // fim do UPDATE do claim (t0 da liberação adiada, §5)
      return r[0] ?? null;
    },
  });
  d.streak?.observe(outcome);
  switch (outcome.status) {
    case 'committed': return outcome.value ? { kind: 'claimed', job: outcome.value, h } : { kind: 'empty' };
    case 'commit_unknown':
      // Sem linha no UPDATE não há o que liberar (o COMMIT desconhecido de uma transação sem escrita não muda jobs).
      return outcome.value ? { kind: 'release_needed', jobId: outcome.value.id, token: outcome.value.lease_token, t0 } : { kind: 'not_claimed', outcome: outcome.status };
    default: return { kind: 'not_claimed', outcome: outcome.status };
  }
}

/**
 * Contagem do grupo 3 na abertura do claim (SYSTEM_ARCHITECTURE §3.4, "Grupos da fase de abertura"; TY3 (m19)(iii)(j)
 * e (l)): três falhas do grupo 3 seguidas na abertura do claim acionam a pausa com `unit_open_repeated`. A contagem
 * zera com uma abertura do claim bem-sucedida, com uma falha de outro grupo e com qualquer entrada na pausa (a geração
 * `G_p` muda a cada entrada, inclusive a que esta contagem aciona). Aquisição sem conexão e canal bloqueado não
 * contam nem zeram (nenhuma abertura aconteceu).
 */
export const CLAIM_GROUP3_LIMIT = 3;

export class ClaimOpenStreak {
  private count = 0;
  private generation: number;

  constructor(private readonly controller: Pick<PauseController, 'currentGeneration' | 'enter'>) {
    this.generation = controller.currentGeneration;
  }

  get current(): number { return this.count; }

  observe(o: UnitOutcome<unknown>): void {
    if (this.controller.currentGeneration !== this.generation) { this.count = 0; this.generation = this.controller.currentGeneration; }
    if (o.status === 'acquire_failed' || o.status === 'channel_blocked') return;
    if (o.status !== 'open_failed' || o.group !== 3) {
      // abertura bem-sucedida (qualquer desfecho depois da abertura) ou falha de outro grupo: zera
      this.count = 0;
      this.generation = this.controller.currentGeneration;
      return;
    }
    this.count++;
    if (this.count >= CLAIM_GROUP3_LIMIT) {
      this.count = 0;
      this.controller.enter('unit_open_repeated');
      this.generation = this.controller.currentGeneration;
    }
  }
}
