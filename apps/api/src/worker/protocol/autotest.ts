import { VERIFY_SQL } from './contention.js';
import { runInProtocolContext } from './context.js';
import { DedicatedClient } from './dedicated-client.js';
import type { ProtocolEvents } from './events.js';
import type { InitDiagnostics, SessionIdentity } from './init-query.js';
import type { ProtocolConnectionConfig } from './protocol-pool.js';

/**
 * Autoteste do predicado (SYSTEM_ARCHITECTURE §3.4, "Autoteste do predicado").
 *
 * Duas conexões dedicadas, A e B, com a marca de papel `autotest` e a configuração do pool do protocolo. Prazos
 * próprios, independentes de LT, QT, CA e W (orçamento de 19 s por tentativa):
 *
 * | Fase | Operação | Prazo |
 * |---|---|---|
 * | 1 | criação de A e B, em paralelo | C_at = 5 s (`connectionTimeoutMillis`) |
 * | 2 | consulta de inicialização de A e B | C_at = 5 s |
 * | 3 | identidade cruzada (B com a de A; A com a própria) | C_q = 1 s |
 * | 4 | `pg_sleep(2)` em A; B amostra a cada 50 ms por até 1,5 s | Q_at = 4 s |
 * | 5 | fechamento de A | E_at = 1 s, depois destruição |
 * | 6 | desaparecimento em B, a cada 50 ms | D_at = 2 s |
 * | 7 | fechamento de B | E_at = 1 s, depois destruição |
 *
 * Qualquer prazo excedido, erro ou condição não vista é falha (no boot, violação de configuração, saída 1).
 * A transação de A (`BEGIN` simples) é a única exceção à abertura A; o R1 a isenta pela marca de papel.
 */
export const AUTOTEST = Object.freeze({
  C_at: 5000, C_q: 1000, Q_at: 4000, E_at: 1000, D_at: 2000, sampleEveryMs: 50, sampleWindowMs: 1500, minSampleTimeoutMs: 50,
});
export const AUTOTEST_SLEEP_SQL = "BEGIN; SET LOCAL statement_timeout = '3s'; SELECT pg_sleep(2); COMMIT;";
export const AUTOTEST_SAMPLE_SQL = 'SELECT state, query_start IS NOT NULL AS has_qs, wait_event_type, wait_event FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz';

export class AutotestFailure extends Error {
  constructor(readonly phase: number, message: string) {
    super(message);
    this.name = 'AutotestFailure';
  }
}

export interface AutotestDeps {
  readonly config: ProtocolConnectionConfig;
  readonly diag: InitDiagnostics;
  readonly events: ProtocolEvents;
  readonly sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Fechamento com prazo E_at (fases 5 e 7). Estouro ou erro de `end()` é falha da fase (SA:647); o socket é destruído. */
async function closeWithin(c: DedicatedClient, ms: number, phase: 5 | 7): Promise<void> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((r) => { t = setTimeout(() => r('timeout'), ms); });
  const ended = c.client.end().then(() => 'ended' as const, () => 'error' as const);
  const r = await Promise.race([ended, timeout]);
  clearTimeout(t);
  if (r === 'ended') return;
  c.destroy();
  throw new AutotestFailure(phase, r === 'timeout' ? `fechamento além de E_at (${ms} ms)` : 'erro no fechamento');
}

/** Executa o autoteste; resolve se aprovado, lança `AutotestFailure` com a fase em qualquer falha. */
export function runAutotest(deps: AutotestDeps): Promise<void> {
  return runInProtocolContext({ kind: 'machinery', activity: 'autotest' }, () => runAutotestInContext(deps));
}

async function runAutotestInContext(deps: AutotestDeps): Promise<void> {
  const sleep = deps.sleep ?? realSleep;
  const A = new DedicatedClient(deps.config, AUTOTEST.C_at, 'autotest', deps.events);
  const B = new DedicatedClient(deps.config, AUTOTEST.C_at, 'autotest', deps.events);
  try {
    // Fases 1 e 2, em paralelo; em cada conexão, criação e depois inicialização.
    let idA: SessionIdentity;
    let idB: SessionIdentity;
    try {
      [idA, idB] = await Promise.all([A.open(AUTOTEST.C_at, deps.diag), B.open(AUTOTEST.C_at, deps.diag)]);
    } catch (e) {
      throw new AutotestFailure(1, `criação ou inicialização: ${(e as Error).message}`);
    }
    // Fase 3: identidade cruzada.
    try {
      const [cross, self] = await Promise.all([
        B.query(VERIFY_SQL, [idA.pid, idA.bs], AUTOTEST.C_q),
        A.query(VERIFY_SQL, [idA.pid, idA.bs], AUTOTEST.C_q),
      ]);
      if (cross.rowCount !== 1 || self.rowCount !== 1) throw new Error(`linhas: B→A ${cross.rowCount}, A→A ${self.rowCount}`);
    } catch (e) {
      throw new AutotestFailure(3, `identidade cruzada: ${(e as Error).message}`);
    }
    void idB;
    // Fase 4: A dorme; B amostra durante a fase.
    const dispatched = Date.now();
    const sleeping = A.query(AUTOTEST_SLEEP_SQL, [], AUTOTEST.Q_at).then(() => null, (e: Error) => e);
    let seen = false;
    let sampleError: Error | undefined;
    while (!seen) {
      const left = AUTOTEST.sampleWindowMs - (Date.now() - dispatched);
      if (left <= 0) break;
      try {
        const r = await B.query<{ state: string; has_qs: boolean; wait_event_type: string; wait_event: string }>(
          AUTOTEST_SAMPLE_SQL, [idA.pid, idA.bs], Math.max(AUTOTEST.minSampleTimeoutMs, left));
        const row = r.rows[0];
        if (r.rowCount === 1 && row.state === 'active' && row.has_qs && row.wait_event_type === 'Timeout' && row.wait_event === 'PgSleep') seen = true;
      } catch (e) {
        sampleError = e as Error;
        break;
      }
      if (!seen) await sleep(AUTOTEST.sampleEveryMs);
    }
    const aErr = await sleeping;
    if (sampleError) throw new AutotestFailure(4, `amostra de B: ${sampleError.message}`);
    if (aErr) throw new AutotestFailure(4, `pg_sleep em A: ${aErr.message}`);
    if (!seen) throw new AutotestFailure(4, 'nenhuma amostra viu A ativo em PgSleep');
    // Fase 5: fechamento de A.
    await closeWithin(A, AUTOTEST.E_at, 5);
    // Fase 6: desaparecimento.
    const t6 = Date.now();
    let gone = false;
    while (!gone) {
      const left = AUTOTEST.D_at - (Date.now() - t6);
      if (left <= 0) break;
      try {
        gone = (await B.query(VERIFY_SQL, [idA.pid, idA.bs], Math.max(AUTOTEST.minSampleTimeoutMs, left))).rowCount === 0;
      } catch (e) {
        throw new AutotestFailure(6, `laço de desaparecimento: ${(e as Error).message}`);
      }
      if (!gone) await sleep(AUTOTEST.sampleEveryMs);
    }
    if (!gone) throw new AutotestFailure(6, 'a sessão de A não desapareceu em D_at');
    // Fase 7: fechamento de B.
    await closeWithin(B, AUTOTEST.E_at, 7);
    deps.events('worker.autotest_passed', 'info', {});
  } catch (e) {
    A.destroy();
    B.destroy();
    const f = e instanceof AutotestFailure ? e : new AutotestFailure(0, (e as Error).message);
    deps.events('worker.autotest_failed', 'error', { phase: f.phase });
    throw f;
  }
}
