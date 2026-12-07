/** S0.2 PR 2b, E1 — funções puras do protocolo (parâmetros, tipos, grupos, COMMIT, limite de frequência). */
import { describe, expect, it } from 'vitest';
import { classifyCommit } from '../src/worker/protocol/commit-classify.js';
import { classifyOpenFailure, groupOfSqlState, levelOfGroup, pauseReasonOfGroup } from '../src/worker/protocol/open-classify.js';
import { DEFAULT_PROTOCOL_PARAMS, deriveParams } from '../src/worker/protocol/params.js';
import { RateLimiter } from '../src/worker/protocol/rate-limit.js';
import { isUnitKind, UNIT_KINDS } from '../src/worker/protocol/unit-kinds.js';
import { ManualClock } from './support/manual-clock.js';

const EMPTY = { group1: Object.freeze([]) as readonly string[], group2: Object.freeze([]) as readonly string[] };
const TEST = { group1: ['ZT001'], group2: ['ZT002'] };

describe('S0.2 PR 2b — parâmetros derivados', () => {
  it('defaults: QT 35 s, CA = W = LT, B_c 25 s, A_t 60 s; objeto congelado', () => {
    const d = deriveParams(DEFAULT_PROTOCOL_PARAMS);
    expect([d.queryTimeoutMs, d.acquireTimeoutMs, d.containmentWaitMs, d.containmentBoundMs, d.terminateAgeMs]).toEqual([35000, 5000, 5000, 25000, 60000]);
    expect(Object.isFrozen(d)).toBe(true);
  });
  it('recusa synchronous_commit fora da lista fechada e valores não inteiros', () => {
    expect(() => deriveParams({ ...DEFAULT_PROTOCOL_PARAMS, syncCommit: 'local' as never })).toThrow(/lista fechada/);
    expect(() => deriveParams({ ...DEFAULT_PROTOCOL_PARAMS, lockTimeoutMs: 1.5 })).toThrow(/lockTimeoutMs/);
  });
});

describe('S0.2 PR 2c-1 — lista fechada de unitKind', () => {
  // PR 3 (G3, D3-7): os três tipos da manutenção entram; o tipo "de PR seguinte" passa a ser um do PR 4
  // PR 4 (H2, incremental): tx0 e tx1 entram; o tipo "de etapa seguinte" passa a ser tx2
  // PR 4 (H4): tx2 entra; o tipo "de etapa seguinte" passa a ser ingest_blocked_audit (inventário com PR 4, ainda não entregue)
  // PR 4 (H5): txf entra
  // PR 4 (H6): run_metrics e ingest_blocked_audit entram — o inventário fecha (20/20); o tipo recusado passa a ser um fora do inventário
  it('probe (2b), os nove tipos do 2c, os três do PR 3 e os sete do PR 4 (H2: tx0, tx1; H3: tx3; H4: tx2; H5: txf; H6: run_metrics, ingest_blocked_audit); tipo fora do inventário recusado', () => {
    expect([...UNIT_KINDS]).toEqual(['probe', 'claim', 'claim_release', 'prestart_return_graceful', 'heartbeat_initial', 'heartbeat',
      'revoke_complete', 'revoke_fail', 'revoke_graceful', 'recovery', 'orphan_release', 'schedules_enqueue', 'probe_cleanup', 'tx0', 'tx1', 'tx2', 'tx3', 'txf',
      'run_metrics', 'ingest_blocked_audit']);
    expect(isUnitKind('probe')).toBe(true);
    expect(isUnitKind('claim')).toBe(true);
    expect(isUnitKind('orphan_release')).toBe(true); // PR 3
    expect(isUnitKind('tx0')).toBe(true); // PR 4 (H2)
    expect(isUnitKind('tx2')).toBe(true); // PR 4 (H4)
    expect(isUnitKind('txf')).toBe(true); // PR 4 (H5)
    expect(isUnitKind('run_metrics')).toBe(true); // PR 4 (H6)
    expect(isUnitKind('ingest_blocked_audit')).toBe(true); // PR 4 (H6)
    expect(isUnitKind('unidade_inexistente')).toBe(false); // fora do inventário da §3.4
    expect(isUnitKind(1)).toBe(false);
  });
});

describe('S0.2 PR 2b — grupos da abertura', () => {
  it('listas de produção vazias: todo ERROR é grupo 4', () => {
    for (const s of ['57014', '53300', '22023', '42704', 'XX000', undefined]) expect(groupOfSqlState(s, EMPTY)).toBe(4);
  });
  it('lista de teste: ZT001 → 1, ZT002 → 2, XX000 → 4', () => {
    expect(classifyOpenFailure('sqlstate', 'ZT001', TEST)).toBe(1);
    expect(classifyOpenFailure('sqlstate', 'ZT002', TEST)).toBe(2);
    expect(classifyOpenFailure('sqlstate', 'XX000', TEST)).toBe(4);
  });
  it('categorias de conexão ou protocolo → grupo 3; ouvinte indisponível → grupo 4', () => {
    for (const c of ['tx_status_not_idle', 'query_timeout', 'local_destroy', 'connection_ended', 'error_then_end', 'error_without_rfq', 'notice', 'unexpected_results', 'protocol_error'] as const) {
      expect(classifyOpenFailure(c, 'ZT001', TEST), c).toBe(3);
    }
    expect(classifyOpenFailure('rfq_listener_unavailable', undefined, TEST)).toBe(4);
  });
  it('pausa e nível por grupo', () => {
    expect([1, 2, 3, 4].map((g) => pauseReasonOfGroup(g as 1))).toEqual([null, 'unit_open_permanent', null, 'unit_open_unclassified']);
    expect([1, 2, 3, 4].map((g) => levelOfGroup(g as 1))).toEqual(['warn', 'error', 'warn', 'error']);
  });
});

describe('S0.2 PR 2b — classificação do COMMIT', () => {
  const base = { notices: 0, connectionLost: false, timedOut: false, cancelRequested: false };
  it('(a) COMMIT sem aviso confirma; (a\') ROLLBACK não confirma', () => {
    expect(classifyCommit({ ...base, tag: 'COMMIT' })).toBe('confirmed');
    expect(classifyCommit({ ...base, tag: 'ROLLBACK' })).toBe('not_confirmed');
  });
  it('(b) aviso → desconhecido, mesmo com tag COMMIT ou com erro', () => {
    expect(classifyCommit({ ...base, tag: 'COMMIT', notices: 1 })).toBe('unknown');
    expect(classifyCommit({ ...base, notices: 1, error: { sqlstate: 'P0001', followedByReadyForQuery: true } })).toBe('unknown');
  });
  it('(c) ERROR sem fim da sessão → não confirmado', () => {
    expect(classifyCommit({ ...base, error: { sqlstate: 'P0001', followedByReadyForQuery: true } })).toBe('not_confirmed');
  });
  it('(d) FATAL, 57P0x, classe 08, perda, estouro, cancelamento, tag estranha → desconhecido', () => {
    expect(classifyCommit({ ...base, error: { sqlstate: '57P01', followedByReadyForQuery: true } })).toBe('unknown');
    expect(classifyCommit({ ...base, error: { sqlstate: '08006', followedByReadyForQuery: true } })).toBe('unknown');
    // PR2B2-04: pré-condição explícita. ErrorResponse sem ReadyForQuery depois (fim da conexão ou prazo) → (d)
    expect(classifyCommit({ ...base, error: { sqlstate: 'XX000', followedByReadyForQuery: false } })).toBe('unknown');
    expect(classifyCommit({ ...base, error: { sqlstate: 'P0001', followedByReadyForQuery: false } })).toBe('unknown');
    // com o ReadyForQuery, um SQLSTATE qualquer é (c); não há campo de severidade a ler
    expect(classifyCommit({ ...base, error: { sqlstate: 'XX000', followedByReadyForQuery: true } })).toBe('not_confirmed');
    expect(classifyCommit({ ...base, error: { sqlstate: 'XX000', followedByReadyForQuery: true }, connectionLost: true })).toBe('unknown');
    expect(classifyCommit({ ...base, tag: 'COMMIT', connectionLost: true })).toBe('unknown');
    expect(classifyCommit({ ...base, tag: 'COMMIT', timedOut: true })).toBe('unknown');
    expect(classifyCommit({ ...base, tag: 'COMMIT', cancelRequested: true })).toBe('unknown');
    expect(classifyCommit({ ...base, tag: 'SELECT' })).toBe('unknown');
    expect(classifyCommit({ ...base })).toBe('unknown');
  });
});

describe('S0.2 PR 2b — limite de frequência', () => {
  it('um por minuto por chave, com os suprimidos no próximo emitido', () => {
    const clock = new ManualClock();
    const r = new RateLimiter(clock.time);
    expect(r.hit('a')).toEqual({ emit: true, suppressed: 0 });
    expect(r.hit('a').emit).toBe(false);
    expect(r.hit('a').emit).toBe(false);
    expect(r.hit('b').emit).toBe(true);
    clock.advanceTime(60_000);
    expect(r.hit('a')).toEqual({ emit: true, suppressed: 2 });
  });
});

describe('M2B-channels — regra do canal, cota e conjunto de órfãos', () => {
  it('um órfão por canal; segundo no mesmo canal viola a regra; cota = 6 canais a partir do PR 3; confirmação só com a mesma identidade', async () => {
    const { OrphanRegistry, CHANNELS, ORPHAN_QUOTA } = await import('../src/worker/protocol/channels.js');
    const clock = new ManualClock();
    const reg = new OrphanRegistry(clock.time, () => {});
    let changes = 0;
    const off = reg.onChange(() => changes++);
    expect(ORPHAN_QUOTA).toBe(6); // PR 3 (G2, D3-7): 6º canal, maintenance
    expect([...CHANNELS]).toEqual(['job_unit', 'heartbeat', 'graceful', 'deferred_release', 'probe', 'maintenance']);
    const id = { processID: 1, secretKey: 2, pid: 3, bs: 'b' };
    reg.add('probe', id);
    expect(() => reg.add('probe', id)).toThrow(/regra do canal/);
    expect(reg.blocked('probe')).toBe(true);
    expect(reg.has(3, 'b')).toBe(true);
    reg.confirm('probe', { ...id, bs: 'outro' });
    expect(reg.blocked('probe')).toBe(true);
    reg.confirm('probe', id);
    expect(reg.isEmpty).toBe(true);
    for (const c of CHANNELS) reg.add(c, { ...id, pid: CHANNELS.indexOf(c) });
    expect(reg.size).toBe(ORPHAN_QUOTA);
    expect(changes).toBe(8); // 1 entrada + 1 confirmação + 6 entradas
    off();
    reg.confirm('probe', { ...id, pid: CHANNELS.indexOf('probe') });
    expect(reg.size).toBe(ORPHAN_QUOTA - 1);
    expect(changes).toBe(8); // sem ouvinte depois do off()
  });
});

describe('PR2B-05 — saída por TTL + G pelo tempo contínuo com o conjunto não vazio (SA:790)', () => {
  it('órfãos que se revezam entre canais não adiam a saída; esvaziar zera a contagem', async () => {
    const { OrphanRegistry } = await import('../src/worker/protocol/channels.js');
    const clock = new ManualClock();
    const ev: string[] = [];
    const reg = new OrphanRegistry(clock.time, (e) => ev.push(e));
    const limit = 20_000;
    const id = (pid: number) => ({ processID: pid, secretKey: 1, pid, bs: `b${pid}` });
    let exits = 0;
    reg.add('probe', id(1));
    clock.advanceTime(15_000);
    reg.add('job_unit', id(2)); // revezamento: entra outro antes de o primeiro sair
    reg.confirm('probe', id(1));
    clock.advanceTime(15_000); // o mais antigo presente tem 15 s; o conjunto está não vazio há 30 s
    expect(reg.checkUnresolved(limit, () => exits++)).toBe(true);
    expect(exits).toBe(1);
    expect(ev).toEqual(['worker.orphan_unresolved']);
    // conjunto que esvazia: a contagem recomeça
    const reg2 = new OrphanRegistry(clock.time, () => {});
    reg2.add('probe', id(3));
    clock.advanceTime(15_000);
    reg2.confirm('probe', id(3));
    reg2.add('probe', id(4));
    clock.advanceTime(15_000);
    expect(reg2.checkUnresolved(limit, () => exits++)).toBe(false);
    clock.advanceTime(5_001);
    expect(reg2.checkUnresolved(limit, () => exits++)).toBe(true);
    expect(exits).toBe(2);
    expect(reg2.checkUnresolved(limit, () => exits++)).toBe(true); // uma vez só
    expect(exits).toBe(2);
  });
});
