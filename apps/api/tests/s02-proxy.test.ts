/** S0.2 PR 2b, E2 — o próprio proxy de teste do protocolo do PostgreSQL. */
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import { build, startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { roleClientConfig } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';

let proxy: PgProxy | undefined;
const clients: pg.Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.end().catch(() => {});
  await proxy?.close(); proxy = undefined;
});

async function viaProxy(app: string): Promise<pg.Client> {
  const c = new pg.Client({ ...roleClientConfig(ROLES.hostile, app), host: '127.0.0.1', port: proxy!.port });
  c.on('error', () => {});
  clients.push(c);
  await c.connect();
  return c;
}

describe('S0.2 PR 2b — proxy de teste', () => {
  it('repassa e registra a ordem das consultas e respostas', async () => {
    proxy = await startPgProxy(testDbTarget());
    const c = await viaProxy('tfp1:proxy-pass');
    expect((await c.query('SELECT 41 + 1 AS n')).rows[0].n).toBe(42);
    expect((await c.query('SELECT $1::int AS n', [7])).rows[0].n).toBe(7);
    expect(proxy.clientQueries()).toEqual(['SELECT 41 + 1 AS n', 'SELECT $1::int AS n']);
    const s2c = proxy.log.filter((e) => e.dir === 's2c' && (e.type === 'C' || e.type === 'Z')).map((e) => `${e.type}:${e.text}`);
    expect(s2c.slice(-4)).toEqual(['C:SELECT 1', 'Z:I', 'C:SELECT 1', 'Z:I']);
  });

  it('substitui a resposta do BEGIN por ErrorResponse + ReadyForQuery e descarta a original', async () => {
    proxy = await startPgProxy(testDbTarget(), {
      onServerMessage: (_c, m, ctx) => {
        if (ctx.pendingQuery === 'BEGIN' && m.type === 'C') return [build.errorResponse('ZT002')];
        if (ctx.pendingQuery === 'BEGIN' && m.type === 'Z') return [build.readyForQuery('I')];
        return [m.bytes];
      },
    });
    const c = await viaProxy('tfp1:proxy-inject');
    await expect(c.query('BEGIN')).rejects.toMatchObject({ code: 'ZT002' });
    // o servidor está de fato em transação; o proxy só mentiu ao cliente
    expect((await c.query('SELECT 1 AS x')).rows[0].x).toBe(1);
  });

  it('descarta mensagens do cliente, fecha o socket e retém conexão TCP nova até liberar', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let opened = 0;
    proxy = await startPgProxy(testDbTarget(), { onConnection: () => { opened++; return held; } });
    const p = viaProxy('tfp1:proxy-hold');
    await new Promise((r) => setTimeout(r, 100));
    expect(opened).toBe(1);
    release();
    const c = await p;
    proxy.rules = { onClientMessage: (conn, _m, text) => (text === 'SELECT 2' ? (conn.close(), 'close') : 'pass') };
    await expect(c.query('SELECT 2')).rejects.toThrow();
    expect(proxy.conns[0].closed).toBe(true);
  });

  it('descarta CancelRequest', async () => {
    proxy = await startPgProxy(testDbTarget(), { onCancel: () => 'drop' });
    const c = await viaProxy('tfp1:proxy-cancel');
    const pid = (c as unknown as { processID: number }).processID;
    const key = (c as unknown as { secretKey: number }).secretKey;
    const con = new (pg as unknown as { Connection: new () => any }).Connection();
    await new Promise<void>((resolve) => { con.on('error', () => resolve()); con.on('end', () => resolve()); con.on('connect', () => con.cancel(pid, key)); con.connect(proxy!.port, '127.0.0.1'); });
    expect(proxy.log.some((e) => e.type === 'cancel_request' && e.text === 'drop')).toBe(true);
  });
});
