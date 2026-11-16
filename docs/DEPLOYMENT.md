# Deploy

> Estado: pronto para **homologação**. Os itens marcados ⚠️ precisam ser resolvidos antes de produção com tráfego real.

## Requisitos
Node ≥ 20, PostgreSQL ≥ 14 (testado com 16), proxy reverso com HTTPS.

## Ambientes
| Ambiente | Banco | Observações |
|---|---|---|
| Desenvolvimento | local | `npm run seed` cria dados **DEMO** identificados (`@demo.tratofeito.dev`, senha `Demo@12345`). **Nunca** executar em homologação/produção. |
| Homologação | instância própria | dados sintéticos, mesmo build de produção |
| Produção | instância gerenciada com backup | sem seed |

## Variáveis de ambiente
Ver `.env.example`. Obrigatórias: `DATABASE_URL`, `JWT_SECRET` (≥ 32 caracteres; a API não sobe sem ele), `CORS_ORIGINS` (origem exata do front), `PUBLIC_API_URL`, `NODE_ENV=production`. Chaves de IA/terceiros ficam **somente** no backend.

## Passo a passo
```bash
npm ci
npm run build                       # compila api (dist/) e web (apps/web/dist)
npm run migrate                     # aplica migrations pendentes (idempotente)
PLATFORM_ADMIN_EMAIL=... PLATFORM_ADMIN_PASSWORD=... npm run bootstrap:admin -w @tratofeito/api
npm run start -w @tratofeito/api    # porta PORT (padrão 4000)
```
Remova `PLATFORM_ADMIN_*` do ambiente depois de criar o admin.

## Proxy reverso
Servir `apps/web/dist` como estático (fallback para `index.html`, é SPA) e encaminhar `/api` e `/uploads` para a API. Para o tempo real (`/api/stream`, SSE) **desative o buffering** (nginx: `proxy_buffering off; proxy_read_timeout 1h;`). A API usa `trust proxy = 1`.

## Backups e monitoramento
- Backup: `pg_dump` diário + retenção definida pelo negócio; testar restauração periodicamente.
- Logs: JSON estruturado (Pino) em stdout — coletar com o agregador da plataforma.
- Saúde: `GET /api/health` → `{"status":"ok"}`.

## ⚠️ Antes de produção
1. **Imagens**: o driver é disco local (`STORAGE_DRIVER=local`) — não escala e se perde em containers efêmeros. Implementar driver S3 + CDN ou montar volume persistente.
2. **Tempo real**: hub SSE e tickets em memória → apenas **1 instância** da API até migrar para Redis.
3. **Pagamentos (Stripe)**: defina `STRIPE_SECRET_KEY` e `STRIPE_WEBHOOK_SECRET`. No painel do Stripe: (a) crie Produto + Price recorrente (BRL) por plano pago, em modo **teste** primeiro; (b) ative o Customer Portal; (c) crie o endpoint de webhook `https://SUA_API/api/webhooks/stripe` com os eventos `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`; (d) em Admin > Planos cole o `price_...` em cada plano (o sistema confere o valor). Local: `stripe listen --forward-to localhost:4000/api/webhooks/stripe`. Chave de teste e de produção não se misturam. Sem as variáveis, vale a confirmação manual.
4. **E-mail**: a recuperação de senha exige envio real. Em produção a API **não sobe** sem `MAIL_DRIVER=smtp` e `SMTP_URL` (use um provedor transacional com SPF/DKIM configurados no domínio do `MAIL_FROM`); defina `WEB_URL` com a URL pública do front, usada no link.
5. **Segurança**: a confirmação de e-mail existe, mas só bloqueia com `REQUIRE_VERIFIED_EMAIL=true` (decida antes do lançamento; contas pré-existentes ficam não verificadas); tokens em `localStorage`; dependências sem advisories no momento (`npm audit` limpo).
6. **LGPD**: publicar Termos/Política, definir retenção de `interest_events` e `audit_events`.
7. Executar `scripts/responsive-smoke.cjs` e `npm test` contra a homologação.
