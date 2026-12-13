import rateLimit from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';
import { env, isTest } from '../config/env.js';

/**
 * Rate limit HTTP das rotas B1 `/research/*` (F-5 Fase 5; valores decididos
 * na decisão P1 aprovada por Marlon em 13/12/2026, contrato §11).
 *
 * Dois baldes separados por loja+usuário autenticados (os limiters rodam
 * depois de authenticate+requireStore), não por IP: lojas distintas atrás do
 * mesmo NAT não dividem cota, e um usuário não consome a cota de outra loja.
 * Leitura (GET, incluindo o catálogo) 300/15 min; escrita (POST/PATCH/DELETE
 * e prefixo desconhecido) 60/15 min — navegação intensa não bloqueia escrita
 * legítima e vice-versa. Em teste o padrão é 10.000 nos dois baldes para não
 * interferir nas suítes; os testes de 429 reduzem o limite por ambiente.
 *
 * O contador é em memória, por réplica (express-rate-limit sem store
 * compartilhado): com N réplicas o limite efetivo é N × o configurado e
 * reinício zera a contagem. Store compartilhado só vira requisito com mais
 * de uma réplica — condição amarrada à topologia D-19 (decisão P1).
 *
 * Os limites são lidos do ambiente a cada requisição (mesmo padrão dos tetos
 * de criação em research.service): o schema de `config/env.ts` valida os
 * valores no boot e variável vazia conta como ausente.
 */
export function storeUserRateLimit(options: {
  windowMs: number;
  limit: number | (() => number);
}): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Request) => `${req.store?.id ?? 'sem-loja'}:${req.user?.id ?? 'sem-usuario'}`,
    message: {
      error: { code: 'rate_limited', message: 'Muitas requisições. Tente novamente em alguns minutos.' },
    },
  });
}

function limitFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

const windowMs = env.RESEARCH_RATE_LIMIT_WINDOW_MS ?? 15 * 60_000;

export const researchReadRateLimit: RequestHandler = storeUserRateLimit({
  windowMs,
  limit: () => limitFromEnv('RESEARCH_RATE_LIMIT_READ_MAX', isTest ? 10_000 : 300),
});

export const researchWriteRateLimit: RequestHandler = storeUserRateLimit({
  windowMs,
  limit: () => limitFromEnv('RESEARCH_RATE_LIMIT_WRITE_MAX', isTest ? 10_000 : 60),
});
