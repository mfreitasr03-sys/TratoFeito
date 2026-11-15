import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env.js';
import { one } from '../db/pool.js';
import { forbidden, unauthorized } from './errors.js';
import { ah, type StoreRole } from './http.js';

export function signAccessToken(userId: string): string {
  return jwt.sign({ sub: userId }, env.JWT_SECRET, { expiresIn: `${env.ACCESS_TOKEN_TTL_MINUTES}m`, algorithm: 'HS256' });
}

async function loadUser(req: Request) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  let sub: string;
  try {
    const payload = jwt.verify(header.slice(7), env.JWT_SECRET, { algorithms: ['HS256'] }) as { sub: string };
    sub = payload.sub;
  } catch {
    throw unauthorized('Sessão expirada ou inválida');
  }
  const u = await one<{ id: string; email: string; name: string; is_platform_admin: boolean; status: string }>(
    'SELECT id, email, name, is_platform_admin, status FROM users WHERE id = $1 AND deleted_at IS NULL',
    [sub],
  );
  if (!u || u.status !== 'active') throw unauthorized('Conta indisponível');
  req.user = { id: u.id, email: u.email, name: u.name, isPlatformAdmin: u.is_platform_admin };
  return true;
}

/** Exige usuário autenticado. */
export const authenticate = ah(async (req, _res, next) => {
  if (!(await loadUser(req))) throw unauthorized();
  next();
});

/** Autentica se houver token; segue anônimo caso contrário (marketplace público). */
export const optionalAuth = ah(async (req, _res, next) => {
  await loadUser(req);
  next();
});

const rank: Record<StoreRole, number> = { seller: 1, manager: 2, owner: 3 };

/**
 * Seleciona o contexto de loja a partir do header X-Store-Id e valida o vínculo do usuário.
 * É isso que garante o isolamento entre lojas: nenhuma query B2B roda sem passar por aqui.
 */
export function requireStore(minRole: StoreRole = 'seller') {
  return ah(async (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) throw unauthorized();
    const storeId = req.header('x-store-id');
    if (!storeId) throw forbidden('Selecione uma loja (header X-Store-Id)');
    const m = await one<{ role: StoreRole }>(
      `SELECT m.role FROM store_members m JOIN stores s ON s.id = m.store_id
        WHERE m.store_id = $1 AND m.user_id = $2 AND m.status = 'active' AND s.status = 'active'`,
      [storeId, req.user.id],
    ).catch((e) => {
      if ((e as any)?.code === '22P02') return null; // uuid inválido
      throw e;
    });
    if (!m) throw forbidden('Você não tem acesso a esta loja');
    if (rank[m.role] < rank[minRole]) throw forbidden('Seu perfil na loja não permite esta operação');
    req.store = { id: storeId, role: m.role };
    next();
  });
}

export const requirePlatformAdmin = ah(async (req, _res, next) => {
  if (!req.user?.isPlatformAdmin) throw forbidden('Acesso restrito a administradores da plataforma');
  next();
});
