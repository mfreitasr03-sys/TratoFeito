import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { isTest } from '../../config/env.js';
import { authenticate } from '../../shared/auth.js';
import { ah, clientIp, parse } from '../../shared/http.js';
import * as svc from './auth.service.js';

const limiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: isTest ? 10_000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'rate_limited', message: 'Muitas tentativas. Tente novamente em alguns minutos.' } },
});

export const authRouter = Router();
const meta = (req: any) => ({ ip: clientIp(req), userAgent: req.headers['user-agent'] as string | undefined });

authRouter.post('/register', limiter, ah(async (req, res) => {
  res.status(201).json(await svc.register(parse(svc.registerSchema, req.body), meta(req)));
}));

authRouter.post('/login', limiter, ah(async (req, res) => {
  res.json(await svc.login(parse(svc.loginSchema, req.body), meta(req)));
}));

authRouter.post('/refresh', limiter, ah(async (req, res) => {
  const { refreshToken } = parse(z.object({ refreshToken: z.string() }), req.body);
  res.json(await svc.refresh(refreshToken, meta(req)));
}));

authRouter.post('/logout', ah(async (req, res) => {
  await svc.logout(req.body?.refreshToken);
  res.status(204).end();
}));

authRouter.post('/change-password', authenticate, ah(async (req, res) => {
  const b = parse(z.object({ currentPassword: z.string(), newPassword: z.string() }), req.body);
  await svc.changePassword(req.user!.id, b.currentPassword, b.newPassword);
  res.status(204).end();
}));
