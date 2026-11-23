import type pg from 'pg';
import { hasReservedPrefix, RESERVED_PREFIX } from '../worker/protocol/app-id.js';

/**
 * Verificação autoritativa do prefixo reservado `tfp1:` no boot (SYSTEM_ARCHITECTURE §3.4, "Prefixo reservado
 * verificado em todo processo"). Lê o valor efetivo, `current_setting('application_name')`, numa conexão do pool de
 * `db/pool.ts`, antes de qualquer outra operação de banco do processo. Cobre todas as origens, inclusive
 * `ALTER ROLE`/`ALTER DATABASE … SET application_name`, que só se veem no servidor.
 *
 * Usada por `server.ts`, `worker.ts` e pelos CLIs `db/migrate.ts`, `db/seed.ts` e `db/bootstrap-admin.ts`. Fora do
 * protocolo: recebe o pool de `db/pool.ts`, que não muda.
 */
export class ReservedPrefixViolation extends Error {
  constructor() {
    super(`violação de configuração: application_name efetivo começa com o prefixo reservado ${RESERVED_PREFIX}`);
    this.name = 'ReservedPrefixViolation';
  }
}

export async function assertNoReservedPrefix(pool: Pick<pg.Pool, 'query'>): Promise<void> {
  const r = await pool.query("SELECT current_setting('application_name') AS a");
  if (hasReservedPrefix(r.rows[0]?.a as string)) {
    const v = new ReservedPrefixViolation();
    // Escrita síncrona: o logger assíncrono pode perder a linha quando o processo sai logo em seguida com código 1.
    process.stderr.write(`${v.message}\n`);
    throw v;
  }
}
