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
npm run migrate                     # aplica migrations pendentes (ver "Ordem em ambiente existente" abaixo)
PLATFORM_ADMIN_EMAIL=... PLATFORM_ADMIN_PASSWORD=... npm run bootstrap:admin -w @tratofeito/api
npm run start -w @tratofeito/api    # porta PORT (padrão 4000)
```
Remova `PLATFORM_ADMIN_*` do ambiente depois de criar o admin.

### Ordem em ambiente existente (atualização)
1. **Confira o estado real de `schema_migrations` antes de executar qualquer coisa** (`SELECT name, applied_at FROM schema_migrations ORDER BY name;`; os nomes são os arquivos, por exemplo `013_csv_source_as_of.sql`). Não presuma quais migrations estão aplicadas.
2. **Se as migrations 012 e 013 estiverem pendentes, aplique-as ANTES de publicar API e worker com o código S0.1.** O código S0.1 lê e grava as colunas da 013 em **toda** coleta (de qualquer tipo de fonte) e em todo upload de arquivo; publicado antes da migration, ele faz as coletas e os uploads falharem. Aplicar a migration enquanto o código anterior ainda roda não quebra nada (as colunas são anuláveis ou têm padrão constante).
3. **Execute `npm run migrate` a partir de um único processo**, nunca em paralelo nem a partir de várias réplicas ao subir: o comando não possui trava contra execução simultânea.
4. Só depois publique a API e o worker e confirme `GET /api/health`.
5. **Migration 014 (S0.2 / PR 1):** aditiva (cinco colunas anuláveis e um índice parcial em `jobs`), **sem uso pelo código atual**; pode ser aplicada a qualquer momento, mas **obrigatoriamente antes** de publicar o worker dos PRs 2+ da S0.2, que gravam essas colunas em todo claim. Aplicá-la com o código atual rodando não muda comportamento.

## Worker (jobs em segundo plano)
Além da API, rode **um processo `worker`**: `npm run worker -w @tratofeito/api` (usa `dist/worker.js`; mesmas variáveis de ambiente da API). Sem ele, nada é coletado, nenhum retrato diário do Radar é gravado, nenhum alerta é avaliado (job `market.alerts`, a cada 6 h), nenhuma concessão de créditos é feita (job `credits.monthly_grant`, a cada 6 h) (as variações de preço dependem dele; levam ~7 dias de histórico para aparecer) e nada é limpo: roda a limpeza de jobs antigos e a coleta da **fonte interna** do Radar de Mercado (outras fontes só coletam após aprovação de termos no admin). Encerra de forma limpa em SIGTERM (aguarda o job em curso por até 20 s; depois disso o processo sai e o job fica `running` até ser recuperado).

**⚠️ Mitigação operacional temporária: mantenha UMA única réplica do worker** até que a fila tenha heartbeat/lease (ainda não implementado). Motivo, conforme o código atual (`src/shared/jobs.ts`):
- Um job reivindicado recebe `locked_at`/`locked_by` uma única vez e **não há renovação** durante a execução. Passados **15 minutos** (timeout de visibilidade), `recoverStale` o devolve à fila considerando apenas o tempo (não a identidade do worker) e conta uma tentativa.
- O laço de um worker é serial e a recuperação roda nesse mesmo laço, então **uma única réplica não recupera o próprio job em execução**. Com **2 ou mais réplicas**, outra réplica pode reivindicar o job enquanto o primeiro handler ainda executa, e o handler antigo ainda consegue marcar o job como concluído (a conclusão não verifica quem o detém).
- Para `market.ingest`, o bloqueio da fonte e o índice de execução ativa evitam coleta duplicada, mas **a segunda execução falha (409) e consome uma das 5 tentativas**; não há deduplicação do job. Os demais handlers atuais usam UPSERT, `ON CONFLICT` ou chave de idempotência. Isto é um risco **documentado e não corrigido**.
- **Quando revisar:** só depois de integrados os PRs 2 a 6 da S0.2 (lease, heartbeat, fencing, manutenção independente, encerramento graceful) **e** de executada, com autorização, a homologação com 2+ réplicas descrita em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). O desenho está em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v32-aprovada-não-implementada).

### Parâmetros do worker (S0.2 — planejados; nenhum é lido pelo código atual)
Defaults **iniciais e configuráveis**, derivados das relações abaixo; **não foram validados por medição de produção**. Serão lidos **só pelo worker** (a API não os usa) a partir do PR indicado.

| Variável | Default | Regra individual | PR |
|---|---|---|---|
| `JOB_LEASE_SECONDS` (TTL) | 120 | 30 ≤ TTL ≤ 3600 | 2 |
| `JOB_HEARTBEAT_SECONDS` (HB) | 30 | 5 ≤ HB ≤ TTL/3 | 2 |
| `JOB_HEARTBEAT_QUERY_TIMEOUT_MS` | 10000 | `JOB_HEARTBEAT_LOCK_TIMEOUT_MS` < valor < HB × 1000 | 2 |
| `JOB_HEARTBEAT_LOCK_TIMEOUT_MS` | 2000 | 100 ≤ valor < timeout da consulta do heartbeat | 2 |
| `JOB_SELF_FENCE_SECONDS` (SF) | 100 | 2 × HB + timeout da consulta do heartbeat (s) ≤ SF ≤ TTL − 10 | 2 |
| `JOB_RECOVERY_GRACE_SECONDS` (G) | 30 | HB ≤ G ≤ TTL | 2 |
| `WORKER_LOCK_TIMEOUT_MS` | 5000 | 100 ≤ valor < `WORKER_STATEMENT_TIMEOUT_MS` | 2 |
| `WORKER_STATEMENT_TIMEOUT_MS` (ST) | 30000 | `WORKER_LOCK_TIMEOUT_MS` < ST ≤ `BATCH_TX_MAX_SECONDS` × 1000 | 2 |
| `WORKER_IDLE_IN_TX_TIMEOUT_MS` (IT) | 30000 | IT ≥ 5000 | 2 |
| `WORKER_CLIENT_CONNECTION_CHECK_MS` | 5000 | 0 (desligado) ou ≥ 1000 (`client_connection_check_interval`, PostgreSQL 14+) | 2 |
| `JOB_MAINTENANCE_INTERVAL_SECONDS` | 30 | 5 ≤ valor ≤ TTL/2 | 3 |
| `JOB_MAINTENANCE_JITTER_SECONDS` | 5 | 0 ≤ valor ≤ intervalo/2 | 3 |
| `SHUTDOWN_GRACE_SECONDS` | 40 | ≥ ST/1000 + 5 | 3 |
| `WORKER_HEALTH_PORT` | vazio (desligado) | vazio ou 1–65535 | 3 |
| `BATCH_TX_MAX_SECONDS` (B) | 45 | B ≥ ST/1000 | 4 |
| `JOB_SLOW_SECONDS` | vazio (sem alerta) | JSON `{ "<tipo>": segundos > 0 }`; **sem valor padrão**: o operador define após medir as durações reais | 6 |

**Regras cruzadas (todas obrigatórias):**
- **C1** `ST + IT < TTL + G` → a transação de um worker morto ou congelado termina antes de o job ficar recuperável (60 < 150).
- **C2** `B + ST < TTL + G` → mesmo um lote no limite libera a linha do job antes de ela ficar recuperável (75 < 150).
- **C3** `SF + ST ≤ TTL + G` → após o auto-fence, a última instrução do worker antigo termina antes de outro poder assumir (130 ≤ 150).

**Por que os defaults:** HB 30 ≤ 40 (TTL/3) dá 3 batimentos por TTL; SF 100 ≥ 70 permite duas novas tentativas após um batimento falho e fica 20 s abaixo do TTL; G 30 = HB dá ao dono um batimento após o banco voltar; ST 30 ≤ B 45; `SHUTDOWN_GRACE` passa de 20 s (hoje) para **40 s** porque a interrupção é cooperativa na fronteira de instrução e a instrução corrente pode levar até 30 s.

**Matriz de validação (exemplos que viram testes):**
| Combinação | Resultado | Regra |
|---|---|---|
| Todos os defaults | válida | — |
| TTL 300, HB 60, SF 250, G 60, demais default | válida | todas |
| TTL 120, HB 50 | **inválida** | HB ≤ TTL/3 |
| TTL 120, SF 115 | **inválida** | SF ≤ TTL − 10 |
| HB 30, SF 60 | **inválida** | SF ≥ 2 × HB + 10 |
| HB 30, G 10 | **inválida** | G ≥ HB |
| `WORKER_LOCK_TIMEOUT_MS` 30000 = ST 30000 | **inválida** | lock < statement |
| ST 60000, B 45 | **inválida** | ST ≤ B |
| B 200, TTL 120, G 30 | **inválida** | C2 |
| ST 90000, IT 90000, B 120, TTL 120, G 30 | **inválida** | C1, C2, C3 |
| `SHUTDOWN_GRACE` 30 com ST 30000 | **inválida** | ≥ ST + 5 s |
| IT 1000 | **inválida** | IT ≥ 5000 |

**Comportamento no boot:** o worker valida todas as regras **antes** de conectar à fila. Qualquer violação: log `worker.config_invalid` listando **todas** as regras violadas e saída com código 1, sem reivindicar nenhum job e **sem corrigir valores automaticamente**. Variável ausente usa o default; valor não numérico é violação.

**Intervenção manual na fila (vale desde já):** nunca altere com SQL o `status` ou o `lease_token` de um job `running`. Com a S0.2, um `UPDATE` manual que só altere colunas não-chave não espera o lote em andamento e revogaria a posse com o lote aberto (comprovado em experimento). A migration 015 (P11, aprovada para o PR 2, ainda não criada) torna qualquer alteração dessas colunas automaticamente bloqueante até o fim do lote; mesmo com ela, a regra continua. Para interromper um job, pare o worker (SIGTERM) e deixe a liberação graceful ou a recuperação agir.

**Migration 015 (PR 2):** índice `jobs_ownership_key_uq (id, status, lease_token)`, cuja finalidade é **somente de locking** (nunca rejeita linhas). Aplicar junto com a 014, **antes** do worker S0.2; pode ser aplicada com o código atual em execução sem mudança de comportamento. A construção do índice bloqueia escritas em `jobs` por instantes: aplicar fora de pico. Depois de aplicar, conferir que o índice é único, sem `WHERE`, sem expressão e não adiável (`\d jobs` ou `pg_indexes`). **Rollback:** código primeiro; `DROP INDEX` (down da 015) só depois e nunca com o worker S0.2 ativo, porque sem o índice um SQL manual em job `running` volta a revogar a posse com o lote aberto. Reverter a 014 exige reverter a 015 antes (`--steps=2`).

**Plataforma:** o prazo entre SIGTERM e SIGKILL do orquestrador deve ser ≥ `SHUTDOWN_GRACE_SECONDS` + 5 s (45 s com os defaults). Health do worker (`/live`, `/ready`) só existirá no PR 3, opt-in por `WORKER_HEALTH_PORT`; o contrato será documentado em API_DOCUMENTATION.md nesse PR.

### Reverter
- **Nunca execute `migrate:down` enquanto API ou worker com código que depende das colunas (S0.1) estiverem ativos:** sem as colunas, toda coleta e todo upload de arquivo falham.
- **O rollback padrão é reverter o CÓDIGO** (API e worker) para o build anterior, que ignora as colunas novas e funciona com a 013 aplicada. Considere reverter o banco só depois disso, com motivo específico e backup recente.
- `npm run migrate:down -w @tratofeito/api` desfaz a migration mais recente aplicada (padrão `--steps=1`; a 013 remove somente as seis colunas). **Com `--steps=N`, desfaz as N mais recentes e, dependendo do estado do banco, pode incluir a 012, cuja reversão apaga as tabelas `market_run_metrics` e `market_freshness_snapshots` e todos os dados de telemetria.** Confira `schema_migrations` antes. Migrations 001–004 não são reversíveis; o pedido é validado por inteiro antes de qualquer reversão.


### Feeds de arquivo (S0.1): migration 013, bloqueio de uploads e execução órfã
- **Ordem:** aplique a migration 013 (`npm run migrate -w @tratofeito/api`) **antes** de subir API e worker com o código novo; o código novo grava colunas que só existem depois dela. Ela só adiciona colunas anuláveis (metadados, sem reescrever `market_listings`), mas exige bloqueio exclusivo breve: aplique fora de pico. Rollback: ver "Reverter" (código primeiro; `migrate:down` remove somente as seis colunas e nunca com o código S0.1 ativo).
- **409 em upload:** com uma coleta `running` na fonte, o envio de arquivo recebe 409 e nada é gravado; o parceiro/operador reenvia depois. **Execução órfã** (worker morto no meio da coleta) bloqueia uploads dessa fonte até ser marcada `failed/stale`, o que exige que ela tenha **mais de 60 min desde o início** e só acontece na próxima reivindicação. **Reiniciar o worker não resolve antes disso:** o job é devolvido à fila após 15 min e cada nova tentativa falha com 409 (backoff de 60 s, 120 s e 240 s), de modo que as 5 tentativas se esgotam em ~22 min e o job fica `dead`, antes de a execução órfã poder ser limpa. Recuperação: verifique em `market_ingestion_runs` se há execução `running` da fonte; só **após 60 min do início dela**, dispare a coleta (`POST /admin/market/sources/:id/run`), cuja reivindicação marca a órfã como `stale` e processa o upload pendente (`ready`). Antes disso, aguarde.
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
8. **Migrations 012 e 013** aplicadas antes do código S0.1 (conferir `schema_migrations`), por um único processo. **014 e 015** aplicadas antes do worker da S0.2 (PRs 2+), com a definição do índice 015 conferida.
9. **Worker:** uma única réplica enquanto não houver heartbeat/lease **e** até a homologação com 2+ réplicas da S0.2 ser executada; monitorar jobs `dead` e execuções `running` com mais de 60 min.
