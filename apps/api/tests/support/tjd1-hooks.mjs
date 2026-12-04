/**
 * TJD1 (S0.2 PR 4, H4): gancho de carga de módulos (thread dos ganchos do Node), registrado por `tjd1-preload.mjs`. Grava em
 * `log` cada carga dos módulos de ingestão (`ingestion.direct.ts`, `ingestion.service.ts`). Não altera nada: só observa.
 */
import { appendFileSync } from 'node:fs';

let log;
export async function initialize(data) { log = data?.log; }

export async function load(url, context, next) {
  if (log && /\/market-radar\/ingestion\.(direct|service)\.(ts|js)$/.test(new URL(url).pathname)) {
    try { appendFileSync(log, `${JSON.stringify({ kind: 'module', url })}\n`); } catch { /* só observa */ }
  }
  return next(url, context);
}
