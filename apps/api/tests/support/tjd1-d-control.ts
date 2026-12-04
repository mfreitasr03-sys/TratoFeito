/**
 * TJD1 (S0.2 PR 4, H4): controle positivo dos espiões. Processo de teste (não é o worker) que usa de fato o caminho D,
 * com a mesma instrumentação (`tjd1-preload.mjs`): os detectores que no worker têm de dar zero precisam disparar aqui,
 * senão a verificação seria vazia. Uma coleta D da fonte interna no banco descartável do teste. Só é executado por
 * `tests/s02-h4-tjd1.test.ts`.
 */
import { pool } from '../../src/db/pool.js';
import { runSource } from '../../src/modules/market-radar/ingestion.direct.js';

const r = await runSource('tratofeito', { telemetry: false });
process.stdout.write(`${JSON.stringify({ event: 'tjd1.d_control', status: r.status, runId: r.runId })}\n`);
await pool.end();
