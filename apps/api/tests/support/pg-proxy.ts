/**
 * Proxy TCP de teste do protocolo do PostgreSQL (S0.2 PR 2b; TY3 (m19), TPG5, testes de módulo).
 *
 * Fica entre um `Client` e o PostgreSQL de teste, decompõe as mensagens nas duas direções e deixa o teste:
 * - registrar a ordem das mensagens (inclusive o texto de cada `Query` e `Parse` do cliente);
 * - substituir, atrasar, segurar ou descartar mensagens do servidor (injetar `ErrorResponse`, `NoticeResponse`, tag
 *   alterada, `ReadyForQuery`);
 * - descartar ou segurar mensagens do cliente;
 * - fechar o socket a qualquer momento;
 * - reter uma conexão TCP nova até liberação explícita;
 * - descartar `CancelRequest`.
 *
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import net from 'node:net';

export const CANCEL_REQUEST_CODE = 80877102;
const SSL_REQUEST_CODE = 80877103;

export interface PgMessage {
  /** Tipo da mensagem ('Q', 'P', 'Z', 'E', 'C', 'N', ...); 'startup' para a primeira mensagem do cliente. */
  type: string;
  bytes: Buffer;
}

export interface LogEntry {
  seq: number;
  conn: number;
  dir: 'c2s' | 's2c' | 'event';
  type: string;
  /** Texto da consulta (Q, P), tag (C), SQLSTATE (E/N) ou descrição do evento. */
  text?: string;
}

export type ServerAction = Buffer[] | 'close';
export type ClientAction = 'pass' | 'drop' | 'close';

export interface ServerCtx {
  /** Texto da consulta mais antiga ainda sem `ReadyForQuery` (a que esta resposta atende). */
  readonly pendingQuery: string | undefined;
  /** Tipo da última mensagem do servidor já processada nesta conexão. */
  readonly lastServerType: string | undefined;
}

export interface ProxyRules {
  /** Chamado ao abrir cada conexão TCP de sessão (não de cancelamento). Enquanto não resolver, nada é repassado. */
  onConnection?(conn: ProxyConn, startup: PgMessage): Promise<void> | void;
  /** Cada mensagem do cliente, em ordem. */
  onClientMessage?(conn: ProxyConn, msg: PgMessage, text: string | undefined): ClientAction | Promise<ClientAction>;
  /** Cada mensagem do servidor, em ordem; devolve as mensagens a entregar (vazio = descarta) ou 'close'. */
  onServerMessage?(conn: ProxyConn, msg: PgMessage, ctx: ServerCtx): ServerAction | Promise<ServerAction>;
  /** FIN do cliente (fim cortês, `end()`): 'close' (padrão) fecha as duas pontas; 'hold' mantém tudo aberto. */
  onClientEnd?(conn: ProxyConn): 'close' | 'hold';
  /** `CancelRequest`: 'pass' repassa ao servidor; 'drop' fecha sem repassar. */
  /** `hold` (PR 3, G5): aceita a conexão de cancelamento sem ler nem fechar (TY3 (m4b)). */
  onCancel?(conn: ProxyConn): 'pass' | 'drop' | 'hold';
}

export interface ProxyConn {
  readonly id: number;
  readonly kind: 'session' | 'cancel';
  readonly client: net.Socket;
  /** Fecha as duas pontas sem enviar nada. */
  close(): void;
  readonly closed: boolean;
}

export interface PgProxy {
  readonly port: number;
  readonly log: LogEntry[];
  readonly conns: ProxyConn[];
  rules: ProxyRules;
  /** Textos das consultas recebidas do cliente, em ordem, em todas as conexões de sessão. */
  clientQueries(conn?: number): string[];
  close(): Promise<void>;
}

function readCString(b: Buffer, at: number): [string, number] {
  const end = b.indexOf(0, at);
  return [b.toString('utf8', at, end), end + 1];
}

/** Campos 'C' (código) e 'M' (mensagem) de uma ErrorResponse ou NoticeResponse. */
export function errorFields(msg: PgMessage): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 5;
  while (i < msg.bytes.length && msg.bytes[i] !== 0) {
    const k = String.fromCharCode(msg.bytes[i]);
    const [v, next] = readCString(msg.bytes, i + 1);
    out[k] = v;
    i = next;
  }
  return out;
}

function frame(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'ascii');
  head.writeUInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

function fields(f: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(f)) parts.push(Buffer.from(k, 'ascii'), Buffer.from(v + '\0', 'utf8'));
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

export const build = {
  errorResponse: (code: string, message = 'erro injetado pelo proxy de teste', severity = 'ERROR'): Buffer =>
    frame('E', fields({ S: severity, V: severity, C: code, M: message })),
  notice: (message = 'aviso injetado pelo proxy de teste', severity = 'WARNING', code = '01000'): Buffer =>
    frame('N', fields({ S: severity, V: severity, C: code, M: message })),
  commandComplete: (tag: string): Buffer => frame('C', Buffer.from(tag + '\0', 'utf8')),
  readyForQuery: (status: 'I' | 'T' | 'E'): Buffer => frame('Z', Buffer.from(status, 'ascii')),
};

function describe(msg: PgMessage): string | undefined {
  switch (msg.type) {
    case 'Q': return readCString(msg.bytes, 5)[0];
    case 'P': { const [, at] = readCString(msg.bytes, 5); return readCString(msg.bytes, at)[0]; }
    case 'C': return readCString(msg.bytes, 5)[0];
    case 'E': case 'N': return errorFields(msg).C;
    case 'Z': return String.fromCharCode(msg.bytes[5]);
    default: return undefined;
  }
}

export async function startPgProxy(target: { host: string; port: number }, rules: ProxyRules = {}): Promise<PgProxy> {
  const log: LogEntry[] = [];
  const conns: ProxyConn[] = [];
  let seq = 0;
  let nextId = 1;
  const sockets = new Set<net.Socket>();
  const proxy: PgProxy = {
    port: 0,
    log,
    conns,
    rules,
    clientQueries: (conn?: number) => log.filter((e) => e.dir === 'c2s' && (e.type === 'Q' || e.type === 'P') && (conn === undefined || e.conn === conn)).map((e) => e.text ?? ''),
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
  const record = (conn: number, dir: LogEntry['dir'], type: string, text?: string) => { log.push({ seq: seq++, conn, dir, type, text }); };

  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    sockets.add(client);
    const id = nextId++;
    let upstream: net.Socket | undefined;
    let closed = false;
    const conn: ProxyConn & { kind: 'session' | 'cancel' } = {
      id, kind: 'session', client,
      close: () => { if (closed) return; closed = true; record(id, 'event', 'close'); client.destroy(); upstream?.destroy(); },
      get closed() { return closed; },
    };
    let inBuf = Buffer.alloc(0);
    let started = false;
    let c2sChain: Promise<void> = Promise.resolve();
    const pendingQueries: string[] = [];
    let gate: Promise<void> = Promise.resolve();

    const openUpstream = () => {
      upstream = net.connect(target.port, target.host);
      sockets.add(upstream);
      let outBuf = Buffer.alloc(0);
      let s2cChain: Promise<void> = Promise.resolve();
      let lastServerType: string | undefined;
      upstream.on('data', (chunk) => {
        outBuf = Buffer.concat([outBuf, chunk]);
        while (outBuf.length >= 5) {
          const len = outBuf.readUInt32BE(1);
          if (outBuf.length < 1 + len) break;
          const msg: PgMessage = { type: String.fromCharCode(outBuf[0]), bytes: Buffer.from(outBuf.subarray(0, 1 + len)) };
          outBuf = outBuf.subarray(1 + len);
          s2cChain = s2cChain.then(async () => {
            if (closed) return;
            const ctx: ServerCtx = { pendingQuery: pendingQueries[0], lastServerType };
            record(id, 's2c', msg.type, describe(msg));
            const action = proxy.rules.onServerMessage ? await proxy.rules.onServerMessage(conn, msg, ctx) : [msg.bytes];
            lastServerType = msg.type;
            if (msg.type === 'Z') pendingQueries.shift();
            if (closed) return;
            if (action === 'close') { conn.close(); return; }
            for (const b of action) client.write(b);
          });
        }
      });
      const done = () => conn.close();
      upstream.on('error', done);
      upstream.on('close', done);
    };

    client.on('data', (chunk) => {
      inBuf = Buffer.concat([inBuf, chunk]);
      for (;;) {
        let msg: PgMessage;
        if (!started) {
          if (inBuf.length < 8) return;
          const len = inBuf.readUInt32BE(0);
          if (inBuf.length < len) return;
          const code = inBuf.readUInt32BE(4);
          msg = { type: 'startup', bytes: Buffer.from(inBuf.subarray(0, len)) };
          inBuf = inBuf.subarray(len);
          if (code === CANCEL_REQUEST_CODE) {
            conn.kind = 'cancel';
            conns.push(conn);
            const verdict = proxy.rules.onCancel ? proxy.rules.onCancel(conn) : 'pass';
            record(id, 'event', 'cancel_request', verdict);
            if (verdict === 'drop') { conn.close(); return; }
            if (verdict === 'hold') return;
            openUpstream();
            upstream!.write(msg.bytes);
            continue;
          }
          if (code === SSL_REQUEST_CODE) throw new Error('pg-proxy: SSL não suportado nos testes');
          started = true;
          conns.push(conn);
          gate = Promise.resolve(proxy.rules.onConnection?.(conn, msg));
          c2sChain = gate.then(() => { if (closed) return; record(id, 'c2s', 'startup'); openUpstream(); upstream!.write(msg.bytes); });
          continue;
        }
        if (inBuf.length < 5) return;
        const len = inBuf.readUInt32BE(1);
        if (inBuf.length < 1 + len) return;
        msg = { type: String.fromCharCode(inBuf[0]), bytes: Buffer.from(inBuf.subarray(0, 1 + len)) };
        inBuf = inBuf.subarray(1 + len);
        const m = msg;
        c2sChain = c2sChain.then(async () => {
          if (closed || !upstream) return;
          const text = describe(m);
          const verdict = proxy.rules.onClientMessage ? await proxy.rules.onClientMessage(conn, m, text) : 'pass';
          if (closed) return;
          record(id, 'c2s', m.type, text);
          if (verdict === 'close') { conn.close(); return; }
          if (verdict === 'drop') return;
          if (m.type === 'Q') pendingQueries.push(text ?? '');
          else if (m.type === 'P') pendingQueries.push(text ?? '');
          upstream.write(m.bytes);
        });
      }
    });
    client.on('error', () => conn.close());
    client.on('end', () => { if ((proxy.rules.onClientEnd?.(conn) ?? 'close') === 'close') conn.close(); else record(id, 'event', 'client_end_held'); });
    client.on('close', () => conn.close());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  (proxy as { port: number }).port = (server.address() as net.AddressInfo).port;
  return proxy;
}

/** Destino do proxy a partir da `DATABASE_URL` de teste. */
export function testDbTarget(): { host: string; port: number } {
  const u = new URL(process.env.DATABASE_URL!);
  return { host: u.hostname, port: Number(u.port || 5432) };
}
