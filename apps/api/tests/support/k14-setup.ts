/**
 * Núcleo do setup da configuração K14 da S0.2, com as dependências injetadas para que os testes de segurança
 * (`tests/s02-k14-guard.test.ts`) demonstrem quais operações são chamadas em cada cenário. `tests/k14/global-setup.ts`
 * só liga as dependências reais (pg, trava por cluster, migrate).
 *
 * Ordem e limite de segurança:
 * 1. `resolveTestDatabases` (listas fechadas) e `assertClusterLockDatabase` (banco da trava fixo em `postgres`): falha
 *    aqui → nenhuma trava, nenhuma conexão, nada destrutivo.
 * 2. Trava por cluster (a mesma do setup principal): falha → nenhuma conexão administrativa, nada destrutivo.
 * 3. Conexão administrativa ao K15 e verificação de identidade: `current_database()` = K15 validado e ≠ K14.
 *    Só depois disso a limpeza fica habilitada (`identityVerified`).
 * 4. `DROP DATABASE IF EXISTS` + `CREATE DATABASE`, só com `k14DdlIdentifier(k14 validado)`.
 * 5. `migrate` com a URL do K14; conexão ao K14 com `current_database()` = K14; `DROP INDEX jobs_ownership_key_uq`.
 * Teardown e falha: o `DROP DATABASE` de limpeza só roda com a identidade verificada e sempre do K14 validado; a trava
 * é liberada por último (uma nova execução não começa enquanto a limpeza não terminar). Os erros são preservados na
 * ordem: o original primeiro, depois os da limpeza (`AggregateError`).
 */
import { assertClusterLockDatabase } from './s02-provision.js';
import { k14DdlIdentifier, resolveTestDatabases, type TestDatabases } from './test-databases.js';

export interface SqlClient {
  query(text: string): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}

export interface K14SetupDeps<L> {
  readonly env: Readonly<Record<string, string | undefined>>;
  acquireLock(k15Url: string): Promise<L>;
  releaseLock(lock: L): Promise<void>;
  connect(url: string): Promise<SqlClient>;
  /** Aplica as migrations no banco da URL (o K14). */
  migrate(k14Url: string): Promise<void>;
}

const one = async (c: SqlClient, text: string): Promise<unknown> => Object.values((await c.query(text)).rows[0] ?? {})[0];

export async function k14Setup<L>(d: K14SetupDeps<L>): Promise<{ dbs: TestDatabases; teardown: () => Promise<void> }> {
  const dbs = resolveTestDatabases(d.env); // 1. lança antes de tudo
  const ident = k14DdlIdentifier(dbs.k14);
  assertClusterLockDatabase(d.env); // a mesma regra que acquireClusterLock aplica; aqui, antes da própria trava
  const lock = await d.acquireLock(dbs.k15Url); // 2.
  let admin: SqlClient | undefined;
  let identityVerified = false;

  const dropK14 = async () => {
    if (!identityVerified || !admin) return; // sem identidade verificada, a limpeza não apaga nada
    await admin.query(`DROP DATABASE IF EXISTS ${ident}`);
  };
  const cleanup = async (first: unknown[]): Promise<unknown[]> => {
    const errors = [...first];
    try { await dropK14(); } catch (e) { errors.push(e); }
    if (admin) { try { await admin.end(); } catch (e) { errors.push(e); } }
    try { await d.releaseLock(lock); } catch (e) { errors.push(e); }
    return errors;
  };

  try {
    admin = await d.connect(dbs.k15Url); // 3.
    const current = await one(admin, 'SELECT current_database()');
    if (current !== dbs.k15 || current === dbs.k14) throw new Error(`K14: conexão administrativa em "${String(current)}"; esperado "${dbs.k15}"`);
    identityVerified = true;
    await dropK14(); // 4.
    await admin.query(`CREATE DATABASE ${ident}`);
    await d.migrate(dbs.k14Url); // 5.
    const c = await d.connect(dbs.k14Url);
    try {
      if ((await one(c, 'SELECT current_database()')) !== dbs.k14) throw new Error('K14: conexão fora do banco K14');
      if ((await one(c, "SELECT count(*)::int FROM pg_indexes WHERE indexname = 'jobs_ownership_key_uq'")) !== 1) throw new Error('K14: índice da 015 ausente depois do migrate');
      await c.query('DROP INDEX jobs_ownership_key_uq');
      if ((await one(c, "SELECT count(*)::int FROM schema_migrations WHERE name LIKE '015%'")) !== 1) throw new Error('K14: registro da 015 esperado em schema_migrations');
    } finally { await c.end(); }
  } catch (e) {
    const errors = await cleanup([e]);
    if (errors.length > 1) throw new AggregateError(errors, `K14: falha no setup (${(e as Error)?.message}) e na limpeza`);
    throw e;
  }
  return {
    dbs,
    teardown: async () => {
      const errors = await cleanup([]);
      if (errors.length) throw new AggregateError(errors, 'K14: falha no teardown');
    },
  };
}
