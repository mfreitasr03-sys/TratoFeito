/**
 * Infraestrutura de teste da S0.2 (PR 2a). Testa a própria infraestrutura: roles e credenciais (V3622-01),
 * privilégios depois da recriação do schema (V3622-02), registro com *triggers* e regra do marco (R3),
 * registro do R1 e relógio injetado dos TPG (V3622-05 e N1). Não testa protocolo: ele ainda não existe (PR 2b/2c).
 */
import net from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it, vi } from 'vitest';
import { acquireClusterLock, AUDITED_TABLES, AUDITED_TABLES_FROM_016, deactivateLoginRoles, ensureRole, provisionRoles, ROLES, scramVerifier } from './support/s02-provision.js';
import { adminClient, auditAfter, fixtureClient, fixtureLeaks, roleClient, writeMarker, FIXTURE_APP } from './support/s02-db.js';
import { evaluateR1, installPgRecorder, PROTOCOL_ROLE, splitStatements, type QueryRecord } from './support/pg-recorder.js';
import { ManualClock, macrotaskTurn, realSetImmediate, signal } from './support/manual-clock.js';
import { systemClock } from '../src/shared/clock.js';

const ALL = [ROLES.admin, ROLES.hostile, ROLES.diag];
const MODE_A = 'BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE';
let admin: pg.Client;
let db: string;

beforeAll(async () => {
  admin = await adminClient();
  db = inject('s02').database;
});
afterAll(async () => {
  await admin.query("DELETE FROM jobs WHERE type LIKE 't.s02infra%'");
  await admin.end();
});

const settings = async (role: string) => (await admin.query(
  `SELECT d.datname, s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
     LEFT JOIN pg_database d ON d.oid = s.setdatabase
    WHERE r.rolname = $1 AND (s.setdatabase = 0 OR d.datname = current_database())`, [role])).rows as { datname: string | null; setconfig: string[] }[];

describe('S0.2 PR 2a — roles e credenciais (V3622-01)', () => {
  it('as três roles existem sem atributo privilegiado; só hostile e diag têm LOGIN', async () => {
    const r = (await admin.query(`SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
      FROM pg_roles WHERE rolname = ANY($1) ORDER BY rolname`, [ALL])).rows;
    expect(r.map((x) => x.rolname)).toEqual([...ALL].sort());
    for (const x of r) {
      expect([x.rolsuper, x.rolcreaterole, x.rolcreatedb, x.rolreplication, x.rolbypassrls]).toEqual([false, false, false, false, false]);
      expect(x.rolcanlogin).toBe(x.rolname !== ROLES.admin);
    }
  });

  it('tf_test_admin não aceita login direto: com senha válida, o servidor recusa por NOLOGIN (28000), e não por autenticação', async () => {
    // PR2A-04: uma senha temporária só neste caso faz a autenticação passar, para que a recusa venha do NOLOGIN.
    const tmp = 'tmp-' + Math.random().toString(36).slice(2);
    await admin.query(`ALTER ROLE ${ROLES.admin} PASSWORD '${scramVerifier(tmp)}'`);
    try {
      const u = new URL(process.env.DATABASE_URL!);
      const c = new pg.Client({ host: u.hostname, port: Number(u.port || 5432), database: db, user: ROLES.admin, password: tmp });
      const err = await c.connect().then(() => null, (e) => e);
      await c.end().catch(() => {});
      expect(err).toMatchObject({ code: '28000' });
      expect(String(err.message)).toMatch(/not permitted to log in/);
    } finally {
      await admin.query(`ALTER ROLE ${ROLES.admin} PASSWORD NULL`);
    }
  });

  it('senha só como verificador SCRAM: login com a senha entregue funciona; a senha nunca aparece em texto no servidor', async () => {
    const pwd = inject('s02').loginPassword;
    const v = scramVerifier(pwd);
    expect(v).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(v).not.toContain(pwd);
    // a senha nunca é enviada em consulta (nem como parâmetro, que o log_statement registraria); só a autenticação SCRAM a usa
    const h = await roleClient(ROLES.hostile, 'tfp1:s02infra-scram');
    await h.end();
  });

  it('padrões hostis só em tf_proto_hostile; tf_proto_diag e tf_test_admin sem nenhuma configuração', async () => {
    const h = await settings(ROLES.hostile);
    expect(h).toHaveLength(1);
    expect(h[0].datname).toBe(db);
    expect([...h[0].setconfig].sort()).toEqual(['default_transaction_isolation=serializable', 'default_transaction_read_only=on']);
    expect(await settings(ROLES.diag)).toEqual([]);
    expect(await settings(ROLES.admin)).toEqual([]);
  });

  it('conexões com LOGIN: session_user = current_user; padrões efetivos hostis só na hostil', async () => {
    const q = `SELECT session_user AS s, current_user AS u, current_setting('default_transaction_read_only') AS ro,
      current_setting('default_transaction_isolation') AS iso, current_setting('application_name') AS app`;
    const h = await roleClient(ROLES.hostile, 'tfp1:s02infra-hostile');
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-diag');
    try {
      const rh = (await h.query(q)).rows[0];
      const rd = (await d.query(q)).rows[0];
      expect([rh.s, rh.u, rh.ro, rh.iso, rh.app]).toEqual([ROLES.hostile, ROLES.hostile, 'on', 'serializable', 'tfp1:s02infra-hostile']);
      expect([rd.s, rd.u, rd.ro]).toEqual([ROLES.diag, ROLES.diag, 'off']);
      expect(rd.iso).not.toBe('serializable');
    } finally {
      await h.end();
      await d.end();
    }
  });

  it('(m19)(n), mecanismo: SET client_min_messages em tf_proto_diag vale na conexão nova; RESET remove a linha', async () => {
    try {
      await admin.query(`ALTER ROLE ${ROLES.diag} IN DATABASE "${db}" SET client_min_messages = 'error'`);
      const d = await roleClient(ROLES.diag, 'tfp1:s02infra-diag-n');
      try {
        expect((await d.query(`SELECT current_setting('client_min_messages') AS v`)).rows[0].v).toBe('error');
      } finally { await d.end(); }
    } finally {
      await admin.query(`ALTER ROLE ${ROLES.diag} IN DATABASE "${db}" RESET client_min_messages`);
    }
    const n = (await admin.query(`SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
      JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2`, [ROLES.diag, db])).rows[0].n;
    expect(n).toBe(0);
  });

  it('fixture: SET ROLE tf_test_admin pela credencial administrativa', async () => {
    const f = await fixtureClient();
    try {
      const r = (await f.query(`SELECT session_user AS s, current_user AS u, current_setting('application_name') AS app`)).rows[0];
      expect(r.u).toBe(ROLES.admin);
      expect(r.s).not.toBe(ROLES.admin);
      expect(r.app).toBe(FIXTURE_APP);
    } finally { await f.end(); }
  });
});

describe('S0.2 PR 2a — privilégios depois da recriação do schema (V3622-02)', () => {
  it('USAGE no schema public para as três roles', async () => {
    for (const r of ALL) expect((await admin.query(`SELECT has_schema_privilege($1, 'public', 'USAGE') AS ok`, [r])).rows[0].ok).toBe(true);
  });

  it('SELECT/INSERT/UPDATE/DELETE em toda tabela de public; no registro, só INSERT', async () => {
    const tables = (await admin.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)).rows.map((x) => x.tablename as string);
    expect(tables.length).toBeGreaterThan(40);
    for (const r of ALL) {
      for (const t of tables) {
        const p = (await admin.query(`SELECT has_table_privilege($1, $2, 'SELECT') AS s, has_table_privilege($1, $2, 'INSERT') AS i,
          has_table_privilege($1, $2, 'UPDATE') AS u, has_table_privilege($1, $2, 'DELETE') AS d`, [r, `public.${t}`])).rows[0];
        const exp = t === 'test_write_audit' ? [false, false, false, false] : [true, true, true, true];
        expect([p.s, p.i, p.u, p.d], `${r} em ${t}`).toEqual(exp);
      }
    }
  });

  it('registro: INSERT só nas colunas gravadas pelo trigger; colunas de identidade, seq e instante não são graváveis (PR2A-09)', async () => {
    const writable = ['application_name', 'transaction_isolation', 'transaction_read_only', 'client_min_messages',
      'idle_in_transaction_session_timeout', 'table_name', 'operation'];
    const fixed = ['seq', 'at', 'session_role', 'current_role_name', 'backend_pid'];
    for (const r of ALL) {
      for (const col of writable) expect((await admin.query(`SELECT has_column_privilege($1, 'public.test_write_audit', $2, 'INSERT') AS ok`, [r, col])).rows[0].ok, `${r}.${col}`).toBe(true);
      for (const col of fixed) expect((await admin.query(`SELECT has_column_privilege($1, 'public.test_write_audit', $2, 'INSERT') AS ok`, [r, col])).rows[0].ok, `${r}.${col}`).toBe(false);
    }
    const h = await roleClient(ROLES.hostile, 'tfp1:s02infra-forge');
    try {
      await h.query(MODE_A);
      await expect(h.query(`INSERT INTO public.test_write_audit (session_role, table_name, operation) VALUES ('forjado', 'jobs', 'INSERT')`)).rejects.toMatchObject({ code: '42501' });
      await h.query('ROLLBACK');
    } finally { await h.end(); }
  });

  it('USAGE em toda sequência de public; EXECUTE na função do registro', async () => {
    const seqs = (await admin.query(`SELECT sequencename FROM pg_sequences WHERE schemaname = 'public'`)).rows.map((x) => x.sequencename as string);
    expect(seqs).toContain('test_write_audit_seq_seq');
    for (const r of ALL) {
      for (const s of seqs) expect((await admin.query(`SELECT has_sequence_privilege($1, $2, 'USAGE') AS ok`, [r, `public.${s}`])).rows[0].ok, `${r} em ${s}`).toBe(true);
      expect((await admin.query(`SELECT has_function_privilege($1, 'public.tf_test_record_write()', 'EXECUTE') AS ok`, [r])).rows[0].ok).toBe(true);
    }
  });

  it('a role hostil não lê o registro', async () => {
    const h = await roleClient(ROLES.hostile, 'tfp1:s02infra-read');
    try {
      await expect(h.query('SELECT 1 FROM public.test_write_audit LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    } finally { await h.end(); }
  });
});

describe('S0.2 PR 2a — registro por triggers e regra do marco (R3)', () => {
  it('trigger em toda tabela existente da lista; SECURITY INVOKER; só as da 016 podem faltar, e só se não existirem', async () => {
    const audited = inject('s02').auditedTables;
    const existing = new Set((await admin.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`, [AUDITED_TABLES as unknown as string[]])).rows.map((x) => x.tablename));
    for (const t of AUDITED_TABLES) {
      if (!existing.has(t)) { expect(AUDITED_TABLES_FROM_016 as readonly string[]).toContain(t); continue; }
      expect(audited).toContain(t);
      const n = (await admin.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = 'tf_test_write_audit' AND NOT tgisinternal`, [`public.${t}`])).rows[0].n;
      expect(n, t).toBe(1);
    }
    expect((await admin.query(`SELECT prosecdef FROM pg_proc WHERE proname = 'tf_test_record_write'`)).rows[0].prosecdef).toBe(false);
  });

  it('escrita hostil: fora de transação falha (somente leitura); no modo A registra a role, o app e read committed; sem ISOLATION fica serializable', async () => {
    const h = await roleClient(ROLES.hostile, 'tfp1:s02infra-write');
    try {
      const marker = await writeMarker(admin);
      await expect(h.query("INSERT INTO jobs (type) VALUES ('t.s02infra.autocommit')")).rejects.toMatchObject({ code: '25006' });
      await h.query(MODE_A);
      await h.query("INSERT INTO jobs (type) VALUES ('t.s02infra.a')");
      await h.query('COMMIT');
      await h.query('BEGIN READ WRITE');
      await h.query("UPDATE jobs SET last_error = 'x' WHERE type = 't.s02infra.a'");
      await h.query('COMMIT');
      const rows = await auditAfter(admin, marker);
      expect(rows.map((r) => [r.table_name, r.operation, r.session_role, r.current_role_name, r.application_name, r.transaction_isolation, r.transaction_read_only])).toEqual([
        ['jobs', 'INSERT', ROLES.hostile, ROLES.hostile, 'tfp1:s02infra-write', 'read committed', 'off'],
        ['jobs', 'UPDATE', ROLES.hostile, ROLES.hostile, 'tfp1:s02infra-write', 'serializable', 'off'],
      ]);
      expect(fixtureLeaks(rows)).toEqual([]);
    } finally { await h.end(); }
  });

  it('marco por seq: preparação da fixture antes do marco não conta; escrita da fixture depois do marco é detectada', async () => {
    const f = await fixtureClient();
    await f.query("INSERT INTO jobs (type) VALUES ('t.s02infra.fixture')");
    await f.end();
    const marker = await writeMarker(admin);
    expect(fixtureLeaks(await auditAfter(admin, marker))).toEqual([]);
    const late = await fixtureClient();
    try { await late.query("DELETE FROM jobs WHERE type = 't.s02infra.fixture'"); } finally { await late.end(); }
    const leaks = fixtureLeaks(await auditAfter(admin, marker));
    expect(leaks).toHaveLength(1);
    expect([leaks[0].current_role_name, leaks[0].application_name, leaks[0].operation]).toEqual([ROLES.admin, FIXTURE_APP, 'DELETE']);
  });

  it('regra do marco: escrita com application_name de fixture, mesmo sem a role, é detectada', async () => {
    const marker = await writeMarker(admin);
    const sneaky = await adminClient(FIXTURE_APP); // credencial administrativa, sem SET ROLE
    try { await sneaky.query("INSERT INTO jobs (type) VALUES ('t.s02infra.sneaky')"); } finally { await sneaky.end(); }
    const leaks = fixtureLeaks(await auditAfter(admin, marker));
    expect(leaks).toHaveLength(1);
    expect(leaks[0].current_role_name).not.toBe(ROLES.admin);
    expect(leaks[0].application_name).toBe(FIXTURE_APP);
  });
});

describe('S0.2 PR 2a — registro do R1 (infraestrutura)', () => {
  it('tokenizador: ; fora de aspas, dollar-quoting e comentários', () => {
    expect(splitStatements(`${MODE_A}; SET LOCAL statement_timeout='30s'; SELECT ';' AS a, $x$;$x$ -- ;\n; /* ; */ SELECT "a;b"`))
      .toEqual([MODE_A, "SET LOCAL statement_timeout='30s'", "SELECT ';' AS a, $x$;$x$", 'SELECT "a;b"']);
  });

  it('registra app, instruções, estado da transação depois da resposta, pipeline e marca de papel; desinstala', async () => {
    const origQuery = pg.Client.prototype.query;
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-r1');
    try {
      (d as any)[PROTOCOL_ROLE] = 'autotest';
      await d.query(`${MODE_A}; SET LOCAL client_min_messages='warning'`);
      await d.query('SELECT 1');
      await d.query('COMMIT');
    } finally {
      await d.end();
      rec.uninstall();
    }
    expect(pg.Client.prototype.query).toBe(origQuery);
    const mine = rec.queries.filter((q) => q.client.client === d);
    expect(mine.map((q) => [q.statements.length, q.txStatusAfter])).toEqual([[2, 'T'], [1, 'T'], [1, 'I']]);
    expect(mine[0].statements[0]).toBe(MODE_A);
    const cr = mine[0].client;
    expect([cr.applicationName, cr.pipeline, rec.isAutotest(cr)]).toEqual(['tfp1:s02infra-r1', false, true]);
  });
});

describe('S0.2 PR 2a — relógio injetado dos TPG (V3622-05 e N1)', () => {
  it('advanceTime move o tempo sem disparar temporizadores; runDueTimers dispara só os vencidos, em ordem', () => {
    const c = new ManualClock(1000);
    const fired: string[] = [];
    c.timers.setTimer(50, () => fired.push('b'));
    c.timers.setTimer(10, () => fired.push('a'));
    const h = c.timers.setTimer(10, () => fired.push('cancelado'));
    c.timers.clearTimer(h);
    c.advanceTime(60_000);
    expect(c.time.now()).toBe(61_000);
    expect(fired).toEqual([]);
    expect(c.runDueTimers()).toBe(2);
    expect(fired).toEqual(['a', 'b']);
    expect(c.pendingDue()).toEqual([]);
  });

  it('não substitui setImmediate, nextTick nem queueMicrotask; o relógio de produção delega aos globais', async () => {
    // PR2A-10: fake timers ligados ANTES do caso também são detectados
    expect(vi.isFakeTimers()).toBe(false);
    expect(globalThis.setImmediate).toBe(realSetImmediate);
    const before = [globalThis.setImmediate, process.nextTick, globalThis.queueMicrotask];
    const c = new ManualClock();
    c.timers.setTimer(0, () => {});
    await macrotaskTurn();
    await new Promise<void>((r) => process.nextTick(r));
    expect([globalThis.setImmediate, process.nextTick, globalThis.queueMicrotask]).toEqual(before);
    const t0 = Date.now();
    expect(Math.abs(systemClock.time.now() - t0)).toBeLessThan(1000);
    await new Promise<void>((r) => systemClock.timers.setTimer(1, r));
  });

  it('macrotaskTurn espera uma volta de macrotarefa real: roda depois das microtarefas pendentes e de um setImmediate anterior', async () => {
    const order: string[] = [];
    setImmediate(() => order.push('immediate-anterior'));
    let p: Promise<void> = Promise.resolve();
    for (let i = 0; i < 100; i++) p = p.then(() => {});
    void p.then(() => order.push('microtarefas'));
    await macrotaskTurn();
    order.push('depois');
    expect(order).toEqual(['microtarefas', 'immediate-anterior', 'depois']);
  });

  it('atraso como o setTimeout do Node (negativo, zero ou não finito vira 1 ms); limite exato de disparos não lança (PR2A-11)', () => {
    const c = new ManualClock(0);
    const fired: number[] = [];
    for (const d of [-5, 0, Number.NaN]) c.timers.setTimer(d, () => fired.push(d));
    expect(c.pendingDue()).toEqual([1, 1, 1]);
    c.advanceTime(1);
    expect(c.runDueTimers(3)).toBe(3);
    c.timers.setTimer(1, () => {}); c.timers.setTimer(1, () => {});
    c.advanceTime(1);
    expect(() => c.runDueTimers(1)).toThrow(/limite/);
  });

  // Teste de SUPORTE (PR2A-10): prova a semântica de microtarefa/macrotarefa em que o TPG4 se apoia,
  // não o determinismo de um controlador (que só existirá no PR 2b).
  it('suporte do TPG4 (gatilho → triggerDone → uma macrotarefa → leitura) é determinística em 200 repetições, sem disparo de temporizadores', async () => {
    for (let k = 0; k < 200; k++) {
      const clock = new ManualClock();
      clock.advanceTime(61_000); // avanço ANTES de montar o estado inicial (regra do TPG4)
      let probeFired = 0;
      clock.timers.setTimer(0, () => { probeFired++; }); // temporizador vencido que NÃO pode disparar sozinho
      const log: string[] = [];
      const done = signal();
      // estado inicial montado; a partir daqui, nenhum advanceTime/runDueTimers até a leitura
      queueMicrotask(() => { log.push('gatilho'); done.resolve(); });
      log.push('captura');
      await done.promise;
      await macrotaskTurn();
      log.push('leitura');
      expect(log).toEqual(['captura', 'gatilho', 'leitura']);
      expect(probeFired).toBe(0);
      expect(clock.pendingDue()).toHaveLength(1);
    }
  });
});

/**
 * Proxy TCP de teste que entrega o ReadyForQuery ('Z') que vem depois de um ErrorResponse ('E') num pedaço TCP
 * separado e atrasado: reproduz o caso em que o erro chega ao cliente antes do estado da transação (PR2A-01).
 */
async function splitErrorProxy(delayMs = 40, opts: { dropZAfterE?: boolean } = {}): Promise<{ port: number; close: () => Promise<void>; delayedZ: () => number; cut: () => void }> {
  const u = new URL(process.env.DATABASE_URL!);
  let delayed = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    const upstream = net.connect(Number(u.port || 5432), u.hostname);
    client.pipe(upstream);
    let buf = Buffer.alloc(0);
    let lastType = '';
    let chain = Promise.resolve();
    upstream.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const msgs: { type: string; bytes: Buffer }[] = [];
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length < 1 + len) break;
        msgs.push({ type: String.fromCharCode(buf[0]), bytes: buf.subarray(0, 1 + len) });
        buf = buf.subarray(1 + len);
      }
      for (const m of msgs) {
        if (opts.dropZAfterE && m.type === 'Z' && lastType === 'E') {
          // ErrorResponse entregue; o ReadyForQuery nunca chega: o proxy fecha as duas pontas
          chain = chain.then(() => { client.destroy(); upstream.destroy(); });
          lastType = m.type;
          continue;
        }
        const hold = m.type === 'Z' && lastType === 'E';
        lastType = m.type;
        chain = chain.then(() => (hold ? new Promise<void>((r) => { delayed++; setTimeout(r, delayMs); }) : undefined)).then(() => { client.write(m.bytes); });
      }
    });
    const done = () => { client.destroy(); upstream.destroy(); };
    upstream.on('error', done); client.on('error', done); upstream.on('close', done); client.on('close', done);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise((r) => server.close(() => r())),
    delayedZ: () => delayed,
    /** Fecha as conexões em curso sem enviar nada ao cliente (fechamento de socket sem ErrorResponse). */
    cut: () => { for (const c of sockets) c.destroy(); },
  };
}

describe('S0.2 PR 2a — registro do R1: estado da transação depois de erro (PR2A-01)', () => {
  const FAIL = 'SELECT 1/0';

  it('regressão: no pg 8.23.1, o callback de erro roda antes de o Client atualizar o estado (ordem que causou o PR2A-01)', async () => {
    expect((await import('pg/package.json', { with: { type: 'json' } })).default.version).toBe('8.23.1');
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-order');
    try {
      await d.query(MODE_A);
      let nextRfq!: Promise<unknown>;
      const insideCb = await new Promise<string>((resolve) => {
        d.query(FAIL, (err: unknown) => {
          expect(err).toBeInstanceOf(pg.DatabaseError);
          nextRfq = new Promise((r) => (d as any).connection.once('readyForQuery', r)); // ainda não chegou
          resolve((d as any).getTransactionStatus());
        });
      });
      expect(insideCb).toBe('T'); // estado ANTIGO: ler o Client no callback de erro daria 'T', não 'E'
      expect(((await nextRfq) as { status: string }).status).toBe('E'); // o servidor informa E no ReadyForQuery seguinte
      expect((d as any).getTransactionStatus()).toBe('E');
      await d.query('ROLLBACK');
    } finally { await d.end(); }
  });

  it('falha dentro de transação: desfecho error e estado E, por callback, promessa, protocolo estendido e config.callback', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-err');
    try {
      await d.query(MODE_A);
      await new Promise<void>((r) => d.query(FAIL, () => r()));
      await d.query('ROLLBACK');
      await d.query(MODE_A);
      await expect(d.query(FAIL)).rejects.toBeInstanceOf(pg.DatabaseError);
      await d.query('ROLLBACK');
      await d.query(MODE_A);
      await expect(d.query('SELECT $1::int / 0', [1])).rejects.toBeInstanceOf(pg.DatabaseError);
      await d.query('ROLLBACK');
      await d.query(MODE_A);
      await new Promise<void>((r) => d.query({ text: FAIL, callback: () => r() } as any));
      await d.query('ROLLBACK');
    } finally {
      await d.end();
      rec.uninstall();
    }
    const mine = rec.queries.filter((q) => q.client.client === d);
    const fails = mine.filter((q) => q.outcome === 'error');
    expect(fails).toHaveLength(4);
    for (const q of fails) expect([q.txStatusAfter, q.rfq], q.text).toEqual(['E', 'observed']);
    expect(mine.filter((q) => /^ROLLBACK/.test(q.text)).map((q) => q.txStatusAfter)).toEqual(['I', 'I', 'I', 'I']);
    expect(rec.unresolved()).toEqual([]);
  });

  it('erro e ReadyForQuery em pedaços TCP separados (proxy com atraso): o estado registrado continua E', async () => {
    const proxy = await splitErrorProxy();
    const rec = installPgRecorder();
    const cfg = { ...(await import('./support/s02-db.js')).roleClientConfig(ROLES.diag, 'tfp1:s02infra-split'), host: '127.0.0.1', port: proxy.port };
    const d = new pg.Client(cfg);
    try {
      await d.connect();
      await d.query(MODE_A);
      await expect(d.query(FAIL)).rejects.toBeInstanceOf(pg.DatabaseError);
      await new Promise<void>((r) => d.query(FAIL, () => r())); // em transação abortada: erro 25P02
      await d.query('ROLLBACK');
    } finally {
      await d.end();
      rec.uninstall();
      await proxy.close();
    }
    expect(proxy.delayedZ()).toBeGreaterThanOrEqual(2);
    const mine = rec.queries.filter((q) => q.client.client === d && q.outcome === 'error');
    expect(mine.map((q) => [(q.error as { code?: string }).code, q.txStatusAfter])).toEqual([['22012', 'E'], ['25P02', 'E']]);
    expect(rec.unresolved()).toEqual([]);
  });

  it('sucesso sem falso erro: BEGIN T, SELECT T, COMMIT I, autocommit I; erro fora de transação fica I', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-ok');
    try {
      await d.query(MODE_A);
      await d.query('SELECT 1');
      await d.query('COMMIT');
      await d.query('SELECT 2');
      await expect(d.query(FAIL)).rejects.toBeInstanceOf(pg.DatabaseError);
    } finally {
      await d.end();
      rec.uninstall();
    }
    const mine = rec.queries.filter((q) => q.client.client === d);
    expect(mine.map((q) => [q.outcome, q.txStatusAfter])).toEqual([['ok', 'T'], ['ok', 'T'], ['ok', 'I'], ['ok', 'I'], ['error', 'I']]);
    expect(mine.filter((q) => q.outcome === 'ok').every((q) => q.error === undefined)).toBe(true);
    expect(rec.unresolved()).toEqual([]);
  });

  it('recuperação: ROLLBACK TO SAVEPOINT volta a T; COMMIT encerra em I', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-sp');
    try {
      await d.query(MODE_A);
      await d.query('SAVEPOINT s');
      await expect(d.query(FAIL)).rejects.toBeInstanceOf(pg.DatabaseError);
      await d.query('ROLLBACK TO SAVEPOINT s');
      await d.query('COMMIT');
    } finally {
      await d.end();
      rec.uninstall();
    }
    const mine = rec.queries.filter((q) => q.client.client === d);
    expect(mine.map((q) => [q.outcome, q.txStatusAfter])).toEqual([['ok', 'T'], ['ok', 'T'], ['error', 'E'], ['ok', 'T'], ['ok', 'I']]);
  });

  it('sem ReadyForQuery (conexão encerrada no meio da consulta, cliente encerrado, submittable): estado null e não resolvida', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-kill');
    d.on('error', () => {});
    try {
      await d.query(MODE_A);
      const pid = (await d.query('SELECT pg_backend_pid() AS p')).rows[0].p;
      const slow = d.query('SELECT pg_sleep(5)').then(() => null, (e) => e);
      await new Promise((r) => setTimeout(r, 100));
      const killer = await roleClient(ROLES.diag, 'tfp1:s02infra-killer'); // mesma role: pode encerrar a sessão
      try { await killer.query('SELECT pg_terminate_backend($1)', [pid]); } finally { await killer.end(); }
      expect(await slow).toBeInstanceOf(Error);
      await expect(d.query('SELECT 1')).rejects.toThrow();
    } finally {
      await d.end().catch(() => {});
    }
    const e = await roleClient(ROLES.diag, 'tfp1:s02infra-sub');
    try {
      const sub = e.query(new pg.Query('SELECT 1') as any);
      await new Promise((r) => (sub as any).on('end', r));
    } finally {
      await e.end();
      rec.uninstall();
    }
    const killed = rec.queries.filter((q) => q.client.client === d).slice(-2);
    expect(killed.map((q) => [q.outcome, q.txStatusAfter, q.rfq])).toEqual([['error', null, 'none'], ['error', null, 'none']]);
    const un = rec.unresolved();
    expect(un).toEqual(expect.arrayContaining(killed));
    expect(un.some((q) => q.untracked === 'submittable')).toBe(true);
  });
});

describe('S0.2 PR 2a — concorrência das roles globais do cluster (PR2A-05)', () => {
  it('uma segunda execução no mesmo cluster falha na hora, com mensagem explícita, enquanto a suíte detém a trava', async () => {
    await expect(acquireClusterLock(process.env.DATABASE_URL!)).rejects.toThrow(/outra execução da suíte está em andamento neste cluster/);
  });

  it('role homônima com pertença a outra role é recusada, não reutilizada (PR2A-07)', async () => {
    const name = 'tf_test_member_probe';
    await admin.query(`DROP ROLE IF EXISTS ${name}`);
    await admin.query(`CREATE ROLE ${name} NOLOGIN`);
    try {
      await admin.query(`GRANT ${ROLES.admin} TO ${name}`);
      await expect(ensureRole(admin, name, false)).rejects.toThrow(/é membro de outra role; recusada/);
    } finally {
      await admin.query(`DROP ROLE IF EXISTS ${name}`);
    }
  });

  it('criação simultânea da mesma role por duas sessões: as duas terminam, e a role existe uma vez', async () => {
    const name = 'tf_test_race_probe';
    const a = await adminClient('tf_test_race_a');
    const b = await adminClient('tf_test_race_b');
    try {
      await admin.query(`DROP ROLE IF EXISTS ${name}`);
      for (let k = 0; k < 10; k++) {
        await admin.query(`DROP ROLE IF EXISTS ${name}`);
        await Promise.all([ensureRole(a, name, false), ensureRole(b, name, false)]);
        expect((await admin.query('SELECT count(*)::int AS n FROM pg_roles WHERE rolname = $1', [name])).rows[0].n).toBe(1);
      }
    } finally {
      await admin.query(`DROP ROLE IF EXISTS ${name}`);
      await a.end();
      await b.end();
    }
  });
});

// Por último: reprovisiona as roles (provisionRoles) e não pode mascarar as conferências do estado deixado pelo global-setup.
describe('S0.2 PR 2a — desativação das credenciais temporárias (PR2A-06)', () => {
  it('desativação das credenciais (teardown): NOLOGIN sem senha recusa o login; reprovisionar reativa', async () => {
    const pwd = inject('s02').loginPassword;
    await deactivateLoginRoles(admin);
    try {
      const err = await roleClient(ROLES.diag, 'tfp1:s02infra-off').then(async (c) => { await c.end(); return null; }, (e) => e);
      expect(err).not.toBeNull();
      const r = (await admin.query(`SELECT rolname, rolcanlogin FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1`, [[ROLES.hostile, ROLES.diag]])).rows;
      expect(r.map((x) => x.rolcanlogin)).toEqual([false, false]);
    } finally {
      await provisionRoles(admin, db, pwd);
    }
    const c = await roleClient(ROLES.diag, 'tfp1:s02infra-on');
    await c.end();
    expect(await settings(ROLES.diag)).toEqual([]);
    expect(await settings(ROLES.hostile)).toHaveLength(1);
  });
});

describe('S0.2 PR 2a — regra terminal do R1 (PR2A2-01)', () => {
  const SLOW = 'SELECT pg_sleep(5)';
  const proxied = async (app: string, proxy: { port: number }) => {
    const cfg = { ...(await import('./support/s02-db.js')).roleClientConfig(ROLES.diag, app), host: '127.0.0.1', port: proxy.port };
    const c = new pg.Client(cfg);
    c.on('error', () => {});
    await c.connect();
    return c;
  };
  const mine = (rec: ReturnType<typeof installPgRecorder>, c: pg.Client) => rec.queries.filter((q) => q.client.client === c);
  const evalOf = (rec: ReturnType<typeof installPgRecorder>, c: pg.Client) => evaluateR1(mine(rec, c));

  it('1. última consulta com a conexão DESTRUÍDA pelo cliente antes do ReadyForQuery: terminal, sem reprovação e sem estado', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-t1');
    d.on('error', () => {});
    try {
      await d.query(MODE_A);
      const slow = d.query(SLOW).then(() => null, (e) => e);
      await new Promise((r) => setTimeout(r, 100));
      (d as any).connection.stream.destroy(); // como o temporizador do envoltório que destrói a conexão
      expect(await slow).toBeInstanceOf(Error);
    } finally { await d.end().catch(() => {}); rec.uninstall(); }
    const ev = evalOf(rec, d);
    expect(ev.violations).toEqual([]);
    expect(ev.terminal.map((q) => [q.text, q.outcome, q.txStatusAfter, q.rfq, q.noneReason])).toEqual([[SLOW, 'error', null, 'none', 'ended']]);
    expect(ev.resolved.map((q) => q.txStatusAfter)).toEqual(['T']);
  });

  it('2. última consulta com a conexão FECHADA antes do ReadyForQuery (pelo servidor, 57P01; e por fechamento de socket sem mensagem): terminal', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-t2a');
    d.on('error', () => {});
    const proxy = await splitErrorProxy();
    let p: pg.Client | undefined;
    try {
      await d.query(MODE_A);
      const pid = (await d.query('SELECT pg_backend_pid() AS p')).rows[0].p;
      const slow = d.query(SLOW).then(() => null, (e) => e);
      await new Promise((r) => setTimeout(r, 100));
      const killer = await roleClient(ROLES.diag, 'tfp1:s02infra-t2k');
      try { await killer.query('SELECT pg_terminate_backend($1)', [pid]); } finally { await killer.end(); }
      expect(await slow).toMatchObject({ code: '57P01' });
      p = await proxied('tfp1:s02infra-t2b', proxy);
      await p.query(MODE_A);
      const slow2 = p.query(SLOW).then(() => null, (e) => e);
      await new Promise((r) => setTimeout(r, 100));
      proxy.cut();
      expect(await slow2).toBeInstanceOf(Error);
    } finally {
      await d.end().catch(() => {});
      await p?.end().catch(() => {});
      rec.uninstall();
      await proxy.close();
    }
    for (const c of [d, p!]) {
      const ev = evalOf(rec, c);
      expect(ev.violations).toEqual([]);
      expect(ev.terminal.map((q) => [q.text, q.txStatusAfter, q.noneReason])).toEqual([[SLOW, null, 'ended']]);
    }
  });

  it('3. consulta posterior no mesmo Client depois de uma não resolvida: reprova (após conexão terminada e com conexão viva)', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-t3');
    d.on('error', () => {});
    try {
      await d.query(MODE_A);
      const slow = d.query(SLOW).then(() => null, (e) => e);
      await new Promise((r) => setTimeout(r, 100));
      (d as any).connection.stream.destroy();
      await slow;
      await expect(d.query('SELECT 1')).rejects.toThrow();
    } finally { await d.end().catch(() => {}); rec.uninstall(); }
    const ev = evalOf(rec, d);
    expect(ev.terminal).toEqual([]);
    expect(ev.violations.map((v) => [v.query.text, v.kind])).toEqual([[SLOW, 'ended-not-last'], ['SELECT 1', 'after-unresolved']]);
    // conexão viva: estado desconhecido seguido de outra consulta (registros sintéticos da mesma forma que o registro produz)
    const cr = { client: {} } as any;
    const base = { client: cr, statements: [] as string[], stack: '', outcome: 'ok' as const };
    const synth: QueryRecord[] = [
      { ...base, text: 'A', txStatusAfter: 'T', rfq: 'observed' },
      { ...base, text: 'B', outcome: 'error', error: new Error('local'), txStatusAfter: null, rfq: 'none', noneReason: 'local' },
      { ...base, text: 'C', txStatusAfter: 'T', rfq: 'observed' },
    ];
    expect(evaluateR1(synth).violations.map((v) => [v.query.text, v.kind])).toEqual([['B', 'unknown-state'], ['C', 'after-unresolved']]);
  });

  it('4. consulta com erro seguida do encerramento da conexão (ErrorResponse sem ReadyForQuery): terminal, sem estado', async () => {
    const proxy = await splitErrorProxy(0, { dropZAfterE: true });
    const rec = installPgRecorder();
    let p: pg.Client | undefined;
    try {
      p = await proxied('tfp1:s02infra-t4', proxy);
      await p.query(MODE_A);
      await expect(p.query('SELECT 1/0')).rejects.toMatchObject({ code: '22012' });
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      await p?.end().catch(() => {});
      rec.uninstall();
      await proxy.close();
    }
    const ev = evalOf(rec, p!);
    expect(ev.violations).toEqual([]);
    expect(ev.terminal.map((q) => [q.outcome, (q.error as { code?: string }).code, q.txStatusAfter, q.noneReason])).toEqual([['error', '22012', null, 'ended']]);
  });

  it('5. consulta bem-sucedida com ReadyForQuery: resolvida, nada terminal, nada reprovado', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-t5');
    try {
      await d.query(MODE_A);
      await d.query('SELECT 1');
      await d.query('COMMIT');
    } finally { await d.end(); rec.uninstall(); }
    const ev = evalOf(rec, d);
    expect([ev.violations, ev.terminal]).toEqual([[], []]);
    expect(ev.resolved.map((q) => q.txStatusAfter)).toEqual(['T', 'T', 'I']);
  });

  it('6. regressão do PR2A2-01: nos casos terminais o ReadyForQuery não veio (a regra antiga reprovaria), e a regra nova não reprova nem os conta como sucesso', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-t6');
    d.on('error', () => {});
    try {
      await d.query(MODE_A);
      const slow = d.query(SLOW).then(() => null, (e) => e);
      await new Promise((r) => setTimeout(r, 100));
      (d as any).connection.stream.destroy();
      await slow;
    } finally { await d.end().catch(() => {}); rec.uninstall(); }
    const qs = mine(rec, d);
    const old = qs.filter((q) => q.outcome === 'pending' || q.rfq !== 'observed' || q.untracked !== undefined); // regra antiga
    expect(old).toHaveLength(1);
    const ev = evaluateR1(qs);
    expect(ev.violations).toEqual([]);
    expect(ev.resolved).not.toContain(old[0]);
    expect(ev.terminal).toEqual(old);
    expect(old[0].txStatusAfter).toBeNull();
  });

  it('7. consulta emitida depois do fim ordenado da conexão: reprova (after-end), mesmo sendo a última', async () => {
    const rec = installPgRecorder();
    const d = await roleClient(ROLES.diag, 'tfp1:s02infra-t7');
    try {
      await d.query('SELECT 1');
      await d.end();
      await expect(d.query('SELECT 2')).rejects.toThrow();
    } finally { rec.uninstall(); }
    const ev = evalOf(rec, d);
    expect(ev.terminal).toEqual([]);
    expect(ev.violations.map((v) => [v.query.text, v.kind])).toEqual([['SELECT 2', 'after-end']]);
  });
});
