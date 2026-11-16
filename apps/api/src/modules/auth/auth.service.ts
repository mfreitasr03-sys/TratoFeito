import { markVerified, sendVerification } from './verification.service.js';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { conflict, unauthorized, badRequest } from '../../shared/errors.js';
import { signAccessToken } from '../../shared/auth.js';
import { mailer } from '../../shared/mailer.js';
import { logger } from '../../shared/logger.js';

export const registerSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(8, 'A senha precisa ter pelo menos 8 caracteres').max(128),
  phone: z.string().trim().max(30).optional(),
  city: z.string().trim().max(80).optional(),
  state: z.string().trim().length(2).toUpperCase().optional(),
  acceptTerms: z.literal(true, { message: 'É necessário aceitar os termos e a política de privacidade' }),
});

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1),
});

const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

async function issueSession(userId: string, meta: { ip?: string; userAgent?: string }) {
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  const expires = new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 86400_000);
  await query(
    `INSERT INTO sessions (user_id, refresh_hash, user_agent, ip, expires_at) VALUES ($1,$2,$3,$4,$5)`,
    [userId, hashToken(refreshToken), meta.userAgent?.slice(0, 250) ?? null, meta.ip ?? null, expires],
  );
  return { accessToken: signAccessToken(userId), refreshToken };
}

export const publicUser = (u: any) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  phone: u.phone,
  avatarUrl: u.avatar_url,
  city: u.city,
  state: u.state,
  isPlatformAdmin: u.is_platform_admin,
  emailVerified: Boolean(u.email_verified_at),
});

export async function register(input: z.infer<typeof registerSchema>, meta: { ip?: string; userAgent?: string }) {
  const exists = await one('SELECT 1 FROM users WHERE lower(email) = $1', [input.email]);
  if (exists) throw conflict('Já existe uma conta com este e-mail');
  const hash = await bcrypt.hash(input.password, 11);
  const user = await withTransaction(async (db) => {
    const u = await one<any>(
      `INSERT INTO users (email, password_hash, name, phone, city, state, lgpd_consent_at)
       VALUES ($1,$2,$3,$4,$5,$6, now()) RETURNING *`,
      [input.email, hash, input.name, input.phone ?? null, input.city ?? null, input.state ?? null],
      db,
    );
    await query('INSERT INTO buyer_profiles (user_id) VALUES ($1)', [u.id], db);
    await audit({ actorId: u.id, action: 'user.register', entityType: 'user', entityId: u.id, ip: meta.ip }, db);
    return u;
  });
  // Envio fora da transação e sem bloquear o cadastro: falha de e-mail não impede a conta de existir.
  await sendVerification(user.id);
  return { user: publicUser(user), ...(await issueSession(user.id, meta)) };
}

export async function login(input: z.infer<typeof loginSchema>, meta: { ip?: string; userAgent?: string }) {
  const u = await one<any>('SELECT * FROM users WHERE lower(email) = $1 AND deleted_at IS NULL', [input.email]);
  // Compara sempre (mesmo sem usuário) para não vazar existência de conta por tempo de resposta.
  const ok = await bcrypt.compare(input.password, u?.password_hash ?? '$2a$11$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvalidi');
  if (!u || !ok || u.status !== 'active') {
    await audit({ action: 'user.login_failed', data: { email: input.email }, ip: meta.ip });
    throw unauthorized('E-mail ou senha incorretos');
  }
  await audit({ actorId: u.id, action: 'user.login', ip: meta.ip });
  return { user: publicUser(u), ...(await issueSession(u.id, meta)) };
}

/** Rotação do refresh token: o token usado é revogado e um novo par é emitido. */
export async function refresh(refreshToken: string, meta: { ip?: string; userAgent?: string }) {
  if (!refreshToken) throw badRequest('refreshToken obrigatório');
  const s = await one<any>(
    `SELECT s.id, s.user_id, u.status FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.refresh_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.deleted_at IS NULL`,
    [hashToken(refreshToken)],
  );
  if (!s || s.status !== 'active') throw unauthorized('Sessão expirada');
  await query('UPDATE sessions SET revoked_at = now() WHERE id = $1', [s.id]);
  return issueSession(s.user_id, meta);
}

export async function logout(refreshToken: string | undefined) {
  if (!refreshToken) return;
  await query('UPDATE sessions SET revoked_at = now() WHERE refresh_hash = $1', [hashToken(refreshToken)]);
}

export async function changePassword(userId: string, current: string, next: string) {
  const u = await one<any>('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!u || !(await bcrypt.compare(current, u.password_hash))) throw unauthorized('Senha atual incorreta');
  if (next.length < 8) throw badRequest('A nova senha precisa ter pelo menos 8 caracteres');
  await query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [userId, await bcrypt.hash(next, 11)]);
  // encerra todas as sessões existentes
  await query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
  await audit({ actorId: userId, action: 'user.password_changed' });
}

export const forgotSchema = z.object({ email: z.string().trim().toLowerCase().email().max(200) });
export const resetSchema = z.object({
  token: z.string().min(20).max(200),
  password: z.string().min(8, 'A senha precisa ter pelo menos 8 caracteres').max(128),
});

const RESET_TTL_MINUTES = 60;

/**
 * Pede a recuperação de senha. A resposta é SEMPRE a mesma, exista ou não a conta,
 * para não revelar quais e-mails estão cadastrados. Falha de envio é registrada, nunca exposta.
 */
export async function requestPasswordReset(email: string, meta: { ip?: string }) {
  const u = await one<any>("SELECT id, name, email FROM users WHERE lower(email) = $1 AND deleted_at IS NULL AND status = 'active'", [email]);
  if (!u) { await audit({ action: 'user.password_reset_requested', data: { known: false }, ip: meta.ip }); return; }
  const token = crypto.randomBytes(32).toString('base64url');
  await withTransaction(async (db) => {
    // Só o link mais recente vale: invalida os anteriores ainda não usados.
    await query('UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [u.id], db);
    await query(
      `INSERT INTO password_resets (user_id, token_hash, expires_at, ip) VALUES ($1,$2, now() + ($3 || ' minutes')::interval, $4)`,
      [u.id, hashToken(token), String(RESET_TTL_MINUTES), meta.ip ?? null], db,
    );
  });
  await audit({ actorId: u.id, action: 'user.password_reset_requested', data: { known: true }, ip: meta.ip });
  const link = `${env.WEB_URL.replace(/\/$/, '')}/redefinir-senha?token=${token}`;
  try {
    await mailer.send({
      to: u.email,
      subject: 'Redefinição de senha — Trato Feito',
      text: `Olá, ${u.name}.\n\nRecebemos um pedido para redefinir a senha da sua conta Trato Feito. Use o link abaixo (válido por ${RESET_TTL_MINUTES} minutos, uso único):\n\n${link}\n\nSe você não pediu isso, ignore este e-mail: sua senha continua a mesma.`,
    });
  } catch (e) {
    logger.error({ err: (e as Error).message, userId: u.id }, 'falha ao enviar e-mail de redefinição de senha');
  }
}

/** Consome o token (uso único), troca a senha e encerra TODAS as sessões do usuário. */
export async function resetPassword(token: string, password: string, meta: { ip?: string }) {
  const hash = await bcrypt.hash(password, 11);
  const userId = await withTransaction(async (db) => {
    // UPDATE ... RETURNING garante uso único mesmo com requisições concorrentes.
    const r = await one<any>(
      `UPDATE password_resets SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING user_id`, [hashToken(token)], db);
    if (!r) throw badRequest('Link inválido ou expirado. Peça uma nova redefinição de senha.');
    await query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [r.user_id, hash], db);
    await query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [r.user_id], db);
    await markVerified(r.user_id, db);
    await audit({ actorId: r.user_id, action: 'user.password_reset', ip: meta.ip }, db);
    return r.user_id as string;
  });
  return { userId };
}
