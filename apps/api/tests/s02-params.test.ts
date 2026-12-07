/**
 * S0.2 PR 2c-1 — parâmetros do PR 2 pelo ambiente (DEPLOYMENT, "Parâmetros"; TEST_STRATEGY TP1 e TP2) e inspeção do SQL
 * das unidades (critério 7 do RM do PR 2). Puro: sem banco. O TP3 (boot com combinação inválida sai com 1 sem
 * reivindicar job, processo filho) é do PR 2c-2, que liga o boot.
 */
import { describe, expect, it } from 'vitest';
import {
  checkPr2Rules, DEFAULT_PR3_PROCESS_PARAMS, PR2_ENV, PR3_ENV, readPr2Params, readPr3Params, readWorkerParams, PR4_ENV, PR6_ENV, KNOWN_JOB_TYPES, DEFAULT_WORKER_PROCESS_PARAMS, type Pr2Rule, type Pr3Rule, type Pr4Rule, type Pr6Rule,
} from '../src/worker/params-env.js';
import { DEFAULT_PROTOCOL_PARAMS, deriveParams } from '../src/worker/protocol/params.js';
import * as SQL from '../src/worker/protocol/units/sql.js';
import { unitLimits } from '../src/worker/protocol/units/timeouts.js';
import { UNIT_KINDS } from '../src/worker/protocol/unit-kinds.js';

const D = {
  leaseSeconds: 120, heartbeatSeconds: 30, heartbeatLockTimeoutMs: 2000, heartbeatQueryTimeoutMs: 10000, selfFenceSeconds: 100,
  recoveryGraceSeconds: 30, lockTimeoutMs: 5000, statementTimeoutMs: 30000, idleInTxTimeoutMs: 30000, connectionCheckMs: 5000,
};
const rules = (env: Record<string, string>): Pr2Rule[] => {
  const r = readPr2Params(env);
  return r.ok ? [] : [...new Set(r.violations.map((v) => v.rule))].sort();
};

describe('TP1 — defaults válidos e cada regra vigente no PR 2 nos limites', () => {
  it('defaults do DEPLOYMENT: válidos, iguais aos do protocolo', () => {
    const r = readPr2Params({});
    expect(r).toEqual({ ok: true, params: D });
    for (const k of Object.keys(D) as (keyof typeof D)[]) expect(DEFAULT_PROTOCOL_PARAMS[k]).toBe(D[k]);
    expect(() => deriveParams({ ...DEFAULT_PROTOCOL_PARAMS })).not.toThrow();
  });

  const at = (over: Partial<typeof D>) => { const r = checkPr2Rules({ ...D, ...over }); return r.ok ? [] : r.violations.map((v) => v.rule); };
  const cases: [string, Partial<typeof D>, Pr2Rule[]][] = [
    ['R-TTL 30 (limite inferior)', { leaseSeconds: 30, heartbeatSeconds: 5, heartbeatQueryTimeoutMs: 3000, heartbeatLockTimeoutMs: 100, selfFenceSeconds: 20, recoveryGraceSeconds: 30, statementTimeoutMs: 10000, idleInTxTimeoutMs: 10000 }, []],
    ['R-TTL 29', { leaseSeconds: 29, heartbeatSeconds: 5, heartbeatQueryTimeoutMs: 3000, heartbeatLockTimeoutMs: 100, selfFenceSeconds: 19, recoveryGraceSeconds: 29, statementTimeoutMs: 10000, idleInTxTimeoutMs: 10000 }, ['R-TTL']],
    ['R-TTL 3600 (limite superior)', { leaseSeconds: 3600 }, []],
    ['R-TTL 3601', { leaseSeconds: 3601 }, ['R-TTL']],
    ['R-HB 5 (inferior)', { heartbeatSeconds: 5, heartbeatQueryTimeoutMs: 3000, heartbeatLockTimeoutMs: 100, selfFenceSeconds: 100, recoveryGraceSeconds: 30 }, []],
    ['R-HB 4', { heartbeatSeconds: 4, heartbeatQueryTimeoutMs: 3000, heartbeatLockTimeoutMs: 100, recoveryGraceSeconds: 30 }, ['R-HB']],
    ['R-HB = TTL/3', { heartbeatSeconds: 40, recoveryGraceSeconds: 40 }, []],
    ['R-HB > TTL/3', { heartbeatSeconds: 41, recoveryGraceSeconds: 41 }, ['R-HB']],
    ['R-HBT HBL 100 (inferior)', { heartbeatLockTimeoutMs: 100 }, []],
    ['R-HBT HBL 99', { heartbeatLockTimeoutMs: 99 }, ['R-HBT']],
    ['R-HBT HBL = HBQ', { heartbeatLockTimeoutMs: 10000 }, ['R-HBT']],
    ['R-HBT HBQ = HB × 1000', { heartbeatQueryTimeoutMs: 30000 }, ['R-HBT']],
    ['R-SF = 2·HB + HBQ/1000 (inferior)', { selfFenceSeconds: 70 }, []],
    ['R-SF 69', { selfFenceSeconds: 69 }, ['R-SF']],
    ['R-SF = TTL − 10 (superior)', { selfFenceSeconds: 110 }, []],
    ['R-SF 111', { selfFenceSeconds: 111 }, ['R-SF']],
    ['R-G = HB (inferior)', { recoveryGraceSeconds: 30 }, []],
    ['R-G 29', { recoveryGraceSeconds: 29 }, ['R-G']],
    ['R-G = TTL (superior)', { recoveryGraceSeconds: 120 }, []],
    ['R-G 121', { recoveryGraceSeconds: 121 }, ['R-G']],
    ['R-LT 100 (inferior)', { lockTimeoutMs: 100 }, []],
    ['R-LT 99', { lockTimeoutMs: 99 }, ['R-LT']],
    ['R-LT = ST', { lockTimeoutMs: 30000 }, ['R-LT']],
    ['R-IT 5000 (inferior)', { idleInTxTimeoutMs: 5000 }, []],
    ['R-IT 4999', { idleInTxTimeoutMs: 4999 }, ['R-IT']],
    ['R-CC 0 (desligado)', { connectionCheckMs: 0 }, []],
    ['R-CC 1000 (inferior)', { connectionCheckMs: 1000 }, []],
    ['R-CC 999', { connectionCheckMs: 999 }, ['R-CC']],
    ['R-CC 1', { connectionCheckMs: 1 }, ['R-CC']],
    ['C1 no limite (ST + IT = TTL + G − 1 s)', { statementTimeoutMs: 60000, idleInTxTimeoutMs: 89000, selfFenceSeconds: 90 }, []],
    ['C1 igualdade (não é <)', { statementTimeoutMs: 60000, idleInTxTimeoutMs: 90000, selfFenceSeconds: 90 }, ['C1']],
    ['C3 igualdade (permitida)', { selfFenceSeconds: 110, statementTimeoutMs: 40000 }, []],
    ['C3 151', { selfFenceSeconds: 110, statementTimeoutMs: 41000 }, ['C3']],
  ];
  for (const [name, over, want] of cases) it(name, () => { expect(at(over).sort()).toEqual([...want].sort()); });

  it('valor não inteiro, negativo ou com sufixo → violação da regra da própria variável; vazio = default', () => {
    expect(rules({ [PR2_ENV.leaseSeconds]: '120s' })).toEqual(['R-TTL']);
    expect(rules({ [PR2_ENV.connectionCheckMs]: '1.5' })).toEqual(['R-CC']);
    expect(rules({ [PR2_ENV.lockTimeoutMs]: 'abc' })).toEqual(['R-LT']);
    expect(rules({ [PR2_ENV.heartbeatSeconds]: '' })).toEqual([]);
  });
});

describe('TP2 — matriz V1–V13 do DEPLOYMENT, coluna "Esperado no PR 2" (conjunto exato)', () => {
  const env = (o: Record<string, number>) => {
    const map: Record<string, string> = {
      TTL: PR2_ENV.leaseSeconds, HB: PR2_ENV.heartbeatSeconds, SF: PR2_ENV.selfFenceSeconds, G: PR2_ENV.recoveryGraceSeconds,
      LT: PR2_ENV.lockTimeoutMs, ST: PR2_ENV.statementTimeoutMs, IT: PR2_ENV.idleInTxTimeoutMs,
      BT: 'BATCH_TX_MAX_SECONDS', SG: 'SHUTDOWN_GRACE_SECONDS',
    };
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [map[k], String(v)]));
  };
  const V: [string, Record<string, number>, Pr2Rule[]][] = [
    ['V1 todos os defaults', {}, []],
    ['V2 TTL 300, HB 60, SF 250, G 60', { TTL: 300, HB: 60, SF: 250, G: 60 }, []],
    ['V3 TTL 120, HB 50', { TTL: 120, HB: 50 }, ['R-HB', 'R-SF', 'R-G']],
    ['V4 TTL 120, SF 115', { TTL: 120, SF: 115 }, ['R-SF']],
    ['V5 HB 30, SF 60', { HB: 30, SF: 60 }, ['R-SF']],
    ['V6 HB 30, G 10', { HB: 30, G: 10 }, ['R-G']],
    ['V7 LT 30000, ST 30000', { LT: 30000, ST: 30000 }, ['R-LT']],
    ['V8 ST 60000, BT 45', { ST: 60000, BT: 45 }, ['C3']],
    ['V9 BT 200, TTL 120, G 30 (BT não é lido no PR 2)', { BT: 200, TTL: 120, G: 30 }, []],
    ['V10 ST 90000, IT 90000, BT 120, TTL 120, G 30', { ST: 90000, IT: 90000, BT: 120, TTL: 120, G: 30 }, ['C1', 'C3']],
    ['V11 SG 30 (SG não é lido no PR 2)', { SG: 30 }, []],
    ['V12 IT 1000', { IT: 1000 }, ['R-IT']],
    ['V13 SF 110, ST 40000 (igualdades permitidas)', { SF: 110, ST: 40000 }, []],
  ];
  for (const [name, o, want] of V) it(name, () => { expect(rules(env(o))).toEqual([...want].sort()); });
});

// PR 4 (H1, D4-3): as regras do PR 3 ficaram em `readPr3Params` (o boot usa `readWorkerParams`, com R-BT e C2); estes testes
// continuam conferindo a coluna "No PR 3" pela função que a implementa.
const rules3 = (env: Record<string, string>): Pr3Rule[] => {
  const r = readPr3Params(env);
  return r.ok ? [] : [...new Set(r.violations.map((v) => v.rule))].sort();
};

describe('TP1 (PR 3) — R-MI, R-MJ, R-SG e R-HP nos limites; defaults do PR 3', () => {
  it('defaults: válidos, MI 30, MJ 5, SG 40, health desligado; protocolo igual ao do PR 2', () => {
    expect(readPr3Params({})).toEqual({ ok: true, params: D, process: DEFAULT_PR3_PROCESS_PARAMS });
    expect(DEFAULT_PR3_PROCESS_PARAMS).toEqual({ maintenanceIntervalSeconds: 30, maintenanceJitterSeconds: 5, shutdownGraceSeconds: 40, healthPort: null });
  });
  const e = (o: Partial<Record<keyof typeof PR3_ENV, number | string>>, pr2: Record<string, string> = {}) =>
    ({ ...pr2, ...Object.fromEntries(Object.entries(o).map(([k, v]) => [PR3_ENV[k as keyof typeof PR3_ENV], String(v)])) });
  const cases: [string, Record<string, string>, Pr3Rule[]][] = [
    ['R-MI 5 (inferior; MJ 2)', e({ maintenanceIntervalSeconds: 5, maintenanceJitterSeconds: 2 }), []],
    ['R-MI 4', e({ maintenanceIntervalSeconds: 4, maintenanceJitterSeconds: 2 }), ['R-MI']],
    ['R-MI = TTL/2 (superior)', e({ maintenanceIntervalSeconds: 60 }), []],
    ['R-MI TTL/2 + 1', e({ maintenanceIntervalSeconds: 61 }), ['R-MI']],
    ['R-MI acompanha o TTL lido (TTL 30 → MI 15 válido, 16 não)', e({ maintenanceIntervalSeconds: 16 }, { [PR2_ENV.leaseSeconds]: '30', [PR2_ENV.heartbeatSeconds]: '5', [PR2_ENV.selfFenceSeconds]: '20', [PR2_ENV.recoveryGraceSeconds]: '30', [PR2_ENV.heartbeatQueryTimeoutMs]: '3000', [PR2_ENV.heartbeatLockTimeoutMs]: '100', [PR2_ENV.statementTimeoutMs]: '10000', [PR2_ENV.idleInTxTimeoutMs]: '10000' }), ['R-MI']],
    ['R-MJ 0 (inferior)', e({ maintenanceJitterSeconds: 0 }), []],
    ['R-MJ −1', e({ maintenanceJitterSeconds: -1 }), ['R-MJ']],
    ['R-MJ = MI/2 (superior)', e({ maintenanceJitterSeconds: 15 }), []],
    ['R-MJ MI/2 + 1', e({ maintenanceJitterSeconds: 16 }), ['R-MJ']],
    ['R-SG = ST/1000 + 5 (inferior)', e({ shutdownGraceSeconds: 35 }), []],
    ['R-SG 34', e({ shutdownGraceSeconds: 34 }), ['R-SG']],
    ['R-SG acompanha o ST lido (ST 10000 → SG 15 válido)', e({ shutdownGraceSeconds: 15 }, { [PR2_ENV.statementTimeoutMs]: '10000' }), []],
    ['R-HP vazio (desligado)', e({ healthPort: '' }), []],
    ['R-HP 1 (inferior)', e({ healthPort: 1 }), []],
    ['R-HP 65535 (superior)', e({ healthPort: 65535 }), []],
    ['R-HP 0', e({ healthPort: 0 }), ['R-HP']],
    ['R-HP 65536', e({ healthPort: 65536 }), ['R-HP']],
    ['regras do PR 2 continuam (HB 50 com TTL 120)', { [PR2_ENV.heartbeatSeconds]: '50' }, ['R-G', 'R-HB', 'R-SF']],
  ];
  for (const [name, env, want] of cases) it(name, () => { expect(rules3(env)).toEqual([...want].sort()); });

  it('valor não inteiro → só a regra da própria variável; cruzadas dependentes não avaliadas; vazio = default', () => {
    expect(rules3(e({ healthPort: '80a' }))).toEqual(['R-HP']);
    expect(rules3(e({ shutdownGraceSeconds: '40s' }))).toEqual(['R-SG']);
    expect(rules3(e({ maintenanceIntervalSeconds: '1.5' }))).toEqual(['R-MI']); // R-MJ depende de MI: não avaliada
    expect(rules3(e({ maintenanceJitterSeconds: 'x' }))).toEqual(['R-MJ']);
    expect(rules3(e({ maintenanceIntervalSeconds: ' ', shutdownGraceSeconds: '' }))).toEqual([]);
    expect(rules3({ [PR2_ENV.statementTimeoutMs]: 'abc' })).toEqual(['R-LT']); // ST inválido: R-SG não avaliada
  });

  it('parâmetros do processo válidos são devolvidos com os valores lidos', () => {
    const r = readPr3Params(e({ maintenanceIntervalSeconds: 10, maintenanceJitterSeconds: 2, shutdownGraceSeconds: 50, healthPort: 8081 }));
    expect(r).toEqual({ ok: true, params: D, process: { maintenanceIntervalSeconds: 10, maintenanceJitterSeconds: 2, shutdownGraceSeconds: 50, healthPort: 8081 } });
  });
});

describe('TP2-PR3 — matriz V1–V13 do DEPLOYMENT, coluna "No PR 3" (conjunto exato)', () => {
  const env = (o: Record<string, number>) => {
    const map: Record<string, string> = {
      TTL: PR2_ENV.leaseSeconds, HB: PR2_ENV.heartbeatSeconds, SF: PR2_ENV.selfFenceSeconds, G: PR2_ENV.recoveryGraceSeconds,
      LT: PR2_ENV.lockTimeoutMs, ST: PR2_ENV.statementTimeoutMs, IT: PR2_ENV.idleInTxTimeoutMs,
      BT: 'BATCH_TX_MAX_SECONDS', SG: PR3_ENV.shutdownGraceSeconds,
    };
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [map[k], String(v)]));
  };
  const V: [string, Record<string, number>, Pr3Rule[]][] = [
    ['V1 todos os defaults', {}, []],
    ['V2 TTL 300, HB 60, SF 250, G 60', { TTL: 300, HB: 60, SF: 250, G: 60 }, []],
    ['V3 TTL 120, HB 50', { TTL: 120, HB: 50 }, ['R-HB', 'R-SF', 'R-G']],
    ['V4 TTL 120, SF 115', { TTL: 120, SF: 115 }, ['R-SF']],
    ['V5 HB 30, SF 60', { HB: 30, SF: 60 }, ['R-SF']],
    ['V6 HB 30, G 10', { HB: 30, G: 10 }, ['R-G']],
    ['V7 LT 30000, ST 30000', { LT: 30000, ST: 30000 }, ['R-LT']],
    ['V8 ST 60000, BT 45', { ST: 60000, BT: 45 }, ['C3', 'R-SG']],
    ['V9 BT 200, TTL 120, G 30 (BT não é lido no PR 3)', { BT: 200, TTL: 120, G: 30 }, []],
    ['V10 ST 90000, IT 90000, BT 120, TTL 120, G 30', { ST: 90000, IT: 90000, BT: 120, TTL: 120, G: 30 }, ['C1', 'C3', 'R-SG']],
    ['V11 SG 30', { SG: 30 }, ['R-SG']],
    ['V12 IT 1000', { IT: 1000 }, ['R-IT']],
    ['V13 SF 110, ST 40000', { SF: 110, ST: 40000 }, ['R-SG']],
  ];
  for (const [name, o, want] of V) it(name, () => { expect(rules3(env(o))).toEqual([...want].sort()); });
});

const rules4 = (env: Record<string, string>): Pr6Rule[] => {
  const r = readWorkerParams(env);
  return r.ok ? [] : [...new Set(r.violations.map((v) => v.rule))].sort();
};

describe('TP1 (PR 4) — R-BT e C2 nos limites; defaults do PR 4', () => {
  const bt = (n: number | string, other: Record<string, string> = {}) => ({ ...other, [PR4_ENV.batchTxMaxSeconds]: String(n) });
  it('defaults: válidos, BT 45; protocolo e processo do PR 3 iguais', () => {
    expect(readWorkerParams({})).toEqual({ ok: true, params: D, process: DEFAULT_WORKER_PROCESS_PARAMS });
    expect(DEFAULT_WORKER_PROCESS_PARAMS).toEqual({ ...DEFAULT_PR3_PROCESS_PARAMS, batchTxMaxSeconds: 45, slowSeconds: null });
    expect(PR4_ENV).toEqual({ batchTxMaxSeconds: 'BATCH_TX_MAX_SECONDS' });
  });
  const cases: [string, Record<string, string>, Pr4Rule[]][] = [
    ['R-BT = ST/1000 (inferior, 30)', bt(30), []],
    ['R-BT 29', bt(29), ['R-BT']],
    ['R-BT acompanha o ST lido (ST 10000 → BT 10 válido, 9 não)', bt(9, { [PR2_ENV.statementTimeoutMs]: '10000' }), ['R-BT']],
    ['C2 BT + ST/1000 = TTL + G − 1 (149 < 150, superior válido)', bt(119), []],
    ['C2 BT + ST/1000 = TTL + G (150, inválido: desigualdade estrita)', bt(120), ['C2']],
    ['C2 acompanha TTL e G lidos (TTL 300, HB 60, SF 250, G 60): BT 329 válido', bt(329, { [PR2_ENV.leaseSeconds]: '300', [PR2_ENV.heartbeatSeconds]: '60', [PR2_ENV.selfFenceSeconds]: '250', [PR2_ENV.recoveryGraceSeconds]: '60' }), []],
    ['C2 acompanha TTL e G lidos (TTL 300, HB 60, SF 250, G 60): BT 330 inválido', bt(330, { [PR2_ENV.leaseSeconds]: '300', [PR2_ENV.heartbeatSeconds]: '60', [PR2_ENV.selfFenceSeconds]: '250', [PR2_ENV.recoveryGraceSeconds]: '60' }), ['C2']],
    ['regras do PR 3 continuam (SG 30)', { [PR3_ENV.shutdownGraceSeconds]: '30' }, ['R-SG']],
  ];
  for (const [name, env, want] of cases) it(name, () => { expect(rules4(env)).toEqual([...want].sort()); });

  it('valor não inteiro → só R-BT; C2 não avaliada; vazio = default; ST inválido não avalia R-BT nem C2', () => {
    expect(rules4(bt('45s'))).toEqual(['R-BT']);
    expect(rules4(bt('1.5'))).toEqual(['R-BT']);
    expect(rules4(bt(' '))).toEqual([]);
    expect(rules4({ [PR2_ENV.statementTimeoutMs]: 'abc' })).toEqual(['R-LT']);
  });

  it('BT válido é devolvido com o valor lido', () => {
    expect(readWorkerParams(bt(60))).toEqual({ ok: true, params: D, process: { ...DEFAULT_PR3_PROCESS_PARAMS, batchTxMaxSeconds: 60, slowSeconds: null } });
  });
});

describe('TP2-PR6 — R-SLOW (JOB_SLOW_SECONDS; DEPLOYMENT, "Parâmetros")', () => {
  const slow = (raw: string) => ({ [PR6_ENV.slowSeconds]: raw });
  it('ausente ou vazio = sem alertas (slowSeconds null); JSON válido é devolvido congelado', () => {
    expect(readWorkerParams({}).ok).toBe(true);
    expect(readWorkerParams(slow(' ')).ok).toBe(true);
    const r = readWorkerParams(slow('{"market.ingest": 120, "jobs.cleanup": 30}'));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.process.slowSeconds).toEqual({ 'market.ingest': 120, 'jobs.cleanup': 30 });
    expect(PR6_ENV).toEqual({ slowSeconds: 'JOB_SLOW_SECONDS' });
    expect(KNOWN_JOB_TYPES).toContain('market.ingest');
  });
  const cases: [string, string, Pr6Rule[]][] = [
    ['JSON inválido → só R-SLOW', '{"market.ingest":', ['R-SLOW']],
    ['não-objeto (array) → R-SLOW', '[]', ['R-SLOW']],
    ['não-objeto (número) → R-SLOW', '42', ['R-SLOW']],
    ['tipo desconhecido → R-SLOW', '{"market.unknown": 60}', ['R-SLOW']],
    ['valor 0 → R-SLOW', '{"market.ingest": 0}', ['R-SLOW']],
    ['valor negativo → R-SLOW', '{"market.ingest": -5}', ['R-SLOW']],
    ['valor não-inteiro → R-SLOW', '{"market.ingest": 1.5}', ['R-SLOW']],
    ['valor não-numérico → R-SLOW', '{"market.ingest": "60"}', ['R-SLOW']],
    ['uma entrada ruim contamina só a R-SLOW (a outra é válida)', '{"market.ingest": 60, "x": 1}', ['R-SLOW']],
    ['objeto vazio é válido (sem limiares)', '{}', []],
    ['todas as chaves conhecidas são válidas', '{"market.ingest": 60, "jobs.cleanup": 10}', []],
  ];
  for (const [name, raw, want] of cases) it(name, () => { expect(rules4(slow(raw))).toEqual([...want].sort()); });
  it('R-SLOW inválida não impede as demais regras nem é mascarada por elas (conjunto exato)', () => {
    expect(rules4({ ...slow('nope'), [PR3_ENV.shutdownGraceSeconds]: '30' })).toEqual(['R-SG', 'R-SLOW']);
  });
});

describe('TP2-PR4 — matriz V1–V13 do DEPLOYMENT, coluna "No PR 4+" (conjunto exato)', () => {
  const env = (o: Record<string, number>) => {
    const map: Record<string, string> = {
      TTL: PR2_ENV.leaseSeconds, HB: PR2_ENV.heartbeatSeconds, SF: PR2_ENV.selfFenceSeconds, G: PR2_ENV.recoveryGraceSeconds,
      LT: PR2_ENV.lockTimeoutMs, ST: PR2_ENV.statementTimeoutMs, IT: PR2_ENV.idleInTxTimeoutMs,
      BT: PR4_ENV.batchTxMaxSeconds, SG: PR3_ENV.shutdownGraceSeconds,
    };
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [map[k], String(v)]));
  };
  const V: [string, Record<string, number>, Pr4Rule[]][] = [
    ['V1 todos os defaults', {}, []],
    ['V2 TTL 300, HB 60, SF 250, G 60', { TTL: 300, HB: 60, SF: 250, G: 60 }, []],
    ['V3 TTL 120, HB 50', { TTL: 120, HB: 50 }, ['R-HB', 'R-SF', 'R-G']],
    ['V4 TTL 120, SF 115', { TTL: 120, SF: 115 }, ['R-SF']],
    ['V5 HB 30, SF 60', { HB: 30, SF: 60 }, ['R-SF']],
    ['V6 HB 30, G 10', { HB: 30, G: 10 }, ['R-G']],
    ['V7 LT 30000, ST 30000', { LT: 30000, ST: 30000 }, ['R-LT']],
    ['V8 ST 60000, BT 45', { ST: 60000, BT: 45 }, ['C3', 'R-SG', 'R-BT']],
    ['V9 BT 200, TTL 120, G 30', { BT: 200, TTL: 120, G: 30 }, ['C2']],
    ['V10 ST 90000, IT 90000, BT 120, TTL 120, G 30', { ST: 90000, IT: 90000, BT: 120, TTL: 120, G: 30 }, ['C1', 'C2', 'C3', 'R-SG']],
    ['V11 SG 30', { SG: 30 }, ['R-SG']],
    ['V12 IT 1000', { IT: 1000 }, ['R-IT']],
    ['V13 SF 110, ST 40000', { SF: 110, ST: 40000 }, ['R-SG']],
  ];
  for (const [name, o, want] of V) it(name, () => { expect(rules4(env(o))).toEqual([...want].sort()); });
});

describe('Inspeção do SQL das unidades (critério 7 do RM: sem now() nas decisões de lease; claim com um carimbo; payload::text)', () => {
  const all = Object.entries(SQL).filter(([, v]) => typeof v === 'string') as [string, string][];
  it('nenhum now() fora do run_at <= now() do claim (que não é decisão de lease)', () => {
    for (const [name, text] of all) {
      const n = (text.match(/\bnow\(\)/g) ?? []).length;
      if (name === 'CLAIM_SQL') { expect(n).toBe(1); expect(text).toMatch(/run_at<=now\(\)/); } else expect(n, name).toBe(0);
    }
  });
  it('claim: um único clock_timestamp() para locked_at e claimed_at; token novo; payload como texto', () => {
    expect((SQL.CLAIM_SQL.match(/clock_timestamp\(\)/g) ?? []).length).toBe(1);
    expect(SQL.CLAIM_SQL).toMatch(/locked_at=c\.ts, claimed_at=c\.ts/);
    expect(SQL.CLAIM_SQL).toMatch(/lease_token=gen_random_uuid\(\)/);
    expect(SQL.CLAIM_SQL).toMatch(/j\.payload::text AS payload_text/);
    expect(SQL.CLAIM_SQL).toMatch(/FOR UPDATE SKIP LOCKED/);
  });
  it('revogações e devolução graceful: SELECT filtrado pelo token com FOR UPDATE; CAS em lease_token e status nos UPDATE', () => {
    expect(SQL.REVOKE_SELECT_SQL).toBe("SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE");
    for (const t of [SQL.REVOKE_COMPLETE_SQL, SQL.REVOKE_FAIL_SQL, SQL.REVOKE_GRACEFUL_SQL, SQL.PRESTART_RETURN_SQL, SQL.HEARTBEAT_INITIAL_SQL, SQL.HEARTBEAT_REGULAR_SQL]) {
      expect(t).toMatch(/WHERE id=\$1 AND lease_token=\$2 AND status='running'/);
    }
  });
  it('liberação do claim: SELECT … FOR UPDATE só pelo id (espera a transação antiga); heartbeat não altera status nem token', () => {
    expect(SQL.CLAIM_RELEASE_SELECT_SQL).toBe('SELECT status, lease_token FROM jobs WHERE id=$1 FOR UPDATE');
    for (const t of [SQL.HEARTBEAT_INITIAL_SQL, SQL.HEARTBEAT_REGULAR_SQL]) { expect(t).not.toMatch(/SET[^W]*\bstatus\s*=/); expect(t).not.toMatch(/lease_token\s*=\s*(gen|NULL)/); }
    expect(SQL.HEARTBEAT_INITIAL_SQL).toMatch(/GREATEST\(locked_at, claimed_at\+interval '1 microsecond'\)/);
    expect(SQL.HEARTBEAT_REGULAR_SQL).toMatch(/GREATEST\(clock_timestamp\(\), claimed_at\+interval '2 microseconds'\)/);
  });
  it('recuperação: (R-a) com SKIP LOCKED e (R-b) separado, ambos com clock_timestamp(); NS e O14 pela marca; $skip com COALESCE', () => {
    expect(SQL.RECOVERY_RA_SQL).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(SQL.RECOVERY_RA_SQL).toMatch(/< clock_timestamp\(\) - make_interval\(secs=>\$1\)/);
    expect(SQL.RECOVERY_RB_SQL).toMatch(/< clock_timestamp\(\) - make_interval\(secs=>\$2\)/);
    expect(SQL.RECOVERY_RA_SQL).toMatch(/locked_at <= claimed_at\) AS ns/);
    expect(SQL.RECOVERY_RA_SQL).toMatch(/locked_at = claimed_at \+ interval '1 microsecond'\) AS o14_suspect/);
    expect(SQL.RECOVERY_RA_SQL).toMatch(/COALESCE\(\$2::uuid\[\], '\{\}'::uuid\[\]\)/);
    expect(SQL.RECOVERY_RA_ONE_SQL).toMatch(/AND id=\$3\s+ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED/);
  });
  // PR 3 (G3, D3-7): o inventário passa a ter os tipos do PR 3; o "—" de lock_timeout vale também para orphan_release (SKIP LOCKED, §3.4)
  it('tabela de limites: um tipo por linha do inventário até o PR 3, com CC em todos (A-1) e lock_timeout "—" só no claim e no orphan_release', () => {
    const p = deriveParams(DEFAULT_PROTOCOL_PARAMS);
    for (const k of UNIT_KINDS) {
      const l = unitLimits(k, p);
      expect(l.timeouts.connectionCheckMs).toBe(5000);
      if (k === 'claim' || k === 'orphan_release') expect(l.timeouts.lockTimeoutMs).toBeNull(); else expect(l.timeouts.lockTimeoutMs).not.toBeNull();
    }
    expect(unitLimits('heartbeat', p)).toMatchObject({ queryTimeoutMs: 12000, acquireTimeoutMs: 10000, channel: 'heartbeat', timeouts: { lockTimeoutMs: 2000, statementTimeoutMs: 10000, idleInTxTimeoutMs: 10000 } });
    expect(unitLimits('recovery', p)).toMatchObject({ queryTimeoutMs: 12000, channel: 'maintenance', // PR 3 (G2): laço de manutenção
      timeouts: { lockTimeoutMs: 2000, statementTimeoutMs: 10000, idleInTxTimeoutMs: 10000 } });
    expect(unitLimits('claim', p)).toMatchObject({ queryTimeoutMs: 35000, acquireTimeoutMs: 5000, channel: 'job_unit' });
    expect(unitLimits('prestart_return_graceful', p).channel).toBe('graceful');
    expect(unitLimits('revoke_graceful', p).channel).toBe('graceful');
    expect(unitLimits('claim_release', p, 'deferred_release').channel).toBe('deferred_release');
    // PR 4 (H2–H6): tx0, tx1, tx2, tx3, txf, run_metrics e ingest_blocked_audit com LT, ST, IT e CC (D4-6), QT = ST + LT, CA = LT, canal job_unit
    for (const k of ['tx0', 'tx1', 'tx2', 'tx3', 'txf', 'run_metrics', 'ingest_blocked_audit'] as const) {
      expect(unitLimits(k, p)).toEqual({ queryTimeoutMs: 35000, acquireTimeoutMs: 5000, channel: 'job_unit',
        timeouts: { lockTimeoutMs: 5000, statementTimeoutMs: 30000, idleInTxTimeoutMs: 30000, connectionCheckMs: 5000 } });
    }
  });
});
