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

## Worker (jobs em segundo plano)
Além da API, rode **um processo `worker`**: `npm run worker -w @tratofeito/api` (usa `dist/worker.js`; mesmas variáveis de ambiente da API). Sem ele, nada é coletado, nenhum retrato diário do Radar é gravado, nenhum alerta é avaliado (job `market.alerts`, a cada 6 h), nenhuma concessão de créditos é feita (job `credits.monthly_grant`, a cada 6 h) (as variações de preço dependem dele; levam ~7 dias de histórico para aparecer) e nada é limpo: roda a limpeza de jobs antigos e a coleta da **fonte interna** do Radar de Mercado (outras fontes só coletam após aprovação de termos no admin). Pode haver mais de uma réplica. Encerra de forma limpa em SIGTERM.
Reverter migrations: `npm run migrate:down -w @tratofeito/api`. Faça backup antes; migrations 001–004 não são reversíveis.


### Feeds de arquivo (S0.1): migration 013, bloqueio de uploads e execução órfã
- **Ordem:** aplique a migration 013 (`npm run migrate -w @tratofeito/api`) **antes** de subir API e worker com o código novo; o código novo grava colunas que só existem depois dela. Ela só adiciona colunas anuláveis (metadados, sem reescrever `market_listings`), mas exige bloqueio exclusivo breve: aplique fora de pico. Rollback: `migrate:down` remove somente as seis colunas (backup antes).
- **409 em upload:** com uma coleta `running` na fonte, o envio de arquivo recebe 409 e nada é gravado; o parceiro/operador reenvia depois. **Execução órfã** (worker morto no meio da coleta) bloqueia uploads dessa fonte até ser marcada `failed/stale` (execuções com mais de 60 min), o que só acontece na próxima reivindicação: reinicie o worker e dispare a coleta da fonte.
- **Lacuna de agendamento (não corrigida):** fontes de arquivo não têm agendamento; cada upload enfileira o próprio job com `dedupKey`. Se o job anterior ainda estiver ativo, o do novo upload é descartado e o arquivo fica pendente (`ready`) até novo envio ou execução manual (`POST /admin/market/sources/:id/run`). Monitore uploads `ready` antigos.

## Proxy reverso
Servir `apps/web/dist` como estático (fallback para `index.html`, é SPA) e encaminhar `/api` e `/uploads` para a API. Para o tempo real (`/api/stream`, SSE) **desative o buffering** (nginx: `proxy_buffering off; proxy_read_timeout 1h;`). A API usa `trust proxy = 1`.

## Backups e monitoramento
- Backup: `pg_dump` diário + retenção definida pelo negócio; testar restauração periodicamente.
- Logs: JSON estruturado (Pino) em stdout — coletar com o agregador da plataforma.
- Saúde: `GET /api/health` → `{"status":"ok"}`.

## ⚠️ Antes de produção
1. **Imagens**: use `STORAGE_DRIVER=s3` (AWS S3, Cloudflare R2 ou MinIO) com `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` e `S3_PUBLIC_URL` (domínio do CDN/bucket público, somente leitura; a API só precisa de permissão de `PutObject`/`DeleteObject`). A API não sobe sem essas variáveis. Objetos são gravados com `Cache-Control: immutable` (chave é UUID novo a cada upload). **Imagens já enviadas no disco local não migram sozinhas**: continuam em `/uploads` enquanto o volume existir; para migrar, copie `STORAGE_LOCAL_DIR` para o bucket mantendo as chaves e atualize `url` em `vehicle_photos`/`users.avatar_url`. Testado só contra um S3 simulado — valide com seu bucket real em homologação.
2. **Tempo real**: hub SSE e tickets em memória → apenas **1 instância** da API até migrar para Redis.
3. **Pagamentos (Stripe)**: defina `STRIPE_SECRET_KEY` e `STRIPE_WEBHOOK_SECRET`. No painel do Stripe: (a) crie Produto + Price recorrente (BRL) por plano pago, em modo **teste** primeiro; (b) ative o Customer Portal; (c) crie o endpoint de webhook `https://SUA_API/api/webhooks/stripe` com os eventos `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`; (d) em Admin > Planos cole o `price_...` em cada plano (o sistema confere o valor). Local: `stripe listen --forward-to localhost:4000/api/webhooks/stripe`. Chave de teste e de produção não se misturam. Sem as variáveis, vale a confirmação manual.
4. **E-mail**: a recuperação de senha exige envio real. Em produção a API **não sobe** sem `MAIL_DRIVER=smtp` e `SMTP_URL` (use um provedor transacional com SPF/DKIM configurados no domínio do `MAIL_FROM`); defina `WEB_URL` com a URL pública do front, usada no link.
5. **Segurança**: a confirmação de e-mail existe, mas só bloqueia com `REQUIRE_VERIFIED_EMAIL=true` (decida antes do lançamento; contas pré-existentes ficam não verificadas); tokens em `localStorage`; dependências sem advisories no momento (`npm audit` limpo).
6. **LGPD**: publicar Termos/Política, definir retenção de `interest_events` e `audit_events`.
7. Executar `scripts/responsive-smoke.cjs` e `npm test` contra a homologação.
