/**
 * Registro do R1 (PR 2a: infraestrutura; verificações no PR 2b). TEST_STRATEGY, linha TCOV/S1–S8/R1–R5.
 *
 * Envolve `pg.Client.prototype.connect` e `pg.Client.prototype.query` do MESMO módulo `pg` resolvido pela aplicação
 * e registra, por `Client`: `application_name` configurado, pilha da primeira operação vista (diagnóstico; ver
 * SYSTEM_ARCHITECTURE §11.36), `pipeline` e a marca de papel `Symbol.for('tf.protocol.role')`; por consulta: o texto,
 * as instruções (tokenizador simples), a pilha (só diagnóstico), o desfecho (`ok`/`error`) e o estado da transação
 * **informado pelo servidor** no `ReadyForQuery` que encerra aquela consulta.
 *
 * Estado da transação (correção do PR2A-01): no pg 8.23.1, o callback de erro de uma consulta roda ao receber o
 * `ErrorResponse` (`client.js:426-441` → `query.js:122-131`), ANTES do `ReadyForQuery` que atualiza o estado do
 * `Client` (`client.js:390`). Por isso o registro não lê `client.getTransactionStatus()` no callback: lê o campo
 * `status` da própria mensagem `ReadyForQuery` (protocolo do PostgreSQL: `I`, `T` ou `E`), pelo evento
 * `'readyForQuery'` de `client.connection` (o mesmo evento em que o envoltório da SYSTEM_ARCHITECTURE §3.4 instala
 * seu ouvinte). Dois ouvintes delimitam o processamento de cada `ReadyForQuery`:
 *  - um anteposto (`prependListener`) registra a mensagem corrente antes do `Client` processá-la;
 *  - um posposto resolve as consultas que aguardam e limpa a mensagem corrente.
 * Uma consulta que termina **durante** o processamento de um `ReadyForQuery` (sucesso, ou erro produzido no
 * próprio `ReadyForQuery`) recebe o estado dessa mensagem; uma consulta que termina com erro do **servidor**
 * (`pg.DatabaseError`) fora dele aguarda o próximo `ReadyForQuery` da mesma conexão, que o protocolo envia depois
 * de todo `ErrorResponse` de consulta e antes de o `Client` enviar a consulta seguinte. Um erro que não vem do
 * servidor (conexão encerrada, cliente não consultável, erro de envio) não tem `ReadyForQuery` próprio: o estado
 * fica `null`, com `rfq = 'none'`, e a consulta conta como não resolvida; o mesmo vale para a consulta que aguardava
 * um `ReadyForQuery` quando a conexão terminou.
 *
 * Conservador: consultas em `Client` com `pipeline`, objetos *submittable* (cursores, streams), consultas sem
 * desfecho e consultas cujo `ReadyForQuery` não chegou ficam em `unresolved()`; o R1 deve reprovar se houver alguma,
 * em vez de aprovar com estado ausente. A isenção do autoteste é decidida SÓ pela marca de papel (`=== 'autotest'`).
 * Limite: só vê o `pg` resolvido pela aplicação e os caminhos exercitados.
 */
import pg from 'pg';

export const PROTOCOL_ROLE = Symbol.for('tf.protocol.role');

export type TxStatus = 'I' | 'T' | 'E';

export interface ClientRecord {
  client: pg.Client;
  applicationName: string | undefined;
  pipeline: boolean;
  role: unknown;
  firstStack: string;
}

export interface QueryRecord {
  client: ClientRecord;
  text: string;
  statements: string[];
  stack: string;
  /** `pending` até o callback ou a promessa da consulta terminar. */
  outcome: 'pending' | 'ok' | 'error';
  error?: unknown;
  /** Estado informado pelo servidor no `ReadyForQuery` que encerra a consulta; `null` se não observado. */
  txStatusAfter: TxStatus | null;
  /** `observed`: estado lido do `ReadyForQuery`; `pending`: aguardando; `none`: não haverá `ReadyForQuery` próprio. */
  rfq: 'pending' | 'observed' | 'none';
  /** Motivo de não acompanhamento (`pipeline`, `submittable`), quando houver. */
  untracked?: 'pipeline' | 'submittable';
}

/** Divide um texto SQL em instruções: `;` fora de aspas simples/duplas, dollar-quoting e comentários. */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const two = sql.slice(i, i + 2);
    if (two === '--') { const j = sql.indexOf('\n', i); i = j < 0 ? sql.length : j; continue; }
    if (two === '/*') { const j = sql.indexOf('*/', i + 2); i = j < 0 ? sql.length : j + 2; cur += ' '; continue; }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) { if (sql[j] === ch) { if (sql[j + 1] === ch) { j += 2; continue; } break; } j++; }
      cur += sql.slice(i, j + 1); i = j + 1; continue;
    }
    if (ch === '$') {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) { const tag = m[0]; const j = sql.indexOf(tag, i + tag.length); const end = j < 0 ? sql.length : j + tag.length; cur += sql.slice(i, end); i = end; continue; }
    }
    if (ch === ';') { if (cur.trim()) out.push(cur.trim()); cur = ''; i++; continue; }
    cur += ch; i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export interface Recorder {
  clients: ClientRecord[];
  queries: QueryRecord[];
  /** `true` só se o `Client` tiver a marca de papel `autotest`. */
  isAutotest(c: ClientRecord): boolean;
  /** Consultas sem estado da transação confiável: o R1 reprova se houver alguma. */
  unresolved(): QueryRecord[];
  uninstall(): void;
}

interface ConnTrack { current: { status?: string } | null; awaiting: QueryRecord[] }

let active: Recorder | null = null;

const asStatus = (s: unknown): TxStatus | null => (s === 'I' || s === 'T' || s === 'E' ? s : null);

export function installPgRecorder(): Recorder {
  if (active) throw new Error('registro do R1 já instalado');
  const proto = pg.Client.prototype as any;
  const origConnect = proto.connect;
  const origQuery = proto.query;
  const prevLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  const byClient = new WeakMap<object, ClientRecord>();
  const tracks = new WeakMap<object, ConnTrack>();
  const listeners: { con: any; pre: (m: any) => void; post: (m: any) => void; end: () => void }[] = [];
  const rec: Recorder = {
    clients: [],
    queries: [],
    isAutotest: (c) => c.role === 'autotest',
    unresolved: () => rec.queries.filter((q) => q.outcome === 'pending' || q.rfq !== 'observed' || q.untracked !== undefined),
    uninstall: () => {
      proto.connect = origConnect;
      proto.query = origQuery;
      for (const l of listeners) {
        l.con.removeListener('readyForQuery', l.pre);
        l.con.removeListener('readyForQuery', l.post);
        l.con.removeListener('end', l.end);
      }
      Error.stackTraceLimit = prevLimit;
      active = null;
    },
  };

  /** Ouvintes do `ReadyForQuery` na conexão do `Client` (uma vez por conexão). */
  const trackOf = (client: any): ConnTrack | null => {
    const con = client.connection;
    if (!con || typeof con.prependListener !== 'function') return null;
    let t = tracks.get(con);
    if (!t) {
      const track: ConnTrack = { current: null, awaiting: [] };
      const pre = (msg: any) => { track.current = msg ?? {}; };
      const post = (msg: any) => {
        const st = asStatus(msg?.status);
        for (const q of track.awaiting.splice(0)) { q.txStatusAfter = st; q.rfq = 'observed'; }
        track.current = null;
      };
      // conexão encerrada: o ReadyForQuery aguardado não virá (por exemplo, sessão terminada pelo servidor)
      const end = () => { for (const q of track.awaiting.splice(0)) q.rfq = 'none'; track.current = null; };
      con.prependListener('readyForQuery', pre);
      con.on('readyForQuery', post);
      con.on('end', end);
      listeners.push({ con, pre, post, end });
      tracks.set(con, track);
      t = track;
    }
    return t;
  };

  const recordClient = (client: any): ClientRecord => {
    let r = byClient.get(client);
    if (!r) {
      r = {
        client,
        applicationName: client.connectionParameters?.application_name,
        pipeline: client.pipeline === true,
        role: client[PROTOCOL_ROLE],
        firstStack: new Error('pg-recorder').stack ?? '',
      };
      byClient.set(client, r);
      rec.clients.push(r);
    }
    // a marca pode ser aplicada depois da criação; o valor vigente prevalece
    r.role = client[PROTOCOL_ROLE];
    r.pipeline = client.pipeline === true;
    return r;
  };

  proto.connect = function (this: any, ...args: unknown[]) {
    recordClient(this);
    const res = origConnect.apply(this, args);
    trackOf(this); // depois de `_connect`, que já instalou o ouvinte do próprio `Client`
    return res;
  };

  proto.query = function (this: any, config: any, values?: any, callback?: any) {
    const cr = recordClient(this);
    const text: string = typeof config === 'string' ? config : (config?.text ?? '');
    const q: QueryRecord = {
      client: cr, text, statements: splitStatements(text), stack: new Error('pg-recorder').stack ?? '',
      outcome: 'pending', txStatusAfter: null, rfq: 'pending',
    };
    rec.queries.push(q);
    if (config && typeof config.submit === 'function') {
      q.untracked = 'submittable';
      return origQuery.apply(this, arguments as any);
    }
    if (cr.pipeline) q.untracked = 'pipeline';
    const track = q.untracked ? null : trackOf(this);
    const finish = (err: unknown) => {
      q.outcome = err ? 'error' : 'ok';
      if (err) q.error = err;
      if (!track) { q.rfq = 'none'; return; }
      if (track.current) { q.txStatusAfter = asStatus(track.current.status); q.rfq = 'observed'; return; }
      if (err instanceof pg.DatabaseError) { track.awaiting.push(q); return; }
      q.rfq = 'none';
    };
    // callback do chamador: explícito (2º ou 3º argumento) ou em `config.callback`
    let userCb: ((err: unknown, res?: unknown) => void) | undefined;
    let vals = values;
    if (typeof values === 'function') { userCb = values; vals = undefined; }
    else if (typeof callback === 'function') userCb = callback;
    else if (config && typeof config === 'object' && typeof config.callback === 'function') userCb = config.callback;
    if (userCb) {
      const cb = userCb;
      return origQuery.call(this, config, vals, (err: unknown, res: unknown) => { finish(err); cb(err, res); });
    }
    // forma de promessa: o desfecho é capturado de forma síncrona pelo callback interno, e a promessa é a do chamador
    const P: PromiseConstructor = this._Promise ?? Promise;
    return new P((resolve, reject) => {
      origQuery.call(this, config, vals, (err: unknown, res: unknown) => { finish(err); if (err) reject(err); else resolve(res); });
    });
  };
  active = rec;
  return rec;
}
