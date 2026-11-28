/**
 * S0.2 PR 2c-2, F4 — o worker real (`src/worker.ts`) como processo filho, num banco descartável migrado com registro de
 * escritas por instrução: TP3 (combinação inválida → 1 sem escrita), TSQ1 (`worker.boot` com `<id>`, hostname, pid e
 * listas 0/0, identidade com as constantes de produção), L15 no boot (`on` sem réplica → aviso e o boot segue;
 * `ALTER ROLE … IN DATABASE … SET synchronous_commit = local` → 1 sem agenda nem claim; o terceiro ramo, "não
 * verificável", está em `s02-boot.test.ts`), SIGTERM ocioso → 0, TY3 (f) (`pool.on('error')` nos dois pools: o processo
 * continua e a unidade seguinte executa com outra conexão) e TY3 (m6) (processID diferente do pid → 1).
 *
 * O `ALTER ROLE` vale só para o banco descartável e é revertido no fim, com conferência em `pg_db_role_setting`.
 */
import os from 'node:os';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { adminClient } from './support/s02-db.js';
import { createWorkerDb, dbUrl, events, spawnWorker, withDb, writes, type WorkerChild } from './support/worker-process.js';

const DB = 'tratofeito_s02_f4w_test';
let admin: pg.Client;
let role: string;
const children: WorkerChild[] = [];
const proxies: PgProxy[] = [];
const start = (env: Record<string, string | undefined> = {}) => { const w = spawnWorker({ DATABASE_URL: dbUrl(DB), ...env }); children.push(w); return w; };
const LEVEL = { info: 30, warn: 40, error: 50 } as const;

beforeAll(async () => {
  admin = await adminClient();
  role = (await admin.query('SELECT current_user AS u')).rows[0].u;
  await createWorkerDb(admin, DB);
}, 120_000);
afterEach(async () => {
  for (const w of children.splice(0)) { w.kill(); await w.exited; }
  for (const p of proxies.splice(0)) await p.close();
  await withDb(DB, (c) => c.query('DELETE FROM jobs; DELETE FROM job_schedules; TRUNCATE f4_write_log')).catch(() => undefined);
});
afterAll(async () => {
  await admin.query(`ALTER ROLE "${role}" IN DATABASE ${DB} RESET synchronous_commit`).catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.end();
}, 60_000);

describe('TP3 — combinação inválida de parâmetros', () => {
  it('sai com 1 com o conjunto exato de violações, sem conexão do protocolo, sem agenda e sem claim', async () => {
    await withDb(DB, (c) => c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}')"));
    await withDb(DB, (c) => c.query('TRUNCATE f4_write_log'));
    const w = start({ JOB_HEARTBEAT_SECONDS: '11' }); // HB > TTL/3, 2×HB + HBQ/1000 > SF, G < HB
    const r = await w.exited;
    expect(r.code).toBe(1);
    expect(w.stderr()).toMatch(/violação das regras do PR 2: R-HB, R-SF, R-G\n/);
    expect(events(w, 'worker.config_violation')[0].violations).toHaveLength(3);
    expect(events(w, 'worker.boot')).toEqual([]);
    expect(await writes(DB)).toEqual([]);
    expect((await withDb(DB, (c) => c.query('SELECT status, attempts FROM jobs'))).rows).toEqual([{ status: 'queued', attempts: 0 }]);
  }, 60_000);
});

describe('TSQ1, L15 (on sem réplica) e SIGTERM ocioso', () => {
  it('worker.boot com <id> de 26 caracteres, hostname e pid do filho, listas 0/0 de produção; sync_config de boot em aviso; SIGTERM → 0', async () => {
    const w = start();
    const boot = await w.waitFor((l) => l.event === 'worker.boot', 30_000);
    expect(boot.worker_id).toMatch(/^[a-z2-7]{26}$/);
    expect(boot.hostname).toBe(os.hostname());
    expect(boot.pid).toBe(w.child.pid);
    expect(boot.sqlstate_lists).toEqual({ group1: 0, group2: 0 });
    expect(boot.production_lists).toBe(true);
    await w.waitFor((l) => l.event === 'worker.claim_pause', 10_000);
    const sc = events(w, 'worker.sync_config')[0];
    expect(sc).toMatchObject({ phase: 'boot', synchronous_commit: 'on', sync_replicas: 0, replica_verifiable: true, level: LEVEL.warn });
    // ordem: L15 → autoteste → agendas (escritas em job_schedules pelo db/pool.ts) → worker.boot → pausa de boot
    const i = (e: string) => w.lines.findIndex((l) => l.event === e);
    expect(i('worker.sync_config')).toBeLessThan(i('worker.autotest_passed'));
    expect(i('worker.autotest_passed')).toBeLessThan(i('worker.boot'));
    expect(i('worker.boot')).toBeLessThan(i('worker.claim_pause'));
    const ws = await writes(DB);
    expect(ws.some((x) => x.table_name === 'job_schedules')).toBe(true);
    expect(ws.filter((x) => x.app.startsWith('tfp1:'))).toEqual([]); // nenhuma escrita do protocolo dentro da janela e da pausa
    w.signal('SIGTERM');
    expect(await w.exited).toEqual({ code: 0, signal: null });
    expect(events(w, 'worker.stopped')[0]).toMatchObject({ code: 0, orphans: 0 });
  }, 60_000);
});

describe('L15 — synchronous_commit = local no role do worker (banco descartável)', () => {
  it('sai com 1 sem agenda e sem claim; reversão do ALTER ROLE conferida', async () => {
    const settings = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
      JOIN pg_database d ON d.oid = s.setdatabase WHERE r.rolname = $1 AND d.datname = $2`, [role, DB])).rows[0].n as number;
    await withDb(DB, (c) => c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}')"));
    await withDb(DB, (c) => c.query('TRUNCATE f4_write_log'));
    try {
      await admin.query(`ALTER ROLE "${role}" IN DATABASE ${DB} SET synchronous_commit = local`);
      const w = start();
      const r = await w.exited;
      expect(r.code).toBe(1);
      expect(events(w, 'worker.sync_config')[0]).toMatchObject({ phase: 'boot', synchronous_commit: 'local', level: LEVEL.error });
      expect(events(w, 'worker.boot_failed')[0]).toMatchObject({ step: 'sync_config', code: 'synchronous_commit' });
      expect(events(w, 'worker.boot')).toEqual([]);
      expect(await writes(DB)).toEqual([]);
      expect((await withDb(DB, (c) => c.query('SELECT status, attempts FROM jobs'))).rows).toEqual([{ status: 'queued', attempts: 0 }]);
    } finally {
      await admin.query(`ALTER ROLE "${role}" IN DATABASE ${DB} RESET synchronous_commit`);
    }
    expect(await settings()).toBe(0);
  }, 60_000);
});

describe('TY3 (f) — erro em conexão ociosa dos pools do worker', () => {
  it('pg_terminate_backend das conexões ociosas → pool.on(error) registra, o processo continua e o job seguinte executa', async () => {
    const w = start();
    await w.waitFor((l) => l.event === 'worker.boot', 30_000);
    // conexões ociosas dos dois pools (o pg-pool fecha as ociosas depois de 10 s): término por uma sessão de teste.
    // Só sessões ociosas no servidor há ≥ 300 ms: uma conexão ociosa no servidor mas ainda em uso pelo processo (entre
    // duas consultas da manutenção, por exemplo) devolve o erro à consulta em curso, não ao `pool.on('error')`. Repete
    // até os dois pools registrarem o evento (corrida observada uma vez com a suíte completa em paralelo).
    const kill = () => withDb(DB, async (c) => (await c.query(`SELECT pg_terminate_backend(pid) AS t, application_name AS a FROM pg_stat_activity
      WHERE datname = $1 AND state = 'idle' AND state_change < now() - interval '300 milliseconds' AND pid <> pg_backend_pid()
      AND application_name <> 'tf_test_f4_check'`, [DB])).rows as { t: boolean; a: string }[]);
    const killed: { t: boolean; a: string }[] = [];
    const seen = (e: string) => events(w, e).length > 0;
    for (let i = 0; i < 40 && !(seen('worker.protocol_pool_error') && seen('worker.app_pool_error')); i++) {
      killed.push(...(await kill()));
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(killed.some((k) => k.a.startsWith('tfp1:'))).toBe(true);
    expect(killed.some((k) => !k.a.startsWith('tfp1:'))).toBe(true);
    const proto = await w.waitFor((l) => l.event === 'worker.protocol_pool_error', 10_000);
    const app = await w.waitFor((l) => l.event === 'worker.app_pool_error', 10_000);
    expect(proto.sqlstate).toBe('57P01');
    expect(app.sqlstate).toBe('57P01');
    expect(w.alive).toBe(true);
    // a unidade seguinte (claim, batimentos e revogação), depois da janela, da varredura e da sonda
    const id = (await withDb(DB, (c) => c.query("INSERT INTO jobs (type, payload) VALUES ('jobs.cleanup', '{}') RETURNING id"))).rows[0].id as string;
    await w.waitFor((l) => l.event === 'worker.claim_resume', 60_000);
    await expect.poll(async () => (await withDb(DB, (c) => c.query('SELECT status FROM jobs WHERE id = $1', [id]))).rows[0].status, { timeout: 20_000, interval: 250 }).toBe('succeeded');
    expect(w.alive).toBe(true);
    w.signal('SIGTERM');
    expect((await w.exited).code).toBe(0);
  }, 120_000);
});

describe('TY3 (m6) — identidade por processo', () => {
  it('processID do BackendKeyData diferente do pid (PgBouncer simulado) → worker.identity_mismatch e saída 1, sem escrita', async () => {
    const proxy = await startPgProxy(testDbTarget(), {
      onServerMessage: (_c, m) => { if (m.type === 'K') { const x = Buffer.from(m.bytes); x.writeInt32BE(x.readInt32BE(5) + 1, 5); return [x]; } return [m.bytes]; },
    });
    proxies.push(proxy);
    const w = start({ DATABASE_URL: dbUrl(DB, proxy) });
    const r = await w.exited;
    expect(r.code).toBe(1);
    expect(events(w, 'worker.identity_mismatch')[0]).toMatchObject({ condition: 'i_pid' });
    expect(events(w, 'worker.boot')).toEqual([]);
    expect(await writes(DB)).toEqual([]);
  }, 60_000);
});
