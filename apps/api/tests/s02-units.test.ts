/**
 * S0.2 PR 2c-1 — unidades de posse contra o banco real (K15), sem proxy: TL1–TL5, TR1, TR2, TR5–TR8, TB1–TB3,
 * revogações, evidência (refazer por linha e falha sistêmica), vagas únicas e PR2B2-05.
 * As unidades rodam pelo envoltório de teste (lista de teste dos grupos 1 e 2), com a role hostil do PR 2a, e nenhuma
 * está ligada ao `worker.ts` (verificação NA em `s02-static`).
 */
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ManualClock } from './support/manual-clock.js';
import { HeartbeatConnection } from '../src/worker/protocol/dedicated-client.js';
import { ChannelBusyError } from '../src/worker/protocol/envelope.js';
import { PRESTART_RETURN_LIMIT } from '../src/worker/protocol/params.js';
import { runClaim } from '../src/worker/protocol/units/claim.js';
import { CLAIM_RELEASE_CAUSE, DeferredReleaseSlot, runClaimRelease } from '../src/worker/protocol/units/claim-release.js';
import { runHeartbeat } from '../src/worker/protocol/units/heartbeat.js';
import { GRACEFUL_CAUSE, GracefulSlot, runPrestartGraceful } from '../src/worker/protocol/units/prestart-graceful.js';
import { RecoveryState, runRecovery, SKIP_BACKOFF_BASE_MS } from '../src/worker/protocol/units/recovery.js';
import { runRevoke } from '../src/worker/protocol/units/revoke.js';
import { protocolR1 } from './support/protocol-r1.js';
import { installPgRecorder } from './support/pg-recorder.js';
import { smallParams } from './support/protocol-env.js';
import { adminClient, roleClient } from './support/s02-db.js';
import { ROLES } from './support/s02-provision.js';
import { ageLease, insertJob, jobRow, unitsHarness, type UnitsHarness } from './support/units-harness.js';

let admin: pg.Client;
const open: UnitsHarness[] = [];
const P = () => smallParams({ leaseSeconds: 30, recoveryGraceSeconds: 5, heartbeatSeconds: 5, heartbeatLockTimeoutMs: 500, heartbeatQueryTimeoutMs: 2000, selfFenceSeconds: 15 });
const H = (o: Parameters<typeof unitsHarness>[0] = {}) => { const h = unitsHarness({ params: P(), ...o }); open.push(h); return h; };

beforeAll(async () => { admin = await adminClient(); });
afterAll(async () => { await admin.end(); });
beforeEach(async () => {
  await admin.query('DELETE FROM job_prestart_evidence');
  await admin.query('DELETE FROM jobs');
});
afterEach(async () => { for (const h of open.splice(0)) await h.close(); });

async function claimOne(h: UnitsHarness) {
  const r = await runClaim({ ...h.deps, workerId: h.workerId });
  if (r.kind !== 'claimed') throw new Error(`claim: ${r.kind}`);
  return r.job;
}
const evidence = async (id: string) => (await admin.query('SELECT * FROM job_prestart_evidence WHERE job_id = $1 ORDER BY id', [id])).rows;

describe('TL1 — claim gera token novo e lease (SA §5)', () => {
  it('claim: running, attempts+1, token, locked_at = claimed_at (um carimbo), lease = claimed_at + TTL, payload como texto', async () => {
    const h = H();
    const id = await insertJob(admin, { attempts: 2, last_error: 'falha anterior' });
    const job = await claimOne(h);
    expect(job.id).toBe(id);
    expect(typeof job.payload_text).toBe('string');
    expect(JSON.parse(job.payload_text)).toEqual({ k: 1 });
    const r = await jobRow(admin, id);
    expect(r).toMatchObject({ status: 'running', attempts: 3, lease_token: job.lease_token, locked_by: h.workerId, last_error: 'falha anterior' });
    expect(r.locked_us).toBe(r.claimed_us);
    const ttl = (await admin.query('SELECT extract(epoch FROM lease_expires_at - claimed_at)::numeric AS s FROM jobs WHERE id = $1', [id])).rows[0].s;
    expect(Number(ttl)).toBe(30);
    expect(await runClaim({ ...h.deps, workerId: h.workerId })).toEqual({ kind: 'empty' });
  });

  it('cada claim gera um token novo; job running nunca é candidato; R1 sem violação', async () => {
    const h = H();
    const id = await insertJob(admin);
    const rec = installPgRecorder();
    try {
      const a = await claimOne(h);
      expect(await runClaim({ ...h.deps, workerId: h.workerId })).toEqual({ kind: 'empty' });
      expect(await runRevoke(h.deps, 'graceful', { jobId: id, token: a.lease_token })).toMatchObject({ kind: 'revoked' });
      const b = await claimOne(h);
      expect(b.lease_token).not.toBe(a.lease_token);
      expect(protocolR1(rec)).toEqual([]);
      expect(rec.unresolved()).toEqual([]);
    } finally { rec.uninstall(); }
  });
});

describe('TL2–TL3 — heartbeat (SA §5)', () => {
  it('batimento inicial grava claimed_at + 1 µs; regular ≥ claimed_at + 2 µs; renova o lease; token errado → 0 linhas, linha inalterada', async () => {
    const h = H();
    const id = await insertJob(admin);
    const job = await claimOne(h);
    const t = { jobId: id, token: job.lease_token };
    const b1 = await runHeartbeat(h.deps, h.hb, t, 'initial');
    expect(b1.kind).toBe('renewed');
    let r = await jobRow(admin, id);
    expect(r.mark).toMatchObject({ milliseconds: 0.001 });
    const b2 = await runHeartbeat(h.deps, h.hb, t, 'regular');
    expect(b2.kind).toBe('renewed');
    r = await jobRow(admin, id);
    expect(Number(r.mark.milliseconds ?? 0) * 1000 + Number(r.mark.seconds ?? 0) * 1e6).toBeGreaterThanOrEqual(2);
    expect(h.hb.opened).toBe(1); // a mesma conexão dedicada nos dois batimentos
    const before = await jobRow(admin, id);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: '00000000-0000-4000-8000-000000000000' }, 'regular')).toMatchObject({ kind: 'lost' });
    expect(await jobRow(admin, id)).toEqual(before);
  });

  it('relógio do servidor recuado: o regular ainda grava ≥ claimed_at + 2 µs (GREATEST)', async () => {
    const h = H();
    const id = await insertJob(admin);
    const job = await claimOne(h);
    await admin.query("UPDATE jobs SET claimed_at = clock_timestamp() + interval '1 hour', locked_at = clock_timestamp() + interval '1 hour' WHERE id = $1", [id]);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: job.lease_token }, 'regular')).toMatchObject({ kind: 'renewed' });
    const r = await jobRow(admin, id);
    expect(r.mark).toMatchObject({ milliseconds: 0.002 });
  });

  it('TL3: heartbeat depois da recuperação → 0 linhas (posse perdida)', async () => {
    const h = H();
    const id = await insertJob(admin);
    const job = await claimOne(h);
    await runHeartbeat(h.deps, h.hb, { jobId: id, token: job.lease_token }, 'initial');
    await ageLease(admin, id, 60);
    expect((await runRecovery(h.deps, new RecoveryState())).kind).toBe('done');
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: job.lease_token }, 'regular')).toMatchObject({ kind: 'lost' });
  });
});

describe('Conexão dedicada do heartbeat (fora do max; um batimento por vez)', () => {
  it('encerrada pelo servidor entre batimentos → recriada no batimento seguinte, que renova', async () => {
    const h = H();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'renewed' });
    const all = (await admin.query('SELECT pid FROM pg_stat_activity WHERE application_name = $1', [h.app])).rows.map((r) => r.pid as number);
    const pid = all.find((p) => !h.pids.includes(p))!;
    expect(pid, JSON.stringify({ all, pool: h.pids })).toBeDefined();
    const same = await roleClient(ROLES.hostile, 'tf_test_terminate'); // a role do worker pode encerrar as próprias sessões
    try { await same.query('SELECT pg_terminate_backend($1)', [pid]); } finally { await same.end(); }
    await new Promise((r) => setTimeout(r, 200));
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'regular')).toMatchObject({ kind: 'renewed' });
    expect(h.hb.opened).toBe(2);
  });

  it('depois de close() (timer parado): nenhuma conexão nova; o batimento falha sem enviar nada', async () => {
    const h = H();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    h.hb.close();
    expect(h.hb.isClosed).toBe(true);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'failed', cause: 'acquire_error' });
    expect(h.hb.opened).toBe(0);
  });

  it('falha ao conectar (servidor inacessível) → aquisição sem sucesso, conexão destruída, nada pendente', async () => {
    const h = H();
    const bad = new HeartbeatConnection({ ...h.config, host: '127.0.0.1', port: 1 }, 500, 500, h.diag, h.cap.events);
    expect(await runHeartbeat(h.deps, bad, { jobId: '00000000-0000-4000-8000-000000000000', token: '00000000-0000-4000-8000-000000000000' }, 'initial')).toMatchObject({ kind: 'failed', cause: 'acquire_error' });
    expect(bad.opened).toBe(1);
    bad.close();
  });
});

describe('TL4 — conclusão, falha e liberação tardias = 0 linhas com a linha inalterada (SA §5.1)', () => {
  for (const k of ['complete', 'fail', 'graceful'] as const) {
    it(`${k}: token trocado → fenced, sem nova tentativa, job.fenced, linha inalterada`, async () => {
      const h = H();
      const id = await insertJob(admin);
      const job = await claimOne(h);
      await admin.query('UPDATE jobs SET lease_token = gen_random_uuid() WHERE id = $1', [id]);
      const before = await jobRow(admin, id);
      expect(await runRevoke(h.deps, k, { jobId: id, token: job.lease_token, error: 'x' })).toEqual({ kind: 'fenced', executions: 1 });
      expect(await jobRow(admin, id)).toEqual(before);
      expect(h.cap.named('job.fenced')).toHaveLength(1);
    });
  }

  it('revogações no caminho normal: conclusão, falha (backoff e dead) e liberação graceful', async () => {
    const h = H();
    const a = await insertJob(admin);
    let j = await claimOne(h);
    expect(await runRevoke(h.deps, 'complete', { jobId: a, token: j.lease_token })).toEqual({ kind: 'revoked', executions: 1 });
    expect(await jobRow(admin, a)).toMatchObject({ status: 'succeeded', last_error: null, lease_token: null, lease_expires_at: null, locked_at: null, locked_by: null });
    const b = await insertJob(admin, { attempts: 1, max_attempts: 3 });
    j = await claimOne(h);
    expect(await runRevoke(h.deps, 'fail', { jobId: b, token: j.lease_token, error: 'falhou' })).toMatchObject({ kind: 'revoked' });
    let r = await jobRow(admin, b);
    expect(r).toMatchObject({ status: 'queued', attempts: 2, last_error: 'falhou', finished_at: null, lease_token: null });
    const backoff = (await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp())::float AS s FROM jobs WHERE id = $1', [b])).rows[0].s;
    expect(backoff).toBeGreaterThan(55); expect(backoff).toBeLessThanOrEqual(60); // 30 × 2^(2−1)
    await admin.query('UPDATE jobs SET run_at = clock_timestamp() WHERE id = $1', [b]);
    j = await claimOne(h);
    expect(await runRevoke(h.deps, 'fail', { jobId: b, token: j.lease_token, error: 'final' })).toMatchObject({ kind: 'revoked' });
    r = await jobRow(admin, b);
    expect(r.status).toBe('dead'); expect(r.finished_at).not.toBeNull(); expect(r.last_error).toBe('final');
    const c = await insertJob(admin, { attempts: 1 });
    j = await claimOne(h);
    expect(await runRevoke(h.deps, 'graceful', { jobId: c, token: j.lease_token })).toMatchObject({ kind: 'revoked' });
    expect(await jobRow(admin, c)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'liberado no encerramento', lease_token: null });
  });
});

describe('TL5, TR1, TR2, TR5 — recuperação em duas instruções (SA §5.2)', () => {
  it('TL5: (R-a) e (R-b) em instruções separadas da mesma transação, com SKIP LOCKED e clock_timestamp()', async () => {
    const h = H();
    const id = await insertJob(admin);
    await claimOne(h);
    await ageLease(admin, id, 60);
    const rec = installPgRecorder();
    try {
      const res = await runRecovery(h.deps, new RecoveryState());
      expect(res).toMatchObject({ kind: 'done', recovered: [{ id }] });
      const body = rec.queries.filter((q) => (q.client.applicationName ?? '') === h.app).map((q) => q.text);
      const ia = body.findIndex((t) => /FOR UPDATE SKIP LOCKED/.test(t));
      const ib = body.findIndex((t) => /^UPDATE jobs SET status=CASE/.test(t));
      expect(ia).toBeGreaterThan(0); expect(ib).toBe(ia + 1);
      expect(body[ia]).toMatch(/clock_timestamp\(\)/); expect(body[ib]).toMatch(/clock_timestamp\(\)/);
      expect(protocolR1(rec)).toEqual([]);
    } finally { rec.uninstall(); }
  });

  it('TR1: grace respeitado (vencido há menos que G: nada; além de G: recupera)', async () => {
    const h = H();
    const id = await insertJob(admin);
    await claimOne(h);
    await ageLease(admin, id, 3); // G = 5
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [] });
    await ageLease(admin, id, 6);
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id }] });
  });

  it('TR2: job legado sem lease (claim anterior à S0.2) → 15 min + G desde locked_at; consome a tentativa como antes', async () => {
    const h = H();
    const young = await insertJob(admin, { status: 'running', attempts: 1 });
    const old = await insertJob(admin, { status: 'running', attempts: 1 });
    await admin.query("UPDATE jobs SET locked_at = clock_timestamp() - interval '15 minutes' - interval '3 seconds', locked_by = 'legado' WHERE id = $1", [young]);
    await admin.query("UPDATE jobs SET locked_at = clock_timestamp() - interval '15 minutes' - interval '6 seconds', locked_by = 'legado' WHERE id = $1", [old]);
    const res = await runRecovery(h.deps, new RecoveryState());
    expect(res).toMatchObject({ kind: 'done', recovered: [{ id: old, ns: false, o14Suspect: false, status: 'queued' }], evidence: 0 });
    expect(await jobRow(admin, young)).toMatchObject({ status: 'running' });
    expect(await jobRow(admin, old)).toMatchObject({ status: 'queued', attempts: 1, last_error: 'lease expirado (worker perdido)', locked_by: null });
  });

  it('TR5: 3 réplicas recuperando ao mesmo tempo produzem conjuntos disjuntos', async () => {
    const hs = [H(), H(), H()];
    const ids: string[] = [];
    for (let i = 0; i < 240; i++) ids.push(await insertJob(admin, { status: 'running', attempts: 1 }));
    await admin.query("UPDATE jobs SET locked_at = clock_timestamp() - interval '1 hour', locked_by = 'legado'");
    const seen: string[] = [];
    for (let round = 0; round < 3; round++) {
      const rs = await Promise.all(hs.map((h) => runRecovery(h.deps, new RecoveryState())));
      for (const r of rs) if (r.kind === 'done') seen.push(...r.recovered.map((x) => x.id));
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(new Set(seen)).toEqual(new Set(ids));
  });
});

describe('TB1–TB3 — backoff, dead-letter e attempts na recuperação', () => {
  it('TB1/TB3: execução iniciada → queued com backoff 30 × 2^(attempts−1), attempts preservado; TB2: attempts = max → dead', async () => {
    const h = H();
    const a = await insertJob(admin, { attempts: 1, max_attempts: 5 });
    let j = await claimOne(h);
    await runHeartbeat(h.deps, h.hb, { jobId: a, token: j.lease_token }, 'initial');
    await runHeartbeat(h.deps, h.hb, { jobId: a, token: j.lease_token }, 'regular');
    await ageLease(admin, a, 60);
    expect(await runRecovery(h.deps, new RecoveryState())).toMatchObject({ kind: 'done', recovered: [{ id: a, ns: false, status: 'queued' }] });
    const r = await jobRow(admin, a);
    expect(r).toMatchObject({ attempts: 2, prestart_returns: 0, last_error: 'lease expirado (worker perdido)' });
    const s = (await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp())::float AS s FROM jobs WHERE id = $1', [a])).rows[0].s;
    expect(s).toBeGreaterThan(55); expect(s).toBeLessThanOrEqual(60);
    const b = await insertJob(admin, { attempts: 2, max_attempts: 3 });
    j = await claimOne(h);
    await runHeartbeat(h.deps, h.hb, { jobId: b, token: j.lease_token }, 'initial');
    await runHeartbeat(h.deps, h.hb, { jobId: b, token: j.lease_token }, 'regular');
    await ageLease(admin, b, 60);
    await runRecovery(h.deps, new RecoveryState());
    const d = await jobRow(admin, b);
    expect(d).toMatchObject({ status: 'dead', attempts: 3, last_error: 'lease expirado (worker perdido)' });
    expect(d.finished_at).not.toBeNull();
  });
});

describe('TR6 — devolução durável pela recuperação (NS)', () => {
  it('claim sem batimento inicial → queued, attempts − 1, prestart_returns + 1, prestart_error, last_error preservado, locked_by nulo; inclusive com attempts = max', async () => {
    const h = H();
    const id = await insertJob(admin, { attempts: 4, max_attempts: 5, last_error: 'semeado' });
    await claimOne(h); // attempts 5 = max
    await ageLease(admin, id, 60);
    const res = await runRecovery(h.deps, new RecoveryState());
    expect(res).toMatchObject({ kind: 'done', recovered: [{ id, ns: true, o14Suspect: false, status: 'queued', prestartReturns: 1 }], evidence: 0 });
    const r = await jobRow(admin, id);
    expect(r).toMatchObject({ status: 'queued', attempts: 4, prestart_returns: 1, prestart_error: 'claim sem início confirmado (lease vencido)',
      last_error: 'semeado', finished_at: null, lease_token: null, lease_expires_at: null, locked_at: null, locked_by: null });
    expect(h.cap.named('job.prestart_return')[0].fields).toMatchObject({ job_id: id, prestart_returns: 1, via: 'recovery' });
    expect(await evidence(id)).toEqual([]);
  });
});

describe('TR7 — limite de devoluções antes do início (5), pelos três caminhos', () => {
  const paths = {
    claim_release: async (h: UnitsHarness, id: string, token: string) => runClaimRelease(h.deps, { jobId: id, token }),
    graceful: async (h: UnitsHarness, id: string, token: string) => runPrestartGraceful(h.deps, { jobId: id, token, hu: Date.now() }),
    recovery: async (h: UnitsHarness, id: string) => { await ageLease(admin, id, 60); return runRecovery(h.deps, new RecoveryState()); },
  } as const;
  const cause = { claim_release: CLAIM_RELEASE_CAUSE, graceful: GRACEFUL_CAUSE, recovery: 'claim sem início confirmado (lease vencido)' };
  for (const [name, run] of Object.entries(paths) as [keyof typeof paths, (h: UnitsHarness, id: string, t: string) => Promise<unknown>][]) {
    it(`${name}: 4 → fila com 5 (limite inferior); 5 → dead com 6, finished_at, last_error do limite, attempts sem consumo e evidência prestart_limit na mesma transação`, async () => {
      const h = H();
      const a = await insertJob(admin, { attempts: 2, prestart_returns: PRESTART_RETURN_LIMIT - 1, last_error: 'semeado' });
      let j = await claimOne(h);
      await run(h, a, j.lease_token);
      expect(await jobRow(admin, a)).toMatchObject({ status: 'queued', attempts: 2, prestart_returns: 5, last_error: 'semeado', prestart_error: cause[name] });
      const backoff = (await admin.query('SELECT extract(epoch FROM run_at - clock_timestamp())::float AS s FROM jobs WHERE id = $1', [a])).rows[0].s;
      expect(backoff).toBeGreaterThan(235); expect(backoff).toBeLessThanOrEqual(240); // 30 × 2^(prestart_returns − 1), com o valor anterior (4)
      expect(await evidence(a)).toEqual([]);
      await admin.query('DELETE FROM jobs');
      const b = await insertJob(admin, { attempts: 2, prestart_returns: PRESTART_RETURN_LIMIT, last_error: 'semeado' });
      j = await claimOne(h);
      await run(h, b, j.lease_token);
      const r = await jobRow(admin, b);
      expect(r).toMatchObject({ status: 'dead', attempts: 2, prestart_returns: 6, last_error: 'limite de devoluções antes do início atingido', prestart_error: cause[name], lease_token: null });
      expect(r.finished_at).not.toBeNull();
      const ev = await evidence(b);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ reason: 'prestart_limit', claim_token: j.lease_token, job_type: 's02.unit', attempts: 2, prestart_returns: 6,
        prestart_error: cause[name], last_error: 'limite de devoluções antes do início atingido', job_status_after: 'dead', state: 'pending' });
      const us = (await admin.query("SELECT to_char(e.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') = to_char(j.claimed_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI:SS.US') AS same FROM job_prestart_evidence e JOIN jobs j ON j.id = e.job_id WHERE e.job_id = $1", [b])).rows[0];
      expect(us.same).toBe(true); // claimed_at com microssegundos, lido da própria linha (V3611-11)
    });
  }

  it('segunda devolução do mesmo claim (token já nulo) não incrementa de novo', async () => {
    const h = H();
    const a = await insertJob(admin);
    const j = await claimOne(h);
    expect(await runClaimRelease(h.deps, { jobId: a, token: j.lease_token })).toMatchObject({ kind: 'returned', prestartReturns: 1 });
    expect(await runClaimRelease(h.deps, { jobId: a, token: j.lease_token })).toEqual({ kind: 'not_ours', executions: 1 });
    expect(await runPrestartGraceful(h.deps, { jobId: a, token: j.lease_token, hu: Date.now() })).toMatchObject({ kind: 'not_ours' });
    expect(await jobRow(admin, a)).toMatchObject({ prestart_returns: 1, status: 'queued', attempts: 0 });
  });
});

describe('TR8 — evidência de suspeito de O14', () => {
  it('só o batimento inicial → o14_suspect com job_status_after; batimento regular, NS e legado → nenhuma; repetir não duplica', async () => {
    const h = H();
    const o14 = await insertJob(admin, { attempts: 0 });
    let j = await claimOne(h);
    const tok = j.lease_token;
    await runHeartbeat(h.deps, h.hb, { jobId: o14, token: j.lease_token }, 'initial');
    const reg = await insertJob(admin);
    j = await claimOne(h);
    await runHeartbeat(h.deps, h.hb, { jobId: reg, token: j.lease_token }, 'initial');
    await runHeartbeat(h.deps, h.hb, { jobId: reg, token: j.lease_token }, 'regular');
    const ns = await insertJob(admin);
    await claimOne(h);
    await admin.query('UPDATE jobs SET lease_expires_at = clock_timestamp() - interval \'1 minute\' WHERE status = \'running\'');
    const res = await runRecovery(h.deps, new RecoveryState());
    expect(res).toMatchObject({ kind: 'done', evidence: 1 });
    const ev = await evidence(o14);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ reason: 'o14_suspect', claim_token: tok, job_status_after: 'queued', attempts: 1 });
    expect(await evidence(reg)).toEqual([]);
    expect(await evidence(ns)).toEqual([]);
    // repetir a recuperação do mesmo claim (linha já devolvida) não grava de novo; o ON CONFLICT também protege
    await admin.query(`INSERT INTO job_prestart_evidence (job_id, job_type, reason, claim_token, attempts, max_attempts, prestart_returns, job_status_after)
      SELECT job_id, job_type, reason, claim_token, attempts, max_attempts, prestart_returns, job_status_after FROM job_prestart_evidence WHERE job_id = $1
      ON CONFLICT (job_id, reason, claim_token) DO NOTHING`, [o14]);
    expect(await evidence(o14)).toHaveLength(1);
  });
});

describe('Evidência na recuperação: refazer por linha, exclusão com backoff e falha sistêmica (SA §5.1)', () => {
  beforeAll(async () => {
    await admin.query(`CREATE OR REPLACE FUNCTION public.tf_test_evidence_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.job_type = 's02.ev_check' THEN RAISE EXCEPTION 'evidência recusada (teste)' USING ERRCODE = '23514'; END IF;
        IF NEW.job_type = 's02.ev_priv' THEN RAISE EXCEPTION 'sem privilégio (teste)' USING ERRCODE = '42501'; END IF;
        RETURN NEW;
      END $$`);
    await admin.query('DROP TRIGGER IF EXISTS tf_test_evidence_fail ON public.job_prestart_evidence');
    await admin.query('CREATE TRIGGER tf_test_evidence_fail BEFORE INSERT ON public.job_prestart_evidence FOR EACH ROW EXECUTE FUNCTION public.tf_test_evidence_fail()');
  });
  afterAll(async () => {
    await admin.query('DROP TRIGGER IF EXISTS tf_test_evidence_fail ON public.job_prestart_evidence');
    await admin.query('DROP FUNCTION IF EXISTS public.tf_test_evidence_fail()');
  });

  async function o14Job(h: UnitsHarness, type: string): Promise<string> {
    const id = await insertJob(admin, { type });
    const j = await claimOne(h);
    await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial');
    await ageLease(admin, id, 60);
    return id;
  }

  it('uma linha defeituosa: o lote inteiro é desfeito, refeito por linha; a defeituosa é excluída (job.evidence_insert_failed) e pulada até o prazo; as demais seguem', async () => {
    const h = H();
    const good1 = await o14Job(h, 's02.ok');
    const bad = await o14Job(h, 's02.ev_check');
    const good2 = await o14Job(h, 's02.ok');
    const st = new RecoveryState();
    const res = await runRecovery(h.deps, st);
    expect(res.kind).toBe('redone');
    if (res.kind !== 'redone') return;
    expect(res.excluded).toEqual([bad]);
    expect(new Set(res.recovered.map((r) => r.id))).toEqual(new Set([good1, good2]));
    expect(await jobRow(admin, bad)).toMatchObject({ status: 'running' }); // nunca recuperada sem evidência
    expect(h.cap.named('job.evidence_insert_failed')[0].fields).toMatchObject({ job_id: bad, sqlstate: '23514' });
    expect(st.skipped(bad)?.delay).toBe(SKIP_BACKOFF_BASE_MS);
    expect(await runRecovery(h.deps, st)).toMatchObject({ kind: 'done', recovered: [] }); // pulada pelo $skip
  });

  it('SQLSTATE de privilégio (42501): falha sistêmica, nenhuma linha excluída, recuperação suspensa', async () => {
    const h = H();
    const priv = await o14Job(h, 's02.ev_priv');
    await o14Job(h, 's02.ok');
    const st = new RecoveryState();
    expect(await runRecovery(h.deps, st)).toEqual({ kind: 'systemic', sqlstate: '42501' });
    expect(h.cap.named('job.evidence_insert_systemic')).toHaveLength(1);
    expect(h.cap.named('job.evidence_insert_failed')).toHaveLength(0);
    expect((await runRecovery(h.deps, st)).kind).toBe('suspended');
    // a linha da falha sistêmica fica `running` (não excluída nem recuperada sem evidência); uma linha boa refeita
    // antes dela pode ter sido recuperada com a sua evidência (a ordem do refazer segue a do (R-a), por id)
    expect(await jobRow(admin, priv)).toMatchObject({ status: 'running' });
    expect((await admin.query("SELECT count(*)::int AS n FROM job_prestart_evidence WHERE job_type = 's02.ev_priv'")).rows[0].n).toBe(0);
  });

  it('as 3 primeiras linhas refeitas falham com o mesmo SQLSTATE → sistêmica, nada excluído', async () => {
    const h = H();
    for (let i = 0; i < 3; i++) await o14Job(h, 's02.ev_check');
    const st = new RecoveryState();
    expect(await runRecovery(h.deps, st)).toEqual({ kind: 'systemic', sqlstate: '23514' });
    expect(h.cap.named('job.evidence_insert_failed')).toHaveLength(0);
  });
});

describe('Devolução antes do início por liberação graceful: repetida até resposta definitiva (§3.4)', () => {
  it('55P03 na primeira execução (linha travada por sessão de teste), pausa de 1 s, segunda execução devolve; job.prestart_return', async () => {
    const h = H();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    const lock = await adminClient('tf_test_lock');
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
      const p = runPrestartGraceful(h.deps, { jobId: id, token: j.lease_token, hu: Date.now() });
      await new Promise((r) => setTimeout(r, 700)); // LT = 500 ms
      await lock.query('ROLLBACK');
      expect(await p).toMatchObject({ kind: 'returned', status: 'queued', executions: 2 });
    } finally { await lock.end(); }
    expect(h.cap.named('job.prestart_return')[0].fields).toMatchObject({ job_id: id, via: 'prestart_return_graceful' });
  });

  it('prazo máximo: h_u + QT_HB + TTL + G + LT; depois dele, nenhuma execução a mais', async () => {
    const h = H();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    const lock = await adminClient('tf_test_lock');
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM jobs WHERE id = $1 FOR UPDATE', [id]);
      const hu = Date.now() - (h.params.heartbeatQueryTimeoutTotalMs + (h.params.leaseSeconds + h.params.recoveryGraceSeconds) * 1000) - h.params.lockTimeoutMs + 1500;
      expect(await runPrestartGraceful(h.deps, { jobId: id, token: j.lease_token, hu })).toMatchObject({ kind: 'stopped', reason: 'deadline' });
    } finally { await lock.query('ROLLBACK'); await lock.end(); }
    expect(await jobRow(admin, id)).toMatchObject({ status: 'running' });
  });
});

describe('Vagas únicas e PR2B2-05 (regra do canal)', () => {
  it('PR2B2-05: segunda unidade no mesmo canal recusada antes de obter conexão; canais diferentes seguem', async () => {
    const h = H();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    const lock = await adminClient('tf_test_lock');
    await lock.query('BEGIN');
    await lock.query('SELECT 1 FROM jobs WHERE id = $1 FOR KEY SHARE', [id]); // a revogação espera; o heartbeat não
    const slow = runRevoke(h.deps, 'complete', { jobId: id, token: j.lease_token });
    const total = h.pool.totalCount;
    await expect(runClaim({ ...h.deps, workerId: h.workerId })).rejects.toBeInstanceOf(ChannelBusyError);
    expect(h.pool.totalCount).toBe(total);
    expect(await runHeartbeat(h.deps, h.hb, { jobId: id, token: j.lease_token }, 'initial')).toMatchObject({ kind: 'renewed' }); // canal heartbeat: livre
    await lock.query('ROLLBACK'); await lock.end();
    expect(await slow).toMatchObject({ kind: 'revoked' });
    expect(h.envelope.channelBusy('job_unit')).toBe(false);
  });

  it('liberação adiada: vaga única (job.deferred_slot_busy); agenda só se t0 + IT + ST + LT < t0 + TTL', async () => {
    const h = H();
    const clock = new ManualClock();
    const slot = new DeferredReleaseSlot({ ...h.deps, clock });
    const t0 = clock.time.now();
    expect(slot.schedule({ jobId: 'a', token: 't' }, t0)).toBe('scheduled');
    expect(slot.schedule({ jobId: 'b', token: 't' }, t0)).toBe('busy');
    expect(h.cap.named('job.deferred_slot_busy')[0].fields).toMatchObject({ job_id: 'b' });
    slot.cancel();
    const longIt = new DeferredReleaseSlot({ ...h.deps, clock, params: smallParams({ idleInTxTimeoutMs: 40_000, leaseSeconds: 30 }) });
    expect(longIt.schedule({ jobId: 'c', token: 't' }, t0)).toBe('not_scheduled');
  });

  it('liberação adiada dispara uma execução da liberação do claim no canal deferred_release', async () => {
    const h = H();
    const clock = new ManualClock();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    const results: unknown[] = [];
    const slot = new DeferredReleaseSlot({ ...h.deps, clock }, (r) => results.push(r));
    expect(slot.schedule({ jobId: id, token: j.lease_token }, clock.time.now())).toBe('scheduled');
    clock.advanceTime(h.params.idleInTxTimeoutMs + h.params.statementTimeoutMs + h.params.lockTimeoutMs);
    clock.runDueTimers();
    await expect.poll(() => results.length, { timeout: 5000 }).toBe(1);
    expect(results[0]).toMatchObject({ kind: 'returned', executions: 1 });
    expect(slot.occupied).toBe(false);
  });

  it('tarefa de devolução graceful: vaga única (job.graceful_slot_busy)', async () => {
    const h = H();
    const id = await insertJob(admin);
    const j = await claimOne(h);
    const slot = new GracefulSlot(h.deps);
    const first = slot.start({ jobId: id, token: j.lease_token, hu: Date.now() });
    expect(slot.start({ jobId: 'outro', token: 'x', hu: Date.now() })).toBe('busy');
    expect(h.cap.named('job.graceful_slot_busy')).toHaveLength(1);
    expect(first).not.toBe('busy');
    expect(await first).toMatchObject({ kind: 'returned', status: 'queued' });
    expect(slot.occupied).toBe(false);
  });
});
