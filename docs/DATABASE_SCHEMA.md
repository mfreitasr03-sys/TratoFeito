# Esquema do Banco de Dados

PostgreSQL 14+ (desenvolvido em 16). Fonte da verdade: `apps/api/src/db/migrations/001_init.sql`.

Convenções: PK `uuid` (`gen_random_uuid()`), `timestamptz` em UTC, valores monetários em **centavos** (`bigint`; o driver converte para `number`), checks de domínio em colunas de status.

## Migrations

Versionadas por nome de arquivo em `db/migrations/*.sql`, aplicadas em ordem dentro de uma transação cada e registradas em `schema_migrations(name, applied_at)`. Comando: `npm run migrate`. Com o PR #22, o repositório passa a ter **16** migrations (`001_init.sql` a `016_job_prestart_evidence.sql`; de 005 em diante com `.down.sql`). A 015 e a 016 (S0.2, PR preparatório de migrations) só criam schema: nenhum código lê ou grava os objetos delas até os PRs 2b e 2c, e nenhuma foi aplicada em homologação ou produção por esse PR. Nunca edite uma migration já aplicada — crie a próxima numeração.

## Mapa de relações (resumo)

```mermaid
erDiagram
  users ||--o{ sessions : tem
  users ||--|| buyer_profiles : possui
  users ||--o{ store_members : "vínculo"
  companies ||--o{ stores : possui
  stores ||--o{ store_members : equipe
  stores ||--o{ invitations : convida
  stores ||--o{ vehicles : estoque
  vehicles ||--o{ vehicle_photos : fotos
  vehicles ||--o{ vehicle_events : histórico
  users ||--o{ favorites : favorita
  vehicles ||--o{ favorites : ""
  users ||--o{ store_follows : segue
  stores ||--o{ store_follows : ""
  users ||--o{ interest_events : gera
  stores ||--o{ leads : recebe
  leads ||--o{ lead_activities : histórico
  stores ||--o{ conversations : ""
  users ||--o{ conversations : comprador
  conversations ||--o{ messages : ""
  plans ||--o{ subscriptions : ""
  stores ||--o{ subscriptions : ""
  subscriptions ||--o{ payments : ""
  users ||--o{ reports : denuncia
```

## Tabelas

### Identidade e acesso
| Tabela | Campos-chave | Observações |
|---|---|---|
| `users` | `email`, `password_hash`, `name`, `phone`, `avatar_url`, `city`, `state`, `is_platform_admin`, `status` (`active`/`blocked`), `lgpd_consent_at`, `deleted_at` | Índice único em `lower(email)`. Exclusão é **anonimização** (`deleted_at`) |
| `jobs` | `type`, `payload`, `status` (`queued`,`running`,`succeeded`,`failed`,`dead`), `run_at`, `attempts`/`max_attempts`, `locked_at/by`, `dedup_key`, `last_error`; 014: `lease_token`, `lease_expires_at`, `claimed_at` (ainda não usados); 016 (S0.2; implementada no PR #22; ainda não usada): `prestart_returns integer NOT NULL DEFAULT 0` e `prestart_error text` | Índice único parcial em `dedup_key` para jobs ativos; 014: `jobs_lease_expiry_idx` parcial (`status='running'`) |
| `job_schedules` | `name`, `type`, `interval_seconds`, `enabled`, `last_enqueued_at` | Agendamentos recorrentes |
| `market_sources` | `code`, `kind` (`internal`/`api_provider`/`partner_feed`), `terms_status`, `terms_reference`, `terms_approved_by/at`, `allowed_uses` (jsonb: store/display/aggregate/redistribute), `enabled`, `ingest_interval_seconds`, `missed_runs_threshold` | Trava jurídica da coleta. A linha `tratofeito` (fonte interna) é criada pela migration 006; as demais nascem `unverified` e desabilitadas |
| `market_ingestion_runs` | `source_id`, `status`, `complete`, contagens, `error_code`; 013: `source_as_of`, `feed_upload_id`; 014: `job_id`, `job_lease_token` (ainda não usados) | Índice único parcial: no máximo uma coleta `running` por fonte |
| `market_listings` | único `(source_id, external_id)`; chaves normalizadas, atributos, região, `price_cents`, `observed_status` (`observed`/`not_seen`), `missed_runs`, `fingerprint`, `duplicate_group_id`, `ref_vehicle_id` | Sem dado de vendedor, contato, loja nem fotos de terceiros |
| `market_listing_changes` | `type` (`first_seen`/`price`/`availability`/`attributes`), `old_value`, `new_value` | **Append-only** (trigger recusa UPDATE) |
| `vehicle_catalog`, `catalog_aliases` | marca/modelo canônicos; apelidos → chave canônica | Catálogo se forma dos dados observados; apelidos começam vazios (preencher com dados reais, por SQL por enquanto) |
| `market_settings` | `key`, `value` (jsonb), `updated_by` | Parâmetros do Radar ajustáveis pelo admin; sem linha = padrão do código |
| `market_aggregates` | único `(snapshot_date, category, brand_key, model_key, region)`; `n`, `median/p25/p75/min/max_cents` (nulos se amostra insuficiente), `source_ids` | Retrato diário (`region` = `BR` ou UF) usado **só** como base de comparação das variações; indicadores atuais são calculados ao vivo |
| `market_alert_rules` | `store_id`, `created_by`, `type`, `category`, `brand_key`, `model_key`, `state?`, `threshold_pct?`, `enabled`; único por (loja, tipo, modelo, UF) | Regras de alerta de uma loja; `ON DELETE CASCADE` com a loja |
| `market_alerts` | `store_id`, `rule_id`, `type`, `title`, `body`, `payload`, `dedup_key`, `read_at`; único `(rule_id, dedup_key)` | Alertas gerados; o `payload` guarda só o indicador agregado (sem comprador); `dedup_key` torna a avaliação idempotente (um alerta por regra/fato/dia) |
| `credit_settings` | `key`, `value` | Política de créditos (`mode`, `monthlyGrant`); sem linha = padrão do código (`unlimited`, 0) |
| `credit_actions` | `code`, `cost`, `enabled` | Custo por ação (o catálogo de ações e rótulos fica no código; **preços não**). Sem linha = custo 0, ativa |
| `credit_plan_grants` | `plan_id`, `credits` | Créditos por período de assinatura, por plano |
| `credit_wallets` | `store_id`, `balance` (≥ 0) | Saldo atual (cache do extrato), com bloqueio de linha nas movimentações |
| `credit_ledger` | `kind` (`grant`,`adjustment`,`consume`,`refund`,`metered`), `amount`, `would_cost`, `action`, `idempotency_key`, `refund_of`, `balance_after`; único `(store_id, idempotency_key)` e um estorno por débito | Extrato imutável (fonte da verdade). `metered` = uso registrado sem cobrança (modo ilimitado) |
| `market_feed_configs` | `source_id` (PK) → `market_sources`, `delimiter`, `mapping` (jsonb: campo → coluna), `defaults` (jsonb), `price_unit` (`reais`/`cents`), `updated_by` | Mapeamento de colunas de cada parceiro de arquivo |
| `market_feed_uploads` | `source_id`, `uploaded_by`, `filename`, `sha256`, `size_bytes`, `as_of`, `status` (`ready`/`ingested`/`failed`/`superseded`), `rows_total/staged/skipped`, `run_id`, `error_message`, `ingested_at` | Arquivos enviados pelos parceiros (metadados mantidos como histórico) |
| `market_feed_rows` | `upload_id` → `market_feed_uploads` (cascade), `row_no`, `data` (jsonb, só campos mapeados) | Linhas aguardando coleta; apagadas após o processamento |
| `market_run_metrics` | `run_id` (PK) → `market_ingestion_runs` (cascade), `coverage` (`full`/`sample`/`incomplete`/`unknown`), `observed_before`, `matched`, `reappeared_after_absence`, `created`, `duplicates_in_run`, `gap_buckets` (jsonb `{counts[16], negative, invalid}`), `pages`, `ingest_interval_seconds`, `finished_cleanly`, `scheme_version` | **Telemetria S0** (migration 012). Uma linha por execução, gravada ao final, fora da transação da coleta; campos desconhecidos são nulos. Nenhum indicador lê esta tabela |
| `market_freshness_snapshots` | PK `(snapshot_date, source_id)`, `source_id` → `market_sources` (cascade), `source_enabled`, `source_terms_status`, `stored`, `observed`, `observed_without_timestamp`, `observed_future_timestamp`, `freshness_days_used`, `within_freshness`, `outside_freshness`, `age_buckets` (jsonb, 16 contagens), `age_hours_p25/p50/p75/p90/p95/max`, `scheme_version`, `captured_at` | **Telemetria S0** (migration 012). Retrato diário por fonte, inclusive desabilitadas; UPSERT idempotente. Idade = tempo desde a última observação pelo sistema. Nenhum indicador lê esta tabela |
| `market_analyses` | `store_id`, `created_by`, `params`, `result` (jsonb), `credit_entry_id` → `credit_ledger`, `idempotency_key`; único `(store_id, idempotency_key)` | Análises aprofundadas salvas (retrato no momento do pedido), por loja |
| `email_verifications` | `user_id`, `email`, `token_hash` (único), `expires_at` (48 h), `used_at` | Só o **hash**; uso único; valem só se o e-mail da conta não mudou. `users.email_verified_at` (nulo = não verificado; contas anteriores à migration 004 ficam nulas) |
| `password_resets` | `user_id`, `token_hash` (único), `expires_at`, `used_at`, `ip` | Só o **hash** SHA-256 do token; uso único; um novo pedido invalida os anteriores |
| `sessions` | `user_id`, `refresh_hash` (único), `user_agent`, `ip`, `expires_at`, `revoked_at` | Só o **hash** SHA-256 do refresh token é guardado |
| `buyer_profiles` | `user_id` (PK), `preferred_categories[]`, `preferred_brands[]`, `price_min_cents`, `price_max_cents` | Criado no cadastro |
| `companies` | `name`, `legal_name`, `cnpj`, `created_by` | Uma empresa pode ter várias lojas |
| `stores` | `company_id`, `name`, `slug` (único), contatos, `city`, `state`, `logo_url`, `status` (`active`/`suspended`) | |
| `store_members` | `store_id`, `user_id`, `role` (`owner`/`manager`/`seller`), `status` (`active`/`inactive`) | `UNIQUE(store_id, user_id)` |
| `invitations` | `store_id`, `email`, `role` (`manager`/`seller`), `token_hash` (único), `expires_at`, `accepted_at` | |

### Catálogo
| Tabela | Campos-chave | Observações |
|---|---|---|
| `vehicles` | `store_id`, `category` (`car`/`motorcycle`), `brand`, `model`, `version`, `manufacture_year`, `model_year`, `mileage`, `fuel`, `transmission`, `engine`, `color`, `price_cents` (>0), `description`, `features[]`, `city`, `state`, `status`, `views_count`, `published_at`, `sold_at` | Status: `draft`, `pending`, `published`, `reserved`, `sold`, `archived` |
| `vehicle_photos` | `vehicle_id`, `url`, `storage_key`, `position`, `is_primary` | |
| `vehicle_events` | `vehicle_id`, `store_id`, `actor_id`, `type`, `data jsonb` | Histórico de alterações (preço, status, moderação) |

### Comprador e interesse
| Tabela | Campos-chave | Observações |
|---|---|---|
| `favorites` | PK `(user_id, vehicle_id)`, `price_at_favorite_cents` | Guarda o preço de entrada para detectar mudança |
| `store_follows` | PK `(user_id, store_id)`, `share_profile` (padrão `false`) | **LGPD:** comprador decide se a loja o identifica |
| `interest_events` | `user_id`, `type` (`view`,`favorite`,`unfavorite`,`search`,`share`,`contact`,`chat`,`swipe_like`,`swipe_pass`), `vehicle_id`, `store_id`, `data` | Base do histórico e da personalização |

### CRM e comunicação
| Tabela | Campos-chave | Observações |
|---|---|---|
| `leads` | `store_id`, `vehicle_id`, `buyer_id`, `name`, `phone`, `email`, `source`, `stage`, `assigned_to`, `lost_reason`, `next_followup_at`, `first_response_at`, `stage_changed_at`, `closed_at` | Origem: `feed`,`search`,`favorites`,`contact_request`,`chat`,`share`,`manual`. Etapas: `new`,`first_contact`,`in_service`,`negotiation`,`proposal_sent`,`won`,`lost` |
| `lead_activities` | `lead_id`, `store_id`, `actor_id`, `type` (`created`,`note`,`stage_change`,`assignment`,`call`,`followup`,`message`), `content`, `data`, `scheduled_for` | Histórico completo da negociação |
| `conversations` | `store_id`, `buyer_id`, `vehicle_id`, `lead_id`, `assigned_to`, `status` (`open`/`closed`), `last_message_at` | |
| `messages` | `conversation_id`, `sender_id`, `sender_side` (`buyer`/`store`), `body`, `read_at` | |
| `notifications` | `user_id`, `store_id`, `type`, `title`, `body`, `data`, `read_at` | In-app |

### Comercial e governança
| Tabela | Campos-chave | Observações |
|---|---|---|
| `plans` | `code` (único), `name`, `price_cents`, `currency`, `billing_interval`, `max_vehicles`, `max_members`, `max_photos_per_vehicle`, `features jsonb`, `is_active` | **Preços são dados**, nunca constantes. Nenhum plano é criado pelas migrations |
| `subscriptions` | `store_id`, `plan_id`, `status` (`trialing`,`active`,`past_due`,`canceled`), período, `cancel_at_period_end` | Índice único parcial: **uma assinatura viva por loja** |
| `payments` | `subscription_id`, `store_id`, `amount_cents`, `status` (`pending`,`paid`,`failed`,`refunded`), `provider` (padrão `manual`), `provider_ref`, `paid_at` | `provider` = `stripe` quando vem de fatura do Stripe (`provider_ref` = id da fatura, único por provedor). Pagamentos manuais seguem em `manual` |
| `billing_customers` | `store_id` (PK), `stripe_customer_id` (único) | Liga a loja ao cliente no Stripe |
| `stripe_events` | `id` (evento), `type`, `processed_at` | Idempotência do webhook |

Migration 003 também adiciona `plans.stripe_price_id` (único), `subscriptions.stripe_subscription_id` (único) e `subscriptions.stripe_event_at` (guarda contra eventos fora de ordem).
| `audit_events` | `actor_id`, `store_id`, `action`, `entity_type`, `entity_id`, `data`, `ip` | Trilha de auditoria |
| `reports` | `reporter_id`, `vehicle_id`, `store_id`, `reason`, `details`, `status` (`open`,`resolved`,`dismissed`), `resolved_by`, `resolution_note` | Denúncias de anúncios |
| `schema_migrations` | `name`, `applied_at` | Criada pelo runner |

## Índices relevantes

- `users_email_uq` (único, `lower(email)`); `sessions_user_idx`; `store_members_user_idx`.
- Marketplace: `vehicles_market_idx (status, category, brand, model)`, `vehicles_price_idx`, `vehicles_store_idx (store_id, status)`.
- `leads_store_stage_idx (store_id, stage)`; **`leads_open_per_buyer_vehicle_uq`** (único parcial) impede lead aberto duplicado por loja+comprador+veículo.
- **`conversations_uq`** impede duplicar conversa por loja+comprador+veículo.
- `subscriptions_one_live_per_store` (único parcial `status <> 'canceled'`).
- Fila: `jobs_dedup_active_uq` (único parcial, `dedup_key` de jobs `queued`/`running`); `jobs_lease_expiry_idx` (014, parcial em `status='running'`, para a recuperação por lease vencido); `jobs_ownership_key_uq` (015, implementada no PR #22: único, não parcial, sem `INCLUDE`, em `(id, status, lease_token)`, finalidade exclusiva de locking); `job_prestart_evidence_state_recorded_idx` (016, `(state, recorded_at)`); `market_runs_one_running_uq` (único parcial: uma execução `running` por fonte).
- Históricos: `interest_events_user_idx`, `lead_activities_lead_idx`, `messages_conversation_idx`, `notifications_user_idx`, `audit_events_created_idx`, `payments_store_idx`, `vehicle_events_vehicle_idx`, `vehicle_photos_vehicle_idx`.

## Integridade e exclusão

- `ON DELETE CASCADE` na árvore da loja/veículo; `ON DELETE SET NULL` em referências históricas (leads, conversas, auditoria) para preservar histórico.
- Telemetria do Radar (012): `market_run_metrics` e `market_freshness_snapshots` usam `ON DELETE CASCADE` porque descrevem a execução/fonte. Verificado: uma fonte COM histórico não pode ser apagada (o cascade até as execuções faz `market_listing_changes.run_id` virar NULL, um UPDATE recusado pelo gatilho append-only) e nenhum código apaga fontes, execuções ou anúncios; o cascade só age em fonte que nunca coletou, sem evidência a perder.
- Referência temporal dos feeds (013, S0.1; só colunas anuláveis ou com default constante, sem backfill nem índice): `market_ingestion_runs.source_as_of date` (referência declarada pelo upload que originou a execução) e `feed_upload_id uuid → market_feed_uploads ON DELETE SET NULL` (vínculo por execução, inclusive retries); `market_listings.source_as_of date` (maior referência vista, monotônica) e `first_source_as_of date` (primeira referência conhecida, imutável); `market_feed_uploads.regressive boolean NOT NULL DEFAULT false` e `prior_reference date` (marca d'água de sucesso vigente na reivindicação). FK circular com `market_feed_uploads.run_id → runs` (também `SET NULL`): excluir um upload preserva as execuções; excluir uma execução zera `run_id`. Sem índice na FK nova: excluir um upload varre `market_ingestion_runs` (tabela pequena). `NULL` = a fonte não declarou referência; nunca é inferida de `now()`/`ingested_at`/`last_seen_at`. `down.sql` remove as seis colunas.
- Posse de jobs (014, S0.2 / PR 1; aditiva, sem backfill, sem default, sem FK nova): `jobs.lease_token uuid` (identidade de cada reivindicação), `jobs.lease_expires_at timestamptz` (fim do lease vigente), `jobs.claimed_at timestamptz` (início da reivindicação; duração = `finished_at − claimed_at`), índice parcial `jobs_lease_expiry_idx (lease_expires_at) WHERE status='running'`; `market_ingestion_runs.job_id uuid` e `job_lease_token uuid` (job e token que criaram a execução). **Sem FK** em `job_id` porque `jobs` é limpa após 14 dias e o histórico da execução não pode depender dela. `NULL` = registro anterior à 014 ou execução fora de job; a S0.2 trata esses registros pelas regras legadas (para jobs, 15 min por `locked_at` **mais o grace G** da recuperação; para runs, 60 min por `started_at` só com `job_id` nulo, o "caminho D"). O invariante entre `job_id` e `job_lease_token` (ambos nulos ou ambos preenchidos) **depende do código, não de constraint**; combinações inconsistentes são barradas ou liberadas com segurança (ver SYSTEM_ARCHITECTURE, seção 1). **Nenhum código lê ou grava estas colunas até o PR 2 da S0.2**; uso planejado em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v35-não-implementada). `down.sql` remove as cinco colunas e o índice. **Migration 015 (P11 APROVADA; implementada no PR #22, `015_jobs_ownership_key.sql`; TMIG15; não aplicada em homologação nem produção):** `CREATE UNIQUE INDEX jobs_ownership_key_uq ON jobs USING btree (id, status, lease_token)`, precedido de `SET LOCAL lock_timeout = '5s'` na transação da migration. **A finalidade é de locking, não de unicidade funcional:** `id` já é chave primária, então o índice nunca rejeita linhas, e `lease_token` nulo pode repetir. Ele torna `status` e `lease_token` colunas-chave, de modo que todo `UPDATE` que altere o valor dessas colunas pega `FOR UPDATE` e espera um lote aberto (`FOR KEY SHARE`); o heartbeat, que não as altera, não é afetado. **Proibido:** `INCLUDE` (colunas incluídas não são chave: em experimento, `(id) INCLUDE (status, lease_token)` não protegeu), cláusula `WHERE` (índice parcial não protegeu), expressões e `NULLS NOT DISTINCT` (PostgreSQL 15+). Não é criado como constraint por escolha de projeto (definição única verificável); o experimento mostrou que uma constraint `UNIQUE … DEFERRABLE` também protegeria, ao contrário do que a v3.2 afirmava. Definição conferida em `pg_index` (`indisunique`, `indnkeyatts = indnatts = 3`, `indpred` e `indexprs` nulos, `indisvalid`). `down.sql`: `SET LOCAL lock_timeout = '5s'; DROP INDEX jobs_ownership_key_uq`. **Migration 016 (implementada no mesmo PR #22, `016_job_prestart_evidence.sql`; TMIG16; especificação na SYSTEM_ARCHITECTURE §5):** com `SET LOCAL lock_timeout = '5s'`, acrescenta `jobs.prestart_returns integer NOT NULL DEFAULT 0` (sem backfill: linhas existentes ficam com 0) e `jobs.prestart_error text`; cria `job_prestart_evidence` (`id bigserial` chave; `job_id uuid NOT NULL` **sem FK**, para sobreviver ao `jobs.cleanup`; `job_type`, `dedup_key`, `reason` com `CHECK` `prestart_limit`/`o14_suspect`, `claim_token uuid NOT NULL`, `claimed_at`, `attempts`, `max_attempts` e `prestart_returns` `integer NOT NULL`, `prestart_error`, `last_error`, `job_status_after` com `CHECK` `queued`/`dead`, `recorded_at` com `DEFAULT clock_timestamp()`, `state` com `DEFAULT 'pending'` e `CHECK` dos quatro estados, `state_changed_at`, `state_changed_by uuid` sem FK, `resolution_note`; `UNIQUE (job_id, reason, claim_token)`; índice `job_prestart_evidence_state_recorded_idx (state, recorded_at)`; **sem `payload`**, por minimização/LGPD) e a tabela sentinela da sonda `worker_commit_probe` (`worker_id text PRIMARY KEY`, `probed_at timestamptz NOT NULL`, `pause_generation bigint NOT NULL`; uma linha por worker, sem dados pessoais; a sonda **escreve** nela, gerando WAL). `down.sql` (destrutivo, só depois de reverter o código e exportar evidências e contadores): `DROP TABLE worker_commit_probe; DROP TABLE job_prestart_evidence; ALTER TABLE jobs DROP COLUMN prestart_error, DROP COLUMN prestart_returns`; um down seguido de up zera os contadores e apaga as evidências. Detalhes em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#221-definição-e-finalidade-do-índice-jobs_ownership_key_uq-locking-não-unicidade). **Planejado na v3.5 (nada criado; aguarda revisão independente):** (i) **PR 4**, migration própria (número definido na implementação, depois da 015): `CREATE INDEX market_runs_job_idx ON market_ingestion_runs (job_id) WHERE job_id IS NOT NULL`, com `SET LOCAL lock_timeout = '5s'`; não único, portanto não torna `job_id` coluna-chave nem muda os locks de `market_ingestion_runs`; `job_id` continua sem FK; serve à guarda de retenção do `jobs.cleanup` (job `dead` com run confirmada pela TX3 não é apagado) e à consulta de reconciliação; (ii) **PR 6**, migration própria: tabela `job_reconciliations` (`job_id` chave primária sem FK; retrato do job; categoria RC-1/RC-2; runs confirmadas; run da tentativa final; coerência do upload; estado `pendente`/`em_analise`/`resolvido` por CAS; resolução, autor, data e nota), gravada pelo `jobs.cleanup` a cada execução (sem condição de idade) antes do `DELETE`, na mesma transação, e pela ação administrativa antes da mudança de estado. O down dessa tabela apaga a única evidência dos jobs já excluídos e só é feito com exportação prévia (DEPLOYMENT, "Reverter"). As runs continuam sem `DELETE` pela aplicação e são a evidência durável. Detalhes em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#53-reconciliação-de-jobs-dead-com-trabalho-confirmado-v35-nv1nv3-nada-disto-existe-hoje). **Aviso sobre o down da 014 (v3.5.4, A-04):** depois que o PR 4 (futuro) passar a gravar o vínculo run → job, o `014_job_leases.down.sql` remove `market_ingestion_runs.job_id`, `market_ingestion_runs.job_lease_token` e `jobs.claimed_at`, eliminando a evidência usada na reconciliação operacional. O down **não é protegido automaticamente** (`migrate:down` não tem trava): só deve ser executado depois do backup e das exportações do procedimento "Reverter" ([DEPLOYMENT.md](DEPLOYMENT.md#reverter)); não há reimportação. O down da 013 remove `market_ingestion_runs.feed_upload_id`, com a mesma exigência. **Uso planejado de `market_ingestion_runs.job_id` pela decisão F-03 (v3.6; SYSTEM_ARCHITECTURE §5.4):** a partir do PR 4, a TX1 de fontes não arquivo lê as runs do próprio job para não repetir uma coleta confirmada, pelo índice `market_runs_job_idx` já previsto; sem mudança de schema.
- **S0.2 (especificação v3.6.9, revista até a v3.6.22; o schema da 016 foi implementado no PR #22, o comportamento abaixo ainda não):** a partir do PR 2, numa linha com lease S0.2, `locked_at = claimed_at` passa a significar **execução não iniciada** (o claim grava os dois com o mesmo carimbo; toda renovação grava `locked_at > claimed_at`); migration **016** (`016_job_prestart_evidence.sql`, implementada no PR #22, não aplicada em homologação nem produção; v3.6.10, V369-03; `lock_timeout` 5 s; sem backfill): `jobs.prestart_returns integer NOT NULL DEFAULT 0` (devoluções antes do início, separadas de `attempts`; as 5 primeiras devolvem à fila, a 6ª leva a `dead`) e `jobs.prestart_error text` (causa da última devolução, sem sobrescrever `last_error`); e a tabela **`job_prestart_evidence`** (evidências duráveis de `dead` pelo limite e de suspeitos de O14; sem FK para `jobs` e sem `payload`; `UNIQUE (job_id, reason, claim_token)`; índice `(state, recorded_at)`; estados `pending`, `acknowledged`, `resolved_reexecuted`, `resolved_dismissed`; não apagada pelo `jobs.cleanup`; resolvidos retidos 365 dias); e a tabela sentinela **`worker_commit_probe`** (`worker_id text PRIMARY KEY`, `probed_at timestamptz NOT NULL`, `pause_generation bigint NOT NULL`, a geração da pausa capturada pela sonda, acrescentada na v3.6.18; uma linha por **instância** do worker, porque o `worker_id` é único por processo: o `<id>` aleatório de 128 bits sorteado no boot, o mesmo do `application_name` `tfp1:<id>` (v3.6.13); escrita pela sonda da pausa de reivindicação, com `lock_timeout`, para que o `COMMIT` dela grave WAL e espere a réplica síncrona; sem dados pessoais; a partir do PR 3, a manutenção apaga linhas com `probed_at` mais antigo que 7 dias; v3.6.11; v3.6.12, V3611-09). Na v3.6.11, a marca de execução passou a ser determinística: batimento inicial grava `locked_at = claimed_at + 1 µs`, batimentos regulares `≥ claimed_at + 2 µs`. Down: tabelas e colunas removidas; exportar `job_prestart_evidence` antes. Detalhes em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v35-não-implementada), seção 5.
- Usuários não são apagados fisicamente: `deleted_at` + anonimização de nome/e-mail/telefone, e leads do titular perdem identificação (ver [BUSINESS_RULES.md](BUSINESS_RULES.md), regra 12).

## Lacunas conhecidas

Não há `deleted_at` em `vehicles` (exclusão é física, mas só para **rascunhos sem leads**, por gerente+ — ver `vehicles.service.remove`; os demais casos são arquivados); busca textual usa `ILIKE` sem índice trigram; sem particionamento de `audit_events`/`interest_events`.
