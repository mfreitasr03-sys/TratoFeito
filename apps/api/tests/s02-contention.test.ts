/**
 * S0.2 PR 2b — testes de módulo da classificação do COMMIT e da contenção (M2B-commit, M2B-contention; decisão L12).
 * Origem: TY3 (j-ci), (l1)–(l5). A unidade é a do tipo `probe` (a única do 2b); os casos TY3 continuam do PR 2c.
 *
 * O COMMIT é preso por um gatilho de restrição adiado com `pg_sleep` em `worker_commit_probe`, filtrado pelo
 * `worker_id` do caso, criado só no banco descartável de teste e removido no fim.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { appNameOf, generateWorkerId } from '../src/worker/protocol/app-id.js';
import { Containment, VERIFY_SQL, VERIFY_TERMINATE_SQL } from '../src/worker/protocol/contention.js';
import { DedicatedClient, sendCancelRequest } from '../src/worker/protocol/dedicated-client.js';
import type { SuspectCommit } from '../src/worker/protocol/envelope.js';
import { SWEEP_PERIOD_MS } from '../src/worker/protocol/params.js';
import { ManualClock } from './support/manual-clock.js';
import { build, startPgProxy, testDbTarget, type PgProxy } from './support/pg-proxy.js';
import { installPgRecorder, type Recorder } from './support/pg-recorder.js';
import { probeLikeSpec, protocolHarness, waitGone, type Harness } from './support/protocol-harness.js';
import { protocolR1 } from './support/protocol-r1.js';
import { adminClient, fixtureClient, roleClient } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';

let admin: pg.Client;
let jobId: string;
const open: { proxy?: PgProxy; h?: Harness }[] = [];
let rec: Recorder | undefined;

beforeAll(async () => {
  admin = await adminClient();
  await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_commit_hold() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER AS $$
    BEGIN
      IF NEW.worker_id LIKE 'sleep%' THEN PERFORM pg_sleep(4); END IF;
      IF NEW.worker_id LIKE 'warn%' THEN RAISE WARNING 'aviso no COMMIT (teste)'; END IF;
      IF NEW.worker_id LIKE 'fail%' THEN RAISE EXCEPTION 'erro no COMMIT (teste)'; END IF;
      RETURN NULL;
    END $$`);
  await admin.query(`DROP TRIGGER IF EXISTS tf_test_commit_hold ON public.worker_commit_probe`);
  await admin.query(`CREATE CONSTRAINT TRIGGER tf_test_commit_hold AFTER INSERT OR UPDATE ON public.worker_commit_probe
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.tf_test_commit_hold()`);
  const f = await fixtureClient();
  try { jobId = (await f.query(`INSERT INTO jobs (type, payload, attempts) VALUES ('s02.contention', '{}', 1) RETURNING id`)).rows[0].id; } finally { await f.end(); }
});
afterAll(async () => {
  await admin.query('DROP TRIGGER IF EXISTS tf_test_commit_hold ON public.worker_commit_probe');
  await admin.query('DROP FUNCTION IF EXISTS public.tf_test_commit_hold()');
  const f = await fixtureClient();
  try { await f.query('DELETE FROM jobs WHERE id = $1', [jobId]); } finally { await f.end(); }
  await admin.end();
});
afterEach(async () => {
  for (const o of open.splice(0)) { await o.h?.pool.end().catch(() => {}); await o.proxy?.close(); }
  rec?.uninstall(); rec = undefined;
});

const attempts = async () => (await admin.query('SELECT attempts FROM jobs WHERE id = $1', [jobId])).rows[0].attempts as number;

/** `worker_id` com prefixo que aciona o gatilho (o `<id>` real tem 26 caracteres; aqui o prefixo distingue o caso). */
function caseWorkerId(prefix: 'sleep' | 'warn' | 'fail' | 'ok'): string {
  return (prefix + generateWorkerId()).slice(0, 26);
}

function contentionFor(h: Harness, opts: { autotest?: boolean; timers?: ManualClock } = {}) {
  const timers = opts.timers ?? new ManualClock();
  return new Containment({ config: h.config, params: h.params, orphans: h.orphans, events: h.cap.events, diag: h.diag,
    autotestPassed: () => opts.autotest ?? true, timers: timers.timers });
}

describe('M2B-commit — classificação do COMMIT na unidade (de TY3 (j-ci))', () => {
  it('(a) tag COMMIT sem aviso → confirmado; conexão devolvida ao pool', async () => {
    const h = protocolHarness({ workerId: caseWorkerId('ok') }); open.push({ h });
    expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'committed' });
    expect(h.pool.idleCount).toBe(1);
    expect(h.pauses).toEqual([]);
  });

  it('(b) aviso no COMMIT (RAISE WARNING adiado) → desconhecido, pausa, conexão destruída sem ROLLBACK, sem órfão (a resposta chegou)', async () => {
    const h = protocolHarness({ workerId: caseWorkerId('warn') }); open.push({ h });
    rec = installPgRecorder();
    expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'commit_unknown', orphan: false });
    expect(h.pauses).toEqual(['commit_unknown']);
    expect(h.orphans.isEmpty).toBe(true);
    expect(rec.queries.some((q) => q.text === 'ROLLBACK')).toBe(false);
    expect(await waitGone(admin, h.pids.at(-1)!)).toBe(true);
  });

  it("(b) com client_min_messages = 'error' na role, o aviso continua chegando (o SET LOCAL prevalece)", async () => {
    const db = decodeURIComponent(new URL(process.env.DATABASE_URL!).pathname.slice(1));
    // tf_proto_hostile já é a role da suíte; o ajuste é só neste banco e desfeito no fim.
    await admin.query(`ALTER ROLE ${ROLES.hostile} IN DATABASE "${db}" SET client_min_messages = 'error'`);
    try {
      const h = protocolHarness({ workerId: caseWorkerId('warn') }); open.push({ h });
      expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'commit_unknown', orphan: false });
    } finally {
      await admin.query(`ALTER ROLE ${ROLES.hostile} IN DATABASE "${db}" RESET client_min_messages`);
    }
    const left = (await admin.query(`SELECT s.setconfig FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole JOIN pg_database d ON d.oid = s.setdatabase
      WHERE r.rolname = $1 AND d.datname = $2`, [ROLES.hostile, db])).rows.flatMap((r) => r.setconfig as string[]);
    expect(left.some((x) => x.startsWith('client_min_messages'))).toBe(false);
  });

  it('(c) RAISE EXCEPTION no COMMIT → não confirmado, sem destruição da conexão', async () => {
    const h = protocolHarness({ workerId: caseWorkerId('fail') }); open.push({ h });
    expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'commit_not_confirmed', sqlstate: 'P0001' });
    expect(h.pauses).toEqual([]);
    expect(h.pool.idleCount).toBe(1);
  });

  it('(d) ErrorResponse no COMMIT seguida do fim da conexão (severidade localizada, SQLSTATE fora de 08/57P0x) → desconhecido, pausa e contenção', async () => {
    const proxy = await startPgProxy(testDbTarget(), {
      onServerMessage: (_c, m, ctx) => {
        if (ctx.pendingQuery === 'COMMIT' && m.type === 'C') return [build.errorResponse('XX000', 'término', 'ВАЖНО')];
        if (ctx.pendingQuery === 'COMMIT' && m.type === 'Z') return 'close';
        return [m.bytes];
      },
    });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('ok') }); open.push({ proxy, h });
    rec = installPgRecorder();
    expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'commit_unknown', orphan: true });
    expect(h.pauses).toEqual(['commit_unknown']);
    expect(h.contained).toHaveLength(1);
    expect(h.contained[0].socketOpen).toBe(false);
    expect(rec.queries.some((q) => q.text === 'ROLLBACK')).toBe(false);
    h.contained[0].destroy(); // sem contenção neste caso: devolve a vaga do pool
  });

  it('(d) ErrorResponse no COMMIT sem ReadyForQuery nem fechamento → desconhecido só depois do resto do QT', async () => {
    const proxy = await startPgProxy(testDbTarget(), {
      onServerMessage: (_c, m, ctx) => {
        if (ctx.pendingQuery === 'COMMIT' && m.type === 'C') return [build.errorResponse('XX000')];
        if (ctx.pendingQuery === 'COMMIT' && m.type === 'Z') return [];
        return [m.bytes];
      },
    });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('ok') }); open.push({ proxy, h });
    const t0 = Date.now();
    expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'commit_unknown', orphan: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(h.params.queryTimeoutMs - 150);
    h.contained[0].destroy();
  });

  it('(c) ErrorResponse + ReadyForQuery no COMMIT → não confirmado; a conexão só volta ao pool depois do ReadyForQuery e a unidade seguinte abre normalmente', async () => {
    let first = true;
    const proxy = await startPgProxy(testDbTarget(), {
      onServerMessage: async (_c, m, ctx) => {
        if (first && ctx.pendingQuery === 'COMMIT' && m.type === 'C') return [build.errorResponse('P0001')];
        if (first && ctx.pendingQuery === 'COMMIT' && m.type === 'Z') { first = false; await new Promise((r) => setTimeout(r, 300)); return [build.readyForQuery('I')]; }
        return [m.bytes];
      },
    });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('ok') }); open.push({ proxy, h });
    const t0 = Date.now();
    expect(await h.envelope.run(probeLikeSpec(h, 3))).toMatchObject({ status: 'commit_not_confirmed', sqlstate: 'P0001' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250); // esperou o ReadyForQuery atrasado
    expect(h.pool.idleCount).toBe(1);
    expect(await h.envelope.run(probeLikeSpec(h, 4))).toMatchObject({ status: 'committed' });
    expect(h.cap.named('worker.unit_open_failure')).toHaveLength(0);
  });

  it("(a') COMMIT de transação abortada responde ROLLBACK → não confirmado", async () => {
    const h = protocolHarness({ workerId: caseWorkerId('ok') }); open.push({ h });
    const out = await h.envelope.run(probeLikeSpec(h, 3, async (tx) => { await tx.query('SELECT 1/0').catch(() => {}); return 'engolido'; }));
    expect(out).toMatchObject({ status: 'commit_not_confirmed', value: 'engolido' });
  });

  it('erro do corpo → ROLLBACK e conexão devolvida; estouro no corpo → destruída sem ROLLBACK', async () => {
    const h = protocolHarness({ workerId: caseWorkerId('ok') }); open.push({ h });
    rec = installPgRecorder();
    expect(await h.envelope.run(probeLikeSpec(h, 3, async (tx) => tx.query('SELECT 1/0')))).toMatchObject({ status: 'body_failed', unknown: false });
    expect(rec.queries.filter((q) => q.text === 'ROLLBACK')).toHaveLength(1);
    expect(h.pool.idleCount).toBe(1);
    // ST < QT: o servidor cancela primeiro (57014, resultado conhecido) e o envoltório faz ROLLBACK
    expect(await h.envelope.run(probeLikeSpec(h, 3, async (tx) => tx.query('SELECT pg_sleep(5)')))).toMatchObject({ status: 'body_failed', unknown: false });
    expect(rec.queries.filter((q) => q.text === 'ROLLBACK')).toHaveLength(2);
  });

  it('estouro de QT no corpo (resposta retida pelo proxy) → desconhecido, destruída sem ROLLBACK', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onClientMessage: async (_c, _m, text) => { if (text === 'SELECT 42') await new Promise((r) => setTimeout(r, 2500)); return 'pass' as const; } });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('ok') }); open.push({ proxy, h });
    expect(await h.envelope.run(probeLikeSpec(h, 3, async (tx) => tx.query('SELECT 42')))).toMatchObject({ status: 'body_failed', unknown: true });
    expect(proxy.clientQueries().some((q) => q === 'ROLLBACK')).toBe(false);
    expect(await waitGone(admin, h.pids.at(-1)!)).toBe(true);
  });
});

describe('M2B-contention — contenção do COMMIT pendente (de TY3 (l1)–(l5))', () => {
  async function stuck(h: Harness, c: Containment): Promise<{ suspect: SuspectCommit; result: Promise<string> }> {
    let result!: Promise<string>;
    let suspect!: SuspectCommit;
    const out = await h.envelope.run({ ...probeLikeSpec(h, 9) });
    expect(out).toMatchObject({ status: 'commit_unknown', orphan: true });
    suspect = h.contained[0];
    result = c.start(suspect);
    return { suspect, result };
  }

  it('(l1) estouro de QT: sem ROLLBACK, socket aberto até a resposta; CancelRequest cancela o pg_sleep; confirmado no passo 3', async () => {
    const before = await attempts();
    const h = protocolHarness({ workerId: caseWorkerId('sleep') }); open.push({ h });
    rec = installPgRecorder();
    const c = contentionFor(h);
    const t0 = Date.now();
    const { suspect, result } = await stuck(h, c);
    expect(suspect.socketOpen).toBe(true);
    expect(h.orphans.blocked('probe')).toBe(true);
    expect(h.pauses).toEqual(['commit_unknown']);
    expect(await result).toBe('confirmed');
    expect(h.cap.named('worker.containment_confirmed')[0].fields.how).toBe('late_response');
    expect(h.orphans.isEmpty).toBe(true);
    expect(rec.queries.some((q) => q.text === 'ROLLBACK')).toBe(false);
    expect(Date.now() - t0).toBeLessThan(h.params.queryTimeoutMs + h.params.containmentBoundMs + 1000);
    expect(await waitGone(admin, suspect.identity.pid)).toBe(true);
    expect(await attempts()).toBe(before);
    expect(protocolR1(rec)).toEqual([]);
  });

  it('(l2) CancelRequest descartado: verificação com término vê o processo, término pedido e reverificação não o encontra; dentro de B_c', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onCancel: () => 'drop' });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('sleep') }); open.push({ proxy, h });
    const c = contentionFor(h);
    const { suspect, result } = await stuck(h, c);
    const te = Date.now();
    expect(await result).toBe('confirmed');
    expect(Date.now() - te).toBeLessThanOrEqual(h.params.containmentBoundMs + 500);
    expect(h.cap.named('worker.containment_confirmed')[0].fields.how).toBe('verification');
    expect(h.cap.named('worker.containment_cancel')).toHaveLength(1);
    expect(await waitGone(admin, suspect.identity.pid)).toBe(true);
    expect(proxy.log.some((e) => e.type === 'cancel_request' && e.text === 'drop')).toBe(true);
  });

  it('(l3) reutilização de pid: verificação e término com backend_start diferente não atingem a sessão; CancelRequest com outra chave não tem efeito', async () => {
    const other = await roleClient(ROLES.hostile, appNameOf(generateWorkerId()));
    const h = protocolHarness(); open.push({ h });
    try {
      const pid = (other as unknown as { processID: number }).processID;
      const key = (other as unknown as { secretKey: number }).secretKey;
      const v = new DedicatedClient(h.config, 1000, 'verify', h.cap.events);
      await v.open(1000, h.diag);
      const r = await v.query(VERIFY_TERMINATE_SQL, [pid, '2000-01-01 00:00:00.000000+00'], 1000);
      expect(r.rowCount).toBe(0);
      const running = other.query('SELECT pg_sleep(0.5) AS s').then(() => 'ok', (e) => e.code);
      expect(await sendCancelRequest(h.config, pid, key ^ 0x5a5a5a5a, 1000)).toBe(true);
      expect(await running).toBe('ok');
      expect((await v.query(VERIFY_SQL, [pid, (await other.query(`SELECT to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS bs FROM pg_stat_activity WHERE pid = pg_backend_pid()`)).rows[0].bs], 1000)).rowCount).toBe(1);
      v.destroy();
    } finally { await other.end(); }
  });

  it('(l4) falha segura: cancelamento descartado e verificação bloqueada → órfão no conjunto, canal sem novo COMMIT; TTL + G → orphan_unresolved', async () => {
    let block = false;
    const proxy = await startPgProxy(testDbTarget(), { onCancel: () => 'drop', onConnection: () => (block ? new Promise(() => {}) : undefined) });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('sleep') }); open.push({ proxy, h });
    const timers = new ManualClock();
    const c = contentionFor(h, { timers });
    const out = await h.envelope.run(probeLikeSpec(h, 9));
    expect(out).toMatchObject({ status: 'commit_unknown', orphan: true });
    block = true;
    expect(await c.start(h.contained[0])).toBe('unconfirmed');
    expect(h.orphans.blocked('probe')).toBe(true);
    expect(await h.envelope.run(probeLikeSpec(h, 10))).toEqual({ status: 'channel_blocked' });
    // nova verificação a cada P_sw, com conexão nova (ainda bloqueada)
    timers.advanceTime(SWEEP_PERIOD_MS);
    expect(timers.runDueTimers()).toBe(1);
    await Promise.all([...c.running]);
    expect(h.orphans.blocked('probe')).toBe(true);
    let exited = 0;
    expect(h.orphans.checkUnresolved((h.params.leaseSeconds + h.params.recoveryGraceSeconds) * 1000, () => exited++)).toBe(false);
    h.clock.advanceTime((h.params.leaseSeconds + h.params.recoveryGraceSeconds) * 1000 + 1);
    expect(h.orphans.checkUnresolved((h.params.leaseSeconds + h.params.recoveryGraceSeconds) * 1000, () => exited++)).toBe(true);
    expect(exited).toBe(1);
    const ev = h.cap.named('worker.orphan_unresolved')[0];
    expect((ev.fields.orphans as { channel: string }[])[0].channel).toBe('probe');
    // a verificação volta a conectar: a próxima tentativa (P_sw) termina a sessão presa e confirma
    block = false;
    timers.advanceTime(SWEEP_PERIOD_MS);
    expect(timers.runDueTimers()).toBe(1);
    await Promise.all([...c.running]);
    expect(h.orphans.isEmpty).toBe(true);
    expect(h.cap.named('worker.containment_confirmed').at(-1)!.fields.how).toBe('retry');
    expect(await waitGone(admin, h.contained[0].identity.pid)).toBe(true);
  });

  it('(m8c) três novas tentativas seguidas com o proxy bloqueando todas as conexões de verificação → a contagem total (órfãos, conexões abertas e sessões no servidor) não cresce depois da primeira', async () => {
    let block = false;
    const proxy = await startPgProxy(testDbTarget(), { onCancel: () => 'drop', onConnection: () => (block ? new Promise(() => {}) : undefined) });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('sleep') }); open.push({ proxy, h });
    const timers = new ManualClock();
    const c = contentionFor(h, { timers });
    expect(await h.envelope.run(probeLikeSpec(h, 11))).toMatchObject({ status: 'commit_unknown', orphan: true });
    block = true;
    expect(await c.start(h.contained[0])).toBe('unconfirmed');
    const counts = async () => ({
      orphans: h.orphans.size,
      running: c.running.size,
      openSessions: proxy.conns.filter((x) => x.kind === 'session' && !x.closed).length,
      server: (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [h.config.application_name])).rows[0].n as number,
    });
    const seen: Awaited<ReturnType<typeof counts>>[] = [];
    for (let i = 0; i < 3; i++) {
      timers.advanceTime(SWEEP_PERIOD_MS);
      expect(timers.runDueTimers()).toBe(1); // uma nova tentativa por P_sw, nunca acumuladas
      await Promise.all([...c.running]);
      await new Promise((r) => setTimeout(r, 200)); // fechamento das conexões recusadas pela verificação
      seen.push(await counts());
    }
    console.log('F-m8c', JSON.stringify(seen));
    // não cresce depois da primeira (a sessão presa pode terminar sozinha no servidor: a contagem só pode cair)
    for (const x of seen.slice(1)) {
      expect(x).toMatchObject({ orphans: 1, running: 0 });
      expect(x.openSessions).toBeLessThanOrEqual(seen[0].openSessions);
      expect(x.server).toBeLessThanOrEqual(seen[0].server);
    }
    expect(seen[0]).toMatchObject({ orphans: 1, running: 0 });
    expect(seen[0].server).toBeLessThanOrEqual(1); // no máximo a sessão do órfão (as verificações não chegam ao servidor)
    expect(seen[0].openSessions).toBeLessThanOrEqual(2); // a do órfão (mantida pelo proxy) e nenhuma verificação acumulada
    expect(h.orphans.blocked('probe')).toBe(true);
  });

  it('sem autoteste aprovado, ausência de linha nunca confirma (o órfão fica no conjunto)', async () => {
    const proxy = await startPgProxy(testDbTarget(), { onCancel: () => 'drop' });
    const h = protocolHarness({ proxy, workerId: caseWorkerId('sleep') }); open.push({ proxy, h });
    const c = contentionFor(h, { autotest: false });
    const { result } = await stuck(h, c);
    expect(await result).toBe('unconfirmed');
    expect(h.orphans.blocked('probe')).toBe(true);
  });

  it('(l5) contadores: nenhum ramo altera attempts', async () => {
    expect(await attempts()).toBe(1);
  });
});
