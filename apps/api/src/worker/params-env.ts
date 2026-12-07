/**
 * Re-export de compatibilidade (D6-8): a implementação vive em
 * `src/shared/worker-params.ts`. A regra NA ("ponto único de ativação do motor
 * novo", `tests/s02-static.test.ts`) permite que só `src/worker/entry.ts`
 * importe `src/worker/params-env.ts`; o health do PR 6 (`jobs-health.service.ts`)
 * também precisa de `readWorkerParams`, então o módulo mora no `shared/` e
 * este arquivo só reexporta — nenhum outro módulo do worker é importado aqui.
 */
export * from '../shared/worker-params.js';
