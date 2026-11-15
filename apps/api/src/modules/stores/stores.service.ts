import crypto from 'node:crypto';
import { z } from 'zod';
import { one, query, withTransaction } from '../../db/pool.js';
import { audit } from '../../shared/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors.js';
import { notify } from '../../shared/notifications.js';
import type { StoreRole } from '../../shared/http.js';
import { assertWithinLimit } from '../billing/billing.service.js';

export const createStoreSchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  cnpj: z.string().trim().max(20).optional(),
  storeName: z.string().trim().min(2).max(120),
  description: z.string().max(1000).optional(),
  phone: z.string().max(30).optional(),
  whatsapp: z.string().max(30).optional(),
  email: z.string().email().optional(),
  city: z.string().trim().max(80).optional(),
  state: z.string().trim().length(2).toUpperCase().optional(),
  address: z.string().max(200).optional(),
});

export const updateStoreSchema = createStoreSchema
  .pick({ description: true, phone: true, whatsapp: true, email: true, city: true, state: true, address: true })
  .extend({ name: z.string().trim().min(2).max(120).optional() })
  .partial();

export const inviteSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  role: z.enum(['manager', 'seller']),
});

const slugify = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'loja';

export const mapStore = (s: any) => ({
  id: s.id, name: s.name, slug: s.slug, description: s.description, phone: s.phone, whatsapp: s.whatsapp,
  email: s.email, city: s.city, state: s.state, address: s.address, logoUrl: s.logo_url, status: s.status,
  companyId: s.company_id,
});

export async function createCompanyAndStore(userId: string, input: z.infer<typeof createStoreSchema>, ip?: string) {
  return withTransaction(async (db) => {
    const company = await one<any>(
      'INSERT INTO companies (name, cnpj, created_by) VALUES ($1,$2,$3) RETURNING *',
      [input.companyName, input.cnpj ?? null, userId], db);
    const base = slugify(input.storeName);
    let slug = base;
    for (let i = 2; await one('SELECT 1 FROM stores WHERE slug = $1', [slug], db); i++) slug = `${base}-${i}`;
    const store = await one<any>(
      `INSERT INTO stores (company_id, name, slug, description, phone, whatsapp, email, city, state, address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [company.id, input.storeName, slug, input.description ?? null, input.phone ?? null, input.whatsapp ?? null,
        input.email ?? null, input.city ?? null, input.state ?? null, input.address ?? null], db);
    await query(`INSERT INTO store_members (store_id, user_id, role) VALUES ($1,$2,'owner')`, [store.id, userId], db);
    await audit({ actorId: userId, storeId: store.id, action: 'store.create', entityType: 'store', entityId: store.id, ip }, db);
    return { company, store: mapStore(store) };
  });
}

export async function getStore(storeId: string) {
  const s = await one<any>('SELECT * FROM stores WHERE id = $1', [storeId]);
  if (!s) throw notFound('Loja não encontrada');
  return mapStore(s);
}

export async function updateStore(storeId: string, actorId: string, input: z.infer<typeof updateStoreSchema>) {
  const map: Record<string, string> = {
    name: 'name', description: 'description', phone: 'phone', whatsapp: 'whatsapp', email: 'email',
    city: 'city', state: 'state', address: 'address',
  };
  const sets: string[] = [];
  const vals: unknown[] = [storeId];
  for (const [k, col] of Object.entries(map)) {
    if ((input as any)[k] !== undefined) {
      vals.push((input as any)[k]);
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (!sets.length) return getStore(storeId);
  const s = await one<any>(`UPDATE stores SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`, vals);
  await audit({ actorId, storeId, action: 'store.update', entityType: 'store', entityId: storeId, data: { fields: Object.keys(input) } });
  return mapStore(s);
}

export async function listTeam(storeId: string) {
  const rows = await query(
    `SELECT m.id, m.role, m.status, m.created_at, u.id AS user_id, u.name, u.email, u.phone,
            (SELECT count(*)::int FROM leads l WHERE l.store_id = m.store_id AND l.assigned_to = u.id) AS leads_assigned,
            (SELECT count(*)::int FROM leads l WHERE l.store_id = m.store_id AND l.assigned_to = u.id AND l.stage = 'won') AS sales
       FROM store_members m JOIN users u ON u.id = m.user_id
      WHERE m.store_id = $1 ORDER BY m.created_at`,
    [storeId],
  );
  const invites = await query(
    `SELECT id, email, role, expires_at, created_at FROM invitations
      WHERE store_id = $1 AND accepted_at IS NULL AND expires_at > now() ORDER BY created_at DESC`,
    [storeId],
  );
  return {
    members: rows.map((r) => ({
      id: r.id, userId: r.user_id, name: r.name, email: r.email, phone: r.phone, role: r.role as StoreRole,
      status: r.status, leadsAssigned: r.leads_assigned, sales: r.sales,
    })),
    invitations: invites.map((i) => ({ id: i.id, email: i.email, role: i.role, expiresAt: i.expires_at })),
  };
}

/**
 * Convite por e-mail. Enquanto não há serviço de e-mail, o token é devolvido ao convidante
 * (que compartilha o link). Só o hash do token é persistido.
 */
export async function invite(storeId: string, inviter: { id: string; role: StoreRole }, input: z.infer<typeof inviteSchema>) {
  if (inviter.role === 'manager' && input.role !== 'seller') throw forbidden('Gerentes só podem convidar vendedores');
  await assertWithinLimit(storeId, 'members');
  const already = await one(
    `SELECT 1 FROM store_members m JOIN users u ON u.id = m.user_id
      WHERE m.store_id = $1 AND lower(u.email) = $2 AND m.status = 'active'`, [storeId, input.email]);
  if (already) throw conflict('Este usuário já faz parte da equipe');
  const token = crypto.randomBytes(32).toString('base64url');
  const inv = await one<any>(
    `INSERT INTO invitations (store_id, email, role, token_hash, invited_by, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + interval '7 days') RETURNING id, expires_at`,
    [storeId, input.email, input.role, crypto.createHash('sha256').update(token).digest('hex'), inviter.id],
  );
  await audit({ actorId: inviter.id, storeId, action: 'team.invite', entityType: 'invitation', entityId: inv.id, data: { email: input.email, role: input.role } });
  const target = await one<any>('SELECT id FROM users WHERE lower(email) = $1', [input.email]);
  if (target) {
    const store = await getStore(storeId);
    await notify({ userId: target.id, type: 'team_invite', title: `Convite para ${store.name}`, body: 'Você foi convidado para a equipe de uma loja.', data: { token } });
  }
  return { invitationId: inv.id, token, expiresAt: inv.expires_at };
}

export async function acceptInvitation(userId: string, email: string, token: string) {
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const inv = await one<any>(
    `SELECT * FROM invitations WHERE token_hash = $1 AND accepted_at IS NULL AND expires_at > now()`, [hash]);
  if (!inv) throw notFound('Convite inválido ou expirado');
  if (inv.email.toLowerCase() !== email.toLowerCase()) throw forbidden('Este convite foi emitido para outro e-mail');
  await withTransaction(async (db) => {
    await query(
      `INSERT INTO store_members (store_id, user_id, role) VALUES ($1,$2,$3)
       ON CONFLICT (store_id, user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active'`,
      [inv.store_id, userId, inv.role], db);
    await query('UPDATE invitations SET accepted_at = now() WHERE id = $1', [inv.id], db);
    await audit({ actorId: userId, storeId: inv.store_id, action: 'team.accept_invite', entityType: 'invitation', entityId: inv.id }, db);
  });
  return getStore(inv.store_id);
}

export const memberUpdateSchema = z.object({
  role: z.enum(['owner', 'manager', 'seller']).optional(),
  status: z.enum(['active', 'inactive']).optional(),
});

/** Apenas o proprietário altera papéis. Nunca deixa a loja sem proprietário ativo. */
export async function updateMember(storeId: string, actorId: string, memberId: string, input: z.infer<typeof memberUpdateSchema>) {
  const m = await one<any>('SELECT * FROM store_members WHERE id = $1 AND store_id = $2', [memberId, storeId]);
  if (!m) throw notFound('Membro não encontrado');
  const newRole = input.role ?? m.role;
  const newStatus = input.status ?? m.status;
  if (m.role === 'owner' && (newRole !== 'owner' || newStatus !== 'active')) {
    const owners = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM store_members WHERE store_id=$1 AND role='owner' AND status='active'`, [storeId]);
    if ((owners?.n ?? 0) <= 1) throw badRequest('A loja precisa ter ao menos um proprietário ativo');
  }
  await query('UPDATE store_members SET role = $2, status = $3 WHERE id = $1', [memberId, newRole, newStatus]);
  if (newStatus === 'inactive') {
    // leads do membro desligado voltam para a fila (sem responsável)
    await query('UPDATE leads SET assigned_to = NULL WHERE store_id = $1 AND assigned_to = $2 AND stage NOT IN (\'won\',\'lost\')', [storeId, m.user_id]);
  }
  await audit({ actorId, storeId, action: 'team.update_member', entityType: 'store_member', entityId: memberId, data: { from: { role: m.role, status: m.status }, to: { role: newRole, status: newStatus } } });
}

/** Seguidores da loja. LGPD: só expõe identidade de quem optou por compartilhar o perfil. */
export async function listFollowers(storeId: string) {
  const rows = await query(
    `SELECT f.created_at, f.share_profile, u.id, u.name, u.email, u.phone, u.city, u.state
       FROM store_follows f JOIN users u ON u.id = f.user_id
      WHERE f.store_id = $1 AND u.deleted_at IS NULL ORDER BY f.created_at DESC`, [storeId]);
  return {
    total: rows.length,
    followers: rows.map((r) =>
      r.share_profile
        ? { since: r.created_at, shared: true, name: r.name, email: r.email, phone: r.phone, city: r.city, state: r.state }
        : { since: r.created_at, shared: false, name: 'Seguidor anônimo' }),
  };
}
