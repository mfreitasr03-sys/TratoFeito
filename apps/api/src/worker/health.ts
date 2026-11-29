import http from 'node:http';
import type { ProtocolEvents } from './protocol/events.js';

/**
 * Health HTTP do worker (S0.2 PR 3, G6; contrato em docs/API_DOCUMENTATION.md, "Health do worker"), fora do protocolo:
 * só `node:http`, sem conexão nem consulta ao banco (G6-A(i): a condição do banco é o último desfecho de unidade do
 * protocolo, lido por `readiness`). Escuta em `0.0.0.0` (G6-B(i)).
 *
 * - `GET /live`: 200 enquanto o processo estiver vivo, inclusive durante o encerramento gracioso.
 * - `GET /ready`: 200 `{"status":"ok"}` quando `readiness()` está pronto; 503 `{"status":"unavailable","reason":…}` em
 *   qualquer outra condição.
 * - Qualquer outra rota ou método: 404.
 *
 * O servidor não segura o processo (`unref`): o encerramento continua decidido pelo `WorkerProcess`.
 */
export const HEALTH_HOST = '0.0.0.0';

/**
 * Prontidão lida pelo servidor. Tipo estrutural próprio: o health não importa o runtime (regra NA da `s02-static`; só
 * `entry.ts` importa `runtime/boot.ts`). O `Readiness` do runtime é atribuível a este tipo.
 */
export type HealthReadiness = { readonly ready: true } | { readonly ready: false; readonly reason: string };

export interface HealthServer {
  readonly port: number;
  close(): void;
}

function send(res: http.ServerResponse, status: number, body: Record<string, string>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', connection: 'close' });
  res.end(text);
}

export function handleHealth(readiness: () => HealthReadiness, method: string | undefined, url: string | undefined, res: http.ServerResponse): void {
  const path = (url ?? '').split('?')[0];
  if (method !== 'GET' && method !== 'HEAD') return send(res, 404, { status: 'not_found' });
  if (path === '/live') return send(res, 200, { status: 'ok' });
  if (path === '/ready') {
    let r: HealthReadiness;
    try { r = readiness(); } catch { r = { ready: false, reason: 'db_unknown' }; }
    return r.ready ? send(res, 200, { status: 'ok' }) : send(res, 503, { status: 'unavailable', reason: r.reason });
  }
  return send(res, 404, { status: 'not_found' });
}

/**
 * Abre o servidor. Rejeita se a porta não puder ser aberta (quem chama registra `worker.health_error` e sai com 1,
 * G6-C(i)). Erros do servidor depois de aberto só são registrados.
 */
export function startHealthServer(port: number, readiness: () => HealthReadiness, events: ProtocolEvents): Promise<HealthServer> {
  const server = http.createServer((req, res) => handleHealth(readiness, req.method, req.url, res));
  server.keepAliveTimeout = 1000;
  server.requestTimeout = 5000;
  return new Promise((resolve, reject) => {
    const onListenError = (e: NodeJS.ErrnoException) => { server.removeListener('error', onListenError); reject(e); };
    server.once('error', onListenError);
    server.listen({ port, host: HEALTH_HOST }, () => {
      server.removeListener('error', onListenError);
      server.on('error', (e: NodeJS.ErrnoException) => { events('worker.health_error', 'error', { phase: 'serve', code: e.code ?? null }); });
      server.unref();
      const addr = server.address();
      const bound = typeof addr === 'object' && addr ? addr.port : port;
      events('worker.health_listening', 'info', { host: HEALTH_HOST, port: bound });
      resolve({
        port: bound,
        close: () => { server.close(); server.closeAllConnections(); },
      });
    });
  });
}
