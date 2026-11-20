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
- **Quando revisar:** só depois de integrados os PRs 2 a 6 da S0.2 (lease, heartbeat, fencing, manutenção independente, encerramento graceful) **e** de executada, com autorização, a homologação com 2+ réplicas descrita em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). O desenho está em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v34-aprovada-não-implementada).

### Parâmetros do worker (S0.2 — planejados; nenhum é lido pelo código atual)
Defaults **iniciais e configuráveis**, derivados das relações abaixo; **não foram validados por medição de produção**. Serão lidos **só pelo worker** (a API não os usa). **Cada parâmetro e cada regra só são lidos e validados a partir do PR que implementa o comportamento correspondente** (coluna PR): o PR 2 não valida regras que dependem de `BATCH_TX_MAX_SECONDS` (BT, PR 4) nem de `SHUTDOWN_GRACE_SECONDS` (PR 3). Dependência: PR 2 → PR 3 → PR 4.

| Variável | Default | Regra individual (ID) | PR |
|---|---|---|---|
| `JOB_LEASE_SECONDS` (TTL) | 120 | **R-TTL** 30 ≤ TTL ≤ 3600 | 2 |
| `JOB_HEARTBEAT_SECONDS` (HB) | 30 | **R-HB** 5 ≤ HB ≤ TTL/3 | 2 |
| `JOB_HEARTBEAT_LOCK_TIMEOUT_MS` (HBL) e `JOB_HEARTBEAT_QUERY_TIMEOUT_MS` (HBQ) | 2000 e 10000 | **R-HBT** 100 ≤ HBL < HBQ < HB × 1000 | 2 |
| `JOB_SELF_FENCE_SECONDS` (SF) | 100 | **R-SF** 2 × HB + HBQ/1000 ≤ SF ≤ TTL − 10 | 2 |
| `JOB_RECOVERY_GRACE_SECONDS` (G) | 30 | **R-G** HB ≤ G ≤ TTL | 2 |
| `WORKER_LOCK_TIMEOUT_MS` (LT) | 5000 | **R-LT** 100 ≤ LT < ST | 2 |
| `WORKER_STATEMENT_TIMEOUT_MS` (ST) | 30000 | (limitado por R-LT, C1 e C3 no PR 2; por R-SG no PR 3; por R-BT e C2 no PR 4) | 2 |
| `WORKER_IDLE_IN_TX_TIMEOUT_MS` (IT) | 30000 | **R-IT** IT ≥ 5000 | 2 |
| `WORKER_CLIENT_CONNECTION_CHECK_MS` (CC) | 5000 | **R-CC** CC = 0 (desligado) ou CC ≥ 1000 (`client_connection_check_interval`, PostgreSQL 14+) | 2 |
| `JOB_MAINTENANCE_INTERVAL_SECONDS` (MI) | 30 | **R-MI** 5 ≤ MI ≤ TTL/2 | 3 |
| `JOB_MAINTENANCE_JITTER_SECONDS` (MJ) | 5 | **R-MJ** 0 ≤ MJ ≤ MI/2 | 3 |
| `SHUTDOWN_GRACE_SECONDS` (SG) | 40 | **R-SG** SG ≥ ST/1000 + 5 | 3 |
| `WORKER_HEALTH_PORT` | vazio (desligado) | **R-HP** vazio ou inteiro 1–65535 | 3 |
| `BATCH_TX_MAX_SECONDS` (BT) | 45 | **R-BT** BT ≥ ST/1000 | 4 |
| `JOB_SLOW_SECONDS` | vazio (sem alerta) | **R-SLOW** JSON `{ "<tipo>": segundos > 0 }`; **sem valor padrão**: o operador define após medir as durações reais | 6 |

**Regras cruzadas:**
- **C1 (PR 2)** `ST/1000 + IT/1000 < TTL + G` (60 < 150): **com renovação recente do lease**, a transação de um worker morto, congelado ou com a máquina perdida termina antes de o job ficar recuperável. **Não é garantia universal:** se o heartbeat já vinha falhando até perto do auto-fence quando o processo congela, o pior caso é SF + ST + IT = 160 s > TTL + G = 150 s; a recuperação então pula a linha (`SKIP LOCKED`) por até mais um ciclo de manutenção. É risco de **vivacidade**, não de segurança.
- **C2 (PR 4)** `BT + ST/1000 < TTL + G`: mesmo um lote no limite libera a linha do job antes de ela ficar recuperável (75 < 150).
- **C3 (PR 2)** `SF + ST/1000 ≤ TTL + G`: após o auto-fence, a última instrução do worker antigo termina antes de outro poder assumir (130 ≤ 150).

C1–C3 tratam de **vivacidade** (evitar espera desnecessária da recuperação, com a ressalva da C1 acima); a **segurança** vem dos locks e dos CAS ([SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#62-mecanismos-de-limite)).

**Por que os defaults:** HB 30 ≤ 40 (TTL/3) dá 3 batimentos por TTL; SF 100 ≥ 70 permite duas novas tentativas após um batimento falho e fica 20 s abaixo do TTL; G 30 = HB dá ao dono um batimento após o banco voltar; ST 30 ≤ BT 45; `SHUTDOWN_GRACE` passa de 20 s (hoje) para **40 s** porque a interrupção é cooperativa na fronteira de instrução e a instrução corrente pode levar até 30 s.

**Matriz de validação (exemplos que viram testes; demais parâmetros no default; cada linha lista TODAS as regras violadas):**
| # | Combinação | Todas as violações | Esperado no PR 2 | No PR 3 | No PR 4+ |
|---|---|---|---|---|---|
| V1 | todos os defaults | nenhuma | válida | válida | válida |
| V2 | TTL 300, HB 60, SF 250, G 60 | nenhuma | válida | válida | válida |
| V3 | TTL 120, HB 50 | R-HB (50 > 40); R-SF (110 > 100); R-G (30 < 50) | R-HB, R-SF, R-G | idem | idem |
| V4 | TTL 120, SF 115 | R-SF (115 > 110) | R-SF | idem | idem |
| V5 | HB 30, SF 60 | R-SF (60 < 70) | R-SF | idem | idem |
| V6 | HB 30, G 10 | R-G (10 < 30) | R-G | idem | idem |
| V7 | LT 30000, ST 30000 | R-LT (30000 não < 30000) | R-LT | idem | idem |
| V8 | ST 60000, BT 45 | R-BT (45 < 60); C3 (160 > 150); R-SG (40 < 65) | C3 | C3, R-SG | C3, R-SG, R-BT |
| V9 | BT 200, TTL 120, G 30 | C2 (230 ≥ 150) | válida (BT não é lido) | válida | C2 |
| V10 | ST 90000, IT 90000, BT 120, TTL 120, G 30 | C1 (180 ≥ 150); C2 (210 ≥ 150); C3 (190 > 150); R-SG (40 < 95) | C1, C3 | C1, C3, R-SG | C1, C2, C3, R-SG |
| V11 | SG 30 | R-SG (30 < 35) | válida (SG não é lido) | R-SG | R-SG |
| V12 | IT 1000 | R-IT (1000 < 5000) | R-IT | idem | idem |
| V13 | SF 110, ST 40000 (limites: R-SF superior 110 = TTL − 10 e C3 110 + 40 = 150, igualdades permitidas) | R-SG (40 < 45) | válida | R-SG | R-SG |

O teste confere o **conjunto exato** de violações esperado no PR em questão.

**Leitura dos valores (comportamento no boot):** o worker valida todas as regras vigentes no seu PR **antes** de conectar à fila. Variáveis numéricas: ausente ou vazia usa o default; valor que não seja inteiro decimal é violação. `WORKER_HEALTH_PORT`: ausente ou vazia = desligado; fora de 1–65535 é violação. `JOB_SLOW_SECONDS`: ausente ou vazia = sem alertas; JSON inválido, tipo desconhecido ou valor ≤ 0 é violação. Qualquer violação: log `worker.config_invalid` listando **todas** as regras violadas e saída com código 1, sem reivindicar nenhum job e **sem corrigir valores automaticamente**.

**Intervenção manual na fila (vale desde já):** nunca altere com SQL o `status` ou o `lease_token` de um job `running`. Com a S0.2, um `UPDATE` manual que só altere colunas não-chave não espera o lote em andamento e revogaria a posse com o lote aberto (comprovado em experimento). A migration 015 (P11, aprovada para o PR 2, ainda não criada) torna qualquer alteração dessas colunas automaticamente bloqueante até o fim do lote; mesmo com ela, a regra continua. Para interromper um job, pare o worker (SIGTERM) e deixe a liberação graceful ou a recuperação agir.

**Migration 015 (PR 2; ainda não criada):** `CREATE UNIQUE INDEX jobs_ownership_key_uq ON jobs USING btree (id, status, lease_token)`, cuja finalidade é **somente de locking** (nunca rejeita linhas). Sem `INCLUDE`, sem `WHERE`, sem expressão, sem `NULLS NOT DISTINCT` e não criada como constraint. Aplicar junto com a 014, **antes** do worker S0.2; pode ser aplicada com o código atual em execução sem mudança de comportamento.
- **Lock e timeout:** a migration começa com `SET LOCAL lock_timeout = '5s'`. O índice precisa de lock `SHARE` em `jobs`, que espera escritores abertos e, enquanto espera, bloqueia novos escritores; o `lock_timeout` limita a espera a 5 s. Se estourar, `55P03`: o `migrate` faz `ROLLBACK` completo da migration (nenhum índice criado, nada registrado em `schema_migrations`) e ela deve ser repetida fora de pico. Depois de obtido o lock, a construção bloqueia escritas em `jobs` pelo tempo de construção (tabela pequena).
- **Conferência após aplicar** (a mesma do teste TMIG15): em `pg_index`, `indisunique`, `indnkeyatts = 3` e `indnatts = 3`, colunas `id`, `status`, `lease_token` nessa ordem, `indpred` e `indexprs` nulos, `indisvalid`, nenhuma constraint associada; em PostgreSQL 15+, `indnullsnotdistinct = false`. Consulta em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#221-definição-e-finalidade-do-índice-jobs_ownership_key_uq-locking-não-unicidade).
- **Rollback:** código primeiro; o down da 015 (`SET LOCAL lock_timeout = '5s'; DROP INDEX jobs_ownership_key_uq;`) só depois e nunca com o worker S0.2 ativo, porque sem o índice um SQL manual em job `running` volta a revogar a posse com o lote aberto. O `DROP INDEX` pega `ACCESS EXCLUSIVE` em `jobs`; um `55P03` desfaz a reversão inteira, que é repetida fora de pico. Reverter a 014 exige reverter a 015 antes (`--steps=2`).
- **Índice já existente sem registro em `schema_migrations`:** o `migrate` falha com `42P07`, faz `ROLLBACK` e não registra nada (falha visível). Procedimento: conferir a definição em `pg_index`, remover o índice avulso (`DROP INDEX` com `lock_timeout`, fora de pico) e rodar o `migrate`, que o recria e registra. Não usar `IF NOT EXISTS` (aceitaria em silêncio uma definição errada) e não inserir linhas à mão em `schema_migrations`.

**Plataforma:** o prazo entre SIGTERM e SIGKILL do orquestrador deve ser ≥ `SHUTDOWN_GRACE_SECONDS` + 5 s (45 s com os defaults). Health do worker (`/live`, `/ready`) só existirá no PR 3, opt-in por `WORKER_HEALTH_PORT`; o contrato será documentado em API_DOCUMENTATION.md nesse PR.

### Reverter
- **Nunca execute `migrate:down` enquanto API ou worker com código que depende das colunas estiverem ativos** (S0.1 depende da 013; o worker S0.2 dependerá da 014 e da 015): sem elas, coletas, uploads de arquivo ou o claim falham.
- **O rollback padrão é reverter o CÓDIGO** (API e worker) para o build anterior, que ignora as colunas novas e funciona com as migrations já aplicadas. Considere reverter o banco só depois disso, com motivo específico e backup recente.
- `npm run migrate:down -w @tratofeito/api` desfaz a migration mais recente aplicada (padrão `--steps=1`). **Hoje a mais recente é a 014** (remove as cinco colunas e o índice parcial de lease); depois do PR 2 será a **015** (remove só o índice `jobs_ownership_key_uq`). **Com `--steps=N`, desfaz as N mais recentes e, dependendo do estado do banco, pode alcançar a 013 (colunas temporais) e a 012, cuja reversão apaga as tabelas `market_run_metrics` e `market_freshness_snapshots` e todos os dados de telemetria.** Confira `schema_migrations` antes. Migrations 001–004 não são reversíveis; o pedido é validado por inteiro antes de qualquer reversão.

### Feeds de arquivo (S0.1): migration 013, bloqueio de uploads e execução órfã
- **Ordem:** aplique a migration 013 (`npm run migrate -w @tratofeito/api`) **antes** de subir API e worker com o código novo; o código novo grava colunas que só existem depois dela. Ela só adiciona colunas anuláveis (metadados, sem reescrever `market_listings`), mas exige bloqueio exclusivo breve: aplique fora de pico. Rollback: ver "Reverter" (código primeiro; nunca `migrate:down` com o código S0.1 ativo). A reversão da 013 remove as seis colunas dela, mas `migrate:down` desfaz sempre a migration **mais recente** aplicada: hoje a 014 (depois do PR 2, a 015); chegar à 013 exige `--steps` e reverte também as posteriores. Rollback de código, rollback de migration e remoção de telemetria (012) são coisas distintas; ver "Reverter".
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
