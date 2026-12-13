import rateLimit from 'express-rate-limit';
import type { Request, RequestHandler } from 'express';
import { env, isTest } from '../config/env.js';

/**
 * Rate limit HTTP das rotas B1 `/research/*` (F-5 Fase 5, contrato §11).
 *
 * O contrato afirmava que o "rate limit HTTP existente" valia, mas nenhum limiter
 * cobria o prefixo. Os parâmetros padrão reaproveitam os do limiter existente de
 * autenticação (janela de 15 min, 30 requisições; 10.000 em teste) — são
 * provisórios e configuráveis por ambiente, pendentes de confirmação de Marlon
 * antes da exposição (G-C). A chave é loja+usuário autenticados (o limiter roda
 * depois de authenticate+requireStore), não IP: lojas distintas atrás do mesmo
 * NAT não dividem cota, e um usuário não consome a cota de outra loja.
 */
export function storeUserRateLimit(options: { windowMs: number; limit: number }): RequestHandler {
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

export const researchRateLimit: RequestHandler = storeUserRateLimit({
  windowMs: env.RESEARCH_RATE_LIMIT_WINDOW_MS ?? 15 * 60_000,
  limit: env.RESEARCH_RATE_LIMIT_MAX ?? (isTest ? 10_000 : 30),
});
