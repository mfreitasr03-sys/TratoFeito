/**
 * S0.2 PR 3 (G3) — unidades da manutenção: `orphan_release` (corpo da §8 no módulo de corpos), `schedules_enqueue`
 * (uma instrução) e `probe_cleanup` (> 7 dias), no canal `maintenance` (SYSTEM_ARCHITECTURE §3.4, §8 e §9).
 *
 * - TY1 das três: abertura A com `SET LOCAL` da tabela da §3.4 (LT "—" no `orphan_release`, ST, IT, CC), `tfp1:`,
 *   `read committed`, `client_min_messages = warning`; regra do canal (canal bloqueado → nenhum `BEGIN`).
 * - TY4: ST e IT da unidade em vigor (≠ do servidor) e ociosidade além de IT → `25P03`, nada escrito, o ciclo seguinte
 *   refaz o trabalho.
 * - Regras (a) e (b) do `orphan_release`, `SKIP LOCKED` e exclusão mútua pelo `job_id`.
 * - Retenção do `probe_cleanup`.
 * - TMT2: atomicidade do `schedules_enqueue` (falha no `COMMIT` → nada muda, a janela não se perde) e três réplicas
 *   concorrentes enfileiram cada janela uma única vez; job ativo da mesma chave não é duplicado.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ORPHAN_RUNS_RULE_A_SQL, ORPHAN_RUNS_SELECT_SKIP_SQL } from '../src/worker/bodies/run-orphans.js';
import { runOrphanRelease, runProbeCleanup, runSchedulesEnqueue } from '../src/worker/protocol/units/maintenance.js';
import { PROBE_CLEANUP_SQL, SCHEDULES_ENQUEUE_SQL } from '../src/worker/protocol/units/sql.js';
import { startPgProxy, testDbTarget, type PgProxy, type ProxyRules } from './support/pg-proxy.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient } from './support/s02-db.js';
import { insertJob, installObserver, serverDefaults, unitsHarness, type UnitsHarness } from './support/units-harness.js';

let admin: pg.Client;
const open: { h: UnitsHarness; proxy?: PgProxy }[] = [];
const extra: pg.Client[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P = (over: Parameters<typeof smallParams>[0] = {}) => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5,
  heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 1000, selfFenceSeconds: 15, ...over });

async function setup(rules?: ProxyRules, params = P()) {
  const proxy = rules ? await startPgProxy(testDbTarget(), rules) : undefined;
  const h = unitsHarness({ proxy, params });
  open.push({ h, proxy });
  return h;
}

beforeAll(async () => {
  admin = await adminClient();
  // erro no COMMIT do schedules_enqueue (TMT2): restrição adiada que reprova o job de um tipo de teste, se armada
  await admin.query('CREATE TABLE IF NOT EXISTS public.tf_test_tmt2_arm (on_ boolean)');
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_tmt2_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.type = 's02.tmt2' AND EXISTS (SELECT 1 FROM public.tf_test_tmt2_arm) THEN RAISE EXCEPTION 'erro no COMMIT (TMT2)'; END IF;
      RETURN NULL;
    END $$`);
  await admin.query('DROP TRIGGER IF EXISTS tf_test_tmt2_fail ON public.jobs');
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_tmt2_fail AFTER INSERT ON public.jobs DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION public.tf_test_tmt2_fail()`);
  await admin.query('GRANT SELECT ON public.tf_test_tmt2_arm TO PUBLIC');
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_tmt2_fail ON public.jobs');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_tmt2_fail()');
  await admin.query('DROP TABLE IF EXISTS public.tf_test_tmt2_arm');
  await admin.query("DELETE FROM market_sources WHERE code LIKE 's02g3-%'");
  await admin.query("DELETE FROM job_schedules WHERE name LIKE 's02g3-%'");
  await admin.end();
});
beforeEach(async () => {
  await admin.query('DELETE FROM job_prestart_evidence; DELETE FROM jobs; DELETE FROM public.tf_test_tmt2_arm');
  await admin.query("DELETE FROM market_sources WHERE code LIKE 's02g3-%'");
  await admin.query("DELETE FROM job_schedules WHERE name LIKE 's02g3-%'");
});
afterEach(async () => {
  for (const c of extra.splice(0)) await c.end().catch(() => {});
  for (const o of open.splice(0)) { await o.h.close(); await o.proxy?.close(); }
});

let srcSeq = 0;
/** Run `running` numa fonte própria (o índice único permite uma `running` por fonte). */
async function runFixture(o: { ageMin: number; jobId?: string | null; token?: string | null }): Promise<string> {
  const src = (await admin.query(`INSERT INTO market_sources (code, name, kind) VALUES ($1, 'S0.2 G3', 'internal') RETURNING id`, [`s02g3-${++srcSeq}-${Date.now() % 100000}`])).rows[0].id;
  return (await admin.query(`INSERT INTO market_ingestion_runs (source_id, status, started_at, job_id, job_lease_token)
    VALUES ($1, 'running', clock_timestamp() - make_interval(mins => $2), $3, $4) RETURNING id`, [src, o.ageMin, o.jobId ?? null, o.token ?? null])).rows[0].id;
}
const run = async (id: string) => (await admin.query('SELECT status, error_code, error_message, finished_at FROM market_ingestion_runs WHERE id = $1', [id])).rows[0];

describe('TY1 e TY4 — abertura, SET LOCAL, regra do canal e ociosidade além de IT', () => {
  const cases = [
    { kind: 'orphan_release', text: ORPHAN_RUNS_SELECT_SKIP_SQL, run: (h: UnitsHarness) => runOrphanRelease(h.deps), lt: null as null | 'LT' },
    { kind: 'schedules_enqueue', text: SCHEDULES_ENQUEUE_SQL, run: (h: UnitsHarness) => runSchedulesEnqueue(h.deps), lt: 'LT' as const },
    { kind: 'probe_cleanup', text: PROBE_CLEANUP_SQL, run: (h: UnitsHarness) => runProbeCleanup(h.deps), lt: 'LT' as const },
  ];
  for (const c of cases) {
    it(`${c.kind}: tfp1:, read committed, warning, ST e IT da unidade (≠ servidor), LT ${c.lt ?? '"—" (padrão do servidor)'}, CC; canal bloqueado → nenhum BEGIN`, async () => {
      const params = P({ statementTimeoutMs: 7000, idleInTxTimeoutMs: 6000, lockTimeoutMs: 600, connectionCheckMs: 2000 });
      const h = await setup(undefined, params);
      const sd = await serverDefaults(admin);
      const obs = installObserver((t) => t === c.text);
      try {
        expect((await c.run(h)).kind).toBe('committed');
        expect(obs.records).toHaveLength(1);
        const o = obs.records[0];
        expect(o).toMatchObject({ app: h.app, iso: 'read committed', cmm: 'warning', st: '7s', it: '6s', cc: '2s' });
        expect(o.st).not.toBe(sd.st);
        expect(o.it).not.toBe(sd.it);
        expect(o.lt).toBe(c.lt === null ? sd.lt : '600ms');
        // regra do canal: com órfão no canal maintenance, a unidade não abre transação
        h.orphans.add('maintenance', { processID: 1, secretKey: 2, pid: 3, bs: 'x' });
        const before = obs.records.length;
        expect(await c.run(h)).toMatchObject({ kind: 'unknown', cause: 'channel_blocked' });
        expect(obs.records.length).toBe(before);
      } finally { obs.uninstall(); }
    });
  }

  it('TY4 orphan_release: ociosidade entre o SELECT e a regra (a) além de IT → 25P03; nada escrito; o ciclo seguinte libera', async () => {
    const old = await runFixture({ ageMin: 61 });
    let hold = true;
    const h = await setup({ onClientMessage: async (_c, _m, text) => { if (text === ORPHAN_RUNS_RULE_A_SQL && hold) { hold = false; await sleep(6500); } return 'pass' as const; } },
      P({ idleInTxTimeoutMs: 5000, statementTimeoutMs: 10_000 })); // QT = ST + LT > IT: quem encerra é o servidor, por IT
    const t0 = Date.now();
    const r1 = await runOrphanRelease(h.deps);
    const took = Date.now() - t0;
    expect(r1.kind).not.toBe('committed');
    expect(took).toBeGreaterThanOrEqual(5000 - 100); // não foi QT nem erro antes de IT
    expect(took).toBeLessThan(h.params.queryTimeoutMs);
    expect((await run(old)).status).toBe('running');
    await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true);
    expect(await runOrphanRelease(h.deps)).toMatchObject({ kind: 'committed', value: { stale: 1 } });
    expect(await run(old)).toMatchObject({ status: 'failed', error_code: 'stale' });
  }, 40_000);
});

describe('orphan_release — regras (a) e (b) da §8, SKIP LOCKED', () => {
  it('(b) só runs sem job e com mais de 60 min → stale; (a) runs com job sem posse → lease_lost, qualquer idade; posse válida e runs travadas intactas', async () => {
    const h = await setup();
    // (b)
    const legacyOld = await runFixture({ ageMin: 61 });
    const legacyNew = await runFixture({ ageMin: 59 });
    // (a): dono com posse válida (running, mesmo token, lease no futuro), com qualquer idade
    const live = await insertJob(admin, { status: 'running' });
    const tok = (await admin.query("UPDATE jobs SET lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() + interval '1 minute' WHERE id = $1 RETURNING lease_token", [live])).rows[0].lease_token;
    const jLiveOld = await runFixture({ ageMin: 120, jobId: live, token: tok }); // > 60 min e viva: nem (a) nem (b) (TO4 é do PR 4)
    const jTokenGone = await runFixture({ ageMin: 1, jobId: live, token: '00000000-0000-0000-0000-000000000001' }); // token trocado
    const jNoJob = await runFixture({ ageMin: 1, jobId: '00000000-0000-0000-0000-0000000000aa', token: tok }); // job apagado
    const expired = await insertJob(admin, { status: 'running' });
    const tokE = (await admin.query("UPDATE jobs SET lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() - interval '1 hour' WHERE id = $1 RETURNING lease_token", [expired])).rows[0].lease_token;
    const jExpired = await runFixture({ ageMin: 1, jobId: expired, token: tokE }); // lease vencido além da graça
    // linha travada por outra transação: pulada (SKIP LOCKED), nunca espera
    const lockedOld = await runFixture({ ageMin: 90 });
    const lk = await adminClient('tf_test_lock'); extra.push(lk);
    await lk.query('BEGIN'); await lk.query('SELECT 1 FROM market_ingestion_runs WHERE id = $1 FOR UPDATE', [lockedOld]);
    const t0 = Date.now();
    const r = await runOrphanRelease(h.deps);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r).toMatchObject({ kind: 'committed', value: { leaseLost: 3, stale: 1 } });
    expect(await run(legacyOld)).toMatchObject({ status: 'failed', error_code: 'stale', error_message: 'coleta interrompida' });
    expect((await run(legacyOld)).finished_at).not.toBeNull();
    expect((await run(legacyNew)).status).toBe('running');
    expect((await run(jLiveOld)).status).toBe('running');
    for (const id of [jTokenGone, jNoJob, jExpired]) expect(await run(id)).toMatchObject({ status: 'failed', error_code: 'lease_lost', error_message: 'coleta interrompida: posse perdida' });
    expect((await run(lockedOld)).status).toBe('running');
    await lk.query('ROLLBACK');
    expect(await runOrphanRelease(h.deps)).toMatchObject({ kind: 'committed', value: { stale: 1, leaseLost: 0 } }); // no ciclo seguinte
    expect((await run(lockedOld)).error_code).toBe('stale');
  });

  it('(a) respeita a graça G: lease vencido há menos de G mantém a run; idempotente (segunda execução não muda nada)', async () => {
    const h = await setup(undefined, P({ recoveryGraceSeconds: 30 }));
    const j = await insertJob(admin, { status: 'running' });
    const tok = (await admin.query("UPDATE jobs SET lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() - interval '10 seconds' WHERE id = $1 RETURNING lease_token", [j])).rows[0].lease_token;
    const inGrace = await runFixture({ ageMin: 1, jobId: j, token: tok });
    expect(await runOrphanRelease(h.deps)).toMatchObject({ kind: 'committed', value: { leaseLost: 0, stale: 0 } });
    expect((await run(inGrace)).status).toBe('running');
    await admin.query("UPDATE jobs SET lease_expires_at = clock_timestamp() - interval '31 seconds' WHERE id = $1", [j]);
    expect(await runOrphanRelease(h.deps)).toMatchObject({ kind: 'committed', value: { leaseLost: 1 } });
    const after = await run(inGrace);
    expect(await runOrphanRelease(h.deps)).toMatchObject({ kind: 'committed', value: { leaseLost: 0, stale: 0 } });
    expect(await run(inGrace)).toEqual(after);
  });
});

describe('probe_cleanup — retenção de 7 dias', () => {
  it('apaga só as linhas com probed_at de mais de 7 dias; a linha da instância e as recentes ficam', async () => {
    const h = await setup();
    await admin.query("DELETE FROM worker_commit_probe WHERE worker_id LIKE 's02g3%'");
    await admin.query(`INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES
      ('s02g3-old', clock_timestamp() - interval '8 days', 1), ('s02g3-edge', clock_timestamp() - interval '6 days 23 hours', 1),
      ('s02g3-new', clock_timestamp() - interval '1 hour', 1)`);
    const r = await runProbeCleanup(h.deps);
    expect(r.kind).toBe('committed');
    expect((r as { value: number }).value).toBeGreaterThanOrEqual(1);
    expect((await admin.query("SELECT worker_id FROM worker_commit_probe WHERE worker_id LIKE 's02g3%' ORDER BY 1")).rows.map((x) => x.worker_id)).toEqual(['s02g3-edge', 's02g3-new']);
    await admin.query("DELETE FROM worker_commit_probe WHERE worker_id LIKE 's02g3%'");
  });
});

describe('TMT2 — schedules_enqueue em uma instrução', () => {
  const sched = async (name: string, o: { interval?: number; lastAgoS?: number | null; enabled?: boolean; type?: string } = {}) => {
    await admin.query(`INSERT INTO job_schedules (name, type, interval_seconds, payload, enabled, last_enqueued_at)
      VALUES ($1, $2, $3, '{"s":1}', $4, CASE WHEN $5::int IS NULL THEN NULL ELSE clock_timestamp() - make_interval(secs => $5::int) END)`,
    [name, o.type ?? 's02.sched', o.interval ?? 60, o.enabled ?? true, o.lastAgoS === undefined ? null : o.lastAgoS]);
  };
  const jobsOf = async (name: string) => (await admin.query("SELECT type, payload, max_attempts, status FROM jobs WHERE dedup_key = 'schedule:' || $1", [name])).rows;
  const last = async (name: string) => (await admin.query('SELECT last_enqueued_at FROM job_schedules WHERE name = $1', [name])).rows[0].last_enqueued_at;

  it('vencidas enfileiram com dedup_key schedule:<nome> e max_attempts 5; não vencidas e desligadas não; job ativo da mesma chave não duplica', async () => {
    await admin.query("UPDATE job_schedules SET enabled = false WHERE name NOT LIKE 's02g3-%'"); // isolamento: só as agendas do teste
    try {
      const h = await setup();
      await sched('s02g3-never');
      await sched('s02g3-due', { lastAgoS: 120 });
      await sched('s02g3-notdue', { lastAgoS: 10 });
      await sched('s02g3-off', { enabled: false });
      await sched('s02g3-active', { lastAgoS: 120 });
      await insertJob(admin, { type: 's02.sched', dedup_key: 'schedule:s02g3-active' });
      const lastActive = await last('s02g3-active');
      expect(await runSchedulesEnqueue(h.deps)).toEqual({ kind: 'committed', value: 2 });
      for (const n of ['s02g3-never', 's02g3-due']) expect(await jobsOf(n)).toEqual([{ type: 's02.sched', payload: { s: 1 }, max_attempts: 5, status: 'queued' }]);
      expect(await jobsOf('s02g3-notdue')).toEqual([]);
      expect(await jobsOf('s02g3-off')).toEqual([]);
      expect(await jobsOf('s02g3-active')).toHaveLength(1); // ON CONFLICT DO NOTHING
      expect((await last('s02g3-active')).getTime()).toBeGreaterThan(lastActive.getTime()); // a janela é consumida (como antes)
      expect(await runSchedulesEnqueue(h.deps)).toEqual({ kind: 'committed', value: 0 }); // nada vencido de novo
    } finally {
      await admin.query("UPDATE job_schedules SET enabled = true WHERE name NOT LIKE 's02g3-%'");
    }
  });

  it('atomicidade: erro no COMMIT depois do INSERT → nem job nem last_enqueued_at mudam; a janela não se perde e o ciclo seguinte enfileira uma vez', async () => {
    await admin.query("UPDATE job_schedules SET enabled = false WHERE name NOT LIKE 's02g3-%'");
    try {
      const h = await setup();
      await sched('s02g3-atom', { lastAgoS: 120, type: 's02.tmt2' });
      const before = await last('s02g3-atom');
      await admin.query('INSERT INTO public.tf_test_tmt2_arm VALUES (true)');
      const r1 = await runSchedulesEnqueue(h.deps);
      expect(r1.kind).not.toBe('committed');
      expect(await jobsOf('s02g3-atom')).toEqual([]);
      expect(await last('s02g3-atom')).toEqual(before); // o UPDATE da mesma instrução foi desfeito junto
      await admin.query('DELETE FROM public.tf_test_tmt2_arm');
      await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true);
      expect(await runSchedulesEnqueue(h.deps)).toEqual({ kind: 'committed', value: 1 });
      expect(await jobsOf('s02g3-atom')).toHaveLength(1);
    } finally {
      await admin.query("UPDATE job_schedules SET enabled = true WHERE name NOT LIKE 's02g3-%'");
    }
  });

  it('três réplicas concorrentes, várias rodadas: cada agenda vencida vira exatamente um job por janela', async () => {
    await admin.query("UPDATE job_schedules SET enabled = false WHERE name NOT LIKE 's02g3-%'");
    try {
      const hs = [await setup(), await setup(), await setup()];
      const names = Array.from({ length: 12 }, (_, i) => `s02g3-r${i}`);
      for (const n of names) await sched(n, { lastAgoS: 7200, interval: 3600 });
      const inserted: number[] = [];
      for (let round = 0; round < 5; round++) {
        // uma unidade por vez em cada réplica (o envoltório recusa a segunda no mesmo canal); as três em paralelo
        const rs = await Promise.all(hs.map((h) => runSchedulesEnqueue(h.deps)));
        for (const r of rs) { expect(r.kind).toBe('committed'); inserted.push((r as { value: number }).value); }
      }
      expect(inserted.reduce((a, b) => a + b, 0)).toBe(names.length);
      for (const n of names) expect(await jobsOf(n), n).toHaveLength(1);
      // janela seguinte: com as agendas vencidas de novo (e os jobs já concluídos), outra rodada concorrente enfileira uma vez cada
      await admin.query("UPDATE jobs SET status = 'succeeded' WHERE dedup_key LIKE 'schedule:s02g3-r%'");
      await admin.query("UPDATE job_schedules SET last_enqueued_at = clock_timestamp() - interval '2 hours' WHERE name LIKE 's02g3-r%'");
      const rs = await Promise.all(hs.map((h) => runSchedulesEnqueue(h.deps)));
      expect(rs.reduce((a, r) => a + (r as { value: number }).value, 0)).toBe(names.length);
      for (const n of names) expect((await jobsOf(n)).filter((j) => j.status === 'queued'), n).toHaveLength(1);
    } finally {
      await admin.query("UPDATE job_schedules SET enabled = true WHERE name NOT LIKE 's02g3-%'");
    }
  }, 60_000);
});
