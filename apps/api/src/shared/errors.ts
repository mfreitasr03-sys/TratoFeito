import type { NextFunction, Request, Response } from 'express';
import { ZodError } from 'zod';
import { logger } from './logger.js';

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'error',
    public details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (m: string, details?: unknown) => new HttpError(400, m, 'bad_request', details);
export const unauthorized = (m = 'Não autenticado') => new HttpError(401, m, 'unauthorized');
export const forbidden = (m = 'Sem permissão para esta operação') => new HttpError(403, m, 'forbidden');
export const notFound = (m = 'Recurso não encontrado') => new HttpError(404, m, 'not_found');
export const conflict = (m: string) => new HttpError(409, m, 'conflict');
export const paymentRequired = (m: string) => new HttpError(402, m, 'plan_limit');
export const payloadTooLarge = (m = 'Corpo da requisição muito grande') => new HttpError(413, m, 'payload_too_large');
export const serviceUnavailable = (m = 'Serviço indisponível') => new HttpError(503, m, 'service_unavailable');

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction) {
  next(notFound('Rota não encontrada'));
}

// Tratamento centralizado de erros: nenhum stack trace ou detalhe interno vaza para o cliente.
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ZodError) {
    return res.status(400).json({
      error: { code: 'validation_error', message: 'Dados inválidos', details: err.flatten().fieldErrors },
    });
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
  }
  const pgCode = (err as any)?.code;
  if (pgCode === '23505') {
    return res.status(409).json({ error: { code: 'conflict', message: 'Registro já existe' } });
  }
  if (pgCode === '22P02') {
    return res.status(400).json({ error: { code: 'bad_request', message: 'Identificador inválido' } });
  }
  if ((err as any)?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'bad_request', message: 'JSON inválido' } });
  }
  if ((err as any)?.type === 'entity.too.large') {
    const e = payloadTooLarge();
    return res.status(e.status).json({ error: { code: e.code, message: e.message } });
  }
  logger.error({ err, path: req.path, method: req.method }, 'erro não tratado');
  return res.status(500).json({ error: { code: 'internal', message: 'Erro interno do servidor' } });
}
