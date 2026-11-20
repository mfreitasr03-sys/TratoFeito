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
**Estado atual (implementado):** fila no próprio PostgreSQL (`jobs`, `job_schedules`; migration 005), sem tecnologia nova. O processo **`worker`** (`npm run worker -w @tratofeito/api`, `dev:worker` em desenvolvimento) é separado da API e reivindica jobs com `FOR UPDATE SKIP LOCKED`. Recursos: `dedupKey` (um job ativo por chave), tentativas com *backoff* exponencial, estado `dead` ao esgotar tentativas, recuperação de jobs órfãos (timeout de visibilidade de 15 min) e agendamentos recorrentes. Handlers registrados em `src/worker.ts`: `jobs.cleanup`, `market.ingest`, `market.sync_schedules`, `market.aggregate`, `market.alerts`, `market.freshness_snapshot`, `credits.monthly_grant`. Os jobs são **pelo menos uma vez**: handlers precisam ser idempotentes. **Limite atual: uma única réplica do worker** (ver [DEPLOYMENT.md](DEPLOYMENT.md)); a fila não tem heartbeat, lease nem fencing (achados AF1–AF15 da auditoria S0.2, resumidos abaixo). A migration 014 (S0.2 / PR 1) já criou as colunas de lease, mas **nenhum código as lê ou grava ainda**.

**Análise aprofundada (PR 5):** `analysis.service.ts` reutiliza `eligibleFilter`/`eligibleListings`/`segmentStats` (única fonte das regras de elegibilidade, extraída de `queries.ts` sem mudar o comportamento), `buildIndicator`, `variations`, `demandView` e `countBelowBand`; o resultado é salvo em `market_analyses`. É o primeiro consumidor de créditos (`withCredits` + chave de idempotência). Exportação em CSV no mesmo serviço; PDF fica para uma fase posterior.

**Radar do estoque (PR 8):** `stock.service.ts` normaliza os veículos da loja com o mesmo adaptador/aliases da coleta interna, reutiliza `segmentStats` com `excludeStoreId` (exclui os anúncios da própria loja da base) e `buildIndicator`/`positionOf`. Sem migration nova; gratuito (não consome créditos).

**Cobertura da fonte (PR A):** `MarketSourceAdapter.coverage?: 'full' | 'sample'` (`sources/types.ts`, padrão `full`). Em `runSource` (`ingestion.service.ts`) a contagem de ausências só roda quando `exhausted && coverage === 'full'`; em `sample`, a coleta concluída fica `succeeded` com `complete = false`. Sem migration: `status` + `complete` distinguem coleta completa, amostra e parcial. Nenhuma fonte atual declara `sample`; o suporte prepara o núcleo para fontes de cobertura parcial.

**Feeds de parceiros (PR 6):** `registry.ts` ganhou adaptadores por TIPO de fonte (`registerKindAdapter`), e `PartnerFeedAdapter` serve qualquer `partner_feed` lendo as linhas preparadas do arquivo pendente. `partner-feed.service.ts` (mapeamento, análise do CSV, envio, `ingestPartnerFeed`), `feed-values.ts` (conversão de valores, pura) e `csv.ts` (leitor RFC 4180 sem dependências). Parceiros de arquivo não têm agendamento: cada envio enfileira a sua coleta pelo `runSource` comum.

## Jobs e worker — especificação S0.2 v3.4 (APROVADA, NÃO IMPLEMENTADA)

> Esta seção descreve o desenho aprovado para os PRs 2 a 7 da S0.2. **Nada aqui está implementado**, exceto o schema da migration 014; a migration 015 está aprovada (P11) e **ainda não existe**. Cada SQL é uma especificação; os testes que o comprovarão estão em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). Valores de tempo são **defaults iniciais configuráveis derivados de relações aritméticas**, não de medições de produção. A v3.4 incorpora as duas auditorias independentes (v3.2 e v3.3; rastreabilidade na seção 11).

**Identificadores usados:** AF = achado no código atual; E/EXP = experimento já executado em banco descartável; testes S0.2 **planejados** (inexistentes) têm prefixo de duas letras (TL, TR, TB, TT, TP, TW, TJ, TF, TD, TA, TO, TQ, TK, TU, TV, TG, TH, TMT, TMIG15, TREG); testes S0.1 **existentes** são citados como `S0.1-T<n>` (`tests/market-feed-*.test.ts`); P = decisão; R-* e C1–C3 = regras de parâmetros; TX1/TX2/TX3 = transações de criação da run, lote e finalização; TX-F = transação de falha por exceção. Nas matrizes, **ANT** = worker antigo (possivelmente sem posse), **NOVO** = novo dono, **MNT** = manutenção; as instruções da recuperação são **(R-a)** e **(R-b)**; o parâmetro `BATCH_TX_MAX_SECONDS` é **BT**.

### Achados que motivam a S0.2 (código em `main`, análise estática)
| # | Achado | Local |
|---|---|---|
| AF1 | Sem heartbeat; `locked_at` só é gravado no claim | `shared/jobs.ts` `claim` |
| AF2/AF4 | Recuperação só por tempo; `locked_by` (`hostname:pid`) não identifica uma execução | `recoverStale` |
| AF3 | `finish` atualiza por `id`, sem validar dono, tentativa ou status | `finish` |
| AF5 | Recuperação e schedules rodam no mesmo laço serial do handler: um job longo para a manutenção | `startWorker` |
| AF6 | Uma réplica não recupera o próprio job (efeito do AF5); o risco de execução dupla só existe com 2+ réplicas | `startWorker` |
| AF7 | `UPDATE market_ingestion_runs … WHERE id=$1` sem `status='running'` (falha, limite da fonte, finalização) | `ingestion.service.ts` linhas 196, 257, 293 |
| AF8/AF9 | Limpeza de run órfã só por `started_at` (60 min), filtrando apenas `source_id`/`status`; as 5 tentativas do job se esgotam em ~22 min | `ingestion.service.ts` linhas 69, 218 |
| AF10 | Run `succeeded` e upload `ingested` em instruções separadas | `partner-feed.service.ts` `ingestPartnerFeed` |
| AF11 | `dedupKey` único por fonte pode descartar o job de um upload novo | `partner-feed.service.ts` (enfileiramento do upload) |
| AF12 | Pool sem timeout de conexão nem de consulta; `withTransaction` devolve ao pool um cliente cujo `ROLLBACK` falhou e mascara o erro original | `db/pool.ts` |
| AF13 | Teste existente de job órfão sem campos de lease (`locked_at` antigo) precisa continuar válido | `tests/jobs.test.ts:68` |
| AF14 | Nenhum teste cobre job > 15 min, conclusão tardia ou run órfã com a fila | `tests/jobs.test.ts` |
| AF15 | Em `runSource` (fontes não arquivo), a limpeza legada é um `UPDATE` em autocommit, **fora** de qualquer transação, antes do INSERT da run. Em `claimFeedRun` (feeds de arquivo) ela roda **dentro** da transação (passa `db`) e, quando o upload não está pronto, o `return null` **confirma** a limpeza | `ingestion.service.ts` linha 218 (fora); linhas 69 e 72 (dentro, confirmada) |

### Evidência experimental (descartável, não versionada)
Todos em bancos descartáveis, isolados e já removidos; nenhum banco persistente foi tocado. Comprovam o **comportamento do PostgreSQL**, não o código do worker (que não existe), não a migration 015 (que não existe), não o `migrate` da aplicação no PostgreSQL 14 e não a operação real. "—" = não executado naquela versão.
| ID | O que comprova | PG 16.15 | PG 14.25 |
|---|---|---|---|
| E1–E9 | E1 `FOR KEY SHARE` na run não bloqueia `UPDATE` comum; E2 `FOR SHARE` bloqueia e, após `COMMIT`/`ROLLBACK` do lote, o `UPDATE` prossegue vendo/não vendo o efeito; E3 `SKIP LOCKED` pula, `NOWAIT`/`lock_timeout` → `55P03`; E4 heartbeat em `jobs` não é bloqueado por `FOR SHARE` na run nem por `FOR KEY SHARE` em `jobs`, é bloqueado por `FOR SHARE` em `jobs`; recuperação com `FOR UPDATE SKIP LOCKED` pula linhas com `KEY SHARE`/`SHARE`; E5 fence do lote espera a liberação e vê a run `failed`; E6 checagem de prazo na **mesma instrução** que espera lock aprova lease vencido, em **duas instruções** rejeita; recuperação e heartbeat concorrentes: o perdedor vê 0 linhas; E7 `FOR SHARE`+`UPDATE` da mesma linha e inversão de ordem → `40P01`; E8 `statement_timeout` → `57014`, `idle_in_transaction_session_timeout` com `SET LOCAL` encerra a sessão (`25P03`); E9 finalizador que perde para a liberação não acha a run e desfaz tudo | 20/20 | 20/20 |
| EXP2 | Revogação × lote aberto: sem índice, conclusão, falha, liberação, mudança só de `status`/`lease_token` e recuperação sem `FOR UPDATE` revogam com o lote aberto; com `SELECT … FOR UPDATE` ou com o índice `(id, status, lease_token)`, esperam; heartbeat continua livre; claim não reivindica; vários `lease_token` nulos convivem com o índice | 32/32 | 32/32 |
| EXP3 | Regravar o **mesmo** valor de `status`/`lease_token` não é alteração de chave (não espera); valor novo espera | 4/4 | 4/4 |
| EXP-R3 | Heartbeat confirmado **depois do início** da instrução (R-a) da recuperação e antes do lock: a recuperação reavalia na versão nova e não seleciona o job (controle sem heartbeat seleciona) | 2/2 | 2/2 |
| EXP-B2 | Formas do índice: completo `(id, status, lease_token)` protege; `(id) INCLUDE (status, lease_token)` **não** protege; índice parcial **não** protege; constraint `UNIQUE … DEFERRABLE` **também** protege; sem índice não protege | — | 5/5 |
| EXP-MIG14 | Arquivos SQL das migrations 001–014 aplicados, revertidos (014 → 005) e reaplicados via `psql` (não pelo `migrate` da aplicação) | — | OK |
| EXP-M9 | Revogação filtrada pelo token: worker antigo com token inválido recebe 0 linhas em ~1 ms mesmo com lote aberto do novo dono, sem alterar o job; com revogação concorrente não confirmada, espera e vê 0; dono com o próprio lote preso recebe `55P03` com job inalterado; a recuperação pula a linha enquanto o lote está aberto e a seleciona depois do fim do lote e do lease vencido além do grace (com e sem índice) | 8/8 | — |
| EXP-NQ | Dois heartbeats confirmados **durante** um lote aberto (novas versões da linha): a revogação explícita ainda recebe `55P03`, o `UPDATE` manual com o índice recebe `55P03` (sem índice conclui, como já documentado) e a recuperação pula a linha: o `FOR KEY SHARE` continua valendo nas versões novas | 6/6 | — |

Medições como "3 s de atraso de `now()`" do E6 vieram de instruções em autocommit, em que o início da transação coincide com o da instrução (ver seção 6.1).

### 1. Modelo de posse e dois caminhos de execução
- **Posse do job** = `jobs.lease_token` da reivindicação, com `status='running'`. Protege o **estado do job**. É **revogada** por qualquer transação que altere `lease_token` **ou** `status` (recuperação, conclusão, falha, liberação graceful, intervenção manual); só o claim gera token novo. **Toda revogação adquire `FOR UPDATE` na linha do job, filtrando pelo token esperado** (seção 2.2); o heartbeat não revoga.
- **Posse da run** = `market_ingestion_runs.status='running'`, mais o vínculo do caminho de execução abaixo. Protege os **dados da coleta**. É perdida quando outra transação tira a run de `running` (liberação de órfã ou limpeza legada).
- **O lock da run não protege a linha do job, e vice-versa.**

**Dois caminhos de execução (M3):**
| Caminho | Quando | Run criada com | Proteção da run (instrução 1) | Proteção do job (2)/(3) | Liberação aplicável |
|---|---|---|---|---|---|
| **J — vinculado a job S0.2** | todo `market.ingest` executado pelo worker | `job_id` e `job_lease_token` **não nulos** (invariante do código) | `status='running' AND job_id=$job AND job_lease_token=$tok` (`$tok` nunca nulo) | sim | por perda de posse (`lease_lost`), seção 8 |
| **D — direto/legado, sem job** | chamadas diretas de `runSource`/`claimFeedRun` (testes e código anterior à S0.2) e runs criadas antes da S0.2 | `job_id` e `job_lease_token` **nulos** | `status='running' AND job_id IS NULL` | **não há** (não existe job) | **só** a regra legada de 60 min (`stale`), seção 8 |

- **Invariante `job_id` × `job_lease_token`:** depende **só do código** (não há constraint no banco; a 014 criou as colunas sem CHECK). Combinações:
  | `job_id` | `job_lease_token` | Situação | Tratamento |
  |---|---|---|---|
  | não nulo | não nulo | caminho J válido | fence J; liberação (a) |
  | nulo | nulo | caminho D válido | fence D; limpeza (b) de 60 min |
  | não nulo | nulo | **inconsistente** (defeito) | o fence J não a aceita (`job_lease_token=$tok` dá nulo) e o fence D também não (`job_id IS NULL` falso): nenhum lote grava; a liberação (a) a libera como `lease_lost` (`j.lease_token=r.job_lease_token` dá nulo e o `NOT EXISTS` é verdadeiro). Seguro |
  | nulo | não nulo | **inconsistente** (defeito) | tratada como caminho D: o token é ignorado, só a limpeza (b) se aplica. Seguro, mas anômala |
  O teste TO6 verifica que o código nunca cria combinações inconsistentes; uma CHECK no banco fica como decisão futura, fora deste escopo.
- O caminho é escolhido pela presença do contexto do job (`ctx`): com `ctx`, sempre J e o token é obrigatório; sem `ctx`, sempre D. Uma run do caminho J **nunca** é aceita pelo fence D e vice-versa, porque os predicados se excluem (`job_id IS NULL` × `job_id=$job`). **O fence J não é enfraquecido:** não se compara token com `NULL` nem se usa `IS NOT DISTINCT FROM` no caminho J.
- A exclusão entre execuções concorrentes vale nos dois caminhos: lock da fonte (S) na TX1 e índice parcial `market_runs_one_running_uq` (uma run `running` por fonte).
- Em produção, o worker usa sempre o caminho J; um teste garante que o handler `market.ingest` passa o `ctx`.

### 2. Ordem global de locks
**S** (`market_sources`) **< R** (`market_ingestion_runs`) **< J** (`jobs`) **< U** (`market_feed_uploads`) **< F** (`market_feed_rows`) **< L** (`market_listings` e demais tabelas de anúncio). A ordem vale para **locks em linhas existentes**. Um `INSERT` de linha nova não pode ser esperado por outra transação, exceto pela verificação de unicidade de `market_runs_one_running_uq`, e essa disputa é serializada pelo lock de S na TX1; por isso o `INSERT` da run pode vir depois de U.

| Transação | Locks na ordem | Modo |
|---|---|---|
| `uploadFeed` (API) | S → U → F | S `FOR NO KEY UPDATE`; lê R sem lock |
| Limpeza/liberação da fonte antes da TX1 (só fontes não arquivo; seção 3.1) | R | R `FOR UPDATE` (órfãs e legadas), transação própria |
| TX1 criação da run (todas as fontes; as não arquivo passam a tomar S) | S → R → J → U → (INSERT de R) | S `NO KEY UPDATE`; R `FOR UPDATE` (órfãs e legadas, só feeds de arquivo); J `FOR KEY SHARE` (próprio job, caminho J); U `FOR UPDATE` (arquivo) |
| TX2 lote | R → J → L | R `FOR SHARE`; J `FOR KEY SHARE` (caminho J); escritas em L |
| TX3 finalização | R → J → U → F → L → (UPDATE de R já travado) | R `FOR NO KEY UPDATE`; J `FOR KEY SHARE` (caminho J); U CAS; F `DELETE`; L ausências |
| TX-F (falha por exceção, abort, `shutdown`, `lease_lost`) e encerramento da run no SIGTERM | R → J | R `FOR NO KEY UPDATE` + CAS; J `FOR KEY SHARE` (caminho J) |
| Métricas da run (fora da TX3) | J | J `FOR KEY SHARE` + INSERT em `market_run_metrics` |
| Liberação de órfãs e limpeza legada (manutenção) | R | R `FOR UPDATE SKIP LOCKED`; lê J sem lock |
| Heartbeat | J (uma linha) | `UPDATE` sem alterar `status`/`lease_token` (= `FOR NO KEY UPDATE`) com CAS |
| Conclusão, falha, liberação graceful (revogações voluntárias) | J (uma linha) | `SELECT … WHERE id AND lease_token AND status='running' FOR UPDATE` e depois `UPDATE` com CAS, na mesma transação, `lock_timeout` 5 s |
| Claim | J (linhas `queued`) | `FOR UPDATE SKIP LOCKED` |
| Recuperação | J (várias, `running`) | `FOR UPDATE SKIP LOCKED` |
| Schedules | `job_schedules` → INSERT em J | `FOR UPDATE SKIP LOCKED` |

**Locks implícitos de FK** (inserir em L trava S e R em `FOR KEY SHARE`; F trava U) ficam fora da ordem, mas `FOR KEY SHARE` só conflita com `FOR UPDATE`, e nenhuma transação toma `FOR UPDATE` em S (ninguém apaga fontes) nem espera em R enquanto segura L.

**Por que não há ciclo envolvendo J:** o único modo que conflita com `FOR KEY SHARE` é `FOR UPDATE`, tomado apenas por **transações de revogação**, que **só tocam a linha (ou linhas) de J e não seguram nenhum outro lock**: a recuperação e o claim com `SKIP LOCKED`, e a conclusão, a falha e a liberação com espera limitada por `lock_timeout`. Uma transação de dados só espera em J se uma revogação já **detém** o `FOR UPDATE`, e quem já o detém não espera mais nada. Uma revogação que **espera** o lote ainda não detém nada que o lote precise. O heartbeat espera no máximo uma revogação em andamento (`lock_timeout` 2 s).

**Único ciclo possível:** inversão de ordem entre linhas de **L** de fontes diferentes (`assignGroup` atualiza anúncios de outras fontes; E7 comprova o mecanismo, não a incidência). Tratamento na seção 3.4. Regra adicional: **nenhuma transação segura `FOR SHARE` numa linha e depois a atualiza** (E7: o upgrade gera deadlock); o lote nunca atualiza a própria run.

### 2.1 Matriz de concorrência
ANT = worker antigo (possivelmente sem posse), NOVO = novo dono, MNT = manutenção. "Espera" = uma transação aguarda o lock da outra. Na coluna de evidência, **E#/EXP** são experimentos já executados; os IDs **T…** são testes planejados ([TEST_STRATEGY.md](TEST_STRATEGY.md#catálogo-por-pr)).

| # | Operações concorrentes | Locks em disputa | Quem espera | Resultado esperado | Deadlock / tratamento | Evidência |
|---|---|---|---|---|---|---|
| 1 | TX2(ANT) × heartbeat(ANT) | R `SHARE` + J `KEY SHARE` × J `NO KEY UPDATE` | ninguém (compatíveis) | lote e renovação prosseguem | — | E4, EXP-NQ; TJ1 |
| 2 | TX2(ANT) × recuperação(MNT) | J `KEY SHARE` × J `FOR UPDATE SKIP LOCKED` | ninguém: MNT pula | job não é recuperado com o lote aberto; recupera após o fim (≤ 75 s, C2) | — | E4; TJ2 |
| 3 | recuperação(MNT) × heartbeat(ANT) | J `FOR UPDATE` × J `NO KEY UPDATE` | heartbeat (≤ 2 s) | se MNT recuperou: heartbeat 0 linhas, ANT aborta; senão ANT renova | MNT nunca espera | E6, EXP-R3; TR3 |
| 4 | recuperação × recuperação (réplicas) | J `FOR UPDATE SKIP LOCKED` | ninguém | conjuntos disjuntos | — | TR5 |
| 5 | recuperação(MNT) × claim(NOVO) | J `FOR UPDATE SKIP LOCKED` (`running` × `queued`) | ninguém | NOVO só reivindica após o commit de MNT | — | TL1 |
| 6 | conclusão/falha tardia(ANT) × job já de NOVO | `SELECT … AND lease_token=$tokANT … FOR UPDATE` | ninguém | **0 linhas imediatamente** (o token não confere); ANT não espera o lote de NOVO nem altera o job | — | TJ8, TL4 |
| 7 | liberação graceful(ANT) × recuperação(MNT) | J `FOR UPDATE` (ambos) | a liberação espera a recuperação (ms) ou a recuperação pula | quem perde vê 0 linhas | — | TL4 |
| 6a | TX2 do próprio dono aberto × conclusão/falha do mesmo dono (**só existe por defeito**: no fluxo normal o handler fecha todas as transações de dados antes de concluir o job) | J `KEY SHARE` × J `FOR UPDATE` | conclusão/falha | revogação só confirma **depois** do commit/rollback do lote; uma transação de dados aberta depois disso (também só por defeito) falha em (2) | `lock_timeout` 5 s → `55P03` → até 3 tentativas, depois desiste (seção 5.1) | EXP2; TJ3, TJ4, TJ9 |
| 6b | TX2 do próprio dono aberto × liberação graceful do mesmo dono (só por defeito ou no SIGTERM antes do fim do lote) | idem | liberação | idem | idem | EXP2; TJ5 |
| 6c | TX2(ANT) aberto × mudança de `status`/`lease_token` sem `FOR UPDATE` (manual, código fora do padrão) | J `KEY SHARE` × `FOR UPDATE` implícito (com 015) / `FOR NO KEY UPDATE` (sem 015) | com 015: a mudança; sem 015: ninguém (**inseguro**) | com 015: só confirma após o lote | migration 015 (P11) | EXP2; TJ6a, TJ6b |
| 6d | TX2(ANT) aberto × claim | claim só seleciona `queued` com `FOR UPDATE SKIP LOCKED` | ninguém | job `running` não é candidato; mesmo forçado a `queued`, o claim pula a linha travada | — | EXP2; TJ7 |
| 8 | TX2(ANT) × liberação de órfã | R `SHARE` × R `FOR UPDATE` | liberação (manutenção: pula; TX1: ≤ 5 s → `55P03` → 409 e retry com backoff) | run liberada só após o fim do lote | — | E3; TF3 |
| 9 | liberação de órfã × TX2(ANT), liberação primeiro | R `FOR UPDATE` × R `SHARE` | lote (≤ 5 s) | instrução (1) devolve 0 linhas → `LeaseLostError`, nada gravado; se o lock não sair em 5 s → `55P03` (seção 3.4) | — | E5; TF4 |
| 10 | TX2-D (lote de run legada, `job_id IS NULL`) × limpeza legada (60 min) | R `SHARE` × R `FOR UPDATE` | limpeza | limpeza só após o fim do lote; a run legada é marcada `stale` depois | — | E2; TF3, TO2 |
| 10a | TX2-J (run S0.2 viva, `job_id` não nulo, > 60 min) × limpeza legada | — | ninguém | **a limpeza legada não seleciona a run** (`job_id IS NULL` no predicado); ela só pode ser liberada por perda de posse | — | TO4 |
| 11 | TX3(ANT) × liberação de órfã | R `NO KEY UPDATE` × R `FOR UPDATE` | quem chegar depois | liberação primeiro: TX3 não acha a run e desfaz tudo; TX3 primeiro: run terminal, liberação não a seleciona | — | E9; TA2 |
| 12 | TX1(NOVO) × TX2(ANT), mesma fonte | S + R `FOR UPDATE` × R `SHARE`; J `KEY SHARE` × J `KEY SHARE` | TX1 de NOVO espera R | ANT falha em (2) (token trocado) e faz rollback; NOVO libera a run de ANT e cria a sua | sem ciclo: `KEY SHARE` × `KEY SHARE` são compatíveis | TK1 |
| 13 | TX1 × TX1, mesma fonte | S `NO KEY UPDATE` | a segunda | serializadas; a segunda vê run `running` → 409 | — | S0.1-T24 (`market-feed-concurrency.test.ts`) |
| 14 | TX1 × `uploadFeed` | S `NO KEY UPDATE` | a segunda | serializadas (S0.1) | — | S0.1 |
| 15 | TX3(ANT) × `uploadFeed` | `uploadFeed` lê R sem lock | ninguém | upload recebe 409 enquanto a run está `running`; depois do commit da TX3 não há upload `ready` de ANT | — | TA1 |
| 16 | TX2 × TX2 da mesma run | — | — | impossível: o dono é sequencial | — | — |
| 17 | TX2/TX3 de fontes diferentes (grupos de duplicados) | linhas de L em ordem inversa | ambas | **deadlock possível** | `40P01` → rollback da vítima → refeita até 3 vezes (seção 3.4) | E7; TD1 |
| 18 | TX2(ANT) × `UPDATE` da própria run na mesma transação | upgrade `SHARE` → `NO KEY UPDATE` | — | **proibido** (deadlock com outro portador de `SHARE`) | regra de projeto | E7; TF7 |
| 19 | `jobs.cleanup` × conclusão tardia | `DELETE` só em `succeeded`/`dead` antigos × CAS em `running` | ninguém | linhas disjuntas | — | — |
| 20 | schedules × schedules (réplicas) | `job_schedules` `FOR UPDATE SKIP LOCKED` | ninguém | um enfileiramento por janela | — | TMT2 |

### 2.2 Revogação da posse do job
`FOR KEY SHARE` só conflita com `FOR UPDATE`. Proteger o lote contra a recuperação **não** o protege contra as outras operações: um `UPDATE` que altera só colunas não-chave pega `FOR NO KEY UPDATE` e passa (EXP2). Por isso **toda revogação pega `FOR UPDATE`**, em duas camadas obrigatórias e independentes:
- **Primeira camada, explícita no código (PR 2):** conclusão, falha e liberação graceful executam `SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE` antes do `UPDATE`, na mesma transação, com `lock_timeout` 5 s. A recuperação usa `FOR UPDATE SKIP LOCKED`; o claim só atua sobre `queued` com `FOR UPDATE SKIP LOCKED`.
- **Segunda camada, estrutural (P11, migration 015 no PR 2; ainda NÃO criada):** índice `jobs_ownership_key_uq`. Cobre o que o código não alcança (SQL manual, código futuro fora do padrão). O índice **não substitui** a primeira camada.

#### 2.2.1 Definição e finalidade do índice `jobs_ownership_key_uq`: locking, não unicidade
**Definição exata:**
```sql
SET LOCAL lock_timeout = '5s';   -- dentro da transação da migration (seção 10)
CREATE UNIQUE INDEX jobs_ownership_key_uq ON jobs USING btree (id, status, lease_token);
```
- **Proibido:** `INCLUDE` (colunas incluídas não são colunas-chave; EXP-B2 provou que `(id) INCLUDE (status, lease_token)` não protege), cláusula `WHERE` (índice parcial não protege, EXP-B2), expressões e `NULLS NOT DISTINCT` (opção do PostgreSQL 15+). Também não deve ser criado como constraint: um índice simples tem uma única definição verificável. **Isso é escolha de projeto, não requisito do PostgreSQL:** EXP-B2 mostrou que uma constraint `UNIQUE … DEFERRABLE` sobre as mesmas colunas **também** torna as colunas chave (a v3.2 dizia o contrário; corrigido).
- **Não existe regra de unicidade funcional nova.** `id` já é chave primária, então a tupla é única por construção e o índice **nunca rejeita** uma linha nem produz `23505`. `lease_token` nulo pode repetir (comportamento padrão `NULLS DISTINCT`).
- **Finalidade única:** com o índice, `status` e `lease_token` passam a ser colunas-chave para o PostgreSQL, e todo `UPDATE` que **altere o valor** de uma delas pega `FOR UPDATE` em vez de `FOR NO KEY UPDATE`. `FOR UPDATE` conflita com o `FOR KEY SHARE` do lote, então a alteração espera o lote terminar. Regravar o mesmo valor não é alteração de chave (EXP3). Comportamento comprovado em experimento descartável: EXP2 em PostgreSQL 14.25 e 16.15; as formas do índice (EXP-B2) **só no 14.25**; em ambos, com o índice criado à mão. **A migration 015 em si não existe nem foi testada**, e nada disso é teste da aplicação.
- **Verificação da definição** (teste TMIG15 e conferência pós-deploy), em `pg_index`: `indisunique = true`, `indnkeyatts = 3` e `indnatts = 3` (sem `INCLUDE`), `indkey` = colunas `id`, `status`, `lease_token` nessa ordem, `indpred IS NULL`, `indexprs IS NULL`, `indisvalid = true`, nenhuma linha em `pg_constraint` para o índice; em PostgreSQL 15+, também `indnullsnotdistinct = false` (a coluna não existe no 14).
- **Custo:** uma entrada de índice por job e manutenção a cada `UPDATE` de `status`/`lease_token`. Essas atualizações já não eram HOT (`status` está no predicado de `jobs_ready_idx` e `lease_expires_at` em `jobs_lease_expiry_idx`), então não há perda de HOT nova. A tabela é pequena (limpeza de 14 dias).

#### 2.2.2 Interação do índice com cada operação
| Operação | Altera `status`/`lease_token`? | Lock na linha com a 015 | Efeito do índice |
|---|---|---|---|
| Heartbeat | **não** (só `locked_at`, `lease_expires_at`) | `FOR NO KEY UPDATE` | **nenhum**: continua compatível com o `FOR KEY SHARE` do lote (EXP2, com e sem índice). Um heartbeat que, por defeito, alterasse `status`/`lease_token` passaria a esperar o lote, o que TJ1 detecta |
| Claim | sim (`queued` → `running`, token novo) | `FOR UPDATE` (já pego pelo `SKIP LOCKED`) | nenhum efeito novo; linhas `running` não são candidatas |
| Recuperação (R-a)+(R-b) | sim (`running` → `queued`/`dead`, token `NULL`) | `FOR UPDATE` (já pego em R-a) | nenhum efeito novo; uma recuperação escrita sem o passo R-a **passaria a esperar** o lote em vez de revogar com ele aberto |
| Conclusão, falha | sim | `FOR UPDATE` explícito **e** implícito | o explícito continua obrigatório; o implícito é a segunda camada |
| Liberação graceful | sim | idem | idem |
| `UPDATE` manual ou fora do padrão | sim | `FOR UPDATE` implícito | **o caso que só o índice cobre**: espera o lote |
| `jobs.cleanup` (`DELETE`) | — | `FOR UPDATE` (sempre, por ser `DELETE`) | nenhum; só apaga `succeeded`/`dead` |
| `enqueue` (`INSERT`) | — | — | verificação de unicidade trivial, nunca conflita |

#### 2.2.3 Matriz por operação
| Operação | SQL (resumo) | Lock adquirido | Mantido até | × `KEY SHARE` do lote | × `FOR SHARE` (proibido em J) | Com o lote aberto | Timeout / rollback / deadlock |
|---|---|---|---|---|---|---|---|
| Heartbeat | `UPDATE … SET locked_at, lease_expires_at WHERE id AND lease_token AND status='running'` | `FOR NO KEY UPDATE` | fim da instrução | compatível | conflita | prossegue (renova) | `lock_timeout` 2 s, timeout 10 s; falha conta para o auto-fence |
| Conclusão / falha / liberação | `SELECT … WHERE id AND lease_token AND status='running' FOR UPDATE` + `UPDATE` com CAS | `FOR UPDATE` | `COMMIT` | **conflita**: espera (só se o token for do próprio dono) | conflita | espera o fim do lote; depois CAS 1 linha | seção 5.1: 0 linhas = posse perdida, sem retry; `55P03` = até 3 tentativas, depois desiste |
| Mudança fora do padrão | `UPDATE jobs SET status=…` | com 015: `FOR UPDATE` implícito; sem 015: `FOR NO KEY UPDATE` | fim da transação | com 015: conflita; sem 015: compatível (**inseguro**) | conflita | com 015: espera; sem 015: revoga com o lote aberto | **proibida operacionalmente** em jobs `running`, mesmo com a 015 |
| Recuperação (R-a) | `SELECT … FOR UPDATE SKIP LOCKED` | `FOR UPDATE` nas linhas obtidas | `COMMIT` | conflita: pula a linha | conflita | não recupera; tenta no ciclo seguinte | nunca espera |
| Recuperação (R-b) | `UPDATE … WHERE id=ANY($ids) AND <vencido com clock_timestamp()>` | já detém `FOR UPDATE` | `COMMIT` | — | — | — | `statement_timeout` 10 s |
| Novo claim | `UPDATE … WHERE id=(SELECT … status='queued' … FOR UPDATE SKIP LOCKED)` | `FOR UPDATE` na linha `queued` | fim da instrução | conflita: pula | conflita | job `running` não é candidato | nunca espera |
| Liberação de órfã / limpeza legada | `SELECT … FOR UPDATE [SKIP LOCKED]` em R | `FOR UPDATE` em R | `COMMIT` | (R) conflita com `FOR SHARE` do lote | — | espera/pula o lote | TX1: `lock_timeout` 5 s → `55P03` → 409 |

**Ordem global:** as revogações passam de `FOR NO KEY UPDATE` para `FOR UPDATE` em J, mas só tocam J e não adquirem nenhum outro lock depois; a ordem não muda. **`market_ingestion_runs.job_id` continua sem FK** (decisão da 014): uma FK faria cada INSERT de run pegar `KEY SHARE` implícito em J e criaria dependência da limpeza de 14 dias.

### 3. Protocolo das transações de dados
#### 3.1 TX1 — criação da run (corrigida na v3.3, M2; diagnóstico corrigido na v3.4, N-A)
**Comportamento atual da limpeza legada (fato, `ingestion.service.ts`):**
- **Feeds de arquivo (`claimFeedRun`, linhas 66–72):** a limpeza de 60 min roda **dentro** da transação (passa `db`), depois do lock da fonte. Se o upload não está pronto, a função faz `return null` (linha 72): retorno normal, `withTransaction` faz **COMMIT** e a limpeza **é confirmada**. Se há run `running`, lança 409 e a limpeza é desfeita junto com o resto.
- **Fontes não arquivo (`runSource`, linha 218):** a limpeza é um `UPDATE` em autocommit, **fora** de qualquer transação, antes do INSERT da run; fica confirmada qualquer que seja o resultado seguinte.

**Comportamento especificado (v3.4), preservando essa semântica em cada caminho:**
```sql
-- (L) Fontes NÃO arquivo: limpeza/liberação da fonte em transação PRÓPRIA, antes da TX1 (como hoje: confirmada independentemente da TX1)
BEGIN; SET LOCAL lock_timeout='5s';
SELECT id FROM market_ingestion_runs WHERE status='running' AND source_id=$src FOR UPDATE;   -- 55P03 => ROLLBACK da limpeza; segue para a TX1
-- regras (a) e (b) da seção 8, restritas a $src
COMMIT;

-- TX1 (todas as fontes)
BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';
SELECT id FROM market_sources WHERE id=$src FOR NO KEY UPDATE;                                 -- S
-- feeds de arquivo: regras (a) e (b) da seção 8, restritas a $src, DENTRO desta transação (como hoje para a limpeza legada)
-- existe run 'running' na fonte?  => lança 409 => ROLLBACK (desfaz também a limpeza, como hoje)
-- caminho J: SELECT 1 FROM jobs WHERE id=$job AND lease_token=$tok AND status='running' FOR KEY SHARE;   -- 0 => LeaseLostError => ROLLBACK
--            SELECT 1 FROM jobs WHERE id=$job AND lease_expires_at > clock_timestamp();                   -- 0 => LeaseLostError => ROLLBACK
-- feeds de arquivo: SELECT as_of … FROM market_feed_uploads WHERE id=$upload AND source_id=$src AND status='ready' FOR UPDATE;
--    0 linhas (upload não elegível) => RETORNO NORMAL com null => COMMIT (ver abaixo)
-- marca d'água, regressive, prior_reference (como no S0.1)
INSERT INTO market_ingestion_runs (source_id, source_as_of, feed_upload_id, job_id, job_lease_token) VALUES (…);  -- caminho D: job_id e token NULL
UPDATE market_feed_uploads SET run_id=$run, regressive=$r, prior_reference=$p WHERE id=$upload;
COMMIT;
```
- **Upload não elegível** (substituído, já processado, de outra fonte): como o upload é conferido **antes** do INSERT, nesse ponto a transação só fez a limpeza/liberação da fonte (escritas válidas por si mesmas) e leituras/locks. O **retorno normal com `null`** confirma **apenas** essa limpeza, que é a semântica atual de `claimFeedRun`; **nenhuma run é criada**. Regra que torna isso seguro: **nenhuma escrita além da limpeza/liberação pode preceder a conferência do upload** (verificado pelo teste TO5 e pela mutação correspondente). O contrato `null` de `claimFeedRun` (teste existente S0.1-T31, `market-feed-temporal.test.ts:259`) é preservado.
- **Mudança em relação à v3.3:** a v3.3 especificava `UploadNotClaimableError` com ROLLBACK para esse caso, com base na premissa falsa de que a limpeza de `claimFeedRun` rodava fora da transação (N1). Isso desfaria uma limpeza que hoje é confirmada. Com a ordem atual (upload antes do INSERT), não há estado parcial a desfazer; a v3.4 volta à semântica atual.
- **Exceções** (409, `LeaseLostError`, `55P03`, `57014`): `withTransaction` faz ROLLBACK de tudo, inclusive da limpeza feita dentro da TX1 (como hoje no 409); a manutenção refaz a liberação depois. Nenhuma saída por exceção confirma estado.
- **Ordem:** os locks em linhas existentes seguem S → R → J → U; o `INSERT` da run vem depois de U, o que é permitido (seção 2).
- **Mudanças de comportamento que permanecem (justificadas):** (1) a limpeza legada passa a ter o predicado `job_id IS NULL` (M1) e a pegar `FOR UPDATE` antes de alterar (protocolo de locks da run); (2) a liberação por perda de posse, regra (a), é nova; (3) nas fontes não arquivo, a limpeza continua fora da TX1, agora numa transação própria em vez de autocommit, para poder pegar o lock; (4) as fontes não arquivo passam a tomar o lock de S na TX1, o que serializa a criação de run por fonte (hoje só o índice parcial serializa) e faz a disputa resultar em 409 antes do INSERT.

#### 3.2 TX2 — lote
```sql
BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';
-- (1) posse da run, caminho J:
SELECT r.id FROM market_ingestion_runs r WHERE r.id=$run AND r.status='running' AND r.job_id=$job AND r.job_lease_token=$tok FOR SHARE OF r;
--     caminho D:  ... WHERE r.id=$run AND r.status='running' AND r.job_id IS NULL FOR SHARE OF r;
--     0 linhas => LeaseLostError, ROLLBACK
-- (2) posse do job (só caminho J): fixa o token até o COMMIT; a recuperação pula esta linha (E4)
SELECT 1 FROM jobs WHERE id=$job AND lease_token=$tok AND status='running' FOR KEY SHARE;    -- 0 => LeaseLostError
-- (3) prazo do lease (só caminho J), numa instrução que não espera lock (E6)
SELECT 1 FROM jobs WHERE id=$job AND lease_expires_at > clock_timestamp();                    -- 0 => LeaseLostError (auto-fence)
-- escrita do lote (processBatch), verificando ctx.signal e o prazo total da transação antes de cada item
COMMIT;
```
- **Por que `FOR SHARE` em (1):** a finalização, a falha e a limpeza legada da run são `UPDATE` comuns (`FOR NO KEY UPDATE`). `FOR KEY SHARE` não conflita com esse modo (E1); `FOR SHARE` conflita e força a espera (E2), sem depender de quem finaliza pedir `FOR UPDATE`.
- **Compatibilidade com heartbeat:** (1) trava a linha da **run**; (2) usa `FOR KEY SHARE` na linha do **job**, compatível com o `UPDATE` do heartbeat (E4). `FOR SHARE` em `jobs` é proibido.
- **Commit:** efeitos visíveis; quem esperava (finalização, liberação, limpeza) prossegue e enxerga o lote. **Rollback** (erro, `LeaseLostError`, timeout, abort): nenhum efeito.

#### 3.3 TX3 — finalização atômica (P3)
```sql
BEGIN;  -- mesmos SET LOCAL
SELECT id FROM market_ingestion_runs WHERE id=$run AND status='running' AND job_id=$job AND job_lease_token=$tok FOR NO KEY UPDATE;  -- caminho D: AND job_id IS NULL; 0 => rollback
SELECT 1 FROM jobs WHERE id=$job AND lease_token=$tok AND status='running' FOR KEY SHARE;   -- só caminho J; 0 => rollback
-- arquivo, coleta bem-sucedida:
UPDATE market_feed_uploads SET status='ingested', ingested_at=clock_timestamp() WHERE id=$upload AND status='ready' AND run_id=$run;  -- 1 linha obrigatória
-- arquivo, desfecho de negócio não 'succeeded' (all_rejected, empty_response, page_limit, rate_limited; seção 3.5):
UPDATE market_feed_uploads SET status='failed', error_message=$msg WHERE id=$upload AND status='ready' AND run_id=$run;               -- 1 linha obrigatória; ingested_at NÃO é gravado (como hoje)
DELETE FROM market_feed_rows WHERE upload_id=$upload;                                                                                  -- só após o CAS do upload
-- ausências (missed_runs/availability), quando a coleta é completa: mesmo SQL de hoje
UPDATE market_ingestion_runs SET status=$status, complete=$complete, finished_at=clock_timestamp(), error_code=$code, …
 WHERE id=$run AND status='running' AND job_id=$job AND job_lease_token=$tok;                                                            -- caminho D: AND job_id IS NULL; 1 linha obrigatória
COMMIT;
```
- **Prazo do lease na TX3 (B4):** a TX3 **não verifica** `lease_expires_at`. Ela exige o token (posse) e fixa a linha do job com `FOR KEY SHARE`, de modo que ninguém pode revogar durante a finalização; concluir um trabalho cujo lease venceu sem que ninguém tenha assumido é legítimo (mesma regra do `finish`). O mesmo vale para as métricas da run. Só TX1 e TX2 verificam o prazo.
- A marca d'água (`MAX(source_as_of)` de runs `succeeded`) só avança por esse CAS. Desfechos de negócio não `succeeded` (`all_rejected`, `empty_response`, `page_limit`, `rate_limited`) usam a mesma TX3 com status `failed`/`partial` e marcam o upload `failed`; **exceções, abort, `shutdown` e `lease_lost` não usam a TX3**: vão para a TX-F e deixam o upload `ready` (seção 3.5). Não existe mais estado "run `succeeded` com upload `ready`" (fecha AF10; o reprocessamento idempotente continua coberto pelo teste existente S0.1-T29, `market-feed-temporal.test.ts:235`, que não testa esse estado).
- **Métricas da run:** continuam **fora** da transação da coleta (decisão S0 preservada) e nunca lançam; no caminho J, passam a ser gravadas numa transação própria que primeiro executa (2); sem posse, nada é gravado e a run fica sem métrica (semântica S0: "não medida").

#### 3.4 Erros transitórios nas transações de dados (v3.4: `55P03` em todos os pontos, N-E/B7)
Regra geral: **nenhum timeout autoriza liberar posse nem alterar o job de outro dono.** Toda nova tentativa reexecuta o fence desde (1); se a posse tiver sido perdida, o fence devolve 0 linhas (`LeaseLostError`). As tentativas são **limitadas**: no máximo **3 novas tentativas por transação**, somando `40P01` e `55P03`, com jitter. Esgotadas, a coleta segue o caminho de falha por exceção (TX-F, seção 3.5): run `failed` com `error_code='error'`, upload `ready`, linhas brutas preservadas, job pela política de falha.

| Erro | Onde | Tratamento |
|---|---|---|
| `40P01` (deadlock) | TX2, TX3 | rollback; nova tentativa da transação inteira, restaurando o estado em memória (contadores `c` **e** estado de `RunProbe` do lote) |
| `55P03` | TX2 instrução (1) (espera por liberação, limpeza ou finalização concorrente da mesma run) | rollback; nova tentativa; se a run foi liberada, (1) devolve 0 linhas → `LeaseLostError` |
| `55P03` | TX2 instrução (2) (só ocorre se uma revogação detém `FOR UPDATE` na linha do job, o que dura milissegundos) | rollback; nova tentativa; se a revogação trocou o token, (2) devolve 0 → `LeaseLostError` |
| `55P03` | TX2, escritas em L (linhas de outra fonte disputadas por `assignGroup`) | rollback; nova tentativa da transação inteira |
| `55P03` | TX3 (espera em R por liberação, em U ou em L) | rollback (nada da finalização é confirmado); nova tentativa; esgotadas, TX-F. Se a TX-F também não conseguir o lock da run, a run fica `running`; o job falha pela revogação normal e, sem dono, a run é liberada depois pela regra (a) (`lease_lost`) |
| `55P03` | TX1 | rollback; 409; o job segue a política de falha (backoff) |
| `55P03` | limpeza (L) das fontes não arquivo | rollback só da limpeza; segue para a TX1 (que verá a run `running`, se houver, e devolverá 409) |
| `40001` | — | **não ocorre em READ COMMITTED** (nível usado em todas as transações); não é caso esperado |
| `57014`, `TxDeadlineExceeded` | TX1, TX2, TX3 | rollback; TX1: a coleta não começa; TX2/TX3: TX-F |

#### 3.5 Classificação dos desfechos da coleta (v3.4, N-C)
O código atual (`ingestion.service.ts:255–296`, `partner-feed.service.ts:172–186`) distingue **resultado de negócio** (o `runSource` **retorna** um status diferente de `succeeded`) de **exceção** (o `runSource` chama `fail()` e **relança**). A S0.2 preserva essa distinção e acrescenta os desfechos novos (abort, `shutdown`, `lease_lost`):

| Desfecho | Como surge | Run | Upload (feed de arquivo) | Linhas brutas | Transação |
|---|---|---|---|---|---|
| sucesso | percorreu a fonte | `succeeded` | `ingested` (+ `ingested_at`) | apagadas | TX3 |
| `all_rejected` | resultado de negócio | `failed` | **`failed`** | apagadas | TX3 |
| `empty_response` | resultado de negócio | `failed` | **`failed`** | apagadas | TX3 |
| `page_limit` | resultado de negócio | `partial` | **`failed`** | apagadas | TX3 |
| `rate_limited` | resultado de negócio (com novo job de retry, como hoje) | `partial` | **`failed`** | apagadas | TX3 (+ `enqueue` só se o CAS da run afetar 1 linha) |
| exceção (`error`, `unavailable`, `TxDeadlineExceeded`, tentativas esgotadas) | `runSource` lança | `failed` com o código | **permanece `ready`** (retry) | **preservadas** | TX-F |
| abort por `ctx.signal` (auto-fence) | o handler para na fronteira de instrução | `failed`, `error_code='lease_lost'` | **permanece `ready`** | **preservadas** | TX-F |
| `shutdown` (SIGTERM) | abort por encerramento | `failed`, `error_code='shutdown'` | **permanece `ready`** | **preservadas** | TX-F (passo 5 da seção 9) |
| `lease_lost` detectado num fence (0 linhas) | `LeaseLostError` | `failed`, `error_code='lease_lost'` **só se o CAS ainda passar**; se a run já foi liberada por outro, nada é escrito | **permanece `ready`** | **preservadas** | TX-F |

```sql
-- TX-F: falha por exceção, abort, shutdown ou lease_lost (nunca toca o upload nem as linhas brutas)
BEGIN; SET LOCAL lock_timeout='5s';
UPDATE market_ingestion_runs SET status='failed', finished_at=clock_timestamp(), error_code=$code, error_message=$msg, <contadores>
 WHERE id=$run AND status='running' AND job_id=$job AND job_lease_token=$tok;   -- caminho D: AND job_id IS NULL; 0 linhas = run já não é deste dono: nada a fazer
-- caminho J: SELECT 1 FROM jobs WHERE id=$job AND lease_token=$tok AND status='running' FOR KEY SHARE;  (0 => ROLLBACK: não escreve sem posse)
COMMIT;
```
- **Abort (`ctx.signal`) e `shutdown` não passam pelo `fail()` genérico** do `catch` atual de `runSource`: o handler identifica o motivo do abort e vai direto à TX-F com o código próprio, para que nenhum caminho de abort marque o upload `failed` nem grave `error` no lugar de `shutdown`/`lease_lost`. Isso resolve o conflito com o passo 5 do SIGTERM (seção 9), que usa a mesma TX-F.
- A ordem dos locks na TX-F é R → J (a mesma da TX2/TX3, seção 2).
- Toda transação que marca o upload `failed` é a TX3; nenhuma outra toca o upload depois da TX1.

### 4. Teorema: o worker antigo não produz efeitos após a perda efetiva da posse (caminho J)
Seja ANT o worker antigo, `t_J` o commit que tira o token de ANT da linha do job e `t_R` o commit que tira a run de ANT de `running`.
1. **`t_J` não ocorre dentro de uma transação de dados aberta de ANT:** TX1/TX2/TX3 seguram `FOR KEY SHARE` em J de (2) até o fim, e **toda** transação que revoga precisa de `FOR UPDATE` em J: recuperação e claim com `SKIP LOCKED` (pulam a linha, E4), conclusão, falha e liberação com `SELECT … FOR UPDATE` explícito (esperam o fim do lote, EXP2) e, com a 015, qualquer outro `UPDATE` dessas colunas. Se a revogação confirmou antes de (2), (2) devolve 0 linhas e a transação faz rollback (EXP2). **Com a 015 aplicada, a garantia vale também para SQL manual; sem ela, vale só para o código que segue o padrão.**
2. **`t_R` não ocorre dentro de TX2/TX3 abertas de ANT:** `FOR SHARE`/`FOR NO KEY UPDATE` em R conflitam com o `FOR UPDATE` da liberação (E2, E5, E9). A limpeza legada não alcança runs do caminho J (`job_id IS NULL`).
3. **Depois de `t_J`**, toda TX1/TX2/TX3 de ANT falha em (2); toda conclusão, falha ou liberação de ANT devolve 0 linhas já no `SELECT … FOR UPDATE` (token não confere) e todo heartbeat de ANT afeta 0 linhas; métricas também falham em (2). **Depois de `t_R`**, toda TX2/TX3 de ANT falha em (1)/no CAS da run.
4. Portanto, após `min(t_J, t_R)`, nenhuma escrita de ANT no inventário da seção 7 pode ser confirmada. Entre `t_R` e `t_J`, ANT ainda é dono do job e só pode registrar a falha do job (CAS válido), o que é legítimo.
5. **Caminho D:** não há job; a exclusão vem do lock de S, do índice de run ativa e do fence (1) do caminho D. Só a limpeza legada de 60 min pode tirar a run de `running`.
6. Efeitos fora do banco: nenhum handler atual escreve em sistemas externos; um adaptador futuro com efeito externo exigirá fence próprio no recurso.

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

-- conclusão / falha / liberação graceful são REVOGAÇÕES: transação própria; o SELECT filtra pelo token ANTES de esperar o lock
BEGIN; SET LOCAL lock_timeout='5s';
SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE;   -- 0 linhas => posse perdida (seção 5.1)
-- um dos três UPDATE abaixo; COMMIT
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
O heartbeat também renova `locked_at`, para que um worker antigo (regra de 15 min por `locked_at`) nunca recupere um job vivo.

#### 5.1 Resultados de uma revogação voluntária (M9; sequência completa na v3.4, N-B)
| Situação | O que acontece no `SELECT … FOR UPDATE` | Resultado | Retry |
|---|---|---|---|
| Token não confere / job já pertence a outro worker / job não está mais `running` | a linha não satisfaz o predicado na versão visível: **0 linhas sem esperar lock**, mesmo que o novo dono tenha um lote aberto (EXP-M9) | posse perdida: `ROLLBACK`, log `job.fenced`, **nenhuma alteração**, handler encerrado | **nenhum** |
| Token confere, mas uma revogação concorrente (recuperação) detém o lock e confirma a troca do token | espera (ms); o PostgreSQL reavalia o predicado na versão nova: **0 linhas** (EXP-M9) | idem: posse perdida | nenhum |
| Token confere e uma transação de dados do **próprio** dono está aberta (só por defeito: o fluxo é sequencial e fecha as transações de dados antes de concluir) | espera até `lock_timeout` (5 s) | `55P03` → `ROLLBACK`; job **inalterado** (EXP-M9) | **até 3 tentativas no total**, com 1 s e 2 s entre elas (≈ 18 s); esgotadas, desiste (sequência abaixo) |
| Token confere e nada impede | lock imediato | CAS do `UPDATE` afeta 1 linha | — |

**Sequência completa quando o dono desiste depois de 3 `55P03`** (h = início da última renovação bem-sucedida do lease; tempos com os defaults):
1. **Desistência:** log `job.revoke_timeout`; o worker **para o heartbeat** e aguarda o batimento em voo; nenhuma escrita de estado do job é feita. O lease fica como estava: válido até `h + TTL` (≤ h + 120 s).
2. **Transação presa:** o motivo do `55P03` é uma transação de dados do próprio dono (com `FOR KEY SHARE` na linha do job). Ela termina, no pior caso, em **ST + IT = 60 s** desde que travou (a instrução corrente acaba em até `statement_timeout` e a sessão ociosa em transação é encerrada por `idle_in_transaction_session_timeout`). Se o processo continuar vivo emitindo instruções nessa transação (defeito), não há limite no servidor no PostgreSQL 14–16 e a recuperação fica bloqueada (risco residual, seção 6.2).
3. **Grace:** a recuperação só considera o job depois de `lease_expires_at + G`, isto é, **h + TTL + G = h + 150 s**.
4. **Manutenção:** o próximo ciclo de recuperação roda em até MI + MJ = 35 s (no PR 2 a recuperação ainda roda no laço do worker; a partir do PR 3, no laço de manutenção). Enquanto a transação presa existir, (R-a) **pula** a linha (`SKIP LOCKED`, EXP-M9) e tenta no ciclo seguinte.
5. **Recuperação:** com o lease vencido além do grace e sem portador de `FOR KEY SHARE`, (R-a) trava a linha e (R-b) aplica a política: `attempts` (já contado no claim) **< `max_attempts`** → `status='queued'`, `run_at = agora + backoff`, token `NULL`; **≥ `max_attempts`** → `status='dead'`, `finished_at`, `last_error='lease expirado (worker perdido)'`.
6. **Depois:** um job `queued` é reivindicado de novo com **token novo** e o handler **reexecuta**; um job `dead` não volta sozinho.

Tempo total típico, desde h: recuperável a partir de h + 150 s, efetivamente recuperado até ≈ h + 185 s, desde que a transação presa tenha terminado.

**Consequência que precisa ficar explícita: conclusão do trabalho de negócio ≠ conclusão do job.** Se a TX3 já confirmou o trabalho (run `succeeded`, upload `ingested`) e a revogação final do job foi abandonada, a recuperação **não sabe** disso:
- com `attempts < max_attempts`, o job volta a `queued` e **é reexecutado**;
- com `attempts ≥ max_attempts`, o job termina **`dead` com "lease expirado", embora o trabalho de negócio esteja confirmado**.

**Idempotência:** a reexecução de `market.ingest` de feed de arquivo encontra o upload `ingested` e termina como "nada a coletar" (nenhum dado duplicado); em fontes não arquivo, faz uma nova coleta, idempotente por UPSERT (uma run a mais no histórico); os demais handlers são idempotentes (P9).

**Reconciliação (não automática):** um job `dead` com run `succeeded` vinculada é detectável por `SELECT j.id FROM jobs j JOIN market_ingestion_runs r ON r.job_id = j.id WHERE j.status = 'dead' AND r.status = 'succeeded'`; essa consulta entra no `/admin/jobs/health` (PR 6). A correção do status do job é decisão do operador; o código não converte automaticamente.

#### 5.2 Recuperação (transação própria, duas instruções)
```sql
BEGIN; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s';
-- (R-a) candidatos: nunca espera; linhas travadas por heartbeat, por transação de dados (KEY SHARE) ou por outra réplica são puladas
SELECT id FROM jobs
 WHERE status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$grace)
 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED;
-- (R-b) linhas já travadas: nova instrução = snapshot novo e clock_timestamp() posterior ao lock; reconfirma e aplica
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
| Heartbeat confirmou depois do início de (R-a) e antes do lock | (R-a) segue a cadeia de versões e reavalia o predicado na versão nova (READ COMMITTED): lease renovado, linha excluída. **Comprovado em PostgreSQL 14.25 e 16.15 (EXP-R3)** com a mesma forma de instrução atrasada por `pg_sleep`; contra a instrução de produção não há como reproduzir a janela sem gancho (limite do TR3) |
| Heartbeat em andamento segurando a linha | `SKIP LOCKED` pula; não recupera neste ciclo |
| Heartbeat chega depois de (R-a) travar | heartbeat espera; se (R-b) recuperou, vê 0 linhas e o dono aborta (E6); se (R-b) não alterou, renova |
| Transação de dados do dono aberta (KEY SHARE) | `SKIP LOCKED` pula (E4); recupera depois do commit/rollback |
| Predicado falso no scan e verdadeiro logo depois | a linha não é candidata; recupera no ciclo seguinte (≤ 1 intervalo de manutenção) |
| Entre (R-a) e (R-b) | ninguém altera a linha (lock nosso) e o relógio só avança; (R-b) só diverge se o relógio do servidor recuar (ajuste NTP), e então não recupera: conservador |
| Linha legada sem lease (claim de worker anterior à S0.2) | `COALESCE(…, locked_at + 900 s)` com o grace: recuperável após **15 min + G** desde `locked_at` (hoje: 15 min sem grace) |

O token não é renovado pela recuperação: ela o zera; só o próximo claim gera outro. A troca de `clock_timestamp()` por `now()` em (R-a)/(R-b) **não é detectável por teste de comportamento** (as duas instruções rodam em milissegundos e (R-a) nunca espera); é controlada por inspeção do SQL (critério de aceite do PR 2).

### 6. Relógio e limite de duração das transações
#### 6.1 Semântica temporal (B6)
- **`now()`** (= `CURRENT_TIMESTAMP` = `transaction_timestamp()`) é o **início da transação** e não muda durante ela. Em autocommit coincide com o início da instrução (caso do E6).
- **`clock_timestamp()`** é o relógio **no instante da chamada** e muda a cada chamada, inclusive dentro da mesma instrução.
- **Regra:** toda decisão de prazo de lease usa `clock_timestamp()`, numa instrução que **não** espera lock (ou que só a avalia depois de já deter o lock, como (R-b) da recuperação). `now()` aparece só onde a defasagem afeta apenas latência (`run_at<=now()` no claim, janela dos schedules).

#### 6.2 Mecanismos de limite
| Mecanismo | O que limita | Erro | Libera locks? |
|---|---|---|---|
| `statement_timeout` | uma instrução (inclui a espera de lock) | `57014`; a transação fica abortada | **não sozinho**: os locks ficam até `ROLLBACK` ou fim da sessão |
| `lock_timeout` | só a espera para obter um lock, por instrução | `55P03`; idem | idem |
| `idle_in_transaction_session_timeout` | ociosidade entre instruções dentro de transação (inclusive abortada) | `25P03`; o servidor **encerra a sessão** | **sim** |
| Limite total da transação | do `BEGIN` ao `COMMIT` | — | PostgreSQL 14–16 **não tem** (`transaction_timeout` só a partir do 17) |

**Aplicação do limite total (`BATCH_TX_MAX_SECONDS` = BT, PR 4):** pelo worker, que registra o início da transação e, antes de **cada** instrução de TX2/TX3 (inclusive dentro do laço de itens de `processBatch`), lança `TxDeadlineExceeded` se o prazo passou. `withTransaction` passa a executar `ROLLBACK` no erro e, se o `ROLLBACK` falhar, descartar a conexão (`release(true)`) sem mascarar o erro original (PR 2). Em PostgreSQL 17+, `SET LOCAL transaction_timeout` pode ser aplicado **adicionalmente**.

**Tempo máximo em que uma transação do worker segura locks (B6 corrigido):**
| Situação do worker | Limite | Por quê |
|---|---|---|
| Vivo e correto | `BT + ST` = 45 + 30 = **75 s** | a última instrução começa antes do prazo e dura até `statement_timeout` |
| Congelado (processo vivo sem enviar nada) | `ST + IT` = 30 + 30 = **60 s** | a instrução corrente termina; a sessão é encerrada após `idle_in_transaction` |
| Processo morto, socket fechado pelo sistema operacional (FIN/RST) | ocioso: imediato; no meio de uma instrução: ≤ `ST` (**30 s**), menos com `client_connection_check_interval` | o servidor percebe o socket fechado ao ler ou ao responder |
| Máquina do worker perdida (sem FIN, rede caída) | **≤ `ST + IT` = 60 s** | o servidor não percebe a queda; a instrução termina e a sessão ociosa em transação é encerrada por `idle_in_transaction`. O keepalive de TCP só afeta a limpeza da sessão ociosa fora de transação, que não segura locks |
| Vivo com defeito, emitindo instruções após o prazo | **sem limite no servidor em 14–16** | risco residual; coberto pela mutação "remover a checagem de prazo" e, em 17+, por `transaction_timeout` |

As regras C1–C3 ([DEPLOYMENT.md](DEPLOYMENT.md)) tratam de **vivacidade** (evitar que a recuperação espere uma transação de um worker perdido); C1 só vale com renovação recente do lease (no pior caso, auto-fence no limite seguido de congelamento, SF + ST + IT = 160 s > TTL + G = 150 s, e a recuperação pula a linha por mais até um ciclo de manutenção). A **segurança** (ninguém confirma efeitos sem posse) vem só dos locks e dos CAS, independentemente dos tempos.

**Cancelamento garante rollback e liberação:** `TxDeadlineExceeded`, `57014`, `55P03` e `40P01` levam ao `ROLLBACK` no `catch` de `withTransaction`; se o processo não conseguir emitir o `ROLLBACK`, o encerramento da sessão desfaz a transação e libera os locks.

### 7. Inventário de gravações protegidas
| Gravação | Transação | Proteção (caminho J; no caminho D, sem (2)/(3)) |
|---|---|---|
| Criar run (`job_id`, `job_lease_token`) | TX1 | S + (2)/(3) do próprio job; upload elegível conferido antes do INSERT |
| Vincular upload (`run_id`, `regressive`, `prior_reference`) | TX1 | U `FOR UPDATE` + (2) |
| Anúncios, catálogo, mudanças, grupos de duplicados | TX2 | (1) run `FOR SHARE` + (2) job `KEY SHARE` + (3) prazo |
| Ausências (`missed_runs`, disponibilidade) | TX3 | R travada + (2) |
| Status final, contadores, `source_as_of` da run (marca d'água) | TX3 | CAS na run (`status`, `job_id`, token) |
| Upload `ingested`/`failed` | TX3 | CAS `status='ready' AND run_id` |
| `DELETE` de linhas brutas | TX3 | após o CAS do upload |
| Retry por limite da fonte (`enqueue`) | transação da falha `partial` | só se o CAS da run afetar 1 linha |
| Falha por exceção, abort, `shutdown`, `lease_lost` (run `failed`; upload e linhas brutas intocados) | TX-F (R → J) | CAS na run + (2) |
| Métricas da run | transação própria | (2) |
| Estado do job | transação de revogação | `FOR UPDATE` filtrado pelo token + CAS (seção 5) |
| Auditoria de bloqueio, logs | — | informativos, sem efeito de execução |
| Handlers `aggregate`, `freshness_snapshot`, `alerts`, `credits.monthly_grant`, `jobs.cleanup`, `sync_schedules` | — | idempotentes por UPSERT/`ON CONFLICT`/chave de idempotência (P9); handler novo com efeito não idempotente exige fence no recurso |

### 8. Liberação de runs órfãs e limpeza legada (corrigida na v3.3, M1)
Duas regras, **mutuamente exclusivas** pelo `job_id`, na mesma transação. Onde roda: na manutenção (`SKIP LOCKED`, todas as fontes); para feeds de arquivo, **dentro** da TX1 (`lock_timeout` 5 s, filtro `source_id=$src`), como a limpeza atual de `claimFeedRun`; para fontes não arquivo, na transação própria (L) que precede a TX1 (seção 3.1), como a limpeza atual de `runSource`, que hoje roda em autocommit:
```sql
BEGIN;
SELECT id FROM market_ingestion_runs WHERE status='running' [AND source_id=$src] FOR UPDATE SKIP LOCKED;
-- (a) caminho J: órfã = dono não passa mais em (2)/(3); vale qualquer que seja a idade da run
UPDATE market_ingestion_runs r SET status='failed', finished_at=clock_timestamp(), error_code='lease_lost',
       error_message='coleta interrompida: posse perdida'
 WHERE r.id = ANY($ids) AND r.status='running' AND r.job_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id=r.job_id AND j.lease_token=r.job_lease_token AND j.status='running'
                     AND j.lease_expires_at > clock_timestamp() - make_interval(secs=>$grace));
-- (b) caminho D (legado): EXCLUSIVAMENTE runs sem job, pela idade
UPDATE market_ingestion_runs r SET status='failed', finished_at=clock_timestamp(), error_code='stale',
       error_message='coleta interrompida'
 WHERE r.id = ANY($ids) AND r.status='running' AND r.job_id IS NULL
   AND r.started_at < clock_timestamp() - interval '60 minutes';
COMMIT;
```
- **Uma run S0.2 viva (caminho J), com qualquer idade, nunca é alcançada por (b)**; só por (a), quando o dono perde a posse.
- (b) preserva a regra atual (60 min, `stale`) e o seu posicionamento transacional em cada caminho (dentro da TX1 em feeds de arquivo, inclusive confirmada quando o upload não é elegível; antes e independentemente da TX1 nas fontes não arquivo), acrescentando o predicado `job_id IS NULL` e o `FOR UPDATE`.
- O upload permanece `ready` para a nova execução. Um job recuperado (~3 min) passa a encontrar a run já liberável, em vez de esgotar tentativas antes dos 60 min.

### 9. Manutenção, encerramento e réplicas
- **Manutenção (PR 3)** em laço próprio (`setTimeout` encadeado, sem sobreposição local; 30 s ± 5 s de jitter entre réplicas), independente do handler. Passos isolados por `try/catch` (recuperação, liberação de órfãs e limpeza legada, schedules); erro de banco é registrado no máximo uma vez por minuto e o laço continua. Schedules em uma instrução (`job_schedules … FOR UPDATE SKIP LOCKED` → `UPDATE last_enqueued_at` → `INSERT INTO jobs … ON CONFLICT DO NOTHING`), sem perder janela se o processo cair entre as etapas. A liberação de órfãs na manutenção depende do vínculo run→job (PR 4).
- **Heartbeat no caminho normal (PR 2; v3.4, N-J/B8):** um timer próprio renova o lease a cada HB enquanto o handler executa. Cada batimento é um CAS (token + `status='running'`): **1 linha** = renovado; **0 linhas** = posse perdida, o worker aborta `ctx.signal` e **nunca** conclui, falha nem renova o job a partir daí (nenhuma escrita de estado do job sem posse). Ao terminar o handler (com sucesso ou exceção), na ordem: (1) todas as transações de dados já estão fechadas; (2) **o timer é parado e o batimento em voo é aguardado**; se esse batimento voltou com 0 linhas, a posse foi perdida e não há escrita final; (3) a revogação final (conclusão ou falha, seção 5) é feita; o lease ainda está válido, porque a última renovação tem menos de HB. Como o batimento em voo é aguardado antes da escrita final, **nenhum batimento corre depois da conclusão**.
- **SIGTERM (PR 3; o passo 5 depende do PR 4), ordem fixa:**
  1. para de reivindicar; um claim em voo é liberado sem executar;
  2. aborta `ctx.signal`; o handler para na próxima fronteira de instrução;
  3. o heartbeat continua enquanto houver transação de dados ou espera pelo handler;
  4. espera até `SHUTDOWN_GRACE_SECONDS`;
  5. handler interrompido: **primeiro** a run é fechada pela **TX-F** com `error_code='shutdown'` (seção 3.5; R → J, CAS na run + (2)); o upload permanece `ready` e as linhas brutas são preservadas; esse caminho **não** passa pelo `fail()` genérico;
  6. **depois**, o heartbeat é parado e o batimento em voo é aguardado, exatamente como no caminho normal;
  7. então o job é concluído (handler concluído) ou liberado com `attempts − 1` (handler interrompido), com **uma** tentativa (seção 5.1; `55P03` ou 0 linhas não geram novas tentativas no encerramento);
  8. fecha as conexões e sai com 0.
  Prazo estourado ou banco indisponível: para o heartbeat, descarta as conexões e sai com 1; o servidor desfaz a transação aberta (seção 6), o lease vence e a recuperação assume pela sequência da seção 5.1 (tentativa consumida).
- **Réplicas:** com 1 réplica, o desenho **pretende** as garantias completas; com 2+ réplicas, claims e recuperações disjuntas por `SKIP LOCKED`, uma run por fonte e zumbi bloqueado pelo teorema da seção 4. **Nada disso está implementado nem validado**: a recomendação operacional de UMA réplica continua até os PRs 2–6 estarem integrados e a homologação com 2+ réplicas ser executada com autorização (critérios em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker)).

### 10. Compatibilidade entre versões
| Código | Schema | Resultado |
|---|---|---|
| Atual (sem S0.2) | 013 | OK |
| Atual | 014 | OK: colunas ignoradas (situação após o PR #18) |
| S0.2 (PR 2+) | 013 | **quebra**: o claim grava colunas inexistentes. A 014 vem antes |
| S0.2 | 014 sem 015 | **não é a configuração-alvo.** Funciona (as revogações têm `FOR UPDATE` explícito), mas SQL manual em job `running` fica desprotegido. Só transitoriamente, num rollback da 015 |
| S0.2 | 014 + 015 | **configuração-alvo** |
| Atual (sem S0.2) | 014 + 015 | OK: o índice nunca rejeita linhas; os `UPDATE` atuais de `status` passam a pegar `FOR UPDATE`, sem efeito porque o código atual não segura `KEY SHARE` em `jobs`. Por isso a 015 pode ser aplicada antes do código do PR 2 |
| Worker atual + worker S0.2 juntos | qualquer | **proibido**: o worker atual não respeita token. Drenar e parar o atual antes de subir o novo |
| Rollback do código S0.2, 014 + 015 aplicadas | 014 + 015 | OK: o código anterior ignora as colunas; jobs em execução seguem a regra de 15 min por `locked_at` (mantido fresco pelo heartbeat até a parada) |
| Novo avanço para o S0.2 depois de um rollback | 014 + 015 | exige drenagem: o código anterior não zera `lease_token`/`lease_expires_at`, então um job reivindicado por ele carregaria um `lease_expires_at` antigo e seria recuperado de imediato. Com o worker antigo parado (drenagem obrigatória), isso só acelera a recuperação de um job que já não tem dono; com o antigo ainda ativo seria frota mista, proibida (B9). Nenhum SQL manual é necessário |

**Migration 015 (B10):** roda dentro da transação do `migrate` (`BEGIN` … `COMMIT`, com `ROLLBACK` e sem registro em `schema_migrations` em caso de erro), começa com `SET LOCAL lock_timeout = '5s'` e não pode usar `CONCURRENTLY`. O `CREATE UNIQUE INDEX` precisa de lock `SHARE` em `jobs`: espera transações que escrevem em `jobs` e, enquanto espera, bloqueia novos escritores; o `lock_timeout` limita isso a 5 s. Se estourar, `55P03` → `ROLLBACK` completo (nenhum índice parcial, nada registrado) → repetir fora de pico. Depois que o lock é obtido, a construção bloqueia escritas em `jobs` pelo tempo de construção (tabela pequena).

**Down da 015 (v3.4, N-M):** `SET LOCAL lock_timeout = '5s'; DROP INDEX jobs_ownership_key_uq;` — o `DROP INDEX` pega `ACCESS EXCLUSIVE` em `jobs`; com o `lock_timeout`, um `55P03` desfaz a reversão inteira (o `migrate:down` também é transacional) e ela é repetida fora de pico. **Índice já existente sem registro em `schema_migrations`** (por exemplo, criado à mão num teste): o `CREATE UNIQUE INDEX` falha com `42P07` (já existe), o `migrate` faz `ROLLBACK` e **não registra** nada, então a falha é visível, não silenciosa. Procedimento: conferir a definição pela consulta a `pg_index` (seção 2.2.1); remover o índice avulso (`DROP INDEX`, com `lock_timeout`, fora de pico) e rodar o `migrate`, que o recria com a definição oficial e o registra. **Não** usar `CREATE UNIQUE INDEX IF NOT EXISTS` (aceitaria em silêncio um índice com definição errada) e **não** inserir linhas à mão em `schema_migrations`.

**Ordem de deploy da S0.2 (PR 2):** backup → conferir `schema_migrations` → aplicar **014 e 015** (um único processo) → validar a definição do índice pela consulta a `pg_index` da seção 2.2.1 → drenar e parar o worker atual → subir o worker S0.2. **Rollback:** sempre o **código primeiro**. Reverter a 015 (`DROP INDEX`) só depois, com motivo, e **nunca** com o worker S0.2 ativo; reverter a 014 exige reverter a 015 antes (`--steps=2`).

### 11. Rastreabilidade da auditoria independente (v3.2 → v3.3)
| Achado | Correção na v3.3 | Onde |
|---|---|---|
| M1 limpeza legada sem `job_id IS NULL` | regras (a)/(b) mutuamente exclusivas; caso 10/10a; teste TO4 | §8, §2.1; TEST_STRATEGY |
| M2 TX1 inseria a run antes do upload e usava `return null` (COMMIT) | upload conferido antes do INSERT; `UploadNotClaimableError` com ROLLBACK; `null` só fora da transação (**ROLLBACK revertido na v3.4, N-A**: mantida a conferência antes do INSERT; upload não elegível confirma só a limpeza) | §3.1 |
| M3 fence sem caminho para runs sem job | caminhos J e D explícitos | §1, §3, §4, §8 |
| M4 execução "sem a 015" indefinida | bancos e processos isolados por configuração | TEST_STRATEGY |
| M5 validações dependentes de PRs futuros | regras e linhas da matriz por PR; dependência PR 2 → PR 3 → PR 4 | DEPLOYMENT, ROADMAP |
| M6 matriz incompleta | todas as violações por linha, com o subconjunto de cada PR | DEPLOYMENT |
| M7 teste da 013 omitido | 013 e 014 no ajuste a confirmar | TEST_STRATEGY, ROADMAP |
| M8 conteúdo implementado dentro da seção S0.2 | parágrafos do Radar devolvidos à posição da `main`, antes desta seção | este documento |
| M9 `FOR UPDATE` sem token; laço sem limite | `SELECT` filtra o token; tabela de resultados; até 3 tentativas | §5, §5.1 |
| B1 mutação `now()` indetectável | recuperação por inspeção; mutação em (3) testada por TF5 | §5.2; TEST_STRATEGY |
| B2 `INCLUDE` omitido; "não adiável" incorreto | definição exata, proibições, consulta a `pg_index`, correção sobre `DEFERRABLE` (EXP-B2) | §2.2.1 |
| B3 "recuperação espera" | "espera ou pula" | BUSINESS_RULES |
| B4 prazo na TX3 | TX3 não verifica prazo; regra alinhada | §3.3; BUSINESS_RULES |
| B5 linhas do F7 | AF7 = 196/257/293; AF8/AF9 = 69/218 | tabela AF |
| B6 `now()` e limites de worker morto | §6.1 e tabela de limites com perda de máquina (60 s) | §6 |
| B7 `40001` e `55P03` na TX2 | `40001` retirado; `55P03` tratado | §3.4 |
| B8 ordem do SIGTERM e batimento em voo | ordem fixa run → heartbeat → job; batimento ignorado | §9 |
| B9 novo avanço após rollback | linha na matriz de compatibilidade | §10 |
| B10 `lock_timeout` na 015 | `SET LOCAL lock_timeout`; rollback completo | §10 |
| B11 análise de valores | regras por tipo de variável | DEPLOYMENT |
| B12 IDs ambíguos | prefixos AF/E/EXP/T…; F1–F8 de testes viram TF; T20–T26/T29 localizados | todos |
| B13–B15 textos desatualizados | CHANGELOG reescrito com histórico; evidências completas; "Reverter" atualizado | CHANGELOG, TEST_STRATEGY, DEPLOYMENT |
| B16 REG e P8 | REG em todos os PRs; teste TP4 do P8 | ROADMAP, TEST_STRATEGY |
| B17 mudanças não sinalizadas | `ingested_at` só em `ingested` (como hoje); `RunProbe` restaurado no retry; mudanças da TX1 listadas | §3.1, §3.3, §3.4 |
| I1 redundâncias e limite do R3 | TR4 e TF6/TF8 absorvidos por TJ2/TJ1/TJ2-L; limite do TR3 declarado | TEST_STRATEGY |
| I2 proteção de branch | **falso positivo**; nada alterado | — |
| I3 tabela AF incompleta; vivacidade × segurança | AF6, AF11, AF13, AF14 incluídos; nota em §6.2 | tabela AF, §6 |
| I4 contagem de testes | **não confirmado**: 217 é a contagem executada pelo vitest no PR #18; nada alterado | — |
| N1 limpeza fora da transação | **premissa falsa** (identificada na auditoria da v3.3): em `claimFeedRun` a limpeza roda dentro da transação; só a de `runSource` roda fora. A v3.3 baseou nela uma correção errada (ROLLBACK no upload não elegível), desfeita na v3.4 | AF15, §3.1, §8 |
| N2 fundamento de "não adiável" | ver B2 | §2.2.1 |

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

#### 11.1 Auditoria da v3.3 → v3.4
| Achado | Correção na v3.4 | Onde |
|---|---|---|
| N-A diagnóstico errado da limpeza legada (N1) | AF15 restrito a `runSource:218`; semântica atual de cada caminho preservada; upload não elegível volta a confirmar só a limpeza (retorno normal), sem run | AF15, §3.1, §8 |
| N-B sequência após 3 `55P03` e "≤ 30 s" | sequência em 6 passos, ST + IT = 60 s, consequência `queued`/`dead` após trabalho confirmado, idempotência e reconciliação | §5.1 |
| N-C classificação das falhas do CSV | tabela de desfechos; TX-F; abort e `shutdown` fora do `fail()` genérico | §3.3, §3.5, §9 |
| N-D C1 não universal | C1 condicionada à renovação recente; efeito de vivacidade | §6.2; DEPLOYMENT |
| N-E `55P03` em (2), L e TX3 | tabela §3.4 com tratamento limitado em todos os pontos | §3.4 |
| N-F TG4 dependente do PR 4 | TG4 (PR 3) e TG4-L (PR 4) | TEST_STRATEGY |
| N-G TJ1-L, TJ2-L, TJ6-L | incluídos; TJ6a-L/TJ6b-L | TEST_STRATEGY, ROADMAP |
| N-H T29/T31/T24 e "T…" | S0.1-T24, S0.1-T29, S0.1-T31; prefixos de duas letras; ANT/NOVO, (R-a)/(R-b), BT | todos |
| N-I DEPLOYMENT.md:110 | remete a "Reverter" | DEPLOYMENT |
| N-J caminho normal do heartbeat | ordem única para conclusão e SIGTERM; frase contraditória removida | §9 |
| N-K linha 6a | cenário marcado como só por defeito | §2.1 |
| N-L `global-setup` e `include` | descrição corrigida; `include`/`exclude` exigidos no PR 2 | TEST_STRATEGY |
| N-M down e índice pré-existente | `lock_timeout` no down; procedimento sem reaplicação silenciosa | §10; DEPLOYMENT |
| N-N invariante job/token | tabela de combinações; dependente do código | §1; DATABASE_SCHEMA |
| N-O 15 min + G | corrigido | §5.2; DATABASE_SCHEMA |
| N-P EXP-B2 só no 14; tempo verbal | corrigidos | §2.2.1, §9 |
| N-Q cenário combinado | EXP-NQ (PG 16.15, 6/6) e TJ3 ampliado | evidências; TEST_STRATEGY |
| Resíduos B7, B8, B12, B15 | §3.4; §9; IDs; DEPLOYMENT "Reverter" e linha 110 | — |
