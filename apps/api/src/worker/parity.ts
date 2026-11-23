import type pg from 'pg';
import { ProtocolConfigViolation } from './protocol/params.js';

/**
 * Conferência de paridade no boot (SYSTEM_ARCHITECTURE §3.4, "Pool exclusivo do protocolo"): `search_path` e
 * `session_user` iguais entre uma conexão de `db/pool.ts` e uma do pool do protocolo, com `current_user =
 * session_user` em ambas. Divergência é violação de configuração (saída 1 no boot; ligação no PR 2c).
 * Fora do protocolo: recebe as duas origens por parâmetro; não importa `db/pool.ts`.
 */
export const PARITY_SQL = "SELECT current_setting('search_path') AS sp, session_user AS su, current_user AS cu";

interface Row { sp: string; su: string; cu: string }

export async function checkParity(appPool: Pick<pg.Pool, 'query'>, protocolPool: Pick<pg.Pool, 'query'>, timeoutMs: number): Promise<void> {
  const q = { text: PARITY_SQL, query_timeout: timeoutMs } as pg.QueryConfig;
  const [a, p] = await Promise.all([appPool.query(q), protocolPool.query(q)]);
  const ra = a.rows[0] as Row;
  const rp = p.rows[0] as Row;
  const diffs: string[] = [];
  if (ra.cu !== ra.su) diffs.push('current_user diferente de session_user em db/pool.ts');
  if (rp.cu !== rp.su) diffs.push('current_user diferente de session_user no pool do protocolo');
  if (ra.su !== rp.su) diffs.push('session_user');
  if (ra.sp !== rp.sp) diffs.push('search_path');
  if (diffs.length) throw new ProtocolConfigViolation('parity', `paridade divergente: ${diffs.join(', ')}`, { diffs });
}
