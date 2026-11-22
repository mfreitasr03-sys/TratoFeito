/**
 * Registro do R1 (PR 2a: infraestrutura; verificações no PR 2b). TEST_STRATEGY, linha TCOV/S1–S8/R1–R5.
 *
 * Envolve `pg.Client.prototype.connect` e `pg.Client.prototype.query` do MESMO módulo `pg` resolvido pela aplicação
 * e registra, por `Client`: `application_name` configurado, pilha da primeira operação (diagnóstico), `pipeline` e a
 * marca de papel `Symbol.for('tf.protocol.role')`; por consulta: o texto, as instruções (tokenizador simples), a pilha
 * (só diagnóstico) e, depois da resposta, `client.getTransactionStatus()`.
 *
 * A isenção do autoteste é decidida SÓ pela marca de papel (`=== 'autotest'`), nunca pela pilha.
 * Limite: só vê o `pg` resolvido pela aplicação e os caminhos exercitados.
 */
import pg from 'pg';

export const PROTOCOL_ROLE = Symbol.for('tf.protocol.role');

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
  txStatusAfter: string | undefined;
  error?: unknown;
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
  uninstall(): void;
}

let active: Recorder | null = null;

export function installPgRecorder(): Recorder {
  if (active) throw new Error('registro do R1 já instalado');
  const proto = pg.Client.prototype as any;
  const origConnect = proto.connect;
  const origQuery = proto.query;
  const prevLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  const byClient = new WeakMap<object, ClientRecord>();
  const rec: Recorder = {
    clients: [],
    queries: [],
    isAutotest: (c) => c.role === 'autotest',
    uninstall: () => {
      proto.connect = origConnect;
      proto.query = origQuery;
      Error.stackTraceLimit = prevLimit;
      active = null;
    },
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
    return origConnect.apply(this, args);
  };
  proto.query = function (this: any, config: any, values?: any, callback?: any) {
    const cr = recordClient(this);
    const text: string = typeof config === 'string' ? config : (config?.text ?? '');
    const q: QueryRecord = { client: cr, text, statements: splitStatements(text), stack: new Error('pg-recorder').stack ?? '', txStatusAfter: undefined };
    rec.queries.push(q);
    const self = this;
    const after = (err?: unknown) => { q.txStatusAfter = self.getTransactionStatus?.(); if (err) q.error = err; };
    const cbIndex = typeof callback === 'function' ? 2 : typeof values === 'function' ? 1 : -1;
    if (cbIndex >= 0 || (config && typeof config.submit === 'function')) {
      const args = [config, values, callback];
      if (cbIndex >= 0) {
        const cb = args[cbIndex] as (...a: unknown[]) => void;
        args[cbIndex] = (err: unknown, ...rest: unknown[]) => { after(err); cb(err, ...rest); };
      }
      return origQuery.apply(this, args.slice(0, cbIndex >= 0 ? cbIndex + 1 : arguments.length));
    }
    const p = origQuery.apply(this, arguments as any);
    return p.then((res: unknown) => { after(); return res; }, (err: unknown) => { after(err); throw err; });
  };
  active = rec;
  return rec;
}
