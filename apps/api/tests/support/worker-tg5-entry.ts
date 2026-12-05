/**
 * Ponto de entrada de teste do worker para o TG5 (S0.2 PR 4, H5; TEST_STRATEGY TG5): o mesmo `startWorkerProcess` do
 * `src/worker.ts`, com um adaptador de teste registrado para a fonte `TG5_SOURCE`: a 1ª página volta na hora; a 2ª fica presa
 * numa consulta longa pelo pool de `db/pool.ts` (o handler preso fora de uma unidade, segurando uma conexão do pool da aplicação,
 * de modo que o `pool.end()` não termina e quem encerra é o timer de prazo total T). Eventos do protocolo em JSON na saída
 * padrão. Só é executado por `tests/s02-h5-tg5.test.ts`.
 */
import { pool } from '../../src/db/pool.js';
import { registerAdapter } from '../../src/modules/market-radar/sources/registry.js';
import type { CandidateListing, Page } from '../../src/modules/market-radar/sources/types.js';
import { startWorkerProcess } from '../../src/worker/entry.js';
import type { EventLevel } from '../../src/worker/protocol/events.js';

const code = process.env.TG5_SOURCE;
if (!code) throw new Error('TG5_SOURCE ausente');
registerAdapter(code, () => ({
  code,
  async fetchPage(cursor: string | null): Promise<Page> {
    if (cursor === null) return { items: ['G1', 'G2'], nextCursor: '1' };
    await pool.query('SELECT pg_sleep(30)'); // preso, com uma conexão do pool da aplicação emprestada
    return { items: [], nextCursor: null };
  },
  normalize: (raw: unknown): CandidateListing => ({ externalId: raw as string, category: 'car', brand: 'Marca TG5', model: `Modelo ${raw as string}`, version: 'Base',
    manufactureYear: 2020, modelYear: 2021, mileage: 40000, fuel: 'flex', transmission: 'manual', state: 'RJ', city: 'Niterói', priceCents: 5_000_000 }),
}));
const LEVEL: Record<EventLevel, number> = { debug: 20, info: 30, warn: 40, error: 50 };
void startWorkerProcess({ events: (event, level, fields) => { process.stdout.write(`${JSON.stringify({ event, level: LEVEL[level], ...fields })}\n`); } });
