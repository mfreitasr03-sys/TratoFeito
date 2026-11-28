/**
 * TY3 (e) — claim com `COMMIT` de resultado desconhecido e liberação do claim (TEST_STRATEGY, TY3 (e1)–(e6), (e3b1)),
 * suíte compartilhada pelas configurações K15 e K14 (critério 6 do RM do PR 2: "(e1)–(e6) verdes em PostgreSQL 14 e 16
 * e nas configurações K14 e K15"). O proxy de teste fica entre o pool do protocolo e o PostgreSQL e segura, repassa ou
 * descarta mensagens da conexão do claim; a contenção é a real (`Containment`), com o autoteste dado como aprovado.
 *
 * Adaptação registrada (PR 2c-1): os cenários (e) foram escritos antes da contenção do `COMMIT` pendente (v3.6.11) e
 * da regra do canal (v3.6.12). Com elas, a liberação imediata (canal da unidade do job) não começa enquanto o `COMMIT`
 * do claim estiver em contenção no mesmo canal ("A unidade do job bloqueada falha como resultado desconhecido", §3.4),
 * e a contenção encerra a sessão antiga por pid + `backend_start` depois de W. Por isso a "espera de lock da liberação
 * com o `COMMIT` antigo pendente" de (e2b), (e3), (e4), (e4b), (e5b) e (e6) não é alcançável pela conexão do claim; os
 * desfechos finais exigidos são verificados, e a espera de lock é exercitada com uma sessão de teste que segura a
 * linha ((e6a) e (e3b1)). Só é importado por arquivos de `apps/api/tests/`.
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Containment } from '../../src/worker/protocol/contention.js';
import { runClaim } from '../../src/worker/protocol/units/claim.js';
import { CLAIM_RELEASE_CAUSE, DeferredReleaseSlot, runClaimRelease } from '../../src/worker/protocol/units/claim-release.js';
import { runHeartbeat } from '../../src/worker/protocol/units/heartbeat.js';
import { runRevoke } from '../../src/worker/protocol/units/revoke.js';
import { CLAIM_RELEASE_SELECT_SQL, CLAIM_SQL, HEARTBEAT_INITIAL_SQL, PRESTART_RETURN_SQL, REREAD_SQL, REVOKE_COMPLETE_SQL } from '../../src/worker/protocol/units/sql.js';
import { ManualClock } from './manual-clock.js';
import { build, errorFields, startPgProxy, testDbTarget, type PgProxy, type ProxyRules, type ServerAction } from './pg-proxy.js';
import { installPgRecorder } from './pg-recorder.js';
import { smallParams } from './protocol-env.js';
import { insertJob, jobRow, unitsHarness, type UnitsHarness } from './units-harness.js';
import type { DbConfig } from './suite-tj.js';

const CLAIM_PREFIX = "UPDATE jobs j SET status='running'";

async function connect(app: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL, application_name: app });
  await c.connect();
  return c;
}

export function defineESuite(config: DbConfig): void {
  let admin: pg.Client;
  const open: { h: UnitsHarness; proxy: PgProxy }[] = [];
  const extra: pg.Client[] = [];

  async function setup(rules: (st: { claimConn?: number; releaseConns: number[] }) => ProxyRules, p = smallParams({ lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, leaseSeconds: 30 })) {
    const st: { claimConn?: number; releaseConns: number[] } = { releaseConns: [] };
    const proxy = await startPgProxy(testDbTarget(), {});
    let containment: Containment | undefined;
    const h = unitsHarness({ role: 'app', proxy, params: p, contain: (s) => { void containment!.start(s); } });
    containment = new Containment({ config: h.config, params: h.params, orphans: h.orphans, events: h.cap.events, diag: h.diag, autotestPassed: () => true, timers: new ManualClock().timers });
    const user = rules(st);
    proxy.rules = {
      ...user,
      onClientMessage: async (conn, msg, text) => {
        if (text?.startsWith(CLAIM_PREFIX)) st.claimConn = conn.id;
        if (text === CLAIM_RELEASE_SELECT_SQL && !st.releaseConns.includes(conn.id)) st.releaseConns.push(conn.id);
        return user.onClientMessage ? user.onClientMessage(conn, msg, text) : 'pass';
      },
    };
    open.push({ h, proxy });
    return { h, proxy, st, containment };
  }
  const waitConfirmed = async (h: UnitsHarness) => { await expect.poll(() => h.orphans.isEmpty, { timeout: 10_000 }).toBe(true); };
  const waitsLock = async (app: string, ms = 2500) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if ((await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [app])).rows[0].n > 0) return true;
      await new Promise((r) => setTimeout(r, 20));
    }
    return false;
  };

  beforeAll(async () => {
    admin = await connect('tf_test_e_admin');
    // guard em execução: o banco conectado é exatamente o da configuração anunciada (antes de qualquer DELETE)
    const expected = config === 'K14' ? process.env.TF_S02_EXPECTED_DATABASE : (process.env.TF_TEST_K15_DATABASE || 'tratofeito_test');
    expect(process.env.TF_S02_DB_CONFIG ?? 'K15').toBe(config);
    expect((await admin.query('SELECT current_database() AS d')).rows[0].d).toBe(expected);
    const idx = (await admin.query("SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'jobs_ownership_key_uq'")).rows[0].n;
    expect(idx).toBe(config === 'K15' ? 1 : 0);
  });
  afterAll(async () => { await admin.end(); });
  beforeEach(async () => { await admin.query('DELETE FROM job_prestart_evidence'); await admin.query('DELETE FROM jobs'); });
  afterEach(async () => {
    for (const c of extra.splice(0)) await c.end().catch(() => {});
    for (const o of open.splice(0)) { await o.h.close(); await o.proxy.close(); }
  });

  describe(`TY3 (e) (${config}) — claim com COMMIT de resultado desconhecido`, () => {
    it('(e1) confirmou antes da liberação: o handler nunca executa; devolução antes do início conferida campo a campo; last_error preservado; run_at entre dois limites', async () => {
      const id = await insertJob(admin, { attempts: 2, last_error: 'semeado' });
      const before = await jobRow(admin, id);
      const { h } = await setup((st) => ({
        onServerMessage: async (conn, m, ctx) => {
          if (conn.id === st.claimConn && ctx.pendingQuery === 'COMMIT' && m.type === 'C') {
            const r = (await admin.query('SELECT status, lease_token FROM jobs WHERE id = $1', [id])).rows[0];
            expect(r.status).toBe('running'); expect(r.lease_token).not.toBeNull();
            return 'close';
          }
          return [m.bytes];
        },
      }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      expect(c.kind).toBe('release_needed');
      if (c.kind !== 'release_needed') return;
      expect(h.pauses).toContain('commit_unknown');
      await waitConfirmed(h);
      const lo = (await admin.query('SELECT clock_timestamp() AS t')).rows[0].t;
      expect(await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token })).toEqual({ kind: 'returned', status: 'queued', prestartReturns: 1, executions: 1 });
      const hi = (await admin.query('SELECT clock_timestamp() AS t')).rows[0].t;
      const r = await jobRow(admin, id);
      expect(r).toMatchObject({ status: 'queued', attempts: before.attempts, prestart_returns: before.prestart_returns + 1, prestart_error: CLAIM_RELEASE_CAUSE,
        last_error: 'semeado', finished_at: null, lease_token: null, lease_expires_at: null, locked_at: null, locked_by: null });
      expect(r.run_at.getTime()).toBeGreaterThanOrEqual(lo.getTime()); expect(r.run_at.getTime()).toBeLessThanOrEqual(hi.getTime());
    });

    it('(e2) não confirmou, socket fechado: a sessão antiga faz ROLLBACK; a liberação vê queued e não escreve (ROLLBACK imediato)', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      const { h, proxy, st } = await setup((s) => ({ onClientMessage: (conn, _m, text) => (conn.id === s.claimConn && text === 'COMMIT' ? 'close' : 'pass') }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      expect(c.kind).toBe('release_needed');
      if (c.kind !== 'release_needed') return;
      await waitConfirmed(h);
      expect(await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token })).toEqual({ kind: 'not_ours', executions: 1 });
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 0, lease_token: null });
      // (e5c) ROLLBACK logo depois do SELECT, sem UPDATE
      const q = proxy.clientQueries(st.releaseConns[0]);
      const i = q.indexOf(CLAIM_RELEASE_SELECT_SQL);
      expect(q[i + 1]).toBe('ROLLBACK');
    });

    it('(e3)/(e4) COMMIT retido: com o COMMIT repassado durante a espera W da contenção, a linha confirma e a liberação devolve (attempts − 1); sem repasse e com o CancelRequest descartado, a contenção encerra a sessão antiga e o job fica queued com attempts inalterado', async () => {
      for (const forward of [true, false]) {
        await admin.query('DELETE FROM jobs');
        const id = await insertJob(admin, { attempts: 1 });
        let release!: () => void;
        const held = new Promise<void>((r) => { release = r; });
        const { h } = await setup((s) => ({
          onClientMessage: async (conn, _m, text) => { if (conn.id === s.claimConn && text === 'COMMIT') { await held; } return 'pass' as const; },
          onCancel: () => 'drop',
        }));
        const c = await runClaim({ ...h.deps, workerId: h.workerId }); // QT estoura com o socket aberto
        expect(c.kind).toBe('release_needed');
        if (c.kind !== 'release_needed') return;
        if (forward) release();
        await waitConfirmed(h);
        const r = await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token });
        if (forward) {
          expect(r).toMatchObject({ kind: 'returned', status: 'queued' });
          expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 1 });
        } else {
          expect(r).toMatchObject({ kind: 'not_ours' });
          expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 0 });
          release();
        }
        for (const o of open.splice(0)) { await o.h.close(); await o.proxy.close(); }
      }
    }, 30_000);

    for (const variant of ['e4', 'e2b', 'e4b'] as const) {
      it(`(${variant}) transação do claim pendente numa sessão de teste (o caso central do V365-01, sem a contenção do claim do próprio worker): a liberação espera o lock só pelo id e decide pela versão travada`, async () => {
        const id = await insertJob(admin, { attempts: 1 });
        const { h } = await setup(() => ({}), smallParams({ lockTimeoutMs: variant === 'e4b' ? 500 : 3000, statementTimeoutMs: 6000, idleInTxTimeoutMs: 15000, leaseSeconds: 30 }));
        const old = await connect('tf_test_old_claim');
        extra.push(old);
        await old.query('BEGIN');
        const tok = (await old.query(CLAIM_SQL, ['tf_test_old', 30])).rows[0].lease_token as string;
        const p = runClaimRelease(h.deps, { jobId: id, token: tok });
        expect(await waitsLock(h.app)).toBe(true); // a liberação ESPERA (nunca devolve 0 linhas de imediato)
        if (variant === 'e4b') {
          // a primeira execução recebe 55P03 (LT 500 ms); o COMMIT antigo é repassado durante a pausa de 1 s
          await new Promise((r) => setTimeout(r, 700));
          await old.query('COMMIT');
          expect(await p).toMatchObject({ kind: 'returned', status: 'queued', executions: 2 });
        } else if (variant === 'e4') {
          await old.query('COMMIT');
          expect(await p).toMatchObject({ kind: 'returned', status: 'queued', executions: 1 });
        } else {
          await old.query('ROLLBACK');
          expect(await p).toEqual({ kind: 'not_ours', executions: 1 });
        }
        const r = await jobRow(admin, id);
        if (variant === 'e2b') expect(r).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 0 });
        else expect(r).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 1, prestart_error: CLAIM_RELEASE_CAUSE }); // attempts − 1 sobre o valor confirmado (2)
      }, 20_000);
    }

    it('(e5a) outro dono: depois do ROLLBACK antigo, B reivindica; a liberação vê running com o token de B e não escreve', async () => {
      const id = await insertJob(admin);
      const { h } = await setup((s) => ({ onClientMessage: (conn, _m, text) => (conn.id === s.claimConn && text === 'COMMIT' ? 'close' : 'pass') }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'release_needed') throw new Error(c.kind);
      await waitConfirmed(h);
      const b = unitsHarness({ role: 'app', params: h.params });
      try {
        const jb = await runClaim({ ...b.deps, workerId: b.workerId });
        expect(jb.kind).toBe('claimed');
        const before = await jobRow(admin, id);
        expect(await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token })).toEqual({ kind: 'not_ours', executions: 1 });
        expect(await jobRow(admin, id)).toEqual(before);
      } finally { await b.close(); }
    });

    it('(e5b) outro dono com lote aberto (sessão de teste com FOR KEY SHARE, mantida até depois da desistência): a liberação espera até LT, 3 × 55P03 e desiste; job e token de B inalterados; o lote de B confirma', async () => {
      const id = await insertJob(admin);
      const { h } = await setup((s) => ({ onClientMessage: (conn, _m, text) => (conn.id === s.claimConn && text === 'COMMIT' ? 'close' : 'pass') }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'release_needed') throw new Error(c.kind);
      await waitConfirmed(h);
      const b = unitsHarness({ role: 'app', params: h.params });
      try {
        const jb = await runClaim({ ...b.deps, workerId: b.workerId });
        if (jb.kind !== 'claimed') throw new Error(jb.kind);
        expect((await runHeartbeat(b.deps, b.hb, { jobId: id, token: jb.job.lease_token }, 'initial')).kind).toBe('renewed');
        const lote = await connect('tf_test_e5b_lote');
        extra.push(lote);
        await lote.query('BEGIN');
        await lote.query('SELECT 1 FROM jobs WHERE id = $1 FOR KEY SHARE', [id]);
        const before = await jobRow(admin, id);
        const t = Date.now();
        const p = runClaimRelease(h.deps, { jobId: c.jobId, token: c.token });
        expect(await waitsLock(h.app)).toBe(true); // espera o lock (até LT) em cada execução
        expect(await p).toEqual({ kind: 'gave_up', executions: 3 });
        expect(Date.now() - t).toBeGreaterThanOrEqual(3 * h.params.lockTimeoutMs + 3000 - 100); // 3 × LT + pausas de 1 s e 2 s
        expect(await jobRow(admin, id)).toEqual(before); // job e token de B inalterados
        await lote.query('COMMIT'); // o lote de B confirma normalmente
        expect((await runHeartbeat(b.deps, b.hb, { jobId: id, token: jb.job.lease_token }, 'regular')).kind).toBe('renewed');
        expect((await jobRow(admin, id)).lease_token).toBe(jb.job.lease_token);
      } finally { await b.close(); }
    }, 30_000);

    it('(e5b) outro dono com o batimento pausado entre o UPDATE e o COMMIT (HBQ/1000 > 3 × LT/1000 + 3): a liberação recebe 3 × 55P03 e desiste; o batimento pausado de B termina por 25P03 depois da desistência e conta como falha de batimento de B', async () => {
      const p6 = smallParams({ lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000, leaseSeconds: 30, heartbeatSeconds: 10, heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 6000 });
      expect(p6.heartbeatQueryTimeoutMs / 1000).toBeGreaterThan(3 * p6.lockTimeoutMs / 1000 + 3); // condição da variante
      const id = await insertJob(admin);
      const { h } = await setup((s) => ({ onClientMessage: (conn, _m, text) => (conn.id === s.claimConn && text === 'COMMIT' ? 'close' : 'pass') }), p6);
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'release_needed') throw new Error(c.kind);
      await waitConfirmed(h);
      // B pelo próprio proxy: o COMMIT do batimento inicial de B não é repassado (pausa entre o UPDATE e o COMMIT)
      const beatConns = new Set<number>();
      const bProxy = await startPgProxy(testDbTarget(), {
        onClientMessage: (conn, _m, text) => {
          if (text === HEARTBEAT_INITIAL_SQL) beatConns.add(conn.id);
          return text === 'COMMIT' && beatConns.has(conn.id) ? 'drop' : 'pass';
        },
      });
      let bContain: Containment | undefined;
      const b = unitsHarness({ role: 'app', proxy: bProxy, params: p6, contain: (s) => { void bContain!.start(s); } });
      bContain = new Containment({ config: b.config, params: b.params, orphans: b.orphans, events: b.cap.events, diag: b.diag, autotestPassed: () => true, timers: new ManualClock().timers });
      try {
        const jb = await runClaim({ ...b.deps, workerId: b.workerId });
        if (jb.kind !== 'claimed') throw new Error(jb.kind);
        const before = await jobRow(admin, id);
        let beatDoneAt = 0;
        const beat = runHeartbeat(b.deps, b.hb, { jobId: id, token: jb.job.lease_token }, 'initial').finally(() => { beatDoneAt = Date.now(); });
        await expect.poll(async () => (await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state = 'idle in transaction'", [b.app])).rows[0].n, { timeout: 3000, interval: 20 }).toBe(1);
        const r = await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token });
        const gaveUpAt = Date.now();
        expect(r).toEqual({ kind: 'gave_up', executions: 3 });
        expect(await jobRow(admin, id)).toMatchObject({ status: before.status, lease_token: before.lease_token, attempts: before.attempts });
        const res = await beat;
        expect(res).toMatchObject({ kind: 'failed' }); // conta como falha de batimento de B
        expect(beatDoneAt).toBeGreaterThan(gaveUpAt); // termina depois da desistência
        expect(bProxy.log.some((e) => e.dir === 's2c' && e.type === 'E' && e.text === '25P03' && beatConns.has(e.conn))).toBe(true);
        expect(await jobRow(admin, id)).toMatchObject({ status: 'running', lease_token: jb.job.lease_token });
      } finally { await b.close(); await bProxy.close(); }
    }, 40_000);

    it('(e6a) conexão da liberação derrubada durante a espera de lock → nova execução sem releitura sem lock; depois a linha é devolvida', async () => {
      const id = await insertJob(admin);
      let dropOnce = true;
      const { h, st } = await setup((s) => ({
        onClientMessage: (conn, _m, text) => {
          if (text === CLAIM_RELEASE_SELECT_SQL && dropOnce && s.releaseConns.includes(conn.id)) {
            dropOnce = false;
            setTimeout(() => conn.close(), 200); // durante a espera do lock
          }
          return 'pass';
        },
      }), smallParams({ lockTimeoutMs: 3000, statementTimeoutMs: 6000, idleInTxTimeoutMs: 15000, leaseSeconds: 30 }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      const lock = await connect('tf_test_e_lock');
      extra.push(lock);
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
      const rec = installPgRecorder();
      try {
        const p = runClaimRelease(h.deps, { jobId: id, token: c.job.lease_token });
        await new Promise((r) => setTimeout(r, 1500)); // a primeira execução cai; a pausa de 1 s; a segunda espera o lock
        await lock.query('ROLLBACK');
        expect(await p).toMatchObject({ kind: 'returned', executions: 2 });
        const reads = rec.queries.filter((q) => q.client.applicationName === h.app && /FROM jobs/.test(q.text));
        expect(reads.every((q) => /FOR UPDATE|^UPDATE|^INSERT/.test(q.text))).toBe(true); // nenhuma leitura de jobs sem lock
      } finally { rec.uninstall(); }
      expect(st.releaseConns.length).toBe(2);
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 0, prestart_returns: 1 });
    });

    it('(e3b1) liberação imediata esgotada (3 × 55P03, sessão de teste segura a linha) → job running sem início; a liberação adiada em t0 + IT + ST + LT o devolve (attempts − 1)', async () => {
      const id = await insertJob(admin, { attempts: 2 });
      const { h } = await setup(() => ({}));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      const lock = await connect('tf_test_e_lock');
      extra.push(lock);
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
      expect(await runClaimRelease(h.deps, { jobId: id, token: c.job.lease_token })).toEqual({ kind: 'gave_up', executions: 3 });
      await lock.query('ROLLBACK');
      const r0 = await jobRow(admin, id);
      expect(r0).toMatchObject({ status: 'running', attempts: 3 });
      expect(r0.locked_us).toBe(r0.claimed_us);
      const clock = new ManualClock();
      const results: unknown[] = [];
      const slot = new DeferredReleaseSlot({ ...h.deps, clock }, (r) => results.push(r));
      expect(slot.schedule({ jobId: id, token: c.job.lease_token }, clock.time.now())).toBe('scheduled');
      clock.advanceTime(h.params.idleInTxTimeoutMs + h.params.statementTimeoutMs + h.params.lockTimeoutMs);
      clock.runDueTimers();
      await expect.poll(() => results.length, { timeout: 5000 }).toBe(1);
      expect(results[0]).toMatchObject({ kind: 'returned', executions: 1 });
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 2, prestart_returns: 1 });
    }, 20_000);
  });

  /**
   * B-F2-1 (SA §3.4, V364-05 e V365-05): o `25P03` recebido numa consulta ativa e o erro do servidor que encerra a
   * sessão (severidade FATAL ou PANIC) são resultado desconhecido — o envoltório não envia `ROLLBACK` e a unidade segue o
   * próprio fluxo (liberação do claim: nova execução direta; revogação: releitura NV9 e nova execução). Erros conhecidos
   * (ERROR com `ReadyForQuery`) continuam conhecidos. Tudo pelo envoltório real, com o servidor real ou pelo proxy.
   */
  describe(`B-F2-1 (${config}) — 25P03 e FATAL/PANIC numa consulta ativa`, () => {
    it('(e6b) a liberação pausada entre a resposta do SELECT … FOR UPDATE e o UPDATE além de IT → 25P03 pelo listener, nova execução, mesmo desfecho (devolução antes do início)', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      let holdOnce = true;
      const errs: Record<string, string>[] = [];
      const { h, proxy, st } = await setup((s) => ({
        onServerMessage: async (conn, m, ctx) => {
          if (conn.id === s.claimConn && ctx.pendingQuery === 'COMMIT' && m.type === 'C') return 'close'; // o claim confirmou; resposta perdida
          if (m.type === 'E') errs.push(errorFields(m));
          return [m.bytes];
        },
        onClientMessage: async (conn, _m, text) => {
          // pausa além de IT: o Parse do UPDATE (e, atrás dele na fila, Bind/Execute/Sync) só segue depois de IT + 1 s
          if (text === PRESTART_RETURN_SQL && holdOnce && s.releaseConns.includes(conn.id)) { holdOnce = false; await new Promise((r) => setTimeout(r, 4000)); }
          return 'pass' as const;
        },
      }), smallParams({ lockTimeoutMs: 500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 3000, leaseSeconds: 30 })); // IT < QT (= ST + LT): o servidor encerra por ociosidade antes do prazo do cliente
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'release_needed') throw new Error(c.kind);
      await waitConfirmed(h);
      const t = Date.now();
      const r = await runClaimRelease(h.deps, { jobId: c.jobId, token: c.token });
      expect(r).toEqual({ kind: 'returned', status: 'queued', prestartReturns: 1, executions: 2 });
      expect(Date.now() - t).toBeGreaterThanOrEqual(h.params.idleInTxTimeoutMs - 200);
      expect(st.releaseConns.length).toBe(2);
      expect(proxy.log.some((e) => e.dir === 's2c' && e.type === 'E' && e.text === '25P03' && e.conn === st.releaseConns[0])).toBe(true);
      expect(errs).toContainEqual(expect.objectContaining({ C: '25P03', S: 'FATAL' })); // no servidor real, o 25P03 vem com severidade FATAL
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 1, prestart_error: CLAIM_RELEASE_CAUSE });
    }, 30_000);


    /** Substitui a resposta do servidor à consulta `sql` (na conexão escolhida) pelas mensagens dadas; descarta o resto até o `ReadyForQuery` real. */
    function replaceResponse(sql: string, pick: (conn: number) => boolean, reply: (conn: { close(): void }) => Buffer[], once = true): ProxyRules['onServerMessage'] {
      let used = false;
      const replacing = new Set<number>();
      return async (conn, m, ctx): Promise<ServerAction> => {
        if (replacing.has(conn.id)) { if (m.type === 'Z') replacing.delete(conn.id); return []; }
        if (ctx.pendingQuery === sql && pick(conn.id) && !(once && used)) {
          used = true;
          if (m.type !== 'Z') replacing.add(conn.id);
          return reply(conn);
        }
        return [m.bytes];
      };
    }

    it('FATAL real (pg_terminate_backend da sessão da liberação esperando o lock) → resultado desconhecido: sem ROLLBACK, nova execução direta, mesmo desfecho', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      const { h, proxy, st } = await setup(() => ({}), smallParams({ lockTimeoutMs: 3000, statementTimeoutMs: 6000, idleInTxTimeoutMs: 15000, leaseSeconds: 30 }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      const lock = await connect('tf_test_bf21_lock');
      extra.push(lock);
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
      const p = runClaimRelease(h.deps, { jobId: id, token: c.job.lease_token });
      expect(await waitsLock(h.app)).toBe(true);
      const pid = (await admin.query("SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [h.app])).rows[0].pid;
      expect((await admin.query('SELECT pg_terminate_backend($1) AS ok', [pid])).rows[0].ok).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      await lock.query('ROLLBACK');
      expect(await p).toEqual({ kind: 'returned', status: 'queued', prestartReturns: 1, executions: 2 });
      expect(proxy.log.some((e) => e.dir === 's2c' && e.type === 'E' && e.text === '57P01' && e.conn === st.releaseConns[0])).toBe(true);
      expect(proxy.clientQueries(st.releaseConns[0])).not.toContain('ROLLBACK');
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 1 });
    }, 30_000);

    it('PANIC injetado (ErrorResponse PANIC e fim da sessão 300 ms depois) → resultado desconhecido, sem ROLLBACK, nova execução', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      const { h, proxy, st } = await setup((s) => ({
        onServerMessage: replaceResponse(CLAIM_RELEASE_SELECT_SQL, (cid) => s.releaseConns.includes(cid), (conn) => {
          setTimeout(() => conn.close(), 300);
          return [build.errorResponse('XX000', 'PANIC injetado pelo proxy de teste', 'PANIC')];
        }),
      }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      expect(await runClaimRelease(h.deps, { jobId: id, token: c.job.lease_token })).toEqual({ kind: 'returned', status: 'queued', prestartReturns: 1, executions: 2 });
      expect(st.releaseConns.length).toBe(2);
      expect(proxy.clientQueries(st.releaseConns[0])).not.toContain('ROLLBACK');
      expect(await jobRow(admin, id)).toMatchObject({ status: 'queued', attempts: 1, prestart_returns: 1 });
    }, 20_000);

    it('25P03 injetado com severidade ERROR e fim da sessão 300 ms depois (cláusula do SQLSTATE, independente da severidade) → resultado desconhecido, nova execução', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      const { h, proxy, st } = await setup((s) => ({
        onServerMessage: replaceResponse(CLAIM_RELEASE_SELECT_SQL, (cid) => s.releaseConns.includes(cid), (conn) => {
          setTimeout(() => conn.close(), 300);
          return [build.errorResponse('25P03', '25P03 injetado pelo proxy de teste', 'ERROR')];
        }),
      }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      expect(await runClaimRelease(h.deps, { jobId: id, token: c.job.lease_token })).toEqual({ kind: 'returned', status: 'queued', prestartReturns: 1, executions: 2 });
      expect(proxy.clientQueries(st.releaseConns[0])).not.toContain('ROLLBACK');
    }, 20_000);

    it('erro conhecido (ERROR com ReadyForQuery, mesmo SQLSTATE XX000) continua conhecido: ROLLBACK, sem nova execução (fora do orçamento)', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      const { h, proxy, st } = await setup((s) => ({
        onServerMessage: replaceResponse(CLAIM_RELEASE_SELECT_SQL, (cid) => s.releaseConns.includes(cid), () => [build.errorResponse('XX000', 'ERROR injetado pelo proxy de teste', 'ERROR'), build.readyForQuery('E')]),
      }));
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      expect(await runClaimRelease(h.deps, { jobId: id, token: c.job.lease_token })).toEqual({ kind: 'failed', sqlstate: 'XX000', executions: 1 });
      expect(st.releaseConns.length).toBe(1);
      const q = proxy.clientQueries(st.releaseConns[0]);
      expect(q[q.indexOf(CLAIM_RELEASE_SELECT_SQL) + 1]).toBe('ROLLBACK');
      expect(await jobRow(admin, id)).toMatchObject({ status: 'running', lease_token: c.job.lease_token });
    }, 20_000);

    it('revogação: 25P03 numa consulta ativa (UPDATE retido além de IT) → resultado desconhecido → releitura NV9 → nova execução → revogada', async () => {
      const id = await insertJob(admin, { attempts: 1 });
      let holdOnce = true;
      const { h, proxy } = await setup(() => ({
        onClientMessage: async (_conn, _m, text) => {
          if (text === REVOKE_COMPLETE_SQL && holdOnce) { holdOnce = false; await new Promise((r) => setTimeout(r, 4000)); }
          return 'pass' as const;
        },
      }), smallParams({ lockTimeoutMs: 500, statementTimeoutMs: 5000, idleInTxTimeoutMs: 3000, leaseSeconds: 30 })); // IT < QT
      const c = await runClaim({ ...h.deps, workerId: h.workerId });
      if (c.kind !== 'claimed') throw new Error(c.kind);
      expect(await runRevoke(h.deps, 'complete', { jobId: id, token: c.job.lease_token })).toEqual({ kind: 'revoked', executions: 2 });
      expect(proxy.log.some((e) => e.dir === 's2c' && e.type === 'E' && e.text === '25P03')).toBe(true);
      expect(proxy.clientQueries()).toContain(REREAD_SQL); // releitura NV9 entre as execuções
      expect(await jobRow(admin, id)).toMatchObject({ status: 'succeeded', lease_token: null });
    }, 30_000);
  });
}
