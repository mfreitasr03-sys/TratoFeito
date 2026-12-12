import type pg from 'pg';

/**
 * Identidade efetiva da credencial de runtime B1 (Fase 1 do F-5).
 *
 * Ter DATABASE_URL_APP configurada não basta: se ela apontar para o dono, para um
 * superusuário ou para um papel com memberships, o RLS das tabelas B1 pode ser
 * contornado. A única identidade aceita é exatamente trf_app, podendo logar, sem
 * superusuário, sem BYPASSRLS e sem pertencer a nenhum outro papel.
 */

export interface AppIdentityRow {
  current_user: string;
  session_user: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  rolcanlogin: boolean;
  memberships: string[];
}

export interface AppIdentityAssessment {
  ok: boolean;
  reasons: string[];
}

export const APP_IDENTITY_SQL = `
  SELECT current_user AS current_user,
         session_user AS session_user,
         r.rolsuper,
         r.rolbypassrls,
         r.rolcanlogin,
         COALESCE(array_agg(m.rolname::text ORDER BY m.rolname) FILTER (WHERE m.rolname IS NOT NULL), '{}'::text[]) AS memberships
    FROM pg_roles r
    LEFT JOIN pg_auth_members am ON am.member = r.oid
    LEFT JOIN pg_roles m ON m.oid = am.roleid
   WHERE r.rolname = current_user
   GROUP BY r.oid, r.rolsuper, r.rolbypassrls, r.rolcanlogin`;

export function evaluateAppIdentity(row: AppIdentityRow | null | undefined): AppIdentityAssessment {
  if (!row) return { ok: false, reasons: ['identidade não encontrada no catálogo'] };
  const reasons: string[] = [];
  if (row.current_user !== 'trf_app') reasons.push(`current_user é ${row.current_user}, não trf_app`);
  if (row.session_user !== 'trf_app') reasons.push(`session_user é ${row.session_user}, não trf_app`);
  if (row.rolsuper) reasons.push('trf_app é superusuário');
  if (row.rolbypassrls) reasons.push('trf_app tem bypass de RLS');
  if (!row.rolcanlogin) reasons.push('trf_app não pode logar');
  const memberships = Array.isArray(row.memberships)
    ? row.memberships
    : (typeof row.memberships === 'string' && row.memberships !== '{}' ? [row.memberships] : []);
  if (memberships.length > 0) reasons.push(`trf_app pertence a outros papéis: ${memberships.join(', ')}`);
  return { ok: reasons.length === 0, reasons };
}

export async function queryAppIdentity(db: Pick<pg.Pool, 'query'>): Promise<AppIdentityAssessment> {
  const { rows } = await db.query(APP_IDENTITY_SQL);
  return evaluateAppIdentity(rows[0] as AppIdentityRow | undefined);
}

export async function assertAppIdentity(db: Pick<pg.Pool, 'query'>): Promise<void> {
  const assessment = await queryAppIdentity(db);
  if (!assessment.ok) {
    throw new Error(`DATABASE_URL_APP com identidade inválida: ${assessment.reasons.join('; ')}`);
  }
}
