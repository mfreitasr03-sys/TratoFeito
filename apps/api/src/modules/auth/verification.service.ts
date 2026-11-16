import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { one, query, withTransaction } from '../../db/pool.js';
import type { Queryable } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, forbidden } from '../../shared/errors.js';
import { logger } from '../../shared/logger.js';
import { mailer } from '../../shared/mailer.js';

const TTL_HOURS = 48;
const COOLDOWN_SECONDS = 60;
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

/** Gera um novo link (invalida os anteriores) e envia por e-mail. Falha de envio é registrada, não propagada. */
export async function sendVerification(userId: string, db?: Queryable): Promise<'sent' | 'already_verified' | 'too_soon'> {
  const u = await one<any>('SELECT id, name, email, email_verified_at FROM users WHERE id = $1 AND deleted_at IS NULL', [userId], db);
  if (!u) return 'already_verified';
  if (u.email_verified_at) return 'already_verified';
  const recent = await one(
    `SELECT 1 FROM email_verifications WHERE user_id = $1 AND created_at > now() - ($2 || ' seconds')::interval`,
    [userId, String(COOLDOWN_SECONDS)], db);
  if (recent) return 'too_soon';
  const token = crypto.randomBytes(32).toString('base64url');
  await query('UPDATE email_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL', [userId], db);
  await query(
    `INSERT INTO email_verifications (user_id, email, token_hash, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' hours')::interval)`,
    [userId, u.email, hashToken(token), String(TTL_HOURS)], db);
  const link = `${env.WEB_URL.replace(/\/$/, '')}/confirmar-email?token=${token}`;
  try {
    await mailer.send({
      to: u.email,
      subject: 'Confirme seu e-mail — Trato Feito',
      text: `Olá, ${u.name}.\n\nConfirme que este e-mail é seu para ativar todos os recursos da sua conta Trato Feito. O link vale por ${TTL_HOURS} horas:\n\n${link}\n\nSe você não criou esta conta, ignore este e-mail.`,
    });
  } catch (e) {
    logger.error({ err: (e as Error).message, userId }, 'falha ao enviar e-mail de confirmação');
  }
  return 'sent';
}

/** Consome o token (uso único). Só vale se o e-mail da conta ainda for o mesmo para o qual o link foi emitido. */
export async function confirmEmail(token: string, ip?: string) {
  const userId = await withTransaction(async (db) => {
    const r = await one<any>(
      `UPDATE email_verifications v SET used_at = now()
         FROM users u
        WHERE v.token_hash = $1 AND v.used_at IS NULL AND v.expires_at > now()
          AND u.id = v.user_id AND lower(u.email) = lower(v.email) AND u.deleted_at IS NULL
        RETURNING v.user_id`, [hashToken(token)], db);
    if (!r) throw badRequest('Link inválido ou expirado. Peça um novo e-mail de confirmação.');
    await query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1', [r.user_id], db);
    await audit({ actorId: r.user_id, action: 'user.email_verified', ip }, db);
    return r.user_id as string;
  });
  return { userId };
}

/** Quem redefine a senha pelo link enviado ao e-mail comprovou controle da caixa postal. */
export async function markVerified(userId: string, db?: Queryable) {
  await query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [userId], db);
}

/** Verifica no banco (não no token) se o usuário já confirmou o e-mail. */
export async function isVerified(userId: string): Promise<boolean> {
  return Boolean((await one<any>('SELECT email_verified_at FROM users WHERE id = $1', [userId]))?.email_verified_at);
}

/** Middleware opcional: só barra quando REQUIRE_VERIFIED_EMAIL=true. */
export async function requireVerifiedEmail(req: any, _res: any, next: any) {
  try {
    if (!env.REQUIRE_VERIFIED_EMAIL || !req.user || await isVerified(req.user.id)) return next();
    next(forbidden('Confirme seu e-mail para continuar. Reenvie o link em Perfil.'));
  } catch (e) { next(e); }
}
