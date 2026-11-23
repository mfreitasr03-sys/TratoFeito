import bcrypt from 'bcryptjs';
import { env } from '../config/env.js';
import { migrate } from './migrate.js';
import { assertNoReservedPrefix } from './reserved-prefix.js';
import { one, pool } from './pool.js';
import { audit } from '../shared/audit.js';

/**
 * Cria (ou promove) o administrador da plataforma a partir de PLATFORM_ADMIN_EMAIL / PLATFORM_ADMIN_PASSWORD.
 * É o único caminho para criar admin: não existe endpoint público para isso.
 */
async function main() {
  const email = env.PLATFORM_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.PLATFORM_ADMIN_PASSWORD;
  if (!email || !password) throw new Error('Defina PLATFORM_ADMIN_EMAIL e PLATFORM_ADMIN_PASSWORD');
  if (password.length < 12) throw new Error('A senha do administrador precisa ter pelo menos 12 caracteres');
  await assertNoReservedPrefix(pool); // S0.2: antes da primeira escrita
  await migrate();
  const hash = await bcrypt.hash(password, 12);
  const u = await one<any>(
    `INSERT INTO users (email, password_hash, name, is_platform_admin, lgpd_consent_at)
     VALUES ($1,$2,'Administrador da plataforma', true, now())
     ON CONFLICT ((lower(email))) DO UPDATE SET is_platform_admin = true, password_hash = EXCLUDED.password_hash, status = 'active'
     RETURNING id`, [email, hash]);
  await audit({ actorId: u.id, action: 'admin.bootstrap', entityType: 'user', entityId: u.id });
  console.log(`Administrador da plataforma pronto: ${email}`);
}

main().then(() => pool.end()).catch((e) => { console.error(e.message); process.exit(1); });
