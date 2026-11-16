import { beforeEach, describe, expect, it } from 'vitest';
import { outbox } from '../src/shared/mailer.js';
import { pool } from '../src/db/pool.js';
import { api, register } from './helpers.js';

const tokenFrom = (to: string) => {
  const m = [...outbox].reverse().find((x) => x.to === to);
  const t = m?.text.match(/redefinir-senha\?token=([A-Za-z0-9_-]+)/)?.[1];
  if (!t) throw new Error('e-mail de redefinição não encontrado');
  return t;
};

describe('recuperação de senha', () => {
  beforeEach(() => { outbox.length = 0; });

  it('responde igual para e-mail existente e inexistente (não vaza contas) e só envia para conta real', async () => {
    const s = await register();
    outbox.length = 0; // descarta o e-mail de confirmação do cadastro
    const known = await api().post('/api/auth/forgot-password').send({ email: s.email });
    const ghost = await api().post('/api/auth/forgot-password').send({ email: 'ninguem@nao-existe.dev' });
    expect(known.status).toBe(202);
    expect(ghost.status).toBe(202);
    expect(ghost.body).toEqual(known.body);
    expect(outbox).toHaveLength(1);
    expect(outbox[0].to).toBe(s.email);
    expect((await api().post('/api/auth/forgot-password').send({ email: 'invalido' })).status).toBe(400);
  });

  it('redefine a senha, troca a credencial e encerra todas as sessões existentes', async () => {
    const s = await register();
    await api().post('/api/auth/forgot-password').send({ email: s.email });
    const token = tokenFrom(s.email);
    const reset = await api().post('/api/auth/reset-password').send({ token, password: 'NovaSenha@789' });
    expect(reset.status).toBe(204);
    expect((await api().post('/api/auth/login').send({ email: s.email, password: 'Senha@1234' })).status).toBe(401);
    expect((await api().post('/api/auth/login').send({ email: s.email, password: 'NovaSenha@789' })).status).toBe(200);
    // sessão antiga (refresh emitido antes da redefinição) deixa de valer
    expect((await api().post('/api/auth/refresh').send({ refreshToken: s.refresh })).status).toBe(401);
  });

  it('o token é de uso único e um novo pedido invalida o link anterior', async () => {
    const s = await register();
    await api().post('/api/auth/forgot-password').send({ email: s.email });
    const first = tokenFrom(s.email);
    await api().post('/api/auth/forgot-password').send({ email: s.email });
    const second = tokenFrom(s.email);
    expect(second).not.toBe(first);
    expect((await api().post('/api/auth/reset-password').send({ token: first, password: 'NovaSenha@789' })).status).toBe(400);
    expect((await api().post('/api/auth/reset-password').send({ token: second, password: 'NovaSenha@789' })).status).toBe(204);
    const reuse = await api().post('/api/auth/reset-password').send({ token: second, password: 'OutraSenha@000' });
    expect(reuse.status).toBe(400);
    expect((await api().post('/api/auth/login').send({ email: s.email, password: 'NovaSenha@789' })).status).toBe(200);
  });

  it('rejeita token expirado, token inventado e senha fraca (sem consumir o token)', async () => {
    const s = await register();
    await api().post('/api/auth/forgot-password').send({ email: s.email });
    const token = tokenFrom(s.email);
    expect((await api().post('/api/auth/reset-password').send({ token: 'x'.repeat(43), password: 'NovaSenha@789' })).status).toBe(400);
    expect((await api().post('/api/auth/reset-password').send({ token, password: '123' })).status).toBe(400);
    await pool.query("UPDATE password_resets SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [s.id]);
    expect((await api().post('/api/auth/reset-password').send({ token, password: 'NovaSenha@789' })).status).toBe(400);
    // a senha original continua valendo
    expect((await api().post('/api/auth/login').send({ email: s.email, password: 'Senha@1234' })).status).toBe(200);
  });

  it('guarda somente o hash do token e audita o pedido e a redefinição', async () => {
    const s = await register();
    await api().post('/api/auth/forgot-password').send({ email: s.email });
    const token = tokenFrom(s.email);
    const stored = await pool.query('SELECT token_hash FROM password_resets WHERE user_id = $1', [s.id]);
    expect(stored.rows[0].token_hash).not.toContain(token);
    expect(stored.rows[0].token_hash).toHaveLength(64);
    await api().post('/api/auth/reset-password').send({ token, password: 'NovaSenha@789' });
    const ev = await pool.query("SELECT action FROM audit_events WHERE actor_id = $1 AND action LIKE 'user.password_reset%' ORDER BY created_at", [s.id]);
    expect(ev.rows.map((r) => r.action)).toEqual(['user.password_reset_requested', 'user.password_reset']);
  });
});
