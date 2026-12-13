import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { api, register } from './helpers.js';

/**
 * C2 (nº 38) + tolerância multi-aba (nº 39):
 * - renovações concorrentes com o mesmo refresh não deslogam nenhuma aba
 *   (janela de tolerância sobre o token recém-rotacionado);
 * - reuso sequencial após a janela → 401, cadeia inteira revogada e evento
 *   `user.refresh_reuse_detected` auditado;
 * - outra família (outro login) do mesmo usuário não é afetada.
 */
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');
const refresh = (refreshToken: string) => api().post('/api/auth/refresh').send({ refreshToken });

describe('sessão — reuso de refresh (C2) e tolerância multi-aba (nº 39)', () => {
  it('duas renovações concorrentes com o mesmo refresh: ambas 200, família viva', async () => {
    const s = await register('Abas');
    const [a, b] = await Promise.all([refresh(s.refresh), refresh(s.refresh)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.refreshToken).not.toBe(b.body.refreshToken);
    // a cabeça mais recente continua renovável: nenhuma aba foi deslogada
    const last = a.body.refreshToken === b.body.refreshToken ? a : b;
    const again = await refresh(last.body.refreshToken);
    expect(again.status).toBe(200);
    const audits = await pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'user.refresh_reuse_detected' AND actor_id = $1", [s.id]);
    expect(audits.rows[0].n).toBe(0);
  });

  it('reuso após a janela: 401, cadeia revogada, evento auditado, outra família intacta', async () => {
    const s = await register('Reuso');
    const other = await api().post('/api/auth/login').send({ email: s.email, password: 'Senha@1234' });
    expect(other.status).toBe(200);

    const r1 = await refresh(s.refresh);
    expect(r1.status).toBe(200);
    // envelhece a rotação para fora da janela de tolerância (reuso sequencial)
    await pool.query(
      "UPDATE sessions SET revoked_at = now() - interval '10 minutes' WHERE refresh_hash = $1", [hash(s.refresh)]);

    const reuse = await refresh(s.refresh);
    expect(reuse.status).toBe(401);

    const audits = await pool.query(
      "SELECT data FROM audit_events WHERE action = 'user.refresh_reuse_detected' AND actor_id = $1", [s.id]);
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0].data.familyId).toBeTruthy();

    // a cadeia derivada morreu: nem o sucessor legítimo renova mais
    // (apresentá-lo também é reuso e audita de novo — comportamento esperado)
    const successor = await refresh(r1.body.refreshToken);
    expect(successor.status).toBe(401);

    // outra família (segundo login) não foi revogada
    const otherRefresh = await refresh(other.body.refreshToken);
    expect(otherRefresh.status).toBe(200);
  });

  it('token de logout reapresentado é reuso: 401 e família revogada', async () => {
    const s = await register('Logout');
    const out = await api().post('/api/auth/logout').send({ refreshToken: s.refresh });
    expect(out.status).toBeLessThan(300);
    const reuse = await refresh(s.refresh);
    expect(reuse.status).toBe(401);
    const audits = await pool.query(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'user.refresh_reuse_detected' AND actor_id = $1", [s.id]);
    expect(audits.rows[0].n).toBe(1);
  });
});
