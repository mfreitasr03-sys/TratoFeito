/**
 * Classificação da resposta ao `COMMIT`: reexporta a função pura do envoltório. A implementação fica em
 * `envelope.ts` porque compara as tags de comando, e a S3 só admite esses literais no envoltório e no autoteste.
 */
export { classifyCommit, type CommitObservation, type CommitOutcome } from './envelope.js';
