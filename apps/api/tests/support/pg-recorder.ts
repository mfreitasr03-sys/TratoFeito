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
 * servidor não tem `ReadyForQuery` próprio: o estado fica `null`, com `rfq = 'none'`, e o motivo (`noneReason`) é
 * `ended` (a conexão terminou com a consulta emitida, inclusive a que aguardava um `ReadyForQuery`), `timeout` (o prazo
 * de leitura do pg estourou com a conexão viva; a consulta fica acompanhada até o fim da conexão, PR2A3-01) ou `local`
 * (erro produzido no cliente com a conexão viva: erro de envio, cliente não consultável).
 *
 * Regra de resolução (`evaluateR1`, PR2A2-01, PR2A3-01, PR2A3-02, PR2A2-02): por `Client`, em ordem de emissão, é
 * **terminal** (não reprova; estado desconhecido, nunca sucesso) só a ÚLTIMA consulta, emitida com a conexão viva e
 * consultável, cuja conexão terminou antes do `ReadyForQuery` (`ended`) ou terminou depois de um estouro de prazo
 * (`timeout` com `connEndedAfterTimeout`). Reprovam: *pipeline*, *submittable*, desfecho pendente, callback chamado
 * mais de uma vez, estado desconhecido com a conexão viva (`local`, ou `timeout` sem o fim da conexão), consulta
 * emitida depois do fim (`after-end`: stream já destruído, fim ou erro já observados, ou `Client` não consultável),
 * conexão terminada numa consulta que não é a última, e qualquer consulta posterior a uma não resolvida no mesmo
 * `Client`. Estado ausente nunca vira sucesso. A isenção do autoteste é decidida SÓ pela marca de papel
 * (`=== 'autotest'`).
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
  /**
   * Por que não haverá `ReadyForQuery` (`rfq = 'none'`): `ended` — a conexão terminou (fechada pelo servidor,
   * destruída ou com erro de socket) com a consulta já emitida; `timeout` — o prazo de leitura do pg
   * (`query_timeout`) estourou com a conexão viva; só pode virar terminal se a conexão terminar depois
   * (`connEndedAfterTimeout`), e reprova enquanto ela continuar viva (PR2A3-01); `local` — erro produzido no cliente
   * com a conexão viva (erro de envio, cliente não consultável), estado desconhecido, sempre reprova.
   */
  noneReason?: 'ended' | 'local' | 'timeout';
  /**
   * A consulta foi emitida com a conexão já terminada ou não consultável: stream destruído
   * (`connection.stream.destroyed`, API pública do Node, verdadeiro logo depois de `destroy()`, antes do `'close'`),
   * fim ou erro já observados na conexão, ou `Client` encerrando/não consultável (`_ending`, `_queryable`, só leitura).
   * Nunca pode ser terminal (PR2A3-02).
   */
  issuedAfterEnd?: boolean;
  /**
   * Prazo de leitura do pg (`query_timeout`) estourado com a conexão viva (PR2A3-01): `true` quando a conexão terminou
   * depois do estouro. Enquanto a conexão continuar viva, a consulta reprova (estado desconhecido).
   */
  connEndedAfterTimeout?: boolean;
  /** Quantas vezes o pg chamou o callback da consulta (PR2A2-02: pode chamar duas vezes, por exemplo no Bind). */
  callbacks: number;
}

/** Classificação do R1 para o estado de cada consulta (PR2A2-01). */
export type R1Violation =
  | 'pending'           // sem desfecho
  | 'untracked'         // pipeline ou submittable
  | 'unknown-state'     // estado desconhecido com a conexão viva: ReadyForQuery sem estado válido, erro local, estouro de prazo sem o fim da conexão, ou ReadyForQuery aguardado que não veio
  | 'after-end'         // emitida depois de a conexão terminar
  | 'after-unresolved'  // emitida no mesmo Client depois de uma consulta não resolvida
  | 'ended-not-last'    // conexão terminou nela, mas há consulta posterior no mesmo Client (que também reprova)
  | 'multiple-callbacks'; // o pg chamou o callback mais de uma vez (desfecho ambíguo; PR2A2-02)

export interface R1Evaluation {
  /** Consultas com estado informado pelo servidor. */
  resolved: QueryRecord[];
  /**
   * Última consulta de um Client, emitida com a conexão viva e consultável, cuja conexão terminou antes do
   * ReadyForQuery (`ended`) ou depois de um estouro de prazo (`timeout` + `connEndedAfterTimeout`): terminal, não
   * reprova, estado `null`.
   */
  terminal: QueryRecord[];
  /** Consultas que reprovam o R1. */
  violations: { query: QueryRecord; kind: R1Violation }[];
}

/**
 * Regra do R1 para o estado das consultas (PR2A2-01). Por `Client`, em ordem de emissão:
 * - `resolved`: desfecho conhecido e estado `I`/`T`/`E` lido do `ReadyForQuery` da própria consulta;
 * - `terminal`: a ÚLTIMA consulta do `Client`, emitida com a conexão viva e consultável, cuja conexão terminou antes do
 *   `ReadyForQuery` (`rfq = 'none'`, `noneReason = 'ended'`) ou terminou depois de um estouro do prazo de leitura
 *   (`noneReason = 'timeout'`, `connEndedAfterTimeout`; PR2A3-01). Não reprova: não existe consulta posterior cujo
 *   estado de partida dependa dela (por exemplo, os casos de conexão destruída ou fechada do TY3 (m19)(iii)). Nunca
 *   conta como sucesso: o estado da transação dela fica desconhecido (`txStatusAfter = null`);
 * - reprova (`violations`): desfecho pendente; consulta não acompanhada; callback chamado mais de uma vez (PR2A2-02);
 *   estado desconhecido com a conexão viva (inclusive estouro de prazo sem o fim da conexão); consulta emitida depois
 *   do fim da conexão (`after-end`, inclusive com o stream já destruído antes do `'close'`; PR2A3-02); conexão
 *   terminada numa consulta que não é a última; e **qualquer consulta posterior, no mesmo `Client`, a uma consulta
 *   não resolvida** (inclusive a uma que seria terminal se fosse a última).
 */
export function evaluateR1(queries: QueryRecord[]): R1Evaluation {
  const out: R1Evaluation = { resolved: [], terminal: [], violations: [] };
  const byClient = new Map<object, QueryRecord[]>();
  for (const q of queries) {
    const list = byClient.get(q.client.client) ?? [];
    list.push(q);
    byClient.set(q.client.client, list);
  }
  for (const list of byClient.values()) {
    let unresolvedBefore = false;
    list.forEach((q, i) => {
      const last = i === list.length - 1;
      let kind: R1Violation | null = null;
      let ended = false;
      if (q.outcome === 'pending') kind = 'pending';
      else if (q.untracked) kind = 'untracked';
      else if (q.issuedAfterEnd) kind = 'after-end';
      else if (q.callbacks > 1) kind = 'multiple-callbacks';
      else if (q.rfq === 'observed' && q.txStatusAfter !== null) kind = null;
      else if (q.rfq === 'none' && q.noneReason === 'ended') ended = true;
      else if (q.rfq === 'none' && q.noneReason === 'timeout' && q.connEndedAfterTimeout) ended = true;
      else kind = 'unknown-state'; // inclui estouro de prazo com a conexão ainda viva e erro local
      if (unresolvedBefore) kind = 'after-unresolved';
      if (!kind && ended && !last) kind = 'ended-not-last';
      if (kind) out.violations.push({ query: q, kind });
      else if (ended) out.terminal.push(q);
      else out.resolved.push(q);
      if (kind || ended) unresolvedBefore = true;
    });
  }
  return out;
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
  /** Aplica a regra do R1 (`evaluateR1`) às consultas registradas. */
  evaluate(): R1Evaluation;
  /** Consultas que reprovam o R1 (`evaluate().violations`). */
  unresolved(): QueryRecord[];
  uninstall(): void;
}

interface ConnTrack { current: { status?: string } | null; awaiting: QueryRecord[]; timedOut: QueryRecord[]; broken: boolean }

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
  const listeners: { con: any; pre: (m: any) => void; post: (m: any) => void; end: () => void; broke: () => void }[] = [];
  const rec: Recorder = {
    clients: [],
    queries: [],
    isAutotest: (c) => c.role === 'autotest',
    evaluate: () => evaluateR1(rec.queries),
    unresolved: () => evaluateR1(rec.queries).violations.map((v) => v.query),
    uninstall: () => {
      proto.connect = origConnect;
      proto.query = origQuery;
      for (const l of listeners) {
        l.con.removeListener('readyForQuery', l.pre);
        l.con.removeListener('readyForQuery', l.post);
        l.con.removeListener('end', l.end);
        l.con.removeListener('end', l.broke);
        l.con.removeListener('error', l.broke);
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
      const track: ConnTrack = { current: null, awaiting: [], timedOut: [], broken: false };
      const pre = (msg: any) => { track.current = msg ?? {}; };
      const post = (msg: any) => {
        const st = asStatus(msg?.status);
        for (const q of track.awaiting.splice(0)) { q.txStatusAfter = st; q.rfq = 'observed'; }
        track.current = null;
      };
      // conexão encerrada: o ReadyForQuery aguardado não virá (por exemplo, sessão terminada pelo servidor)
      const end = () => {
        for (const q of track.awaiting.splice(0)) { q.rfq = 'none'; q.noneReason = 'ended'; }
        // estouro de prazo seguido do fim da conexão (o envoltório destrói a conexão suspeita): candidato a terminal
        for (const q of track.timedOut.splice(0)) q.connEndedAfterTimeout = true;
        track.current = null;
      };
      // antepostos ao `Client`: a conexão é marcada como terminada ANTES de o `Client` falhar as consultas em voo
      // (`_errorAllQueries`), para que o desfecho delas seja classificado como fim da conexão, e não como erro local
      const broke = () => { track.broken = true; };
      con.prependListener('readyForQuery', pre);
      con.prependListener('end', broke);
      con.prependListener('error', broke);
      con.on('readyForQuery', post);
      con.on('end', end);
      listeners.push({ con, pre, post, end, broke });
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
      outcome: 'pending', txStatusAfter: null, rfq: 'pending', callbacks: 0,
    };
    rec.queries.push(q);
    if (config && typeof config.submit === 'function') {
      q.untracked = 'submittable';
      return origQuery.apply(this, arguments as any);
    }
    if (cr.pipeline) q.untracked = 'pipeline';
    const track = q.untracked ? null : trackOf(this);
    // PR2A3-02: não depende só do 'close' — o stream já destruído (antes do 'close') ou o Client não consultável contam
    if (track?.broken || this.connection?.stream?.destroyed === true || this._ending === true || this._queryable === false) {
      q.issuedAfterEnd = true;
    }
    // PR2A4-01: mesma semântica do pg 8.23.1 (`config.query_timeout || this.connectionParameters.query_timeout`,
    // client.js:702): um `query_timeout` falso na consulta (0, null, false) cede ao prazo da conexão
    const readTimeout = (config && typeof config === 'object' ? config.query_timeout : undefined) || this.connectionParameters?.query_timeout;
    const finish = (err: unknown) => {
      // PR2A2-02: o pg pode chamar o callback mais de uma vez; o primeiro desfecho prevalece, um erro nunca vira sucesso,
      // e a consulta reprova (`multiple-callbacks`)
      if (++q.callbacks > 1) {
        if (err) { q.outcome = 'error'; q.error ??= err; }
        return;
      }
      q.outcome = err ? 'error' : 'ok';
      if (err) q.error = err;
      if (!track) { q.rfq = 'none'; q.noneReason = 'local'; return; }
      if (track.current) { q.txStatusAfter = asStatus(track.current.status); q.rfq = 'observed'; return; }
      if (err instanceof pg.DatabaseError && !track.broken) { track.awaiting.push(q); return; }
      q.rfq = 'none';
      if (track.broken) { q.noneReason = 'ended'; return; }
      // PR2A3-01: estouro do prazo de leitura do pg com a conexão viva (`client.js:702-711` cria exatamente este erro;
      // fixado pela regressão do pg 8.23.1 em s02-infra.test.ts). Fica acompanhado até o fim da conexão.
      if (readTimeout && err instanceof Error && err.message === 'Query read timeout') {
        q.noneReason = 'timeout';
        track.timedOut.push(q);
        return;
      }
      q.noneReason = 'local';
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
