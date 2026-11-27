/**
 * S0.2 PR 2c-1 (A-4) — trava por cluster, sem banco: banco da trava fixo em `postgres` (a antiga
 * `TF_TEST_LOCK_DATABASE` divergente é recusada antes de qualquer conexão) e encerramento da conexão quando a consulta
 * `pg_try_advisory_lock` falha. `pg.Client` falso que registra cada chamada.
 */
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { acquireClusterLock, assertClusterLockDatabase, CLUSTER_LOCK, CLUSTER_LOCK_DATABASE, type ClusterLockDeps } from './support/s02-provision.js';

const URL_K15 = 'postgres://u:p@localhost:5432/tratofeito_test';

function fakeDeps(o: { env?: Record<string, string | undefined>; connect?: Error; query?: Error | { ok: unknown }; end?: Error } = {}) {
  const calls: { op: string; arg?: unknown }[] = [];
  const deps: ClusterLockDeps = {
    env: o.env ?? {},
    newClient: (config) => {
      calls.push({ op: 'newClient', arg: config });
      return {
        connect: async () => { calls.push({ op: 'connect' }); if (o.connect) throw o.connect; },
        query: async (text: string, values: unknown[]) => {
          calls.push({ op: 'query', arg: [text, values] });
          const q = o.query ?? { ok: true };
          if (q instanceof Error) throw q;
          return { rows: [q] };
        },
        end: async () => { calls.push({ op: 'end' }); if (o.end) throw o.end; },
      } as unknown as pg.Client;
    },
  };
  return { deps, calls, ops: () => calls.map((c) => c.op) };
}

describe('Trava por cluster — banco fixo', () => {
  it('sempre no banco "postgres", mesma chave, mesma conexão devolvida (mantida até o teardown)', async () => {
    const f = fakeDeps();
    const c = await acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps);
    expect(CLUSTER_LOCK_DATABASE).toBe('postgres');
    expect(CLUSTER_LOCK).toEqual([0x54460002, 2]);
    const cfg = f.calls[0].arg as pg.ClientConfig;
    expect(new URL(cfg.connectionString!).pathname).toBe('/postgres');
    expect(new URL(cfg.connectionString!).host).toBe('localhost:5432');
    expect(cfg.application_name).toBe('tf_test_cluster_lock');
    expect(f.calls[2]).toEqual({ op: 'query', arg: ['SELECT pg_try_advisory_lock($1, $2) AS ok', [0x54460002, 2]] });
    expect(f.ops()).toEqual(['newClient', 'connect', 'query']); // conexão não encerrada: a trava fica detida
    expect(c).toBeDefined();
  });

  it('TF_TEST_LOCK_DATABASE=postgres: aceita (é o próprio valor fixo)', async () => {
    const f = fakeDeps({ env: { TF_TEST_LOCK_DATABASE: 'postgres' } });
    await acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps);
    expect(new URL((f.calls[0].arg as pg.ClientConfig).connectionString!).pathname).toBe('/postgres');
  });

  for (const v of ['tratofeito_test', 'outro_banco', 'template1', '', 'Postgres']) {
    it(`TF_TEST_LOCK_DATABASE=${JSON.stringify(v)}: recusada antes de criar o cliente ou conectar`, async () => {
      const f = fakeDeps({ env: { TF_TEST_LOCK_DATABASE: v } });
      await expect(acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps)).rejects.toThrow(/TF_TEST_LOCK_DATABASE=.* recusada; a trava por cluster usa sempre o banco "postgres"/);
      expect(f.calls).toEqual([]);
    });
  }

  it('assertClusterLockDatabase: ausente ou "postgres" passa; qualquer outro valor lança', () => {
    expect(() => assertClusterLockDatabase({})).not.toThrow();
    expect(() => assertClusterLockDatabase({ TF_TEST_LOCK_DATABASE: 'postgres' })).not.toThrow();
    expect(() => assertClusterLockDatabase({ TF_TEST_LOCK_DATABASE: 'x' })).toThrow(/recusada/);
  });
});

describe('Trava por cluster — falhas na aquisição', () => {
  it('trava ocupada: encerra a conexão e informa que outra execução está em andamento', async () => {
    const f = fakeDeps({ query: { ok: false } });
    await expect(acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps)).rejects.toThrow(/outra execução da suíte está em andamento neste cluster/);
    expect(f.ops()).toEqual(['newClient', 'connect', 'query', 'end']);
  });

  it('trava ocupada e o encerramento falha: ainda informa a trava ocupada', async () => {
    const f = fakeDeps({ query: { ok: false }, end: new Error('end falhou') });
    await expect(acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps)).rejects.toThrow(/outra execução da suíte está em andamento/);
    expect(f.ops()).toEqual(['newClient', 'connect', 'query', 'end']);
  });

  it('a consulta pg_try_advisory_lock falha: encerra a conexão e relança o erro original (mesma instância)', async () => {
    const qErr = new Error('canceling statement due to statement timeout');
    const f = fakeDeps({ query: qErr });
    await expect(acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps)).rejects.toBe(qErr);
    expect(f.ops()).toEqual(['newClient', 'connect', 'query', 'end']);
  });

  it('a consulta e o encerramento falham: AggregateError com o original primeiro e o do encerramento depois', async () => {
    const qErr = new Error('Connection terminated unexpectedly');
    const endErr = new Error('end falhou');
    const f = fakeDeps({ query: qErr, end: endErr });
    const e = await acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AggregateError);
    expect((e as AggregateError).errors).toEqual([qErr, endErr]);
    expect((e as AggregateError).errors[0]).toBe(qErr);
    expect((e as Error).message).toMatch(/consulta da trava por cluster falhou \(Connection terminated unexpectedly\) e o encerramento da conexão também \(end falhou\)/);
    expect(f.ops()).toEqual(['newClient', 'connect', 'query', 'end']);
  });

  it('falha de conexão: erro explicativo, sem consulta', async () => {
    const f = fakeDeps({ connect: new Error('ECONNREFUSED') });
    await expect(acquireClusterLock(URL_K15, CLUSTER_LOCK, f.deps)).rejects.toThrow(/não foi possível conectar ao banco de manutenção postgres .*ECONNREFUSED/);
    expect(f.ops()).toEqual(['newClient', 'connect']);
  });
});
