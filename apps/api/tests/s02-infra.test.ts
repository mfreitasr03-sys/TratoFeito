/**
 * Infraestrutura de teste da S0.2 (PR 2a). Testa a própria infraestrutura: roles e credenciais (V3622-01),
 * privilégios depois da recriação do schema (V3622-02), registro com *triggers* e regra do marco (R3),
 * registro do R1 e relógio injetado dos TPG (V3622-05 e N1). Não testa protocolo: ele ainda não existe (PR 2b/2c).
 */
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { AUDITED_TABLES, AUDITED_TABLES_FROM_016, ROLES } from './support/s02-provision.js';
import { adminClient, auditAfter, fixtureClient, fixtureLeaks, roleClient, writeMarker, FIXTURE_APP } from './support/s02-db.js';
import { installPgRecorder, PROTOCOL_ROLE, splitStatements } from './support/pg-recorder.js';
import { ManualClock, macrotaskTurn, signal } from './support/manual-clock.js';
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
     LEFT JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1`, [role])).rows as { datname: string | null; setconfig: string[] }[];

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

  it('tf_test_admin não aceita login direto (NOLOGIN)', async () => {
    const u = new URL(process.env.DATABASE_URL!);
    const c = new pg.Client({ host: u.hostname, port: Number(u.port || 5432), database: db, user: ROLES.admin, password: inject('s02').loginPassword });
    await expect(c.connect()).rejects.toThrow();
    await c.end().catch(() => {});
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
        const exp = t === 'test_write_audit' ? [false, true, false, false] : [true, true, true, true];
        expect([p.s, p.i, p.u, p.d], `${r} em ${t}`).toEqual(exp);
      }
    }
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

  it('sequência do TPG4 (gatilho → triggerDone → uma macrotarefa → leitura) é determinística em 200 repetições, sem disparo de temporizadores', async () => {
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
