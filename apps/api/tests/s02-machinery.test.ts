/**
 * S0.2 PR 2b — testes de módulo da maquinaria (M2B-*; decisão L12). Cada caso cita o TY3 de origem; os casos TY3
 * continuam sendo do PR 2c e não são declarados executados aqui.
 */
import pg from 'pg';
import { parse } from 'pg-connection-string';
import { afterEach, describe, expect, it } from 'vitest';
import { appNameOf, base32Lower, COLLISION_SQL, generateWorkerId, hasReservedPrefix, selectWorkerId } from '../src/worker/protocol/app-id.js';
import { DedicatedClient, isConnectionLossError, PROTOCOL_ROLE, sendCancelRequest } from '../src/worker/protocol/dedicated-client.js';
import { BS_FORMAT, checkIdentity, IdentityMismatch, identityOf, InitDiagnostics, runInitQuery, type InitRow } from '../src/worker/protocol/init-query.js';
import { ProtocolConfigViolation } from '../src/worker/protocol/params.js';
import { buildProtocolConnectionConfig, createProtocolPool, forbiddenOptionsIn, optionNames, PROTOCOL_POOL_MAX, splitOptions } from '../src/worker/protocol/protocol-pool.js';
import { ManualClock } from './support/manual-clock.js';
import { build, startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { captureEvents, protocolUrl, smallParams } from './support/protocol-env.js';
import { roleClient } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => { for (const f of cleanups.splice(0).reverse()) await Promise.resolve(f()).catch(() => {}); });

describe('M2B-id — identificador tfp1:<id> e colisão (de TY3 (m10), (m14))', () => {
  it('128 bits em base32 minúsculo: 26 caracteres, 31 bytes com o prefixo', () => {
    const id = generateWorkerId();
    expect(id).toMatch(/^[a-z2-7]{26}$/);
    expect(Buffer.byteLength(appNameOf(id))).toBe(31);
    expect(base32Lower(new Uint8Array(16))).toBe('a'.repeat(26));
    expect(base32Lower(new Uint8Array(16).fill(255))).toBe('7'.repeat(25) + '4');
    expect(hasReservedPrefix('tfp1:x')).toBe(true);
    expect(hasReservedPrefix('tfp2:x')).toBe(false);
    expect(hasReservedPrefix(null)).toBe(false);
    expect(() => generateWorkerId(() => new Uint8Array(15))).toThrow(/tamanho/);
  });

  it('colisão: novo sorteio com log; três colisões → violação com exhausted = true; autoteste por tentativa', async () => {
    const cap = captureEvents();
    const ids = ['a'.repeat(26), 'b'.repeat(26), 'c'.repeat(26)];
    const tested: string[] = [];
    let i = 0;
    const id = await selectWorkerId({ generate: () => ids[i++], collides: async (n) => n === appNameOf(ids[0]), autotest: async (w) => { tested.push(w); }, events: cap.events });
    expect(id).toBe(ids[1]);
    expect(tested).toEqual([ids[1]]);
    expect(cap.named('worker.app_name_collision').map((e) => e.fields.exhausted)).toEqual([false]);
    i = 0;
    await expect(selectWorkerId({ generate: () => ids[i++], collides: async () => true, autotest: async () => {}, events: cap.events })).rejects.toBeInstanceOf(ProtocolConfigViolation);
    expect(cap.named('worker.app_name_collision').at(-1)!.fields.exhausted).toBe(true);
  });

  it('sorteio padrão (sem gerador injetado): identificador real de 26 caracteres', async () => {
    const id = await selectWorkerId({ collides: async () => false, autotest: async () => {}, events: captureEvents().events });
    expect(id).toMatch(/^[a-z2-7]{26}$/);
  });

  it('consulta de colisão real: outra sessão com o nome é vista; a própria não conta', async () => {
    const name = appNameOf(generateWorkerId());
    const other = await roleClient(ROLES.hostile, name); cleanups.push(() => other.end());
    const me = await roleClient(ROLES.hostile, name); cleanups.push(() => me.end());
    expect((await me.query(COLLISION_SQL, [name])).rows[0].n).toBe(1);
    await other.end();
    expect((await me.query(COLLISION_SQL, [name])).rows[0].n).toBe(0);
  });
});

describe('M2B-pool-config — configuração sem connectionString e lista fechada (de TY3 (m17))', () => {
  const ev = () => captureEvents();
  it('objeto do parse menos as chaves descartadas, com application_name explícito e sem connectionString', () => {
    const url = 'postgres://u:p@h:5433/db?sslmode=require&sslnegotiation=direct&uselibpqcompat=true&client_encoding=UTF8&application_name=x&fallback_application_name=y';
    const cfg = buildProtocolConnectionConfig(url, 'tfp1:z', {}, ev().events) as unknown as Record<string, unknown>;
    const expected = parse(url) as Record<string, unknown>;
    delete expected.application_name; delete expected.fallback_application_name;
    expect({ ...cfg, application_name: undefined }).toEqual({ ...expected, application_name: undefined });
    expect(cfg.application_name).toBe('tfp1:z');
    expect('connectionString' in cfg).toBe(false);
    expect('pipeline' in cfg).toBe(false);
    expect('query_timeout' in cfg).toBe(false);
  });
  it('chaves recusadas e desconhecidas: violação com log que nomeia a chave', () => {
    for (const k of ['statement_timeout=1', 'lock_timeout=1', 'idle_in_transaction_session_timeout=1', 'query_timeout=1', 'replication=database', 'channel_binding=require']) {
      const cap = ev();
      expect(() => buildProtocolConnectionConfig(`postgres://u@h/db?${k}`, 'tfp1:z', {}, cap.events), k).toThrow(ProtocolConfigViolation);
      expect(cap.named('worker.url_param_rejected')[0].fields.key).toBe(k.split('=')[0]);
    }
  });
  it('options da URL ou PGOPTIONS, nas duas grafias e com - ≡ _', () => {
    expect(splitOptions('-c search_path=a\\ b  --x=1')).toEqual(['-c', 'search_path=a b', '--x=1']);
    expect(optionNames('-c search_path=x -clock_timeout=1 --idle-session-timeout=2 --Role=r')).toEqual(['search_path', 'lock_timeout', 'idle_session_timeout', 'role']);
    expect(forbiddenOptionsIn(undefined)).toEqual([]);
    for (const o of ['-c application_name=tfp1:x', '--lock-timeout=1', '-c statement_timeout=1', '-c idle_in_transaction_session_timeout=1', '-c role=x',
      '-c session_authorization=x', '-c default_transaction_isolation=serializable', '-c default_transaction_read_only=on', '-c idle_session_timeout=1']) {
      expect(() => buildProtocolConnectionConfig(`postgres://u@h/db?options=${encodeURIComponent(o)}`, 'tfp1:z', {}, ev().events), o).toThrow(/options/);
      expect(() => buildProtocolConnectionConfig('postgres://u@h/db', 'tfp1:z', { PGOPTIONS: o }, ev().events), `PGOPTIONS ${o}`).toThrow(/options/);
    }
    const viaEnv = buildProtocolConnectionConfig('postgres://u@h/db', 'tfp1:z', { PGOPTIONS: '-c search_path=x' }, ev().events);
    expect(viaEnv.options).toBe('-c search_path=x');
    const viaUrl = buildProtocolConnectionConfig('postgres://u@h/db?options=-c%20search_path%3Dy', 'tfp1:z', { PGOPTIONS: '-c search_path=x' }, ev().events);
    expect(viaUrl.options).toBe('-c search_path=y');
  });
  it('forma socket: db e encoding aceitos', () => {
    const cfg = buildProtocolConnectionConfig('socket:/var/run/postgresql?db=x&encoding=UTF8', 'tfp1:z', {}, ev().events);
    expect([cfg.database, cfg.client_encoding]).toEqual(['x', 'UTF8']);
  });
});

describe('M2B-init — consulta de inicialização e identidade (de TY3 (m6), (m7), (m17))', () => {
  const row = (over: Partial<InitRow> = {}): InitRow => ({ pid: 10, bs: '2026-01-01 00:00:00.000001+00', app: 'tfp1:a', ta: 'on', iso: 'read committed', ro: 'off',
    ist: '0', ist_unit: 'ms', rec: false, su: 'r', cu: 'r', cmm: 'notice', ...over });
  const cond = (rows: InitRow[], pid = 10) => { try { checkIdentity(rows, pid, 'tfp1:a'); return 'ok'; } catch (e) { return (e as IdentityMismatch).condition; } };
  it('condições (i) a (vi) e leitura inconclusiva', () => {
    expect(cond([row()])).toBe('ok');
    expect(cond([row()], 11)).toBe('i_pid');
    expect(cond([])).toBe('ii_rows');
    expect(cond([row(), row()])).toBe('ii_rows');
    expect(cond([row({ app: 'tfp1:b' })])).toBe('iii_app');
    expect(cond([row({ ta: 'off' })])).toBe('iv_track_activities');
    expect(cond([row({ rec: true })])).toBe('v_recovery');
    expect(cond([row({ cu: 'outra' })])).toBe('vi_role_or_idle_session');
    expect(cond([row({ ist: '10000' })])).toBe('vi_role_or_idle_session');
    expect(cond([row({ ist: '120000' })])).toBe('ok');
    expect(cond([row({ ist: '70000' })])).toBe('ok');
    expect(cond([row({ ist_unit: 's' })])).toBe('vi_role_or_idle_session');
    expect(cond([row({ ist: null })])).toBe('vi_role_or_idle_session');
    expect(cond([row({ rec: null as unknown as boolean })])).toBe('unreadable');
    expect(cond([row({ iso: null as unknown as string })])).toBe('unreadable');
    expect(cond([row({ bs: '2026-01-01T00:00:00.000Z' })])).toBe('unreadable');
  });

  it('role hostil: padrões serializable e read_only aceitos com diagnóstico (≤ 1/min); bs em formato fixo, comparável por valor', async () => {
    const cap = captureEvents();
    const clock = new ManualClock();
    const diag = new InitDiagnostics(clock.time, cap.events);
    const c = await roleClient(ROLES.hostile, 'tfp1:m2b-init'); cleanups.push(() => c.end());
    const id = await runInitQuery(c, 'tfp1:m2b-init', 1000, diag, cap.events);
    expect(id.bs).toMatch(BS_FORMAT);
    expect(identityOf(c)).toBe(id);
    const ev = cap.named('worker.tx_default_unexpected');
    expect(ev).toHaveLength(1);
    expect([ev[0].fields.transaction_isolation, ev[0].fields.transaction_read_only]).toEqual(['serializable', 'on']);
    await runInitQuery(c, 'tfp1:m2b-init', 1000, diag, cap.events);
    expect(cap.named('worker.tx_default_unexpected')).toHaveLength(1);
    const fromDate = (await c.query('SELECT backend_start AS b FROM pg_stat_activity WHERE pid = pg_backend_pid()')).rows[0].b as Date;
    expect(fromDate.toISOString()).not.toMatch(BS_FORMAT); // Date perde os microssegundos e usa 'Z'
    await c.query("SET TimeZone = 'America/Sao_Paulo'");
    await c.query("SET DateStyle = 'SQL, DMY'");
    expect((await c.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz', [id.pid, id.bs])).rows[0].n).toBe(1);
    const asText = (await c.query('SELECT backend_start::text AS t FROM pg_stat_activity WHERE pid = pg_backend_pid()')).rows[0].t;
    expect(asText).not.toMatch(BS_FORMAT);
  });

  it('application_name diferente do esperado → worker.identity_mismatch (iii)', async () => {
    const cap = captureEvents();
    const c = await roleClient(ROLES.hostile, 'tfp1:m2b-other'); cleanups.push(() => c.end());
    await expect(runInitQuery(c, 'tfp1:m2b-expected', 1000, new InitDiagnostics(new ManualClock().time, cap.events), cap.events)).rejects.toMatchObject({ condition: 'iii_app' });
    expect(cap.named('worker.identity_mismatch')[0].fields.condition).toBe('iii_app');
  });

  it('processID do BackendKeyData diferente do pid (simula PgBouncer) → condição (i)', async () => {
    const proxy = await startPgProxy(testDbTarget(), {
      onServerMessage: (_c, m) => { if (m.type === 'K') { const b = Buffer.from(m.bytes); b.writeInt32BE(b.readInt32BE(5) + 1, 5); return [b]; } return [m.bytes]; },
    });
    cleanups.push(() => proxy.close());
    const cfg = buildProtocolConnectionConfig(protocolUrl(ROLES.hostile, proxy), 'tfp1:m2b-pgb', {}, captureEvents().events);
    const d = new DedicatedClient(cfg, 1000, 'verify', captureEvents().events);
    await expect(d.open(1000, new InitDiagnostics(new ManualClock().time, captureEvents().events))).rejects.toMatchObject({ condition: 'i_pid' });
    expect(d.valid).toBe(false);
  });
});

describe('M2B-pool — pool do protocolo (de TY3 (m16), (m17))', () => {
  it('max 8, connectionTimeoutMillis = CA, onConnect com a consulta de inicialização, pool.on(error), nome efetivo de 31 bytes', async () => {
    const p = smallParams();
    const cap = captureEvents();
    const app = appNameOf(generateWorkerId());
    const diag = new InitDiagnostics(new ManualClock().time, cap.events);
    const cfg = buildProtocolConnectionConfig(protocolUrl(), app, {}, cap.events);
    const pool = createProtocolPool(cfg, p, { onConnect: async (c) => { await runInitQuery(c, app, p.lockTimeoutMs, diag, cap.events); }, events: cap.events });
    cleanups.push(() => pool.end());
    const opts = (pool as unknown as { options: Record<string, unknown> }).options;
    expect([opts.max, opts.connectionTimeoutMillis, opts.connectionString, opts.statement_timeout, opts.query_timeout]).toEqual([PROTOCOL_POOL_MAX, 500, undefined, undefined, undefined]);
    expect(pool.listenerCount('error')).toBe(1);
    const c = await pool.connect();
    try {
      expect(identityOf(c)!.appName).toBe(app);
      expect((await c.query("SELECT current_setting('application_name') AS a, octet_length(current_setting('application_name')) AS n")).rows[0]).toEqual({ a: app, n: 31 });
      expect((await c.query("SELECT current_setting('statement_timeout') AS s, current_setting('lock_timeout') AS l")).rows[0]).toEqual({ s: '0', l: '0' });
    } finally { c.release(); }
    pool.emit('error', Object.assign(new Error('x'), { code: '57P01' }), c);
    expect(cap.named('worker.protocol_pool_error')[0].fields.sqlstate).toBe('57P01');
  });

  it('consulta de inicialização retida pelo proxy: onConnect falha em LT, cliente destruído, vaga liberada', async () => {
    const proxy = await startPgProxy(testDbTarget(), {
      onClientMessage: async (_c, _m, text) => { if (text?.startsWith('SELECT pg_backend_pid()')) await new Promise((r) => setTimeout(r, 1500)); return 'pass' as const; },
    });
    cleanups.push(() => proxy.close());
    const p = smallParams();
    const cap = captureEvents();
    const app = appNameOf(generateWorkerId());
    const diag = new InitDiagnostics(new ManualClock().time, cap.events);
    const pool = createProtocolPool(buildProtocolConnectionConfig(protocolUrl(ROLES.hostile, proxy), app, {}, cap.events), p,
      { onConnect: async (c) => { await runInitQuery(c, app, p.lockTimeoutMs, diag, cap.events); }, events: cap.events });
    cleanups.push(() => pool.end());
    const t0 = Date.now();
    await expect(pool.connect()).rejects.toThrow(/timeout/i);
    expect(Date.now() - t0).toBeLessThan(1400);
    expect(pool.totalCount).toBe(0);
  });

  it('criação presa (proxy aceita TCP sem responder): encerrada em CA, vaga liberada', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onConnection: () => new Promise(() => {}) });
    cleanups.push(() => proxy.close());
    const p = smallParams();
    const cap = captureEvents();
    const pool = createProtocolPool(buildProtocolConnectionConfig(protocolUrl(ROLES.hostile, proxy), 'tfp1:m2b-stuck', {}, cap.events), p,
      { onConnect: async () => {}, events: cap.events });
    cleanups.push(() => pool.end());
    const t0 = Date.now();
    await expect(pool.connect()).rejects.toThrow(/timeout/i);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(pool.totalCount).toBe(0);
  });
});

describe('M2B-dedicated — ciclo de vida dos Client dedicados (de TY3 (m18))', () => {
  const diag = () => new InitDiagnostics(new ManualClock().time, captureEvents().events);
  const cfg = (app: string, via?: { port: number }) => buildProtocolConnectionConfig(protocolUrl(ROLES.hostile, via), app, {}, captureEvents().events);

  it('marca de papel autotest não enumerável, só no papel autotest', async () => {
    const a = new DedicatedClient(cfg('tfp1:m2b-mark'), 1000, 'autotest', captureEvents().events);
    const s = new DedicatedClient(cfg('tfp1:m2b-mark'), 1000, 'sweep', captureEvents().events);
    expect((a.client as unknown as Record<symbol, unknown>)[PROTOCOL_ROLE]).toBe('autotest');
    expect(Object.keys(a.client)).not.toContain(PROTOCOL_ROLE.toString());
    expect(Object.getOwnPropertyDescriptor(a.client, PROTOCOL_ROLE)!.enumerable).toBe(false);
    expect((s.client as unknown as Record<symbol, unknown>)[PROTOCOL_ROLE]).toBeUndefined();
  });

  it('sessão ociosa terminada por outra sessão: o processo não cai, a conexão fica inválida e recusa consultas', async () => {
    const d = new DedicatedClient(cfg('tfp1:m2b-term'), 1000, 'sweep', captureEvents().events);
    const id = await d.open(1000, diag());
    const killer = await roleClient(ROLES.hostile, 'tf_test_killer'); cleanups.push(() => killer.end());
    await killer.query('SELECT pg_terminate_backend($1)', [id.pid]);
    for (let i = 0; i < 50 && d.valid; i++) await new Promise((r) => setTimeout(r, 20));
    expect(d.valid).toBe(false);
    await expect(d.query('SELECT 1', [], 500)).rejects.toThrow(/indisponível/);
  });

  it('estouro de query_timeout: destruição imediata e nenhuma consulta posterior na mesma conexão', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, text) => { if (text === 'SELECT 2') await new Promise((r) => setTimeout(r, 2000)); return 'pass' as const; } });
    cleanups.push(() => proxy.close());
    const d = new DedicatedClient(cfg('tfp1:m2b-qt', proxy), 1000, 'sweep', captureEvents().events);
    await d.open(1000, diag());
    await expect(d.query('SELECT 2', [], 200)).rejects.toThrow(/timeout/i);
    expect(d.valid).toBe(false);
    expect(d.lossReason).toBe('query_timeout');
    await expect(d.query('SELECT 3', [], 200)).rejects.toThrow(/indisponível/);
    expect(proxy.clientQueries()).not.toContain('SELECT 3');
  });

  it('consulta só sem consulta ativa', async () => {
    const d = new DedicatedClient(cfg('tfp1:m2b-busy'), 1000, 'verify', captureEvents().events);
    await d.open(1000, diag()); cleanups.push(() => d.destroy());
    const first = d.query('SELECT pg_sleep(0.2)', [], 2000);
    expect(d.busy).toBe(true);
    await expect(d.query('SELECT 1', [], 500)).rejects.toThrow(/indisponível/);
    await first;
    expect((await d.query<{ n: number }>('SELECT 1 AS n', [], 500)).rows[0].n).toBe(1);
  });

  it('classificação de perda de conexão', () => {
    expect(isConnectionLossError({ code: '08006' })).toBe(true);
    expect(isConnectionLossError({ code: '57P05' })).toBe(true);
    expect(isConnectionLossError({ code: 'XX000', severity: 'FATAL' })).toBe(true);
    expect(isConnectionLossError({ message: 'Connection terminated unexpectedly' })).toBe(true);
    expect(isConnectionLossError({ code: '42601', severity: 'ERROR' })).toBe(false);
    expect(isConnectionLossError(null)).toBe(false);
  });

  it('CancelRequest: entregue cancela a consulta; erro de socket conta como não enviado, sem derrubar o processo', async () => {
    const c = cfg('tfp1:m2b-cancel');
    const victim = await roleClient(ROLES.hostile, 'tfp1:m2b-cancel'); cleanups.push(() => victim.end());
    const pid = (victim as unknown as { processID: number }).processID;
    const key = (victim as unknown as { secretKey: number }).secretKey;
    const running = victim.query('SELECT pg_sleep(5)').then(() => 'ok', (e) => e.code);
    await new Promise((r) => setTimeout(r, 100));
    expect(await sendCancelRequest(c, pid, key, 1000)).toBe(true);
    expect(await running).toBe('57014');
    expect(await sendCancelRequest({ ...c, port: 1 }, pid, key, 1000)).toBe(false);
  });
});

describe('M2B-parity — paridade entre db/pool.ts e o pool do protocolo', () => {
  it('mesma role e search_path → aceita; search_path, session_user ou SET ROLE divergentes → violação', async () => {
    const { checkParity } = await import('../src/worker/parity.js');
    const proto = createProtocolPool(buildProtocolConnectionConfig(protocolUrl(), 'tfp1:m2b-parity', {}, captureEvents().events), smallParams(),
      { onConnect: async () => {}, events: captureEvents().events });
    const same = new pg.Pool({ connectionString: protocolUrl(), application_name: 'tf_app_like' });
    const otherPath = new pg.Pool({ connectionString: protocolUrl(), application_name: 'tf_app_like', options: '-c search_path=pg_catalog' });
    const otherUser = new pg.Pool({ connectionString: process.env.DATABASE_URL, application_name: 'tf_app_like' });
    cleanups.push(() => proto.end(), () => same.end(), () => otherPath.end(), () => otherUser.end());
    await checkParity(same, proto, 1000);
    await expect(checkParity(otherPath, proto, 1000)).rejects.toThrow(/search_path/);
    await expect(checkParity(otherUser, proto, 1000)).rejects.toThrow(/session_user/);
    const setRole = { query: async (q: pg.QueryConfig) => { const c = await otherUser.connect(); try { await c.query(`SET ROLE ${ROLES.admin}`); return await c.query(q); } finally { await c.query('RESET ROLE').catch(() => {}); c.release(); } } };
    await expect(checkParity(setRole as never, proto, 1000)).rejects.toThrow(/current_user diferente/);
  });
});
