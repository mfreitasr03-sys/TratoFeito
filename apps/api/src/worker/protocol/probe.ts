import type { UnitEnvelope, UnitOutcome } from './envelope.js';
import type { DerivedParams } from './params.js';
import type { PauseController } from './pause-controller.js';
import { unitLimits } from './units/timeouts.js';

/**
 * Sonda da pausa de reivindicação (SYSTEM_ARCHITECTURE §3.4, "Sonda"). Unidade `probe`, canal da sonda.
 *
 * `BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE`, os `SET LOCAL` (LT, ST, IT, `client_min_messages`,
 * `synchronous_commit` e CC, coluna CC da §3.4 no PR 2c-1, A-1), o `INSERT … ON CONFLICT` com a geração capturada e o
 * `COMMIT`: 9 idas (8 sem CC no PR 2b, L9; +1 ida com CC, V366-10).
 * Aquisição com CA e QT em cada consulta, pelo envoltório. A linha é exclusiva do `worker_id` do processo.
 */
export const PROBE_SQL = 'INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ($1, clock_timestamp(), $2) '
  + 'ON CONFLICT (worker_id) DO UPDATE SET probed_at = EXCLUDED.probed_at, pause_generation = EXCLUDED.pause_generation';

export interface ProbeDeps {
  readonly envelope: UnitEnvelope;
  readonly controller: PauseController;
  readonly params: DerivedParams;
  readonly workerId: string;
}

export class PauseProbe {
  constructor(private readonly deps: ProbeDeps) {}

  async runOnce(): Promise<UnitOutcome<unknown>> {
    const { params } = this.deps;
    let g = 0;
    const lim = unitLimits('probe', params);
    const outcome = await this.deps.envelope.run({
      kind: 'probe',
      channel: lim.channel,
      timeouts: lim.timeouts,
      syncCommit: params.syncCommit,
      queryTimeoutMs: lim.queryTimeoutMs,
      acquireTimeoutMs: lim.acquireTimeoutMs,
      // Captura no mesmo bloco síncrono que pool.connect() (o envoltório chama isto e, em seguida, o connect).
      // S6: esta função é síncrona; o tipo `() => undefined` recusa uma versão `async` em tempo de compilação.
      // @s6-capture-begin
      beforeAcquire: () => { g = this.deps.controller.captureGeneration(); return undefined; },
      // @s6-capture-end
      body: (tx) => tx.query(PROBE_SQL, [this.deps.workerId, g]),
    });
    // Mesmo bloco síncrono que recebe a classificação: (a) vai direto à avaliação da saída.
    if (outcome.status === 'committed') this.deps.controller.probeConfirmed(g);
    return outcome;
  }
}
