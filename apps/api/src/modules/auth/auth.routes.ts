import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { isTest } from '../../config/env.js';
import { authenticate } from '../../shared/auth.js';
import { ah, clientIp, parse } from '../../shared/http.js';
import * as svc from './auth.service.js';
import * as verification from './verification.service.js';

const limiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: isTest ? 10_000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { code: 'rate_limited', message: 'Muitas tentativas. Tente novamente em alguns minutos.' } },
});

// Mais restrito que o limite geral: evita disparo em massa de e-mails e tentativa de adivinhar tokens.
const recoveryLimiter = rateLimit({
  windowMs: 15 * 60_000,
  limit: isTest ? 10_000 : 8,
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

authRouter.post('/forgot-password', recoveryLimiter, ah(async (req, res) => {
  await svc.requestPasswordReset(parse(svc.forgotSchema, req.body).email, meta(req));
  res.status(202).json({ message: 'Se existir uma conta com este e-mail, enviaremos as instruções para redefinir a senha.' });
}));

authRouter.post('/reset-password', recoveryLimiter, ah(async (req, res) => {
  const b = parse(svc.resetSchema, req.body);
  await svc.resetPassword(b.token, b.password, meta(req));
  res.status(204).end();
}));

authRouter.post('/verify-email', recoveryLimiter, ah(async (req, res) => {
  const { token } = parse(z.object({ token: z.string().min(20).max(200) }), req.body);
  await verification.confirmEmail(token, clientIp(req));
  res.status(204).end();
}));

authRouter.post('/resend-verification', recoveryLimiter, authenticate, ah(async (req, res) => {
  const result = await verification.sendVerification(req.user!.id);
  res.status(result === 'too_soon' ? 429 : 202).json({ result });
}));

authRouter.post('/change-password', authenticate, ah(async (req, res) => {
  const b = parse(z.object({ currentPassword: z.string(), newPassword: z.string() }), req.body);
  await svc.changePassword(req.user!.id, b.currentPassword, b.newPassword);
  res.status(204).end();
}));
