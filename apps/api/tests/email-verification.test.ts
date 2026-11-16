import { beforeEach, describe, expect, it } from 'vitest';
import { outbox } from '../src/shared/mailer.js';
import { pool } from '../src/db/pool.js';
import { env } from '../src/config/env.js';
import { api, auth, register } from './helpers.js';

const tokenFor = (to: string) => {
  const m = [...outbox].reverse().find((x) => x.to === to && /confirmar-email/.test(x.text));
  const t = m?.text.match(/confirmar-email\?token=([A-Za-z0-9_-]+)/)?.[1];
  if (!t) throw new Error('e-mail de confirmação não encontrado');
  return t;
};

describe('confirmação de e-mail', () => {
  beforeEach(() => { outbox.length = 0; });

  it('cadastro envia o link; conta nasce não verificada; confirmar libera e o token é de uso único', async () => {
    const s = await register();
    expect(outbox.filter((m) => m.to === s.email)).toHaveLength(1);
    expect((await api().get('/api/me').set(auth(s))).body.user.emailVerified).toBe(false);
    const token = tokenFor(s.email);
    expect((await api().post('/api/auth/verify-email').send({ token })).status).toBe(204);
    expect((await api().get('/api/me').set(auth(s))).body.user.emailVerified).toBe(true);
    expect((await api().post('/api/auth/verify-email').send({ token })).status).toBe(400);
    expect((await api().post('/api/auth/verify-email').send({ token: 'x'.repeat(43) })).status).toBe(400);
  });

  it('guarda só o hash, expira, e um reenvio invalida o link anterior (com intervalo mínimo)', async () => {
    const s = await register();
    const first = tokenFor(s.email);
    const stored = await pool.query('SELECT token_hash FROM email_verifications WHERE user_id = $1', [s.id]);
    expect(stored.rows.every((r) => r.token_hash !== first)).toBe(true);
    // reenvio imediato é barrado pelo intervalo mínimo
    const soon = await api().post('/api/auth/resend-verification').set(auth(s));
    expect(soon.status).toBe(429);
    await pool.query("UPDATE email_verifications SET created_at = now() - interval '5 minutes' WHERE user_id = $1", [s.id]);
    expect((await api().post('/api/auth/resend-verification').set(auth(s))).status).toBe(202);
    const second = tokenFor(s.email);
    expect(second).not.toBe(first);
    expect((await api().post('/api/auth/verify-email').send({ token: first })).status).toBe(400);
    await pool.query("UPDATE email_verifications SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [s.id]);
    expect((await api().post('/api/auth/verify-email').send({ token: second })).status).toBe(400);
  });

  it('exige login para reenviar; conta verificada não recebe novo e-mail', async () => {
    expect((await api().post('/api/auth/resend-verification')).status).toBe(401);
    const s = await register();
    await api().post('/api/auth/verify-email').send({ token: tokenFor(s.email) });
    outbox.length = 0;
    const r = await api().post('/api/auth/resend-verification').set(auth(s));
    expect(r.body.result).toBe('already_verified');
    expect(outbox).toHaveLength(0);
  });

  it('link emitido para um e-mail antigo não verifica um e-mail novo', async () => {
    const s = await register();
    const token = tokenFor(s.email);
    await pool.query("UPDATE users SET email = 'outro@teste.dev' WHERE id = $1", [s.id]);
    expect((await api().post('/api/auth/verify-email').send({ token })).status).toBe(400);
  });

  it('redefinir a senha pelo e-mail também comprova o e-mail', async () => {
    const s = await register();
    await api().post('/api/auth/forgot-password').send({ email: s.email });
    const t = [...outbox].reverse().find((m) => /redefinir-senha/.test(m.text))!.text.match(/token=([A-Za-z0-9_-]+)/)![1];
    await api().post('/api/auth/reset-password').send({ token: t, password: 'NovaSenha@789' });
    const login = await api().post('/api/auth/login').send({ email: s.email, password: 'NovaSenha@789' });
    expect(login.body.user.emailVerified).toBe(true);
  });

  it('com REQUIRE_VERIFIED_EMAIL=true, criar loja e pedir contato exigem e-mail confirmado', async () => {
    const s = await register();
    const store = { companyName: 'Gate Ltda', storeName: `Gate ${Date.now()}`, city: 'Rio de Janeiro', state: 'RJ' };
    (env as any).REQUIRE_VERIFIED_EMAIL = true;
    try {
      expect((await api().post('/api/stores').set(auth(s)).send(store)).status).toBe(403);
      await api().post('/api/auth/verify-email').send({ token: tokenFor(s.email) });
      expect((await api().post('/api/stores').set(auth(s)).send(store)).status).toBe(201);
    } finally { (env as any).REQUIRE_VERIFIED_EMAIL = false; }
    // desligado (padrão): não bloqueia
    const t = await register();
    expect((await api().post('/api/stores').set(auth(t)).send({ ...store, storeName: `Livre ${Date.now()}` })).status).toBe(201);
  });
});
