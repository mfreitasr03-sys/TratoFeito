import type pg from 'pg';
import type { Clock } from '../../shared/clock.js';
import type { ChannelId, OrphanRegistry } from './channels.js';
import { runInProtocolContext } from './context.js';
import { HeartbeatConnection } from './dedicated-client.js';
import type { ProtocolEvents } from './events.js';
import { identityOf, type SessionIdentity } from './init-query.js';
import { classifyOpenFailure, levelOfGroup, pauseReasonOfGroup, type OpenCategory, type OpenGroup, type SqlStateLists } from './open-classify.js';
import { SYNC_COMMIT_LEVELS, type SyncCommitLevel } from './params.js';
import { RateLimiter } from './rate-limit.js';
import { sealFields } from './seal.js';
import { isUnitKind, type UnitKind } from './unit-kinds.js';

/**
 * Envoltório comum de unidade (SYSTEM_ARCHITECTURE §3.4, "Envoltório comum de unidade", "Fase de abertura",
 * "Grupos da fase de abertura" e "`COMMIT`: limite, classificação da resposta e contenção").
 *
 * Toda unidade do caminho J roda só por aqui: aquisição com CA, abertura em sequência imediata (modo A e `SET LOCAL`),
 * `query_timeout` em cada consulta, classificação da abertura e do `COMMIT`, regra do canal e entrega do `COMMIT`
 * pendente à contenção. O corpo recebe um `UnitTx` que só este módulo cria e nunca abre, confirma nem desfaz.
 *
 * Listas de produção dos grupos 1 e 2: constantes vazias e congeladas, sem configuração que as altere. Este módulo
 * não aceita listas nem o gancho `onRfqListenerInstall` como opção; só a subclasse do módulo interno
 * (`envelope-internal.ts`, restrito pela S8 ao suporte de testes) os define.
 *
 * Prazos de I/O (resto do QT, CA) usam temporizadores reais; o `Clock` injetado só mede tempo para os eventos.
 */
export const PRODUCTION_GROUP1: readonly string[] = Object.freeze([]);
export const PRODUCTION_GROUP2: readonly string[] = Object.freeze([]);
export const PRODUCTION_SQLSTATE_LISTS: SqlStateLists = Object.freeze({ group1: PRODUCTION_GROUP1, group2: PRODUCTION_GROUP2 });

export const OPEN_MODE_A = 'BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE';

/**
 * (Vive neste módulo porque compara as tags `COMMIT` e `ROLLBACK`; a S3 só admite esses literais no envoltório.)
 *
 * Classificação da resposta ao `COMMIT` (SYSTEM_ARCHITECTURE §3.4, itens (a), (a'), (b), (c), (d)). Função pura.
 * Só (a) confirma. Nenhum resultado desconhecido nem não confirmado autoriza o handler.
 */
export type CommitOutcome = 'confirmed' | 'not_confirmed' | 'unknown';

export interface CommitObservation {
  /** Tag de comando recebida (`result.command`), se a consulta resolveu. */
  readonly tag?: string;
  /** Quantidade de avisos (`'notice'`) recebidos entre o envio do `COMMIT` e a resposta. */
  readonly notices: number;
  /**
   * Erro devolvido pelo servidor, se houve. Pré-condição (SA:380, SA:462 (d)): o chamador só classifica depois de
   * esperar, pelo resto do QT, o `ReadyForQuery` que segue a `ErrorResponse` ou o fim da conexão, e informa o que viu
   * em `followedByReadyForQuery`. Sem o `ReadyForQuery`, o resultado é desconhecido. A severidade não é campo: não
   * é lida (SA:387, 389), porque pode vir localizada.
   */
  readonly error?: { readonly sqlstate?: string; readonly followedByReadyForQuery: boolean };
  /** A sessão terminou (FATAL, 57P0x, `'end'`/`'error'`, destruição local). */
  readonly connectionLost: boolean;
  /** O `query_timeout` estourou. */
  readonly timedOut: boolean;
  /** Houve pedido de cancelamento antes da resposta. */
  readonly cancelRequested: boolean;
}

const SESSION_END_STATES = new Set(['57P01', '57P02', '57P03', '57P05']);

export function classifyCommit(o: CommitObservation): CommitOutcome {
  if (o.timedOut || o.connectionLost || o.cancelRequested) return 'unknown';
  // (b): qualquer aviso durante o COMMIT torna o resultado desconhecido, mesmo com erro ou tag (conservador).
  if (o.notices > 0) return 'unknown';
  if (o.error) {
    // (c) exige o ReadyForQuery depois da ErrorResponse; sem ele (fim da conexão ou prazo), é (d), desconhecido.
    if (!o.error.followedByReadyForQuery) return 'unknown';
    // O SQLSTATE de término da sessão é uma segunda via, conservadora.
    const sessionEnd = o.error.sqlstate !== undefined && (SESSION_END_STATES.has(o.error.sqlstate) || o.error.sqlstate.startsWith('08'));
    return sessionEnd ? 'unknown' : 'not_confirmed';
  }
  if (o.tag === 'COMMIT') return 'confirmed';
  if (o.tag === 'ROLLBACK') return 'not_confirmed';
  return 'unknown';
}

const UNIT_TX = Symbol('tf.protocol.UnitTx');

/** Transação já aberta pelo envoltório. Só expõe `query`. */
export interface UnitTx {
  readonly [UNIT_TX]: true;
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: unknown[]): Promise<pg.QueryResult<R>>;
}

export function isUnitTx(v: unknown): v is UnitTx {
  return typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[UNIT_TX] === true;
}

export interface UnitTimeouts {
  /** `null` = "—" na tabela da §3.4 (o claim, que usa `SKIP LOCKED`, não define `lock_timeout`: vale o padrão do servidor). */
  readonly lockTimeoutMs: number | null;
  readonly statementTimeoutMs: number;
  readonly idleInTxTimeoutMs: number;
  /** CC: coluna CC da tabela da §3.4 (PR 2c-1, A-1): aplicado em toda unidade do PR 2, inclusive com 0 (desligado). */
  readonly connectionCheckMs: number;
}

/** Conexão emprestada a uma unidade: do pool do protocolo, da conexão dedicada do heartbeat ou (só em teste) de outra fonte. */
export interface LentConnection {
  readonly client: pg.ClientBase;
  /** Devolve à fonte; `destroy` = descartar (nunca reutilizar). */
  giveBack(destroy: boolean): void;
}

/** Fonte de conexão alternativa ao pool. Em produção, só a conexão dedicada do heartbeat (`HeartbeatConnection`). */
export interface ConnectionSource {
  lend(): Promise<LentConnection>;
}

/** Recusa síncrona (antes de qualquer aquisição) de uma segunda unidade em voo no mesmo canal (PR2B2-05). */
export class ChannelBusyError extends Error {
  constructor(readonly channel: ChannelId) {
    super(`canal ${channel} já tem unidade em voo`);
    this.name = 'ChannelBusyError';
  }
}

/**
 * Pedido do corpo para terminar a unidade com `ROLLBACK` imediato, sem escrita (por exemplo, a liberação do claim
 * quando a linha não é do claim, §5; ou a revogação com 0 linhas, posse perdida, §5.1). O corpo lança e o envoltório
 * faz o `ROLLBACK`; o resultado é conhecido (nada confirmou). Literal de transação continua só no envoltório (S3).
 */
export class UnitRollback {
  constructor(readonly reason: unknown) {}
}

export interface UnitSpec<T> {
  readonly kind: UnitKind;
  readonly channel: ChannelId;
  readonly timeouts: UnitTimeouts;
  readonly syncCommit: SyncCommitLevel;
  /** QT de cada consulta da unidade. */
  readonly queryTimeoutMs: number;
  /** CA da aquisição. */
  readonly acquireTimeoutMs: number;
  /**
   * Chamado no mesmo bloco síncrono que `pool.connect()`, imediatamente antes (captura da geração pela sonda; S6).
   */
  readonly beforeAcquire?: () => undefined; // `undefined`, não `void`: uma função `async` (Promise) não é aceita
  /** Conexão dedicada do heartbeat (canal `heartbeat`, fora do `max` do pool; SYSTEM_ARCHITECTURE §3.4). */
  readonly connection?: HeartbeatConnection;
  body(tx: UnitTx): Promise<T>;
}

export type PauseEntryReason = 'unit_open_permanent' | 'unit_open_unclassified' | 'commit_unknown';

export type UnitOutcome<T> =
  | { readonly status: 'committed'; readonly value: T }
  | { readonly status: 'channel_blocked' }
  | { readonly status: 'acquire_failed'; readonly reason: 'timeout' | 'error' | 'identity' }
  | { readonly status: 'open_failed'; readonly group: OpenGroup; readonly category: OpenCategory; readonly sqlstate?: string }
  | { readonly status: 'body_failed'; readonly error: unknown; readonly unknown: boolean }
  | { readonly status: 'rolled_back'; readonly reason: unknown }
  | { readonly status: 'commit_not_confirmed'; readonly value: T; readonly sqlstate?: string }
  | { readonly status: 'commit_unknown'; readonly orphan: boolean; readonly value: T };

/**
 * Condição do banco vista pelas unidades (PR 3, G6, decisão G6-A(i)): o desfecho da última unidade que tocou o banco.
 * `unknown` até a primeira; `ok` com `committed` ou `rolled_back` (resposta conhecida do servidor, sem erro); `failed`
 * com qualquer outro desfecho (erro, timeout ou resultado desconhecido). `channel_blocked` não toca o banco e não conta.
 */
export type DbStatus = 'unknown' | 'ok' | 'failed';

/** `COMMIT` pendente entregue à contenção (passo 1 em diante). */
export interface SuspectCommit {
  readonly channel: ChannelId;
  readonly identity: SessionIdentity;
  /** Socket ainda aberto (estouro de QT): a contenção espera a resposta tardia no passo 3. */
  readonly socketOpen: boolean;
  /** Resolve quando chega `ReadyForQuery` depois do `COMMIT` suspeito. */
  readonly lateResponse: Promise<void>;
  /** Destrói a conexão suspeita (passo 3 ou 4); idempotente. */
  destroy(): void;
}

export interface EnvelopeDeps {
  readonly pool: pg.Pool;
  readonly orphans: OrphanRegistry;
  readonly events: ProtocolEvents;
  readonly clock: Clock;
  readonly workerId: string;
  /** Entrada na pausa de reivindicação (grupos 2 e 4; `COMMIT` desconhecido). */
  onPauseEntry(reason: PauseEntryReason): void;
  /** Abre a contenção do `COMMIT` pendente; o envoltório não espera por ela. */
  contain(suspect: SuspectCommit): void;
}

interface Loan {
  client: pg.ClientBase;
  giveBack(destroy: boolean): void;
  ended: boolean;
  localDestroyed: boolean;
  destroyed: boolean;
  notices: number;
  rfq: number;
  rfqWaiters: (() => void)[];
  endWaiters: (() => void)[];
  rfqListenerInstalled: boolean;
  cleanup: (() => void)[];
}

class OpenFailure {
  constructor(readonly category: OpenCategory, readonly sqlstate?: string, readonly severity?: string) {}
}

function isQueryTimeout(e: unknown): boolean {
  return e instanceof Error && !(e as { code?: string }).code && /query read timeout/i.test(e.message);
}

/** Erro do servidor que encerra a sessão: 25P03 (ociosidade em transação) ou severidade FATAL/PANIC. */
function endsSession(e: Error & { code: string; severity?: string }): boolean {
  return e.code === '25P03' || e.severity === 'FATAL' || e.severity === 'PANIC';
}

function isServerError(e: unknown): e is Error & { code: string; severity?: string } {
  const code = (e as { code?: unknown } | null)?.code;
  return e instanceof Error && typeof code === 'string' && code.length === 5;
}

export class UnitEnvelope {
  /** Listas dos grupos 1 e 2: as constantes de produção. Só a subclasse do módulo interno as troca. */
  protected lists: SqlStateLists = PRODUCTION_SQLSTATE_LISTS;
  /** Gancho só de teste do (m19)(o): inerte por padrão. */
  protected onRfqListenerInstall: () => void = () => {};
  /**
   * Fonte de conexão de teste (decisão A-3 do PR 2c-1, opção A da L7, caso TY3 (m19)(iii)(k)): só a subclasse do
   * módulo interno a define; inerte (`undefined`) no envoltório de produção, que usa o pool do protocolo.
   */
  protected testConnectionSource: ConnectionSource | undefined = undefined;
  private readonly openFailureLimiter: RateLimiter;
  private readonly inflight = new Map<ChannelId, Loan>();
  /** `COMMIT` enviados e ainda sem desfecho, com a identidade da sessão (fase de cancelamento do timer; PR 3, G5). */
  private readonly pendingCommits = new Map<Loan, { readonly channel: ChannelId; readonly identity: SessionIdentity }>();
  /** Canais com unidade em andamento, reservados de forma síncrona no início de `run` (PR2B2-05). */
  private readonly busy = new Set<ChannelId>();
  /** Último desfecho de unidade que tocou o banco (G6): só leitura pelo health, fora do protocolo. */
  private lastDb: DbStatus = 'unknown';

  constructor(private readonly deps: EnvelopeDeps) {
    this.openFailureLimiter = new RateLimiter(deps.clock.time);
    if (new.target === UnitEnvelope) this.sealTestPoints();
  }

  /** Lacra as listas e o gancho (PR2B-09). A subclasse do módulo interno chama no fim do próprio construtor. */
  protected sealTestPoints(): void { sealFields(this, ['lists', 'onRfqListenerInstall', 'testConnectionSource']); }

  /** Listas em uso (TSQ1 confere a identidade com as constantes de produção). */
  get sqlstateLists(): SqlStateLists { return this.lists; }

  /**
   * Destruição local da conexão em uso no canal (timer de SF e encerramento ligam aqui no PR 2c). Na abertura é
   * grupo 3; com `COMMIT` pendente, contenção sem o passo 3.
   */
  abortLocal(channel: ChannelId): boolean {
    const loan = this.inflight.get(channel);
    if (!loan) return false;
    loan.localDestroyed = true;
    this.destroyStream(loan);
    return true;
  }

  /** Há unidade em andamento no canal (reservado até o fim da unidade). */
  channelBusy(channel: ChannelId): boolean { return this.busy.has(channel); }

  async run<T>(spec: UnitSpec<T>): Promise<UnitOutcome<T>> {
    if (!isUnitKind(spec.kind)) throw new Error(`unitKind desconhecido: ${String(spec.kind)}`);
    if (!SYNC_COMMIT_LEVELS.includes(spec.syncCommit)) throw new Error('synchronous_commit fora da lista fechada');
    for (const v of [spec.timeouts.statementTimeoutMs, spec.timeouts.idleInTxTimeoutMs]) {
      if (!Number.isInteger(v) || v <= 0) throw new Error('timeout de unidade inválido');
    }
    if (spec.timeouts.lockTimeoutMs !== null && (!Number.isInteger(spec.timeouts.lockTimeoutMs) || spec.timeouts.lockTimeoutMs <= 0)) throw new Error('timeout de unidade inválido');
    if (!Number.isInteger(spec.timeouts.connectionCheckMs) || spec.timeouts.connectionCheckMs < 0) throw new Error('CC de unidade inválido');
    if (spec.connection !== undefined && !(spec.connection instanceof HeartbeatConnection)) throw new Error('conexão alternativa fora da lista fechada');
    if (spec.connection !== undefined && spec.channel !== 'heartbeat') throw new Error('conexão dedicada só no canal do heartbeat');
    // PR2B2-05: a reserva acontece antes de qualquer await; uma segunda unidade no mesmo canal é recusada sem obter conexão.
    if (this.busy.has(spec.channel)) throw new ChannelBusyError(spec.channel);
    this.busy.add(spec.channel);
    try {
      const outcome = await runInProtocolContext({ kind: 'unit', unitKind: spec.kind }, () => this.runInContext(spec));
      if (outcome.status !== 'channel_blocked') this.lastDb = outcome.status === 'committed' || outcome.status === 'rolled_back' ? 'ok' : 'failed';
      return outcome;
    } catch (e) {
      this.lastDb = 'failed';
      throw e;
    } finally {
      this.busy.delete(spec.channel);
    }
  }

  /** Condição do banco pelo último desfecho de unidade (G6-A(i)); não abre conexão nem consulta. */
  dbStatus(): DbStatus { return this.lastDb; }

  private async runInContext<T>(spec: UnitSpec<T>): Promise<UnitOutcome<T>> {
    if (this.deps.orphans.blocked(spec.channel)) return { status: 'channel_blocked' };
    const t0 = this.deps.clock.time.now();
    const lent = await this.acquire(spec);
    if (!lent) return { status: 'acquire_failed', reason: 'timeout' };
    if (lent instanceof Error) return { status: 'acquire_failed', reason: 'error' };
    const client = lent.client;
    // SA:608–611: a conexão só serve ao protocolo com a identidade verificada pela consulta de inicialização.
    // Sem ela, nada é enviado: destruída antes do BEGIN (sem identidade, um COMMIT desconhecido não teria contenção).
    if (!identityOf(client)) {
      const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream;
      try { stream?.destroy(); } catch { /* já destruído */ }
      client.on('error', () => {});
      lent.giveBack(true);
      this.deps.events('worker.identity_mismatch', 'error', { condition: 'unverified', unit_kind: spec.kind, channel: spec.channel, worker_id: this.deps.workerId });
      return { status: 'acquire_failed', reason: 'identity' };
    }
    const loan = this.lend(lent);
    // PR2B2-05: o canal já foi reservado em `run`; aqui só se registra a conexão em uso (para `abortLocal`).
    this.inflight.set(spec.channel, loan);
    try {
      const failure = await this.open(loan, spec);
      if (failure) {
        this.destroy(loan);
        return this.reportOpenFailure(spec, failure, t0, identityOf(loan.client)?.pid ?? null);
      }
      return await this.bodyAndCommit(loan, spec);
    } finally {
      if (this.inflight.get(spec.channel) === loan) this.inflight.delete(spec.channel);
    }
  }

  private acquire<T>(spec: UnitSpec<T>): Promise<LentConnection | Error | null> {
    const source = spec.connection ?? this.testConnectionSource;
    if (source) return this.acquireFrom(source, spec);
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { done = true; resolve(null); }, spec.acquireTimeoutMs);
      // @s6-capture-begin: a captura (beforeAcquire) e o pedido de conexão no mesmo bloco síncrono.
      spec.beforeAcquire?.();
      const pending = this.deps.pool.connect();
      // @s6-capture-end
      pending.then(
        (c) => {
          if (done) { c.release(); return; }
          done = true; clearTimeout(timer);
          resolve({ client: c, giveBack: (destroy) => c.release(destroy) });
        },
        (e: Error) => { if (done) return; done = true; clearTimeout(timer); resolve(e); },
      );
    });
  }

  /** Aquisição por uma fonte que não é o pool (conexão dedicada do heartbeat, ou fonte de teste), com o mesmo prazo. */
  private acquireFrom<T>(source: ConnectionSource, spec: UnitSpec<T>): Promise<LentConnection | Error | null> {
    if (spec.beforeAcquire) return Promise.resolve(new Error('beforeAcquire só na aquisição pelo pool'));
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { done = true; resolve(null); }, spec.acquireTimeoutMs);
      source.lend().then(
        (l) => { if (done) { l.giveBack(false); return; } done = true; clearTimeout(timer); resolve(l); },
        (e: Error) => { if (done) return; done = true; clearTimeout(timer); resolve(e); },
      );
    });
  }

  private lend(lent: LentConnection): Loan {
    const client = lent.client;
    const loan: Loan = { client, giveBack: (d) => lent.giveBack(d), ended: false, localDestroyed: false, destroyed: false, notices: 0, rfq: 0, rfqWaiters: [], endWaiters: [], rfqListenerInstalled: false, cleanup: [] };
    const onError = () => { loan.ended = true; for (const w of loan.endWaiters.splice(0)) w(); };
    const onEnd = onError;
    const onNotice = () => { loan.notices++; };
    client.on('error', onError);
    client.on('end', onEnd);
    client.on('notice', onNotice);
    loan.cleanup.push(() => { client.removeListener('error', onError); client.removeListener('end', onEnd); client.removeListener('notice', onNotice); });
    const stream = (client as unknown as { connection?: { stream?: NodeJS.EventEmitter } }).connection?.stream;
    if (stream) {
      const onClose = () => onError();
      stream.on('close', onClose);
      loan.cleanup.push(() => stream.removeListener('close', onClose));
    }
    return loan;
  }

  private installRfqListener(loan: Loan): void {
    try {
      this.onRfqListenerInstall();
      const con = (loan.client as unknown as { connection: NodeJS.EventEmitter }).connection;
      const onRfq = () => { loan.rfq++; for (const w of loan.rfqWaiters.splice(0)) w(); };
      con.on('readyForQuery', onRfq);
      loan.cleanup.push(() => con.removeListener('readyForQuery', onRfq));
      loan.rfqListenerInstalled = true;
    } catch {
      loan.rfqListenerInstalled = false;
    }
  }

  private openingStatements<T>(spec: UnitSpec<T>): string[] {
    const t = spec.timeouts;
    return [
      OPEN_MODE_A,
      "SET LOCAL client_min_messages = 'warning'",
      `SET LOCAL synchronous_commit = ${spec.syncCommit}`,
      ...(t.lockTimeoutMs === null ? [] : [`SET LOCAL lock_timeout = ${t.lockTimeoutMs}`]),
      `SET LOCAL statement_timeout = ${t.statementTimeoutMs}`,
      `SET LOCAL idle_in_transaction_session_timeout = ${t.idleInTxTimeoutMs}`,
      // Coluna CC (A-1): sempre enviado, inclusive com 0, para que o valor na unidade seja determinístico (TY1).
      `SET LOCAL client_connection_check_interval = ${t.connectionCheckMs}`,
    ];
  }

  /** Fase de abertura. Devolve `null` no sucesso ou a falha a classificar. Nunca envia `ROLLBACK`. */
  private async open<T>(loan: Loan, spec: UnitSpec<T>): Promise<OpenFailure | null> {
    const status = (loan.client as unknown as { getTransactionStatus(): string | null }).getTransactionStatus();
    if (status !== 'I') return new OpenFailure('tx_status_not_idle');
    this.installRfqListener(loan);
    const statements = this.openingStatements(spec);
    for (let i = 0; i < statements.length; i++) {
      if (loan.ended || loan.localDestroyed) return new OpenFailure(loan.localDestroyed ? 'local_destroy' : 'connection_ended');
      const rfqBefore = loan.rfq;
      const sentAt = Date.now();
      let res: pg.QueryResult;
      try {
        res = await loan.client.query({ text: statements[i], query_timeout: spec.queryTimeoutMs } as pg.QueryConfig);
      } catch (e) {
        if (loan.localDestroyed) return new OpenFailure('local_destroy');
        if (isQueryTimeout(e)) return new OpenFailure('query_timeout');
        if (isServerError(e)) {
          if (!loan.rfqListenerInstalled) return new OpenFailure('rfq_listener_unavailable', e.code, e.severity);
          const rest = Math.max(0, spec.queryTimeoutMs - (Date.now() - sentAt));
          const seen = await this.waitRfqOrEnd(loan, rfqBefore, rest);
          if (loan.localDestroyed) return new OpenFailure('local_destroy');
          if (seen === 'rfq') return new OpenFailure('sqlstate', e.code, e.severity);
          return new OpenFailure(seen === 'end' ? 'error_then_end' : 'error_without_rfq', e.code, e.severity);
        }
        return new OpenFailure(loan.ended ? 'connection_ended' : 'protocol_error');
      }
      if (loan.localDestroyed) return new OpenFailure('local_destroy');
      if (loan.ended) return new OpenFailure('connection_ended');
      if (loan.notices > 0) return new OpenFailure('notice');
      const expected = i === 0 ? 'BEGIN' : 'SET';
      if (res.command !== expected || (loan.rfqListenerInstalled && loan.rfq <= rfqBefore)) return new OpenFailure('unexpected_results');
    }
    return null;
  }

  private waitRfqOrEnd(loan: Loan, rfqBefore: number, timeoutMs: number): Promise<'rfq' | 'end' | 'timeout'> {
    if (loan.rfq > rfqBefore) return Promise.resolve('rfq');
    if (loan.ended) return Promise.resolve('end');
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: 'rfq' | 'end' | 'timeout') => { if (done) return; done = true; clearTimeout(t); resolve(v); };
      const t = setTimeout(() => finish('timeout'), timeoutMs);
      loan.rfqWaiters.push(() => finish('rfq'));
      loan.endWaiters.push(() => finish('end'));
    });
  }

  private reportOpenFailure<T>(spec: UnitSpec<T>, f: OpenFailure, t0: number, pid: number | null): UnitOutcome<T> {
    const group = classifyOpenFailure(f.category, f.sqlstate, this.lists);
    const key = `${spec.kind}|${group}|${f.sqlstate ?? ''}`;
    const r = this.openFailureLimiter.hit(key);
    if (r.emit) {
      this.deps.events('worker.unit_open_failure', levelOfGroup(group), {
        unit_kind: spec.kind, channel: spec.channel, group, category: f.category, sqlstate: f.sqlstate ?? null,
        severity_raw: f.severity ?? null, worker_id: this.deps.workerId, pid, // SA:401: pid, se conhecido
        elapsed_ms: this.deps.clock.time.now() - t0, suppressed: r.suppressed,
      });
    }
    const reason = pauseReasonOfGroup(group);
    if (reason) this.deps.onPauseEntry(reason);
    return { status: 'open_failed', group, category: f.category, sqlstate: f.sqlstate };
  }

  /**
   * `UnitTx` da unidade (PR2B-11): uma consulta por vez e nenhuma depois do fim do corpo. Assim o corpo não consegue
   * enfileirar instruções no `pg` atrás do `COMMIT` nem usar a conexão já devolvida ao pool.
   */
  private makeTx<T>(loan: Loan, spec: UnitSpec<T>, state: { unknown: boolean; closed: boolean; active: boolean }): UnitTx {
    const tx = {
      [UNIT_TX]: true as const,
      query: async <R extends pg.QueryResultRow>(text: string, values?: unknown[]) => {
        if (state.closed) throw new Error('UnitTx encerrado: a unidade já terminou');
        if (state.active) throw new Error('UnitTx: consulta concorrente recusada (uma por vez, sempre aguardada)');
        state.active = true;
        try {
          return await loan.client.query<R>({ text, values, query_timeout: spec.queryTimeoutMs } as pg.QueryConfig);
        } catch (e) {
          // SA §3.4 (V364-05, V365-05): o 25P03 recebido numa consulta ativa e o erro que encerra a sessão (FATAL/PANIC,
          // como 57P01) são tratados como perda de conexão: resultado desconhecido (o `'end'` pode chegar depois da rejeição)
          if (isQueryTimeout(e) || loan.ended || loan.localDestroyed || !isServerError(e) || endsSession(e)) state.unknown = true;
          throw e;
        } finally {
          state.active = false;
        }
      },
    };
    return Object.freeze(tx) as UnitTx;
  }

  private async bodyAndCommit<T>(loan: Loan, spec: UnitSpec<T>): Promise<UnitOutcome<T>> {
    const state = { unknown: false, closed: false, active: false };
    let value: T;
    try {
      try {
        value = await spec.body(this.makeTx(loan, spec, state));
      } finally {
        state.closed = true;
      }
      // Consulta ainda em voo ao fim do corpo (não aguardada): o resultado dela é desconhecido; nem COMMIT nem ROLLBACK.
      if (state.active) {
        state.unknown = true;
        throw new Error('UnitTx: consulta pendente ao fim do corpo');
      }
    } catch (error) {
      // PR2B2-01: com uma consulta do corpo ainda em voo (o corpo lançou sem aguardá-la), um ROLLBACK seria
      // enfileirado atrás dela no pg, sem comprovar a ordem nem o término; o resultado é desconhecido.
      if (state.active) state.unknown = true;
      if (state.unknown || loan.ended || loan.localDestroyed) {
        this.destroy(loan); // resultado desconhecido numa instrução do corpo: sem ROLLBACK na mesma conexão
        return { status: 'body_failed', error, unknown: true };
      }
      try {
        await loan.client.query({ text: 'ROLLBACK', query_timeout: spec.queryTimeoutMs } as pg.QueryConfig);
        this.release(loan);
      } catch {
        this.destroy(loan);
      }
      // Pedido explícito do corpo: ROLLBACK sem escrita; o resultado é conhecido mesmo se o ROLLBACK falhar
      // (nenhum COMMIT foi enviado; o servidor desfaz a transação ao perder a sessão).
      if (error instanceof UnitRollback) return { status: 'rolled_back', reason: error.reason };
      return { status: 'body_failed', error, unknown: false };
    }
    return this.commit(loan, spec, value);
  }

  private async commit<T>(loan: Loan, spec: UnitSpec<T>, value: T): Promise<UnitOutcome<T>> {
    if (this.deps.orphans.blocked(spec.channel)) {
      // Inalcançável com uma unidade por canal; por segurança, nenhum segundo COMMIT no canal.
      this.destroy(loan);
      return { status: 'commit_unknown', orphan: false, value };
    }
    const identity = identityOf(loan.client);
    const noticesBefore = loan.notices;
    let late!: () => void;
    const lateResponse = new Promise<void>((r) => { late = r; });
    const rfqBefore = loan.rfq;
    loan.rfqWaiters.push(() => { if (loan.rfq > rfqBefore) late(); });
    let tag: string | undefined;
    let error: { sqlstate?: string; followedByReadyForQuery: boolean } | undefined;
    let timedOut = false;
    let sessionEnded = false;
    const sentAt = Date.now();
    if (identity) this.pendingCommits.set(loan, { channel: spec.channel, identity });
    try {
      const res = await loan.client.query({ text: 'COMMIT', query_timeout: spec.queryTimeoutMs } as pg.QueryConfig);
      tag = res.command;
    } catch (e) {
      if (isQueryTimeout(e)) timedOut = true;
      else if (isServerError(e)) {
        // SA:380: no pg 8.23.1 a promessa é rejeitada na ErrorResponse, antes do ReadyForQuery. SA:462 (d): só o
        // ReadyForQuery (dentro do resto do QT) separa o ERROR sem fim da sessão (c) do término (d), desconhecido.
        const rest = Math.max(0, spec.queryTimeoutMs - (Date.now() - sentAt));
        const seen = loan.rfqListenerInstalled ? await this.waitRfqOrEnd(loan, rfqBefore, rest) : 'timeout';
        error = { sqlstate: e.code, followedByReadyForQuery: seen === 'rfq' };
        if (seen !== 'rfq') sessionEnded = true;
      }
    }
    this.pendingCommits.delete(loan);
    const connectionLost = loan.ended || loan.localDestroyed || sessionEnded || (!timedOut && !error && tag === undefined);
    const outcome: CommitOutcome = classifyCommit({ tag, notices: loan.notices - noticesBefore, error, connectionLost, timedOut, cancelRequested: false });
    if (outcome === 'confirmed') { this.release(loan); return { status: 'committed', value }; }
    if (outcome === 'not_confirmed') {
      this.release(loan);
      return { status: 'commit_not_confirmed', value, sqlstate: error?.sqlstate };
    }
    // Desconhecido: conexão suspeita, nunca ROLLBACK; pausa.
    this.deps.onPauseEntry('commit_unknown');
    // (b) com resposta completa: o processo já está livre (passo 3 da contenção, SA:666; SA:463). Sem COMMIT
    // pendente no servidor, não há órfão a conter: a conexão é destruída sem ROLLBACK.
    const responseReceived = !timedOut && !connectionLost;
    if (responseReceived) {
      this.destroy(loan);
      return { status: 'commit_unknown', orphan: false, value };
    }
    if (!identity) throw new Error('inalcançável: conexão sem identidade (a aquisição a recusa)');
    const socketOpen = timedOut && !loan.ended && !loan.localDestroyed;
    if (!socketOpen) this.destroyStream(loan);
    try {
      this.deps.orphans.add(spec.channel, identity);
    } catch (e) {
      // PR2B2-05: violação da regra do canal ou da cota: a conexão é destruída ANTES de o erro se propagar.
      this.destroy(loan);
      throw e;
    }
    this.deps.contain({ channel: spec.channel, identity, socketOpen, lateResponse, destroy: () => this.destroy(loan) });
    return { status: 'commit_unknown', orphan: true, value };
  }

  /** `COMMIT` em voo agora (enviados, sem resposta nem estouro de QT), com canal e identidade. */
  commitsInFlight(): { channel: ChannelId; identity: SessionIdentity }[] {
    return [...this.pendingCommits.values()];
  }

  /**
   * F-15 (PR 3, G5): destrói as conexões emprestadas às unidades em curso (o rastreamento `inflight` do envoltório),
   * sem `ROLLBACK`: o mesmo `destroy` de sempre — socket fechado e `release(true)` do `pg-pool` (API pública: o pool
   * descarta o cliente). O servidor desfaz a transação aberta quando a conexão cai. Devolve quantas foram destruídas.
   */
  destroyInflight(): number {
    let n = 0;
    for (const loan of [...this.inflight.values()]) { if (!loan.destroyed) n++; this.destroy(loan); }
    return n;
  }

  private destroyStream(loan: Loan): void {
    const stream = (loan.client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream;
    try { stream?.destroy(); } catch { /* já destruído */ }
  }

  /** Destrói sem `ROLLBACK`: socket primeiro (nenhum byte a mais), depois `release(true)`. Idempotente. */
  private destroy(loan: Loan): void {
    if (loan.destroyed) return;
    loan.destroyed = true;
    this.destroyStream(loan);
    for (const f of loan.cleanup.splice(0)) f();
    loan.client.on('error', () => {}); // o pg pode emitir 'error' depois da destruição; sem ouvinte, o processo cairia
    loan.giveBack(true);
  }

  private release(loan: Loan): void {
    if (loan.destroyed) return;
    loan.destroyed = true;
    for (const f of loan.cleanup.splice(0)) f();
    loan.giveBack(false);
  }
}

/** Envoltório de produção: sempre com as constantes congeladas e o gancho inerte. */
export function createEnvelope(deps: EnvelopeDeps): UnitEnvelope {
  return new UnitEnvelope(deps);
}
