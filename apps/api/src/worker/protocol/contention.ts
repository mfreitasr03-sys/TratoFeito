import type { Scheduler } from '../../shared/clock.js';
import type { OrphanRegistry } from './channels.js';
import { runInProtocolContext } from './context.js';
import { DedicatedClient, sendCancelRequest } from './dedicated-client.js';
import type { SuspectCommit } from './envelope.js';
import type { ProtocolEvents } from './events.js';
import type { InitDiagnostics } from './init-query.js';
import { SWEEP_PERIOD_MS, type DerivedParams } from './params.js';
import type { ProtocolConnectionConfig } from './protocol-pool.js';

/**
 * Contenção do `COMMIT` pendente (SYSTEM_ARCHITECTURE §3.4, "Contenção do `COMMIT` pendente").
 *
 * 1. (no envoltório) conexão suspeita; identidade no conjunto de órfãos.
 * 2. Em paralelo, conexão de cancelamento (CancelRequest) e conexão de verificação (`Client` dedicado), prazo CA.
 * 3. Socket suspeito aberto: espera a resposta tardia por W. Recebida → confirmado.
 * 4. Sem resposta (ou socket já fechado, logo depois do passo 2): destrói a suspeita e envia a verificação com término.
 * 5. Término pedido: espera W e repete a verificação sem término.
 * 6. Confirmado = resposta no passo 3, ou nenhuma linha no 4 ou no 5, e esta só vale depois do autoteste aprovado.
 *
 * Sem escrita: só `SELECT` em autocommit. Não escreve em `jobs` nem altera contadores.
 *
 * CancelRequest só por TCP (PR2B-14): com socket Unix ele não é entregue e a contenção segue pela verificação com
 * término; ver `sendCancelRequest`.
 *
 * Corrida residual de pid (§3.4): a verificação e o término por pid + `backend_start` reduzem a janela a microssegundos,
 * mas não a eliminam — `pg_stat_activity` é uma foto do início da consulta e `pg_terminate_backend` valida o processo
 * antes de sinalizar. Se o pid for reutilizado nesse intervalo, o sinal pode atingir outra sessão que a role do
 * worker pode encerrar. É risco residual registrado; nada aqui afirma que o predicado o elimina. O CancelRequest não
 * tem essa corrida (pid + `secretKey`).
 */
export const VERIFY_TERMINATE_SQL = 'SELECT state, wait_event_type, wait_event, pg_terminate_backend(pid) AS term FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz';
export const VERIFY_SQL = 'SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz';

export type ContentionResult = 'confirmed' | 'unconfirmed';

export interface ContentionDeps {
  readonly config: ProtocolConnectionConfig;
  readonly params: DerivedParams;
  readonly orphans: OrphanRegistry;
  readonly events: ProtocolEvents;
  readonly diag: InitDiagnostics;
  /** Só depois do autoteste aprovado a ausência de linha confirma o término. */
  autotestPassed(): boolean;
  /** Agenda a nova verificação a cada P_sw (injetável para os testes). */
  readonly timers: Scheduler;
  /** Espera real; injetável para os testes. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Containment {
  private readonly sleep: (ms: number) => Promise<void>;
  /** Contenções em curso (o encerramento do PR 2c espera por elas). */
  readonly running = new Set<Promise<ContentionResult>>();
  /** Conexões suspeitas ainda mantidas pelas contenções em curso (F-15: destruídas no timer). */
  private readonly held = new Set<SuspectCommit>();

  constructor(private readonly deps: ContentionDeps) {
    this.sleep = deps.sleep ?? realSleep;
  }

  /** Abre a contenção como tarefa própria; quem chama não espera. */
  start(s: SuspectCommit): Promise<ContentionResult> {
    this.held.add(s);
    const p = runInProtocolContext({ kind: 'machinery', activity: 'containment' }, () => this.run(s)).finally(() => { this.running.delete(p); this.held.delete(s); });
    this.running.add(p);
    return p;
  }

  /** F-15 (PR 3, G5): destrói as conexões suspeitas ainda mantidas (o `destroy` do envoltório é idempotente). */
  destroyHeld(): number {
    const n = this.held.size;
    for (const s of [...this.held]) s.destroy();
    return n;
  }

  private async run(s: SuspectCommit): Promise<ContentionResult> {
    const { params } = this.deps;
    const verifier = new DedicatedClient(this.deps.config, params.acquireTimeoutMs, 'verify', this.deps.events);
    // Passo 2: cancelamento e verificação em paralelo, prazo CA cada.
    const verifierReady = verifier.open(params.lockTimeoutMs, this.deps.diag).then(() => true, () => false);
    const cancelDelivered = sendCancelRequest(this.deps.config, s.identity.processID, s.identity.secretKey, params.acquireTimeoutMs);
    const [cancelled] = await Promise.all([cancelDelivered, s.socketOpen ? Promise.resolve(true) : verifierReady]);
    this.deps.events('worker.containment_cancel', 'info', { channel: s.channel, pid: s.identity.pid, sent: cancelled });
    // Passo 3: com o socket aberto, espera a resposta tardia por W.
    if (s.socketOpen) {
      const late = await Promise.race([s.lateResponse.then(() => true), this.sleep(params.containmentWaitMs).then(() => false)]);
      if (late) {
        s.destroy();
        verifier.destroy();
        return this.confirm(s, 'late_response');
      }
    }
    s.destroy();
    const ok = await verifierReady;
    const result = ok ? await this.verifyAndTerminate(verifier, s) : 'unconfirmed';
    verifier.destroy();
    if (result === 'confirmed') return this.confirm(s, 'verification');
    this.scheduleRetry(s);
    return 'unconfirmed';
  }

  /** Passos 4 e 5 numa conexão de verificação já aberta. */
  private async verifyAndTerminate(v: DedicatedClient, s: SuspectCommit): Promise<ContentionResult> {
    const { params } = this.deps;
    try {
      const r = await v.query(VERIFY_TERMINATE_SQL, [s.identity.pid, s.identity.bs], params.lockTimeoutMs);
      if (r.rowCount === 0) return this.deps.autotestPassed() ? 'confirmed' : 'unconfirmed';
      await this.sleep(params.containmentWaitMs);
      const again = await v.query(VERIFY_SQL, [s.identity.pid, s.identity.bs], params.lockTimeoutMs);
      return again.rowCount === 0 && this.deps.autotestPassed() ? 'confirmed' : 'unconfirmed';
    } catch {
      return 'unconfirmed'; // falha segura: o órfão continua no conjunto
    }
  }

  /** A identidade que continua no conjunto ganha nova verificação a cada P_sw, com um `Client` novo. */
  private scheduleRetry(s: SuspectCommit): void {
    this.deps.timers.setTimer(SWEEP_PERIOD_MS, () => {
      if (!this.deps.orphans.blocked(s.channel)) return;
      const p = runInProtocolContext({ kind: 'machinery', activity: 'containment' }, () => this.retry(s)).finally(() => this.running.delete(p));
      this.running.add(p);
    });
  }

  private async retry(s: SuspectCommit): Promise<ContentionResult> {
    const v = new DedicatedClient(this.deps.config, this.deps.params.acquireTimeoutMs, 'verify', this.deps.events);
    const ok = await v.open(this.deps.params.lockTimeoutMs, this.deps.diag).then(() => true, () => false);
    const result = ok ? await this.verifyAndTerminate(v, s) : 'unconfirmed';
    v.destroy();
    if (result === 'confirmed') return this.confirm(s, 'retry');
    this.scheduleRetry(s);
    return 'unconfirmed';
  }

  private confirm(s: SuspectCommit, how: string): ContentionResult {
    this.deps.orphans.confirm(s.channel, s.identity);
    this.deps.events('worker.containment_confirmed', 'info', { channel: s.channel, pid: s.identity.pid, how });
    return 'confirmed';
  }
}
