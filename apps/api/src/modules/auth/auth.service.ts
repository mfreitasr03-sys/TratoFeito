import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { conflict, unauthorized, badRequest } from '../../shared/errors.js';
import { signAccessToken } from '../../shared/auth.js';

export const registerSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(200),
  password: z.string().min(8, 'A senha precisa ter pelo menos 8 caracteres').max(128),
  phone: z.string().trim().max(30).optional(),
  city: z.string().trim().max(80).optional(),
  state: z.string().trim().length(2).toUpperCase().optional(),
  acceptTerms: z.literal(true, { errorMap: () => ({ message: 'É necessário aceitar os termos e a política de privacidade' }) }),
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
