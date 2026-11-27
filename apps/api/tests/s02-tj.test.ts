/**
 * S0.2 PR 2c-1 — TJ1–TJ9 na configuração K15 (banco `tratofeito_test`, com o índice da 015). A mesma suíte roda na
 * configuração K14 por `tests/k14/s02-tj-k14.test.ts` (`npm run test:k14`, processo e banco próprios).
 */
import { defineTjSuite } from './support/suite-tj.js';

defineTjSuite('K15');
