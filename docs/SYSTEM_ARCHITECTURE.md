# Arquitetura do Sistema

## Visão geral

Monorepo npm workspaces, TypeScript de ponta a ponta.

```
trato-feito/
├─ apps/
│  ├─ api/   (@tratofeito/api)  Node 20+, Express 4, PostgreSQL (pg), Zod, Pino, JWT
│  └─ web/   (@tratofeito/web)  React, React Router, Vite (SPA mobile first, code splitting por tela)
├─ docs/
├─ .env.example
└─ package.json
```

## Diagrama

```mermaid
flowchart LR
  subgraph Web["apps/web (SPA React)"]
    B[Ambiente Comprador]
    S[Ambiente Lojista]
    A[Ambiente Admin]
  end
  subgraph API["apps/api (Express)"]
    MW[helmet · cors · pino-http · json 1MB]
    AUTH[authenticate / optionalAuth]
    CTX[requireStore: X-Store-Id + papel]
    PA[requirePlatformAdmin]
    M[Módulos: auth · me · market · stores · vehicles · leads · chat · analytics · billing · admin]
    SH[shared: errors · audit · notifications · storage · logger]
    AI[ai: AiProvider → RulesAiProvider]
    RT[realtime/hub: SSE]
  end
  PG[(PostgreSQL)]
  FS[(Disco local ./storage\nfuturo: S3/CDN)]
  B & S & A -- "/api (proxy Vite em dev)" --> MW --> AUTH
  AUTH --> M
  AUTH --> CTX --> M
  AUTH --> PA --> M
  M --> SH --> PG
  M --> AI
  M --> RT
  M -- uploads --> FS
```

## Backend (`apps/api/src`)

Cada módulo em `modules/<nome>/` tem `*.routes.ts` (HTTP + validação) e `*.service.ts` (regras de negócio e SQL). O acesso a dados é feito por SQL parametrizado direto nos services, via helpers `query/one/withTransaction` de `db/pool.ts`; **não há camada de repositórios separada** — decisão consciente de manter simples nesta fase (ver "Dívidas técnicas").

| Módulo | Responsabilidade |
|---|---|
| `auth` | Cadastro, login, refresh com rotação, logout, troca de senha |
| `me` | Perfil, avatar, resumo, notificações, favoritos, swipes, histórico, seguindo, exportar/excluir dados, stream SSE |
| `market` | Busca, facetas, feed (IA), detalhe, similares, comparação, lojas públicas, contato, denúncia |
| `stores` | Empresa+loja, dados da loja, equipe, convites, seguidores |
| `vehicles` | Estoque (CRUD, status, fotos, histórico) — rota `/inventory` |
| `leads` | Leads, pipeline, atividades, atribuição, classificação por IA — rota `/crm` |
| `chat` | Conversas comprador↔loja, não lidas, atribuição, assistência de IA |
| `analytics` | Dashboard, indicadores, relatórios, CSV, matches |
| `billing` | Catálogo de planos, assinatura, limites, pagamentos |
| `admin` | Camada da plataforma |

Transversais em `shared/`:

- `errors.ts` — `HttpError` + `errorHandler` central (Zod → 400 com `details`; códigos Postgres `23505`→409, `22P02`→400; nenhum stack trace vaza).
- `auth.ts` — JWT, `authenticate`, `optionalAuth`, `requireStore(minRole)`, `requirePlatformAdmin`.
- `audit.ts`, `notifications.ts`, `storage.ts`, `logger.ts` (Pino estruturado).

## Camada de IA (`src/ai`)

Interface `AiProvider` (`provider.ts`): `rankVehicles`, `analyzeConversation`, `suggestReplies`, `classifyLead`, `generateListingDescription`. Os módulos só conhecem a interface; o provedor é escolhido por `AI_PROVIDER` em `ai/index.ts`.

- **Implementado:** `rules` (`RulesAiProvider`) — determinístico, local, sem chave externa; toda saída deriva dos campos recebidos (não inventa dados de veículo).
- **Roadmap:** provedor LLM externo — basta implementar `AiProvider` e registrar no `switch`. Chaves ficam só no backend.
- Regra de negócio: a IA **sugere**; `GET /crm/conversations/:id/ai` retorna `autoSend: false` e nenhuma mensagem é enviada sem o vendedor.

## Jobs e worker
**Estado atual (implementado):** fila no próprio PostgreSQL (`jobs`, `job_schedules`; migration 005), sem tecnologia nova. O processo **`worker`** (`npm run worker -w @tratofeito/api`, `dev:worker` em desenvolvimento) é separado da API e reivindica jobs com `FOR UPDATE SKIP LOCKED`. Recursos: `dedupKey` (um job ativo por chave), tentativas com *backoff* exponencial, estado `dead` ao esgotar tentativas, recuperação de jobs órfãos (timeout de visibilidade de 15 min) e agendamentos recorrentes. Handlers registrados em `src/worker.ts`: `jobs.cleanup`, `market.ingest`, `market.sync_schedules`, `market.aggregate`, `market.alerts`, `market.freshness_snapshot`, `credits.monthly_grant`. Os jobs são **pelo menos uma vez**: handlers precisam ser idempotentes. **Limite atual: uma única réplica do worker** (ver [DEPLOYMENT.md](DEPLOYMENT.md)); a fila não tem heartbeat, lease nem fencing (achados F1–F14 da auditoria S0.2, resumidos abaixo). A migration 014 (S0.2 / PR 1) já criou as colunas de lease, mas **nenhum código as lê ou grava ainda**.

## Jobs e worker — especificação S0.2 v3.1 (APROVADA, NÃO IMPLEMENTADA)

> Esta seção descreve o desenho aprovado para os PRs 2 a 7 da S0.2. **Nada aqui está implementado**, exceto o schema da migration 014. Cada SQL é uma especificação; os testes que o comprovarão estão em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). Valores de tempo são **defaults iniciais configuráveis derivados de relações aritméticas**, não de medições de produção.

### Achados que motivam a S0.2 (código em `main`, análise estática)
| # | Achado | Local |
|---|---|---|
| F1 | Sem heartbeat; `locked_at` só é gravado no claim | `shared/jobs.ts` `claim` |
| F2/F4 | Recuperação só por tempo; `locked_by` (`hostname:pid`) não identifica uma execução | `recoverStale` |
| F3 | `finish` atualiza por `id`, sem validar dono, tentativa ou status | `finish` |
| F5 | Recuperação e schedules rodam no mesmo laço serial do handler: um job longo para a manutenção | `startWorker` |
| F7 | `UPDATE market_ingestion_runs … WHERE id=$1` sem `status='running'` (finalização, falha, limpeza) | `ingestion.service.ts` (linhas 69, 196, 218, 257, 293) |
| F8/F9 | Run órfã liberada só após 60 min por `started_at`; as 5 tentativas do job se esgotam em ~22 min | idem |
| F10 | Run `succeeded` e upload `ingested` em instruções separadas | `partner-feed.service.ts` `ingestPartnerFeed` |
| F12 | Pool sem timeout de conexão nem de consulta; `withTransaction` devolve ao pool um cliente cujo `ROLLBACK` falhou e mascara o erro original | `db/pool.ts` |

### Evidência experimental (descartável, não versionada)
Experimento em PostgreSQL 16.15 real, num banco temporário só com o schema (já apagado), 20/20 verificações: **E1** `FOR KEY SHARE` na run não bloqueia um `UPDATE` comum (o buraco do P0); **E2** `FOR SHARE` bloqueia, e após `COMMIT`/`ROLLBACK` do lote o `UPDATE` prossegue vendo/não vendo o efeito; **E3** `SKIP LOCKED` pula, `NOWAIT` e `lock_timeout` devolvem `55P03`; **E4** heartbeat em `jobs` não é bloqueado por `FOR SHARE` na run nem por `FOR KEY SHARE` em `jobs`, mas é bloqueado por `FOR SHARE` em `jobs`; a recuperação com `FOR UPDATE SKIP LOCKED` **pula** linhas com `KEY SHARE`/`SHARE`; **E5** fence do lote espera a liberação e depois vê a run `failed`; **E6** `now()` fica preso ao início da instrução (3 s de atraso após esperar lock), uma checagem de prazo **na mesma instrução** que espera lock aprova lease vencido, em **duas instruções** rejeita; recuperação e heartbeat concorrentes: o perdedor vê 0 linhas; **E7** `FOR SHARE` + `UPDATE` da mesma linha por duas transações e inversão de ordem geram `40P01`; **E8** `statement_timeout` = `57014`, `idle_in_transaction_session_timeout` com `SET LOCAL` encerra a sessão (`25P03`); **E9** finalizador que perde para a liberação não acha a run e o rollback desfaz tudo. Isso comprova o **comportamento do PostgreSQL**, não o código do worker (que não existe); os testes versionados vêm nos PRs 2 e 4.

### 1. Modelo de posse: duas posses distintas
- **Posse do job** = `jobs.lease_token` da reivindicação, com `status='running'`. Protege o **estado do job** (heartbeat, conclusão, falha, liberação). É perdida quando outra transação troca o token (recuperação grava `NULL`; só o claim gera token novo).
- **Posse da run** = `market_ingestion_runs.status='running'` com `job_lease_token` igual ao token do dono. Protege os **dados da coleta**. É perdida quando outra transação tira a run de `running` (liberação de órfã ou limpeza legada).
- **O lock da run não protege a linha do job, e vice-versa.** Toda transação do caminho de dados toma as duas proteções (seção 3); toda alteração de estado do job é CAS no token (seção 5).

### 2. Ordem global de locks
**S** (`market_sources`) **< R** (`market_ingestion_runs`) **< J** (`jobs`) **< U** (`market_feed_uploads`) **< F** (`market_feed_rows`) **< L** (`market_listings` e demais tabelas de anúncio). Cada transação adquire os locks explícitos nessa ordem crescente.

| Transação | Locks na ordem | Modo |
|---|---|---|
| `uploadFeed` (API) | S → U → F | S `FOR NO KEY UPDATE`; lê R sem lock |
| TX1 criação da run (todas as fontes, inclusive não arquivo — passa a tomar S) | S → R → J → U | S `NO KEY UPDATE`; R `FOR UPDATE` (órfãs) e INSERT; J `FOR KEY SHARE` (próprio job); U `FOR UPDATE` (arquivo) |
| TX2 lote | R → J → L | R `FOR SHARE`; J `FOR KEY SHARE`; escritas em L |
| TX3 finalização | R → J → U → F → L → (UPDATE de R já travado) | R `FOR NO KEY UPDATE`; J `FOR KEY SHARE`; U CAS; F `DELETE`; L ausências |
| Métricas da run (fora da TX3) | J | J `FOR KEY SHARE` + INSERT em `market_run_metrics` |
| Liberação de órfãs (manutenção) | R | R `FOR UPDATE SKIP LOCKED`; lê J sem lock |
| Heartbeat, conclusão, falha, liberação graceful | J (uma linha) | `UPDATE` (= `FOR NO KEY UPDATE`) com CAS |
| Claim | J (linhas `queued`) | `FOR UPDATE SKIP LOCKED` |
| Recuperação | J (várias, `running`) | `FOR UPDATE SKIP LOCKED` |
| Schedules | `job_schedules` → INSERT em J | `FOR UPDATE SKIP LOCKED` |

**Locks implícitos de FK** (inserir em L trava S e R em `FOR KEY SHARE`; F trava U) ficam fora da ordem, mas `FOR KEY SHARE` só conflita com `FOR UPDATE`, e nenhuma transação toma `FOR UPDATE` em S (ninguém apaga fontes) nem espera em R enquanto segura L.

**Por que não há ciclo envolvendo J:** o único modo que conflita com `FOR KEY SHARE` é `FOR UPDATE`, tomado apenas pela recuperação e pelo claim com `SKIP LOCKED`, em transações que só seguram linhas de J e nunca esperam. Heartbeat e CAS de conclusão podem esperar a recuperação (milissegundos, `lock_timeout` 2 s), mas a recuperação não espera ninguém. Logo, todo caminho de espera que chega a J termina numa transação que não espera.

**Único ciclo possível:** inversão de ordem entre linhas de **L** de fontes diferentes (`assignGroup` atualiza anúncios de outras fontes; E7 comprova o mecanismo, não a incidência). Tratamento: o detector do PostgreSQL aborta uma transação com `40P01`; TX2 e TX3 são refeitas por inteiro até 3 vezes, com jitter, restaurando os contadores em memória (P4). Regra adicional: **nenhuma transação segura `FOR SHARE` numa linha e depois a atualiza** (E7: upgrade gera deadlock); o lote nunca atualiza a própria run.

### 2.1 Matriz de concorrência
A = worker antigo (possivelmente sem posse), B = novo dono, M = manutenção. "Espera" = uma transação aguarda o lock da outra; nenhuma linha forma ciclo fora do caso 17. Na coluna de evidência, **E#** é o experimento já executado (comportamento do PostgreSQL); os demais IDs são **testes planejados**, ainda inexistentes ([TEST_STRATEGY.md](TEST_STRATEGY.md#catálogo-por-pr)).

| # | Operações concorrentes | Locks em disputa | Quem espera | Resultado esperado | Deadlock / tratamento | Evidência |
|---|---|---|---|---|---|---|
| 1 | TX2(A) × heartbeat(A) | R `SHARE` + J `KEY SHARE` × J `NO KEY UPDATE` | ninguém (compatíveis) | lote e renovação prosseguem | — | E4a, E4b |
| 2 | TX2(A) × recuperação(M) | J `KEY SHARE` × J `FOR UPDATE SKIP LOCKED` | ninguém: M pula | job não é recuperado com lote aberto; recupera após o fim (≤ 75 s, C2) | — | E4c |
| 3 | recuperação(M) × heartbeat(A) | J `FOR UPDATE` × J `NO KEY UPDATE` | heartbeat (≤ 2 s) | se M recuperou: heartbeat 0 linhas, A aborta; senão A renova | M nunca espera | E6c, E6d |
| 4 | recuperação × recuperação (réplicas) | J `FOR UPDATE SKIP LOCKED` | ninguém | conjuntos disjuntos | — | R5 |
| 5 | recuperação(M) × claim(B) | J `FOR UPDATE SKIP LOCKED` (estados `running` × `queued`) | ninguém | B só reivindica após o commit de M | — | L1 |
| 6 | conclusão/falha tardia(A) × claim(B) | CAS no token × token novo | conclusão de A pode esperar o claim (ms) | A afeta 0 linhas; job intacto | — | L4 |
| 7 | liberação graceful(A) × recuperação(M) | CAS no token | uma das duas, ms | quem perde vê 0 linhas | — | L4 |
| 8 | TX2(A) × liberação de órfã | R `SHARE` × R `FOR UPDATE` | liberação (manutenção: pula; TX1: ≤ 5 s → 409 e retry) | run liberada só após o fim do lote | — | E3, F3 |
| 9 | liberação de órfã × TX2(A), liberação primeiro | R `FOR UPDATE` × R `SHARE` | lote | instrução (1) devolve 0 linhas, `LeaseLostError`, nada gravado | — | E5, F4 |
| 10 | TX2(A) × limpeza legada (`UPDATE` comum por 60 min) | R `SHARE` × R `NO KEY UPDATE` | limpeza | limpeza após o fim do lote | — | E2, F3 |
| 11 | TX3(A) × liberação de órfã | R `NO KEY UPDATE` × R `FOR UPDATE` | quem chegar depois | liberação primeiro: TX3 não acha a run e desfaz tudo; TX3 primeiro: run terminal, liberação não a seleciona | — | E9, X2 |
| 12 | TX1(B) × TX2(A), mesma fonte | S + R `FOR UPDATE` × R `SHARE`; J `KEY SHARE` × J `KEY SHARE` | TX1 de B espera R | A falha em (2) (token trocado) e faz rollback; B libera a run de A e cria a sua | sem ciclo: `KEY SHARE` × `KEY SHARE` são compatíveis | K1 |
| 13 | TX1 × TX1, mesma fonte | S `NO KEY UPDATE` | a segunda | serializadas; a segunda vê run `running` → 409 | — | S0.1 T20–T26 |
| 14 | TX1 × `uploadFeed` | S `NO KEY UPDATE` | a segunda | serializadas (S0.1) | — | S0.1 |
| 15 | TX3(A) × `uploadFeed` | `uploadFeed` lê R sem lock | ninguém | upload recebe 409 enquanto a run está `running`; depois do commit da TX3 não há upload `ready` de A | — | X1 |
| 16 | TX2 × TX2 da mesma run | — | — | impossível: o dono é sequencial | — | — |
| 17 | TX2/TX3 de fontes diferentes (grupos de duplicados) | linhas de L em ordem inversa | ambas | **deadlock possível** | `40P01` → rollback da vítima → refeita até 3 vezes (P4) | E7b, D1 |
| 18 | TX2(A) × `UPDATE` da própria run na mesma transação | upgrade `SHARE` → `NO KEY UPDATE` | — | **proibido** (deadlock com outro portador de `SHARE`) | regra de projeto | E7a, F7 |
| 19 | `jobs.cleanup` × conclusão tardia | `DELETE` só em `succeeded`/`dead` antigos × CAS em `running` | ninguém | linhas disjuntas | — | — |
| 20 | schedules × schedules (réplicas) | `job_schedules` `FOR UPDATE SKIP LOCKED` | ninguém | um enfileiramento por janela | — | M2 |

### 3. Protocolo das transações de dados
**TX2 (lote), três instruções antes de qualquer escrita, cada uma por regra separada:**
```sql
BEGIN;
SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'; SET LOCAL idle_in_transaction_session_timeout = '30s';
-- (1) posse da run: bloqueia finalização, liberação e limpeza legada enquanto o lote estiver aberto (E2, E5)
SELECT r.id FROM market_ingestion_runs r
 WHERE r.id = $run AND r.status = 'running' AND r.job_lease_token = $tok
 FOR SHARE OF r;                                          -- 0 linhas => LeaseLostError, ROLLBACK
-- (2) posse do job: fixa o token até o COMMIT; a recuperação (FOR UPDATE SKIP LOCKED) pula esta linha (E4c)
SELECT 1 FROM jobs WHERE id = $job AND lease_token = $tok AND status = 'running' FOR KEY SHARE;   -- 0 => LeaseLostError
-- (3) validade com relógio real, numa instrução que não espera lock (E6b)
SELECT 1 FROM jobs WHERE id = $job AND lease_expires_at > clock_timestamp();                       -- 0 => LeaseLostError (auto-fence)
-- escrita do lote (processBatch inalterado), verificando ctx.signal e o prazo total da transação antes de cada item
COMMIT;
```
- **Por que `FOR SHARE` e não `FOR KEY SHARE` em (1):** a finalização, a falha e a limpeza legada da run são `UPDATE` comuns, que pegam `FOR NO KEY UPDATE`. `FOR KEY SHARE` não conflita com esse modo (E1: a finalização concluiu com o lote aberto); `FOR SHARE` conflita e a força a esperar o fim do lote (E2). A proteção não depende de quem finaliza lembrar de pedir `FOR UPDATE`.
- **Compatibilidade com heartbeat:** (1) trava a linha da **run**; (2) usa `FOR KEY SHARE` na linha do **job**, compatível com o `UPDATE` do heartbeat (E4a, E4b). `FOR SHARE` em `jobs` está proibido (bloquearia o heartbeat, E4b).
- **Commit:** efeitos visíveis; quem esperava (finalização, liberação, limpeza) prossegue e enxerga o lote. **Rollback** (erro, `LeaseLostError`, timeout, abort): nenhum efeito; quem esperava prossegue sem ele. Os locks são liberados no `COMMIT`/`ROLLBACK` ou no fim da sessão (seção 6).
- **Recuperação durante o lote:** impossível enquanto (2) estiver segura; a recuperação pula e tenta no ciclo seguinte. **Liberação de órfã durante o lote:** espera (no TX1, até `lock_timeout`, depois 409 e retry com backoff) ou pula (`SKIP LOCKED` na manutenção).

**TX1 (criação da run):** `lockSource` (S) → liberação de órfãs da fonte (R, `FOR UPDATE` com `lock_timeout`) → checagem de run `running` (409) → INSERT da run com `job_id` e `job_lease_token` → (2) e (3) no **próprio** job → upload `FOR UPDATE` e vínculo (arquivo) → COMMIT. Falha em (2)/(3) desfaz inclusive a liberação de órfãs.

**TX3 (finalização atômica, P3):**
```sql
BEGIN;  -- mesmos SET LOCAL
SELECT id FROM market_ingestion_runs WHERE id=$run AND status='running' AND job_lease_token=$tok FOR NO KEY UPDATE;  -- 0 => rollback
SELECT 1 FROM jobs WHERE id=$job AND lease_token=$tok AND status='running' FOR KEY SHARE;                           -- 0 => rollback
UPDATE market_feed_uploads SET status=$ingested_or_failed, ingested_at=clock_timestamp(), error_message=$msg
 WHERE id=$upload AND status='ready' AND run_id=$run;                                                              -- arquivo: 1 linha obrigatória
DELETE FROM market_feed_rows WHERE upload_id=$upload;                                                               -- só após o CAS do upload
-- ausências (missed_runs/availability), quando a coleta é completa: mesmo SQL de hoje
UPDATE market_ingestion_runs SET status=$status, complete=$complete, finished_at=clock_timestamp(), error_code=$code, … 
 WHERE id=$run AND status='running' AND job_lease_token=$tok;                                                      -- 1 linha obrigatória
COMMIT;
```
TX3 não verifica o prazo: com o token ainda válido e a linha do job fixada em (2), ninguém assumiu, e concluir é legítimo (mesma regra do `finish`). A marca d'água (`MAX(source_as_of)` de runs `succeeded`) só avança por esse CAS. Falha da coleta (`all_rejected`, `empty_response`, `page_limit`) usa o mesmo TX3 com status `failed`/`partial`. Não existe mais estado "run `succeeded` com upload `ready`" (fecha F10/T29).

**Métricas da run:** continuam **fora** da transação da coleta (decisão S0 preservada) e nunca lançam, mas passam a ser gravadas numa transação própria que primeiro executa (2); sem posse do job, nada é gravado e a run fica sem métrica (semântica S0: "não medida").

### 4. Teorema: o worker antigo não produz efeitos após a perda efetiva da posse
Seja A o worker antigo, `t_J` o commit que tira o token de A da linha do job e `t_R` o commit que tira a run de A de `running`.
1. **`t_J` não ocorre dentro de uma transação de dados aberta de A:** TX1/TX2/TX3 seguram `FOR KEY SHARE` em J de (2) até o fim, e a recuperação só altera linhas que conseguiu travar com `FOR UPDATE SKIP LOCKED` (E4c). Se a recuperação commitou antes de (2), (2) retorna 0 linhas e a transação faz rollback.
2. **`t_R` não ocorre dentro de TX2/TX3 abertas de A:** `FOR SHARE`/`FOR NO KEY UPDATE` em R conflitam com o `FOR UPDATE` da liberação e com o `UPDATE` comum da limpeza legada (E2, E5, E9).
3. **Depois de `t_J`**, toda TX1/TX2/TX3 de A falha em (2) e todo heartbeat, conclusão, falha ou liberação de A afeta 0 linhas (CAS no token, E6d); métricas também falham em (2). **Depois de `t_R`**, toda TX2/TX3 de A falha em (1)/CAS da run.
4. Portanto, após `min(t_J, t_R)`, nenhuma escrita de A no inventário da seção 7 pode ser confirmada. O último lote de A confirma **antes** de `t_J` e de `t_R`. Entre `t_R` e `t_J`, A ainda é dono do job e só pode registrar a falha do job (CAS válido), o que é legítimo.
5. Efeitos fora do banco: nenhum handler atual escreve em sistemas externos; um adaptador futuro com efeito externo exigirá fence próprio no recurso.

### 5. Claim, heartbeat, recuperação e conclusão
```sql
-- claim: token novo por reivindicação; SKIP LOCKED não espera, então now() em run_at só afeta a latência
UPDATE jobs SET status='running', attempts=attempts+1, locked_by=$worker,
       locked_at=clock_timestamp(), claimed_at=clock_timestamp(),
       lease_token=gen_random_uuid(), lease_expires_at=clock_timestamp()+make_interval(secs=>$ttl)
 WHERE id=(SELECT id FROM jobs WHERE status='queued' AND run_at<=now() ORDER BY run_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
   AND status='queued'
RETURNING id, type, payload, attempts, max_attempts, lease_token, lease_expires_at;

-- heartbeat (conexão dedicada; lock_timeout 2 s; timeout da consulta 10 s); 0 linhas = posse perdida
UPDATE jobs SET locked_at=clock_timestamp(), lease_expires_at=clock_timestamp()+make_interval(secs=>$ttl)
 WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING lease_expires_at;

-- conclusão / falha / liberação graceful: CAS no token e no status; attempts e backoff lidos da LINHA
UPDATE jobs SET status='succeeded', finished_at=clock_timestamp(), last_error=NULL,
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running';
UPDATE jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,
       finished_at=CASE WHEN attempts>=max_attempts THEN clock_timestamp() END,
       run_at=CASE WHEN attempts<max_attempts THEN clock_timestamp()+make_interval(secs=>LEAST($base*power(2,attempts-1),21600)) ELSE run_at END,
       last_error=$3, lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running';
UPDATE jobs SET status='queued', attempts=GREATEST(attempts-1,0), run_at=clock_timestamp(), last_error='liberado no encerramento',
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running';
```
0 linhas em qualquer CAS: log `job.fenced`, nenhuma alteração, nenhuma exceção. O heartbeat também renova `locked_at`, para que um worker antigo (regra de 15 min por `locked_at`) nunca recupere um job vivo.

**Recuperação (transação própria, duas instruções):**
```sql
BEGIN; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s';
-- (A) candidatos: nunca espera; linhas travadas por heartbeat, por transação de dados (KEY SHARE) ou por outra réplica são puladas
SELECT id FROM jobs
 WHERE status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$grace)
 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED;
-- (B) linhas já travadas: nova instrução = snapshot novo e clock_timestamp() posterior ao lock; reconfirma e aplica
UPDATE jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,
       finished_at=CASE WHEN attempts>=max_attempts THEN clock_timestamp() END,
       run_at=CASE WHEN attempts<max_attempts THEN clock_timestamp()+make_interval(secs=>LEAST($base*power(2,attempts-1),21600)) ELSE run_at END,
       last_error='lease expirado (worker perdido)', lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=ANY($ids) AND status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$grace)
RETURNING id, type, attempts, status;
COMMIT;
```
**Quando o predicado de vencimento deixa de ser verdadeiro durante a concorrência:**
| Situação | Resultado |
|---|---|
| Heartbeat confirmou antes de (A) travar a linha | (A) segue a cadeia de versões e reavalia o predicado na versão nova (READ COMMITTED): lease renovado, linha excluída. *A comprovar no teste R3 (o experimento cobriu o caso com espera, E6c).* |
| Heartbeat em andamento segurando a linha | `SKIP LOCKED` pula; não recupera neste ciclo |
| Heartbeat chega depois de (A) travar | Heartbeat espera; se (B) recuperou, o heartbeat vê 0 linhas e o dono aborta (E6d); se (B) não alterou, o heartbeat renova |
| Transação de dados do dono aberta (KEY SHARE) | `SKIP LOCKED` pula (E4c); recupera depois do commit/rollback |
| Predicado falso no scan e verdadeiro logo depois | Linha não é candidata; um predicado falso **antes** do lock não é reavaliado após espera; recupera no ciclo seguinte (≤ 1 intervalo de manutenção) |
| Entre (A) e (B) | Ninguém altera a linha (lock nosso) e o relógio só avança; (B) só pode divergir se o relógio do servidor recuar (ajuste NTP), e então não recupera: conservador |
| Linha legada sem lease (claim de worker anterior à S0.2) | `COALESCE(…, locked_at + 900 s)`: mantém a regra atual de 15 min |

O token não é renovado pela recuperação: ela o zera; só o próximo claim gera outro.

### 6. Limite total de duração das transações
| Mecanismo | O que limita | Erro | Libera locks? |
|---|---|---|---|
| `statement_timeout` | Uma instrução (inclui a espera de lock) | `57014`; a transação fica abortada | **Não sozinho**: os locks ficam até `ROLLBACK` ou fim da sessão |
| `lock_timeout` | Só a espera para obter um lock, por instrução | `55P03`; idem | Idem |
| `idle_in_transaction_session_timeout` | Ociosidade entre instruções dentro de transação (inclusive transação abortada) | `25P03`; o servidor **encerra a sessão** | **Sim**: fim da sessão desfaz a transação |
| Limite total da transação | Duração do `BEGIN` ao `COMMIT` | — | PostgreSQL 14–16 **não tem** (`transaction_timeout` só existe a partir do 17) |

**Aplicação do limite total (`BATCH_TX_MAX_SECONDS`):** pelo worker, que registra o início da transação e, antes de **cada** instrução de TX2/TX3 (inclusive dentro do laço de itens de `processBatch`), lança `TxDeadlineExceeded` se o prazo passou. `withTransaction` passa a: executar `ROLLBACK` no erro; se o `ROLLBACK` falhar, descartar a conexão (`release(true)`) sem mascarar o erro original. Em PostgreSQL 17+, `SET LOCAL transaction_timeout` é aplicado **adicionalmente**, sem substituir a checagem do worker.

**Limites resultantes:**
- Worker vivo e correto: `T ≤ BATCH_TX_MAX + STATEMENT_TIMEOUT` (a última instrução começa antes do prazo e dura no máximo `statement_timeout`) = 45 + 30 = **75 s**.
- Worker congelado (processo vivo sem enviar nada): a instrução corrente termina em ≤ `statement_timeout` e a sessão é encerrada após `idle_in_transaction` = 30 + 30 = **60 s**.
- Worker morto: o servidor percebe o socket fechado ao ficar ocioso ou ao responder; ≤ `statement_timeout` (**30 s**), menos com `client_connection_check_interval` (PostgreSQL 14+).
- Worker vivo com defeito que continue emitindo instruções após o prazo: **sem limite no servidor em 14–16** (risco residual; coberto pelo teste de mutação "remover a checagem de prazo" e, em 17+, por `transaction_timeout`).

**Cancelamento garante rollback e liberação:** `TxDeadlineExceeded`, `57014`, `55P03` e `40P01` sempre levam ao `ROLLBACK` no `catch` de `withTransaction`; se o processo não conseguir emitir o `ROLLBACK`, o encerramento da sessão (fim do processo ou `idle_in_transaction`) desfaz a transação e libera os locks. Nenhum caminho depende do worker para liberar locks depois de morto ou congelado.

### 7. Inventário de gravações protegidas
| Gravação | Transação | Proteção |
|---|---|---|
| Criar run (`job_id`, `job_lease_token`) | TX1 | S + (2)/(3) do próprio job |
| Vincular upload (`run_id`, `regressive`, `prior_reference`) | TX1 | U `FOR UPDATE` + (2) |
| Anúncios, catálogo, mudanças, grupos de duplicados | TX2 | (1) run `FOR SHARE` + (2) job `KEY SHARE` + (3) prazo |
| Ausências (`missed_runs`, disponibilidade) | TX3 | R travada + (2) |
| Status final, contadores, `source_as_of` da run (marca d'água) | TX3 | CAS `status='running' AND job_lease_token` |
| Upload `ingested`/`failed` | TX3 | CAS `status='ready' AND run_id` |
| `DELETE` de linhas brutas | TX3 | após o CAS do upload |
| Retry por limite da fonte (`enqueue`) | transação da falha `partial` | só se o CAS da run afetar 1 linha |
| Métricas da run | transação própria | (2) |
| Estado do job | — | CAS no token (seção 5) |
| Auditoria de bloqueio, logs | — | informativos, sem efeito de execução |
| Handlers `aggregate`, `freshness_snapshot`, `alerts`, `credits.monthly_grant`, `jobs.cleanup`, `sync_schedules` | — | idempotentes por UPSERT/`ON CONFLICT`/chave de idempotência (P9); handler novo com efeito não idempotente exige fence no recurso |

### 8. Liberação de runs órfãs
Órfã = run `running` cujo dono não passa mais em (2)/(3):
```sql
BEGIN;  -- manutenção: SKIP LOCKED; dentro do TX1: lock_timeout 5 s
SELECT id FROM market_ingestion_runs WHERE status='running' [AND source_id=$src] FOR UPDATE SKIP LOCKED;
UPDATE market_ingestion_runs r SET status='failed', finished_at=clock_timestamp(), error_code='lease_lost',
       error_message='coleta interrompida: posse perdida'
 WHERE r.id = ANY($ids) AND r.status='running' AND r.job_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id=r.job_id AND j.lease_token=r.job_lease_token AND j.status='running'
                     AND j.lease_expires_at > clock_timestamp() - make_interval(secs=>$grace));
COMMIT;
```
Runs com `job_id NULL` (legadas, testes, chamadas diretas de `runSource`) mantêm **exatamente** a regra atual: 60 min por `started_at`, `error_code='stale'`. O upload permanece `ready` para a nova execução. Um job recuperado (~3 min) passa a encontrar a run já liberável, em vez de esgotar tentativas antes dos 60 min.

### 9. Manutenção, encerramento e réplicas
- **Manutenção** em laço próprio (`setTimeout` encadeado, sem sobreposição local; 30 s ± 5 s de jitter entre réplicas), independente do handler. Passos isolados por `try/catch` (recuperação, liberação de órfãs, schedules); erro de banco é registrado no máximo uma vez por minuto e o laço continua. Schedules em uma instrução (`job_schedules … FOR UPDATE SKIP LOCKED` → `UPDATE last_enqueued_at` → `INSERT INTO jobs … ON CONFLICT DO NOTHING`), sem perder janela se o processo cair entre as etapas.
- **SIGTERM:** (1) para de reivindicar; um claim em voo é liberado sem executar; (2) aborta `ctx.signal`; o handler para na próxima fronteira de instrução; (3) **o heartbeat continua** até a última escrita de estado do job; (4) espera até `SHUTDOWN_GRACE_SECONDS`; (5) handler concluído → conclusão (CAS); interrompido → run fechada com `failed/shutdown` por CAS e job liberado com `attempts−1`; (6) para o heartbeat, fecha as conexões, sai com 0. Prazo estourado ou banco indisponível: para o heartbeat, descarta as conexões e sai com 1; o servidor desfaz a transação (seção 6), o lease vence e outra réplica recupera (tentativa consumida).
- **Réplicas:** 1 réplica (garantias completas); 2+ réplicas (claims e recuperações disjuntas por `SKIP LOCKED`; uma run por fonte; zumbi bloqueado pelo teorema da seção 4). **A recomendação operacional de UMA réplica continua até os PRs 2–6 estarem integrados e a homologação com 2+ réplicas ser executada com autorização** (critérios em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker)).

### 10. Compatibilidade entre versões
| Código | Schema | Resultado |
|---|---|---|
| Atual (sem S0.2) | 013 | OK |
| Atual | 014 | OK: colunas ignoradas (situação após o PR #18) |
| S0.2 (PR 2+) | 013 | **Quebra**: o claim grava colunas inexistentes. A 014 vem antes |
| S0.2 | 014 | OK |
| Worker atual + worker S0.2 juntos | 014 | **Proibido**: o worker atual não respeita token. Drenar e parar o atual antes de subir o novo |
| Rollback do código S0.2 com 014 aplicada | 014 | OK: o código anterior ignora as colunas; jobs em execução seguem a regra de 15 min por `locked_at` (mantido fresco pelo heartbeat até a parada) |

**Análise aprofundada (PR 5):** `analysis.service.ts` reutiliza `eligibleFilter`/`eligibleListings`/`segmentStats` (única fonte das regras de elegibilidade, extraída de `queries.ts` sem mudar o comportamento), `buildIndicator`, `variations`, `demandView` e `countBelowBand`; o resultado é salvo em `market_analyses`. É o primeiro consumidor de créditos (`withCredits` + chave de idempotência). Exportação em CSV no mesmo serviço; PDF fica para uma fase posterior.

**Radar do estoque (PR 8):** `stock.service.ts` normaliza os veículos da loja com o mesmo adaptador/aliases da coleta interna, reutiliza `segmentStats` com `excludeStoreId` (exclui os anúncios da própria loja da base) e `buildIndicator`/`positionOf`. Sem migration nova; gratuito (não consome créditos).

**Cobertura da fonte (PR A):** `MarketSourceAdapter.coverage?: 'full' | 'sample'` (`sources/types.ts`, padrão `full`). Em `runSource` (`ingestion.service.ts`) a contagem de ausências só roda quando `exhausted && coverage === 'full'`; em `sample`, a coleta concluída fica `succeeded` com `complete = false`. Sem migration: `status` + `complete` distinguem coleta completa, amostra e parcial. Nenhuma fonte atual declara `sample`; o suporte prepara o núcleo para fontes de cobertura parcial.

**Feeds de parceiros (PR 6):** `registry.ts` ganhou adaptadores por TIPO de fonte (`registerKindAdapter`), e `PartnerFeedAdapter` serve qualquer `partner_feed` lendo as linhas preparadas do arquivo pendente. `partner-feed.service.ts` (mapeamento, análise do CSV, envio, `ingestPartnerFeed`), `feed-values.ts` (conversão de valores, pura) e `csv.ts` (leitor RFC 4180 sem dependências). Parceiros de arquivo não têm agendamento: cada envio enfileira a sua coleta pelo `runSource` comum.

## Créditos
Módulo `credits` independente do Radar: `policy.ts` (catálogo de ações + leitura da política), `credits.service.ts` (`consume`, `withCredits`, `refund`, `addCredits`, `runMonthlyGrants`, `getWallet`), `admin.service.ts` e `credits.routes.ts`. Qualquer funcionalidade futura passa a cobrar créditos chamando `withCredits(storeId, userId, '<ação>', fn)`; para acrescentar uma ação basta incluí-la em `CREDIT_ACTIONS` (o custo é configurado no admin). O job `credits.monthly_grant` (6 h, idempotente) roda no `worker`. Hoje nenhuma rota consome créditos: o primeiro consumidor será a análise aprofundada (PR 5).

## Radar de Mercado (`src/modules/market-radar`)
Camada de dados (PR 1): fonte → `MarketSourceAdapter` (`fetchPage` + `normalize`) → validação Zod → normalização (chaves sem acento/caixa + apelidos do catálogo) → upsert com histórico de mudanças → agrupamento de prováveis duplicados. O núcleo só conhece a interface; fontes entram por `registerAdapter` e **nenhum fornecedor externo é importado pelo núcleo**. Adaptador existente: `internal` (veículos do próprio Trato Feito). Executado pelo `worker`: job `market.ingest` por fonte elegível; `market.sync_schedules` (a cada 5 min) liga/desliga agendamentos conforme a aprovação no admin. Limite de consultas da fonte → coleta parcial e reagendamento; indisponibilidade → falha e nova tentativa com *backoff*. 
**Indicadores (PR 2):** `queries.ts` calcula estatísticas ao vivo em SQL (`percentile_cont`, Tukey, dedup por grupo, filtro de fonte elegível) — a mesma regra vale em toda a API; `stats.ts` (puro, testado contra o SQL) traz quantis, confiabilidade e posição; `radar.service.ts` monta o contrato de indicador, variações (contra `market_aggregates`) e interesse agregado; `snapshot.ts` grava o retrato diário (job `market.aggregate`, a cada 24 h). Telas: `/lojista/radar` (Visão geral, Comparativo, Regiões) com o componente `Indicator`. **Escala:** o cálculo ao vivo é adequado ao volume atual; com centenas de milhares de anúncios, mover para tabelas pré-agregadas por segmento. **Oportunidades e alertas (PR 4):** `opportunities.service.ts` reutiliza `segmentStats('model_model_year')` e `buildIndicator` (mesma metodologia, sem estatística paralela) e liga os segmentos com amostra aos anúncios exibíveis por SQL; `alerts.service.ts` guarda regras/alertas por loja e avalia as regras (`evaluateRule` é pura em relação ao banco de alertas; `evaluateAllRules` grava de forma idempotente e isola falhas por regra). O job `market.alerts` roda a cada 6 h no `worker`. Ainda não há créditos nem análise aprofundada (fases seguintes).

## Tempo real

SSE em `realtime/hub.ts`. O cliente troca o access token por um **ticket de uso único (30 s)** em `POST /stream/ticket` e abre `GET /stream?ticket=…`; o JWT nunca vai na URL. Eventos: `message`, `read`, `conversation`. Instância única em memória — para múltiplas instâncias é preciso trocar `publishToUsers` por Redis pub/sub (roadmap).

## Armazenamento de imagens

Interface `StorageDriver` com `LocalStorage` (disco, servido em `/uploads` com `nosniff` e CSP restritiva). Tipo do arquivo validado por *magic bytes*. `env.ts` hoje só aceita `STORAGE_DRIVER=local`; S3/R2 é roadmap.

## Frontend (`apps/web/src`)

- `App.tsx`: três árvores de rotas — Comprador (`BuyerLayout`), Lojista (`/lojista/*`, `SellerLayout`), Admin (`/admin/*`, `AdminLayout`), cada uma com *guards* (`RequireAuth`, `RequireEnv`).
- `lib/api.ts`: cliente HTTP com access token curto + refresh automático; envia `X-Store-Id` nas rotas `/inventory`, `/crm`, `/billing`, `/stores/current`.
- `lib/session.tsx`: sessão, ambientes disponíveis (`me.environments`), loja ativa, SSE com reconexão e backoff.
- Estilos por ambiente: `tokens.css`, `base.css`, `buyer.css`, `seller.css`, `admin.css`.

## Fluxo central: contato → lead → venda

1. Comprador autenticado chama `POST /market/vehicles/:id/contact`.
2. Em **uma transação**: cria (ou reaproveita) o lead aberto por *comprador+veículo*, garante a conversa, registra `interest_event` e `audit_event`.
3. Notifica a equipe da loja; envia a primeira mensagem na conversa.
4. Lojista move o lead no pipeline (`/crm/leads/:id/stage`); em `won` pode marcar o veículo como vendido, o que o retira do marketplace e notifica quem favoritou.

## Ambientes

Ver [DEPLOYMENT.md](DEPLOYMENT.md). Em dev, `server.ts` roda as migrations ao iniciar; em produção a migration é etapa explícita de deploy.

## Dívidas técnicas conhecidas

- Sem camada de repositório (SQL nos services).
- Rotas B2B montadas por prefixo; novas rotas devem sempre passar por `requireStore`.
- Tempo real, rate limit e tickets SSE em memória (instância única).
- Sem documentação OpenAPI gerada; a referência é [API_DOCUMENTATION.md](API_DOCUMENTATION.md).
