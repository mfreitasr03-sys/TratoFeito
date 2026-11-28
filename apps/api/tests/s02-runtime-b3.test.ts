/**
 * S0.2 PR 2c-2, F1 — medição da decisão B-3: cinco runtimes independentes no mesmo processo (cada um com o seu `<id>`,
 * pool `tfp1:<id>` e conexão dedicada do heartbeat) disputando 30 jobs, como no teste "vários workers" de
 * `tests/jobs.test.ts`. Mede, por rodada, a duração e o pico de conexões em `pg_stat_activity` (amostragem a cada 5 ms
 * por uma sessão de teste), e confere em cada rodada que cada job executa exatamente uma vez.
 *
 * Dois cenários:
 * - `f1`: o runtime da F1 (pool do protocolo + conexão dedicada);
 * - `f3`: projeção da composição da F3, com uma varredura por runtime (`Client` dedicado da varredura) e uma sonda por
 *   runtime durante a disputa.
 * Guarda da decisão: pico de conexões `tfp1:` ≤ 40 (limite pedido para seguir com a opção B). As métricas vão para o
 * log do teste e, se `TF_B3_OUT` estiver definida, para esse arquivo JSON.
 */
import fs from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkGate } from '../src/worker/protocol/gate.js';
import { PauseProbe } from '../src/worker/protocol/probe.js';
import { createTestPauseController, createTestSweep, PG_SLEEP_WAIT } from './support/protocol-test-factory.js';
import { runtimeHarness, type RuntimeHarness } from './support/runtime-harness.js';
import { adminClient } from './support/s02-db.js';

const ROUNDS = Number(process.env.TF_B3_ROUNDS ?? 10);
let admin: pg.Client;
let sampler: pg.Client;
beforeAll(async () => { admin = await adminClient(); sampler = await adminClient('tf_test_b3_sampler'); });
afterAll(async () => { await sampler.end(); await admin.end(); });

interface Round { scenario: string; round: number; ms: number; peakTfp1: number; peakDb: number; exactlyOnce: boolean }

async function round(scenario: 'f1' | 'f3', n: number): Promise<Round> {
  await admin.query('DELETE FROM jobs');
  const counts = new Map<number, number>();
  const handlers = (t: string) => (t === 's02.b3' ? async (p: { n: number }) => { counts.set(p.n, (counts.get(p.n) ?? 0) + 1); await new Promise((r) => setTimeout(r, 5)); } : undefined);
  for (let k = 0; k < 30; k++) await admin.query("INSERT INTO jobs (type, payload) VALUES ('s02.b3', $1)", [JSON.stringify({ n: k })]);
  const rts: RuntimeHarness[] = Array.from({ length: 5 }, () => runtimeHarness({ handlers }));
  const db = (await admin.query('SELECT current_database() AS d')).rows[0].d as string;
  let peakTfp1 = 0;
  let peakDb = 0;
  let sampling = true;
  const sample = (async () => {
    while (sampling) {
      const r = (await sampler.query(`SELECT count(*) FILTER (WHERE application_name LIKE 'tfp1:%')::int AS t, count(*)::int AS a
        FROM pg_stat_activity WHERE datname = $1`, [db])).rows[0];
      peakTfp1 = Math.max(peakTfp1, r.t); peakDb = Math.max(peakDb, r.a);
      await new Promise((r) => setTimeout(r, 5));
    }
  })();
  const extras: (() => void)[] = [];
  const t0 = Date.now();
  try {
    const work = rts.map(async (r) => { while (await r.runOneCycle()); });
    if (scenario === 'f3') {
      for (const r of rts) {
        const gate = new WorkGate(r.clock.time, r.clock.time.now() - 600_000, r.params.queryTimeoutMs, r.orphans);
        const sweep = createTestSweep({ config: r.config, params: r.params, orphans: r.orphans, gate, events: r.cap.events, diag: r.diag, clock: r.clock, autotestPassed: () => true }, { waitEvent: PG_SLEEP_WAIT });
        extras.push(() => sweep.stop());
        const ctl = createTestPauseController({ clock: r.clock, gate, orphans: r.orphans, events: r.cap.events, params: r.params }, {});
        work.push((async () => { await sweep.runOnce(); await new PauseProbe({ envelope: r.envelope, controller: ctl, params: r.params, workerId: r.workerId }).runOnce(); })());
      }
    }
    await Promise.all(work);
  } finally {
    const ms = Date.now() - t0;
    sampling = false;
    await sample;
    for (const x of extras) x();
    for (const r of rts) await r.close();
    void ms;
  }
  const ms = Date.now() - t0;
  const exactlyOnce = counts.size === 30 && [...counts.values()].every((c) => c === 1);
  return { scenario, round: n, ms, peakTfp1, peakDb, exactlyOnce };
}

describe('B-3 — cinco runtimes no mesmo processo: conexões, duração e estabilidade', () => {
  it(`${ROUNDS} rodadas por cenário; exatamente uma vez em todas; pico tfp1: ≤ 40`, async () => {
    const out: Round[] = [];
    for (const s of ['f1', 'f3'] as const) for (let i = 1; i <= ROUNDS; i++) out.push(await round(s, i));
    const summary = (s: string) => {
      const rs = out.filter((r) => r.scenario === s);
      const ms = rs.map((r) => r.ms).sort((a, b) => a - b);
      return { scenario: s, rounds: rs.length, allExactlyOnce: rs.every((r) => r.exactlyOnce), peakTfp1: Math.max(...rs.map((r) => r.peakTfp1)),
        peakDb: Math.max(...rs.map((r) => r.peakDb)), msMin: ms[0], msMedian: ms[Math.floor(ms.length / 2)], msMax: ms[ms.length - 1] };
    };
    const res = { rounds: out, summary: [summary('f1'), summary('f3')] };
    console.log(JSON.stringify(res.summary));
    if (process.env.TF_B3_OUT) fs.writeFileSync(process.env.TF_B3_OUT, JSON.stringify(res, null, 1));
    for (const r of out) expect(r.exactlyOnce, `${r.scenario} rodada ${r.round}`).toBe(true);
    for (const s of res.summary) expect(s.peakTfp1, s.scenario).toBeLessThanOrEqual(40);
  }, 300_000);
});
