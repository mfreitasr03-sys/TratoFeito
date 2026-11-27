/**
 * S0.2 PR 2c-1 (A-4) — limite de segurança da configuração K14, sem banco: listas fechadas dos bancos de teste e o
 * núcleo do setup K14 (`k14Setup`) com dependências falsas que registram cada operação. Os casos negativos demonstram
 * que, com identidade inválida, nenhuma operação destrutiva (e, antes da validação, nem a trava nem a conexão) é
 * chamada; os positivos, a ordem exata das operações e que a trava é liberada por último.
 */
import { describe, expect, it } from 'vitest';
import { k14Setup, type SqlClient } from './support/k14-setup.js';
import { K14_ALLOWED_DATABASES, k14DdlIdentifier, resolveTestDatabases } from './support/test-databases.js';

const HOST = 'postgres://u:p@localhost:5432';
const K15_URL = `${HOST}/tratofeito_test`;

type Op = { op: string; arg?: string };
function fakes(o: {
  env?: Record<string, string | undefined>;
  adminDb?: string; k14Db?: string;
  fail?: Partial<Record<'lock' | 'connectAdmin' | 'connectK14' | 'create' | 'migrate' | 'release' | 'adminEnd', Error>>;
  /** Todo DROP DATABASE depois de um CREATE bem-sucedido falha (limpeza ou teardown). */
  failDropAfterCreate?: boolean;
} = {}) {
  const ops: Op[] = [];
  let created = false;
  const client = (db: string, kind: 'admin' | 'k14'): SqlClient => ({
    query: async (text: string) => {
      ops.push({ op: `${kind}.query`, arg: text });
      if (text === 'SELECT current_database()') return { rows: [{ current_database: db }] };
      if (text.startsWith('CREATE DATABASE')) { if (o.fail?.create) throw o.fail.create; created = true; }
      if (text.startsWith('DROP DATABASE') && o.failDropAfterCreate && created) throw new Error('drop do K14 falhou');
      if (text.includes('pg_indexes') || text.includes('schema_migrations')) return { rows: [{ count: 1 }] };
      return { rows: [] };
    },
    end: async () => { ops.push({ op: `${kind}.end` }); if (kind === 'admin' && o.fail?.adminEnd) throw o.fail.adminEnd; },
  });
  const deps = {
    env: o.env ?? { TEST_DATABASE_URL: K15_URL },
    acquireLock: async (url: string) => { ops.push({ op: 'lock.acquire', arg: url }); if (o.fail?.lock) throw o.fail.lock; return 'LOCK'; },
    releaseLock: async (l: string) => { ops.push({ op: 'lock.release', arg: l }); if (o.fail?.release) throw o.fail.release; },
    connect: async (url: string) => {
      const k14 = url.endsWith('/tratofeito_s02_k14_test');
      ops.push({ op: 'connect', arg: url });
      if (!k14 && o.fail?.connectAdmin) throw o.fail.connectAdmin;
      if (k14 && o.fail?.connectK14) throw o.fail.connectK14;
      return client(k14 ? (o.k14Db ?? 'tratofeito_s02_k14_test') : (o.adminDb ?? 'tratofeito_test'), k14 ? 'k14' : 'admin');
    },
    migrate: async (url: string) => { ops.push({ op: 'migrate', arg: url }); if (o.fail?.migrate) throw o.fail.migrate; },
  };
  const destructive = () => ops.filter((x) => x.op.endsWith('.query') && /^(DROP|CREATE)\b/.test(x.arg ?? ''));
  return { ops, deps, destructive };
}

describe('Listas fechadas dos bancos de teste (resolveTestDatabases)', () => {
  it('positivo: defaults e K14 derivado só trocando o nome do banco', () => {
    const r = resolveTestDatabases({ TEST_DATABASE_URL: K15_URL });
    expect(r).toEqual({ k15Url: K15_URL, k15: 'tratofeito_test', k14Url: `${HOST}/tratofeito_s02_k14_test`, k14: 'tratofeito_s02_k14_test' });
    expect(resolveTestDatabases({ TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'tratofeito_s02_k14_test', TF_TEST_K15_DATABASE: 'tratofeito_test' }).k14).toBe('tratofeito_s02_k14_test');
    expect(K14_ALLOWED_DATABASES).toEqual(['tratofeito_s02_k14_test']);
  });

  const neg: [string, Record<string, string | undefined>, RegExp][] = [
    ['K14 = cliente_test (contém "test", fora da lista)', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'cliente_test' }, /K14: banco "cliente_test" fora da lista fechada/],
    ['K14 = tratofeito_test (o K15)', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'tratofeito_test' }, /K14: banco "tratofeito_test" fora da lista fechada/],
    ['K14 = tratofeito_rollback_test', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'tratofeito_rollback_test' }, /K14: banco "tratofeito_rollback_test" fora da lista fechada/],
    ['K14 com aspas (injeção)', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'x"; DROP DATABASE tratofeito_test; --test' }, /fora da lista fechada/],
    ['K14 vazio', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: '' }, /K14: banco "" fora da lista fechada/],
    ['K14 com maiúsculas', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'TRATOFEITO_S02_K14_TEST' }, /fora da lista fechada/],
    ['K14 com espaço', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'tratofeito_s02_k14_test ' }, /fora da lista fechada/],
    ['K14 igual ao K15 (os dois no nome do K14)', { TEST_DATABASE_URL: `${HOST}/tratofeito_s02_k14_test`, TF_TEST_K15_DATABASE: 'tratofeito_s02_k14_test' }, /K15: banco "tratofeito_s02_k14_test" fora da lista fechada/],
    ['K15 = cliente_test', { TEST_DATABASE_URL: `${HOST}/cliente_test`, TF_TEST_K15_DATABASE: 'cliente_test' }, /K15: banco "cliente_test" fora da lista fechada/],
    ['URL principal apontando para outro banco (cliente_prod)', { TEST_DATABASE_URL: `${HOST}/cliente_prod` }, /aponta para "cliente_prod"; a suíte principal \(K15\) exige exatamente "tratofeito_test"/],
    ['URL principal apontando para o K14', { TEST_DATABASE_URL: `${HOST}/tratofeito_s02_k14_test` }, /aponta para "tratofeito_s02_k14_test"/],
    ['URL principal com parâmetro de consulta', { TEST_DATABASE_URL: `${K15_URL}?dbname=cliente_prod` }, /parâmetros de consulta/],
    ['URL principal com protocolo errado', { TEST_DATABASE_URL: 'mysql://u:p@h/tratofeito_test' }, /postgres:\/\//],
    ['URL principal inválida', { TEST_DATABASE_URL: 'não é url' }, /URL válida/],
  ];
  for (const [name, env, msg] of neg) it(`negativo: ${name}`, () => { expect(() => resolveTestDatabases(env)).toThrow(msg); });

  it('k14DdlIdentifier só monta o identificador da lista fechada', () => {
    expect(k14DdlIdentifier('tratofeito_s02_k14_test')).toBe('"tratofeito_s02_k14_test"');
    for (const n of ['tratofeito_test', 'cliente_test', 'tratofeito_rollback_test', 'x"y', '']) expect(() => k14DdlIdentifier(n)).toThrow(/fora da lista fechada/);
  });
});

describe('k14Setup — identidade inválida: nenhuma operação destrutiva', () => {
  for (const [name, env] of neg2()) {
    it(`${name}: nem trava, nem conexão, nem DROP/CREATE, nem migrate`, async () => {
      const f = fakes({ env });
      await expect(k14Setup(f.deps)).rejects.toThrow();
      expect(f.ops).toEqual([]);
    });
  }

  it('conexão administrativa em outro banco (current_database ≠ K15): nenhum DROP/CREATE; conexão fechada e trava liberada', async () => {
    const f = fakes({ adminDb: 'cliente_prod' });
    await expect(k14Setup(f.deps)).rejects.toThrow(/conexão administrativa em "cliente_prod"/);
    expect(f.destructive()).toEqual([]);
    expect(f.ops.map((x) => x.op)).toEqual(['lock.acquire', 'connect', 'admin.query', 'admin.end', 'lock.release']);
    expect(f.ops.some((x) => x.op === 'migrate')).toBe(false);
  });

  it('conexão administrativa no próprio K14: recusada sem DROP', async () => {
    const f = fakes({ adminDb: 'tratofeito_s02_k14_test' });
    await expect(k14Setup(f.deps)).rejects.toThrow(/conexão administrativa em "tratofeito_s02_k14_test"/);
    expect(f.destructive()).toEqual([]);
  });

  it('falha ao adquirir a trava: nenhuma conexão, nenhuma operação; erro original', async () => {
    const lockErr = new Error('outra execução da suíte está em andamento neste cluster');
    const f = fakes({ fail: { lock: lockErr } });
    await expect(k14Setup(f.deps)).rejects.toBe(lockErr);
    expect(f.ops.map((x) => x.op)).toEqual(['lock.acquire']);
  });

  it('falha de conexão administrativa: nenhum DROP (identidade não verificada); trava liberada; erro original preservado', async () => {
    const connErr = new Error('ECONNREFUSED');
    const f = fakes({ fail: { connectAdmin: connErr } });
    await expect(k14Setup(f.deps)).rejects.toBe(connErr);
    expect(f.destructive()).toEqual([]);
    expect(f.ops.map((x) => x.op)).toEqual(['lock.acquire', 'connect', 'lock.release']);
  });
});

describe('k14Setup — falhas depois da identidade verificada: limpeza só do K14, erros preservados, trava por último', () => {
  it('CREATE falha: limpeza apaga só o K14; erro original relançado; trava liberada por último', async () => {
    const createErr = new Error('permission denied to create database');
    const f = fakes({ fail: { create: createErr } });
    await expect(k14Setup(f.deps)).rejects.toBe(createErr);
    expect(f.destructive().map((x) => x.arg)).toEqual(['DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"', 'CREATE DATABASE "tratofeito_s02_k14_test"', 'DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"']);
    expect(f.ops.at(-1)!.op).toBe('lock.release');
  });

  it('migrate falha, o DROP de limpeza e a liberação da trava também: AggregateError com o original primeiro; trava ainda tentada por último', async () => {
    const migErr = new Error('migration 016 falhou');
    const relErr = new Error('a trava não estava mais detida');
    const f = fakes({ fail: { migrate: migErr, release: relErr }, failDropAfterCreate: true });
    const caught = await k14Setup(f.deps).catch((x: unknown) => x);
    expect(caught).toBeInstanceOf(AggregateError);
    const errs = (caught as AggregateError).errors as Error[];
    expect(errs[0]).toBe(migErr);
    expect(errs[1].message).toBe('drop do K14 falhou');
    expect(errs[2]).toBe(relErr);
    expect(errs).toHaveLength(3);
    expect(f.destructive().map((x) => x.arg)).toEqual(['DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"', 'CREATE DATABASE "tratofeito_s02_k14_test"', 'DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"']);
    expect(f.ops.slice(-2).map((x) => x.op)).toEqual(['admin.end', 'lock.release']);
  });

  it('migrate falha; limpeza bem-sucedida: erro original (não agregado); DROP do K14 depois do migrate', async () => {
    const migErr = new Error('migration 016 falhou');
    const f = fakes({ fail: { migrate: migErr } });
    await expect(k14Setup(f.deps)).rejects.toBe(migErr);
    const seq = f.ops.map((x) => (x.op === 'admin.query' ? x.arg : x.op));
    expect(seq.indexOf('migrate')).toBeLessThan(seq.lastIndexOf('DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"'));
    expect(f.ops.at(-1)!.op).toBe('lock.release');
  });

  it('conexão ao K14 aponta para outro banco: nenhum DROP INDEX; limpeza do K14; trava liberada', async () => {
    const f = fakes({ k14Db: 'tratofeito_test' });
    await expect(k14Setup(f.deps)).rejects.toThrow(/conexão fora do banco K14/);
    expect(f.ops.some((x) => x.arg === 'DROP INDEX jobs_ownership_key_uq')).toBe(false);
    expect(f.destructive().every((x) => x.arg?.endsWith('"tratofeito_s02_k14_test"'))).toBe(true);
    expect(f.ops.at(-1)!.op).toBe('lock.release');
  });
});

describe('k14Setup — banco da trava fixo', () => {
  it('TF_TEST_LOCK_DATABASE=postgres (o próprio valor fixo) é aceita e não muda nada', async () => {
    const f = fakes({ env: { TEST_DATABASE_URL: K15_URL, TF_TEST_LOCK_DATABASE: 'postgres' } });
    const { teardown } = await k14Setup(f.deps);
    await teardown();
    expect(f.ops[0]).toEqual({ op: 'lock.acquire', arg: K15_URL });
  });
  it('divergente: recusada com mensagem explícita antes da trava, de conexão, DROP ou CREATE', async () => {
    const f = fakes({ env: { TEST_DATABASE_URL: K15_URL, TF_TEST_LOCK_DATABASE: 'outro_banco' } });
    await expect(k14Setup(f.deps)).rejects.toThrow(/TF_TEST_LOCK_DATABASE="outro_banco" recusada; a trava por cluster usa sempre o banco "postgres"/);
    expect(f.ops).toEqual([]);
  });
});

describe('k14Setup — caminho positivo e teardown', () => {
  it('ordem exata: trava → identidade → DROP/CREATE do K14 → migrate no K14 → DROP INDEX no K14; teardown: DROP do K14, end, trava por último', async () => {
    const f = fakes();
    const { dbs, teardown } = await k14Setup(f.deps);
    expect(dbs.k14Url).toBe(`${HOST}/tratofeito_s02_k14_test`);
    expect(f.ops).toEqual([
      { op: 'lock.acquire', arg: K15_URL },
      { op: 'connect', arg: K15_URL },
      { op: 'admin.query', arg: 'SELECT current_database()' },
      { op: 'admin.query', arg: 'DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"' },
      { op: 'admin.query', arg: 'CREATE DATABASE "tratofeito_s02_k14_test"' },
      { op: 'migrate', arg: `${HOST}/tratofeito_s02_k14_test` },
      { op: 'connect', arg: `${HOST}/tratofeito_s02_k14_test` },
      { op: 'k14.query', arg: 'SELECT current_database()' },
      { op: 'k14.query', arg: "SELECT count(*)::int FROM pg_indexes WHERE indexname = 'jobs_ownership_key_uq'" },
      { op: 'k14.query', arg: 'DROP INDEX jobs_ownership_key_uq' },
      { op: 'k14.query', arg: "SELECT count(*)::int FROM schema_migrations WHERE name LIKE '015%'" },
      { op: 'k14.end' },
    ]);
    f.ops.length = 0;
    await teardown();
    expect(f.ops).toEqual([
      { op: 'admin.query', arg: 'DROP DATABASE IF EXISTS "tratofeito_s02_k14_test"' },
      { op: 'admin.end' },
      { op: 'lock.release', arg: 'LOCK' },
    ]);
  });

  it('teardown com DROP falho: reportado (AggregateError) e a trava ainda é liberada', async () => {
    const f = fakes({ failDropAfterCreate: true });
    const { teardown } = await k14Setup(f.deps);
    f.ops.length = 0;
    const e = await teardown().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AggregateError);
    expect(((e as AggregateError).errors as Error[]).map((x) => x.message)).toEqual(['drop do K14 falhou']);
    expect(f.ops.map((x) => x.op)).toEqual(['admin.query', 'admin.end', 'lock.release']);
  });

  it('teardown com falha ao liberar a trava: reportado', async () => {
    const relErr = new Error('a conexão da trava por cluster caiu durante a suíte');
    const f = fakes({ fail: { release: relErr } });
    const { teardown } = await k14Setup(f.deps);
    const e = await teardown().catch((x: unknown) => x);
    expect((e as AggregateError).errors).toEqual([relErr]);
  });
});

function neg2(): [string, Record<string, string | undefined>][] {
  return [
    ['K14 = cliente_test', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'cliente_test' }],
    ['K14 = tratofeito_test', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'tratofeito_test' }],
    ['K14 = tratofeito_rollback_test', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'tratofeito_rollback_test' }],
    ['K14 com nome inválido', { TEST_DATABASE_URL: K15_URL, TF_TEST_K14_DATABASE: 'x"; DROP DATABASE tratofeito_test; --' }],
    ['K14 igual ao K15', { TEST_DATABASE_URL: `${HOST}/tratofeito_s02_k14_test`, TF_TEST_K15_DATABASE: 'tratofeito_s02_k14_test' }],
    ['URL principal em outro banco', { TEST_DATABASE_URL: `${HOST}/cliente_prod` }],
    ['TF_TEST_LOCK_DATABASE divergente (tratofeito_test)', { TEST_DATABASE_URL: K15_URL, TF_TEST_LOCK_DATABASE: 'tratofeito_test' }],
    ['TF_TEST_LOCK_DATABASE vazia', { TEST_DATABASE_URL: K15_URL, TF_TEST_LOCK_DATABASE: '' }],
  ];
}
