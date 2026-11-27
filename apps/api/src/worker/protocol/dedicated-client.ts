import pg from 'pg';
import type { ProtocolEvents } from './events.js';
import { runInitQuery, type InitDiagnostics, type SessionIdentity } from './init-query.js';
import type { ProtocolConnectionConfig } from './protocol-pool.js';

/**
 * `Client` dedicados do protocolo e ciclo de vida (SYSTEM_ARCHITECTURE §3.4, "Ciclo de vida dos `Client` dedicados"):
 * varredura, verificação da contenção, autoteste (A e B) e conexão de cancelamento.
 *
 * 1. Ouvintes `'error'` e `'end'` registrados na criação, antes do `connect()`, e nunca removidos.
 * 2. Perda: evento, SQLSTATE de conexão (classe 08, 57P01/02/03/05), FATAL, estouro de prazo.
 * 3. Invalidação síncrona; consulta só em conexão válida e sem consulta ativa.
 * 4. Destruição imediata por `stream.destroy()`, sem `end()` cortês.
 */
export const PROTOCOL_ROLE = Symbol.for('tf.protocol.role');
export type DedicatedRole = 'autotest' | 'sweep' | 'verify';

const LOST_STATES = new Set(['57P01', '57P02', '57P03', '57P05']);

export function isConnectionLossError(e: unknown): boolean {
  const err = e as { code?: string; severity?: string; message?: string } | null;
  if (!err) return false;
  if (err.code && (err.code.startsWith('08') || LOST_STATES.has(err.code))) return true;
  if (err.severity === 'FATAL' || err.severity === 'PANIC') return true;
  if (!err.code && typeof err.message === 'string' && /timeout|terminated|Connection|not queryable|ECONN|EPIPE|socket/i.test(err.message)) return true;
  return false;
}

export class DedicatedClient {
  readonly client: pg.Client;
  private state: 'new' | 'valid' | 'invalid' = 'new';
  private active = false;
  identity: SessionIdentity | undefined;
  private readonly appName: string;
  lossReason: string | undefined;

  constructor(config: ProtocolConnectionConfig, connectTimeoutMs: number, readonly role: DedicatedRole, private readonly events: ProtocolEvents) {
    this.appName = config.application_name;
    this.client = new pg.Client({ ...config, connectionTimeoutMillis: connectTimeoutMs });
    if (role === 'autotest') {
      Object.defineProperty(this.client, PROTOCOL_ROLE, { value: 'autotest', enumerable: false, writable: false, configurable: false });
    }
    this.client.on('error', (e: Error & { code?: string }) => this.lose(`error:${e.code ?? 'sem_sqlstate'}`));
    this.client.on('end', () => this.lose('end'));
  }

  get valid(): boolean { return this.state === 'valid'; }
  get busy(): boolean { return this.active; }

  /** Conecta (prazo da criação) e executa a consulta de inicialização (prazo próprio). Falha → destruída. */
  async open(initTimeoutMs: number, diag: InitDiagnostics): Promise<SessionIdentity> {
    try {
      await this.client.connect();
      this.state = 'valid';
      this.active = true;
      this.identity = await runInitQuery(this.client, this.appName, initTimeoutMs, diag, this.events);
      this.active = false;
      return this.identity;
    } catch (e) {
      this.lose(`open:${(e as { code?: string }).code ?? (e as Error).message}`);
      throw e;
    }
  }

  /** Consulta em autocommit com `query_timeout`. Só em conexão válida e sem consulta ativa. */
  async query<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values: unknown[], timeoutMs: number): Promise<pg.QueryResult<R>> {
    if (this.state !== 'valid' || this.active) throw new Error('conexão dedicada indisponível (inválida ou com consulta ativa)');
    this.active = true;
    try {
      const r = await this.client.query<R>({ text, values, query_timeout: Math.max(1, Math.floor(timeoutMs)) } as pg.QueryConfig);
      this.active = false;
      return r;
    } catch (e) {
      const timedOut = /timeout/i.test((e as Error).message ?? '') && !(e as { code?: string }).code;
      if (timedOut || isConnectionLossError(e)) this.lose(timedOut ? 'query_timeout' : `lost:${(e as { code?: string }).code ?? ''}`);
      else this.active = false;
      throw e;
    }
  }

  /** Invalidação síncrona seguida de destruição imediata do socket. Idempotente. */
  lose(reason: string): void {
    if (this.state === 'invalid') return;
    this.state = 'invalid';
    this.lossReason = reason;
    this.destroy();
  }

  destroy(): void {
    const stream = (this.client as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream;
    try { stream?.destroy(); } catch { /* já destruído */ }
  }
}

/**
 * Conexão de cancelamento: um `Connection` cru, sem sessão, com o ouvinte `'error'` registrado na criação.
 * Resolve `true` quando o pedido foi escrito e o servidor fechou a conexão; `false` em erro ou prazo (não enviado).
 *
 * Limite conhecido (PR2B-14, não implementado no PR 2b): só TCP, com `host` e `port` da configuração do protocolo.
 * Com socket Unix (`host` iniciado por `/`, ou vindo de `PGHOST`) o pedido nunca é entregue: a conexão falha ou estoura
 * CA e o resultado é `false`. A falha é segura: o CancelRequest é só o passo 2 da contenção; sem ele, o envoltório
 * segue para a verificação com término por pid + `backend_start` (passos 4 e 5), e o órfão só sai do conjunto com
 * confirmação. "Entregue" aqui significa escrito e conexão fechada pelo servidor, nunca que o cancelamento ocorreu.
 */
export function sendCancelRequest(config: ProtocolConnectionConfig, processID: number, secretKey: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const Connection = (pg as unknown as { Connection: new () => CancelConnection }).Connection;
    const con = new Connection();
    let written = false;
    let settled = false;
    const finish = (ok: boolean) => { if (settled) return; settled = true; clearTimeout(t); try { con.stream?.destroy(); } catch { /* ok */ } resolve(ok); };
    const t = setTimeout(() => finish(false), timeoutMs);
    con.on('error', () => finish(false));
    con.on('end', () => finish(written));
    con.on('connect', () => {
      con.cancel(processID, secretKey);
      written = true;
    });
    con.connect(Number(config.port ?? 5432), String(config.host ?? 'localhost'));
  });
}

interface CancelConnection {
  stream?: { destroy(): void };
  on(ev: string, fn: (...a: unknown[]) => void): void;
  connect(port: number, host: string): void;
  cancel(pid: number, key: number): void;
}

/**
 * Conexão dedicada do heartbeat (SYSTEM_ARCHITECTURE §3.4 e §5): uma por processo, fora do `max` do pool do
 * protocolo, um batimento por vez (canal `heartbeat`). Aberta sob demanda com prazo de criação HBQ e a consulta de
 * inicialização (identidade); reaproveitada depois de um batimento confirmado ou de um `ROLLBACK` bem-sucedido;
 * recriada depois de destruída (erro, resultado desconhecido, contenção). Depois de `close()` (timer parado), nenhuma
 * conexão nova é aberta (TY3 (d)).
 *
 * É a única fonte de conexão alternativa ao pool que o envoltório de produção aceita (`UnitSpec.connection`).
 */
export class HeartbeatConnection {
  private current: pg.Client | undefined;
  private lentOut = false;
  private closed = false;
  /** Quantas conexões já foram abertas (diagnóstico e testes). */
  opened = 0;

  constructor(
    private readonly config: ProtocolConnectionConfig,
    private readonly connectTimeoutMs: number,
    private readonly initTimeoutMs: number,
    private readonly diag: InitDiagnostics,
    private readonly events: ProtocolEvents,
  ) {}

  get isClosed(): boolean { return this.closed; }

  async lend(): Promise<{ client: pg.ClientBase; giveBack(destroy: boolean): void }> {
    if (this.closed) throw new Error('conexão dedicada do heartbeat encerrada');
    if (this.lentOut) throw new Error('conexão dedicada do heartbeat já emprestada (um batimento por vez)');
    this.lentOut = true;
    try {
      if (!this.current) {
        const c = new pg.Client({ ...this.config, connectionTimeoutMillis: this.connectTimeoutMs });
        // ouvinte permanente: um 'error' depois da destruição não derruba o processo
        c.on('error', () => { if (this.current === c) this.current = undefined; });
        c.on('end', () => { if (this.current === c) this.current = undefined; });
        this.opened++;
        try {
          await c.connect();
          await runInitQuery(c, this.config.application_name, this.initTimeoutMs, this.diag, this.events);
        } catch (e) {
          destroyClient(c);
          throw e;
        }
        if (this.closed) { destroyClient(c); throw new Error('conexão dedicada do heartbeat encerrada'); }
        this.current = c;
      }
      const c = this.current;
      let returned = false;
      return {
        client: c,
        giveBack: (destroy: boolean) => {
          if (returned) return;
          returned = true;
          this.lentOut = false;
          if (destroy || this.closed) {
            destroyClient(c);
            if (this.current === c) this.current = undefined;
          }
        },
      };
    } catch (e) {
      this.lentOut = false;
      throw e;
    }
  }

  /** Para de abrir conexões e destrói a atual (sem `end()` cortês). */
  close(): void {
    this.closed = true;
    if (this.current && !this.lentOut) { destroyClient(this.current); this.current = undefined; }
  }
}

function destroyClient(c: pg.Client): void {
  const stream = (c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream;
  try { stream?.destroy(); } catch { /* já destruído */ }
}
