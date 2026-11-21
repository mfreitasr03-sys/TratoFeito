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
**Estado atual (implementado):** fila no próprio PostgreSQL (`jobs`, `job_schedules`; migration 005), sem tecnologia nova. O processo **`worker`** (`npm run worker -w @tratofeito/api`, `dev:worker` em desenvolvimento) é separado da API e reivindica jobs com `FOR UPDATE SKIP LOCKED`. Recursos: `dedupKey` (um job ativo por chave), tentativas com *backoff* exponencial **na falha do handler** (`finish`, `shared/jobs.ts:50–55`), estado `dead` ao esgotar tentativas, recuperação de jobs órfãos (timeout de visibilidade de 15 min; `recoverStale`, `shared/jobs.ts:29–34`, devolve o job a `queued` **sem backoff**, com o `run_at` inalterado, ou o marca `dead`) e agendamentos recorrentes. O SIGTERM aguarda o job em curso por até 20 s e não devolve o job à fila (`worker.ts:20–22`); o backoff na recuperação (P1) e a liberação no encerramento (P2) são da S0.2 (PRs 2 e 3), não existem hoje. Handlers registrados em `src/worker.ts`: `jobs.cleanup`, `market.ingest`, `market.sync_schedules`, `market.aggregate`, `market.alerts`, `market.freshness_snapshot`, `credits.monthly_grant`. Os jobs são **pelo menos uma vez**: handlers precisam ser idempotentes. **Limite atual: uma única réplica do worker** (ver [DEPLOYMENT.md](DEPLOYMENT.md)); a fila não tem heartbeat, lease nem fencing (achados AF1–AF15 da auditoria S0.2, resumidos abaixo). A migration 014 (S0.2 / PR 1) já criou as colunas de lease, mas **nenhum código as lê ou grava ainda**.

**Análise aprofundada (PR 5):** `analysis.service.ts` reutiliza `eligibleFilter`/`eligibleListings`/`segmentStats` (única fonte das regras de elegibilidade, extraída de `queries.ts` sem mudar o comportamento), `buildIndicator`, `variations`, `demandView` e `countBelowBand`; o resultado é salvo em `market_analyses`. É o primeiro consumidor de créditos (`withCredits` + chave de idempotência). Exportação em CSV no mesmo serviço; PDF fica para uma fase posterior.

**Radar do estoque (PR 8):** `stock.service.ts` normaliza os veículos da loja com o mesmo adaptador/aliases da coleta interna, reutiliza `segmentStats` com `excludeStoreId` (exclui os anúncios da própria loja da base) e `buildIndicator`/`positionOf`. Sem migration nova; gratuito (não consome créditos).

**Cobertura da fonte (PR A):** `MarketSourceAdapter.coverage?: 'full' | 'sample'` (`sources/types.ts`, padrão `full`). Em `runSource` (`ingestion.service.ts`) a contagem de ausências só roda quando `exhausted && coverage === 'full'`; em `sample`, a coleta concluída fica `succeeded` com `complete = false`. Sem migration: `status` + `complete` distinguem coleta completa, amostra e parcial. Nenhuma fonte atual declara `sample`; o suporte prepara o núcleo para fontes de cobertura parcial.

**Feeds de parceiros (PR 6):** `registry.ts` ganhou adaptadores por TIPO de fonte (`registerKindAdapter`), e `PartnerFeedAdapter` serve qualquer `partner_feed` lendo as linhas preparadas do arquivo pendente. `partner-feed.service.ts` (mapeamento, análise do CSV, envio, `ingestPartnerFeed`), `feed-values.ts` (conversão de valores, pura) e `csv.ts` (leitor RFC 4180 sem dependências). Parceiros de arquivo não têm agendamento: cada envio enfileira a sua coleta pelo `runSource` comum.

## Jobs e worker — especificação S0.2 v3.5 (NÃO IMPLEMENTADA)

> Esta seção descreve o desenho para os PRs 2 a 7 da S0.2. **Nada aqui está implementado**, exceto o schema da migration 014; a migration 015 está aprovada (P11) e **ainda não existe**. Cada SQL é uma especificação; os testes que o comprovarão estão em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). Valores de tempo são **defaults iniciais configuráveis derivados de relações aritméticas**, não de medições de produção.
>
> **Estado da revisão:** o desenho de segurança (token por claim, fencing, ordem de locks, TX-F, revogações, teorema da seção 4) foi considerado consistente pela auditoria independente da v3.4 ("aprovado com ressalvas não bloqueantes"). A v3.5 trata essas ressalvas (NV1–NV14) **sem alterar esse desenho**; a segunda auditoria independente (da v3.5) a considerou "aprovada com ressalvas não bloqueantes", sem P0/P1, e a **v3.5.1** trata as oito ressalvas P2 e observações P3 simples (seção 11.4). A terceira auditoria (da v3.5.1) a considerou "aprovada com ressalvas não bloqueantes", com P2-4, P2-5 e P2-7 parcialmente corrigidos e um P2 novo (NA-1); a **v3.5.2** trata esses pontos sem alterar o desenho (seção 11.5). A quarta auditoria (da v3.5.2) pediu correções documentais, sem P0/P1; a **v3.5.3** corrige F-01, F-03 (como lacuna de desenho registrada), F-04, F-05, F-07, F-10 e F-14 e registra as pendências F-02, F-08 e F-15 (seção 11.6). A quinta auditoria (da v3.5.3) pediu correções documentais, sem P0/P1, com os blocos SQL idênticos aos da v3.5.2; a **v3.5.4** corrige A-01 a A-08 (seção 11.7). A sexta auditoria (da v3.5.4) pediu correções documentais, sem P0/P1, com os blocos SQL idênticos; a **v3.5.5** corrige N-01, N-02, N-04, N-05, N-07, N-08 e N-09, registra N-03 como requisito da decisão F-03 e N-06 como pendência do PR 4 (seção 11.8). A sétima auditoria (da v3.5.5) pediu correções documentais, sem P0/P1, com os blocos SQL idênticos; a **v3.5.6** corrige S7-01 a S7-07, sem decidir a F-03 (seção 11.9). A oitava auditoria (da v3.5.6) pediu correções documentais (um P2, S8-01; sete P3), sem P0/P1, com os blocos SQL idênticos; a **v3.5.7** corrige S8-01 a S8-08, sem decidir a F-03 (seção 11.10). A nona auditoria (da v3.5.7) a considerou "aprovada com ressalvas não bloqueantes", sem P0/P1/P2, com seis P3; a **v3.5.8** corrige S9-01 a S9-06, sem decidir a F-03 (seção 11.11). A auditoria final direcionada (da v3.5.8) a considerou "aprovada com ressalvas não bloqueantes", sem P0/P1/P2, com quatro P3; a **v3.5.9** corrige SF-01 a SF-04, sem decidir a F-03 (seção 11.12). A auditoria de encerramento (da v3.5.9) a considerou "aprovada com ressalvas não bloqueantes" (SE-01 a SE-03), e a v3.5.9 foi commitada localmente. A **v3.6** registra a **decisão F-03 aprovada** (alternativa A1, seção 5.4), sem alterar o desenho de segurança da v3.4 (seção 11.13). Uma revisão independente direcionada da v3.6 a aprovou com ressalvas (sem P0/P1/P2, quatro P3); a **v3.6.1** aplica esses ajustes sem mudar a decisão A1, a ordem da TX1 nem os locks (seção 11.14). A **v3.6.2** corrigiu os achados PUB-01 a PUB-06 da auditoria anterior à publicação (seção 11.15), e a **v3.6.3** corrigiu os achados V362-01 a V362-07 da auditoria da v3.6.2 (seção 11.16); a v3.6.3 foi integrada à `main` pelo PR #19 (squash). A **v3.6.4** registra a **decisão técnica da F-08** (timeouts por transação em todas as unidades do protocolo, seção 3.4; rastreabilidade na seção 11.17), a **v3.6.5** corrige os achados V364-01 a V364-15 da auditoria independente da v3.6.4 (seção 11.18), a **v3.6.6** corrige os achados V365-01 a V365-15 da auditoria independente da v3.6.5 (seção 11.19), e a **v3.6.7** corrige os achados V366-01 a V366-10 da auditoria independente da v3.6.6 (seção 11.20); as quatro estão no PR documental #20, que aguarda auditoria independente da v3.6.7 e aprovação. Os valores de timeout continuam sendo **defaults ainda não validados por medição de produção**. O título desta seção mantém "v3.5" para preservar a âncora usada por outros documentos; a versão vigente é a indicada neste parágrafo. Rastreabilidade de todas as auditorias na seção 11.
>
> **Limitações de evidência (não convertidas em validação):** o CI atual roda só em PostgreSQL 16 (`.github/workflows/ci.yml:10`), então a compatibilidade da **aplicação** com o PostgreSQL 14 não está comprovada; os experimentos E/EXP foram **relatados pelo autor**, com scripts fora do repositório, e **não foram reproduzidos** pela revisão independente; o cenário combinado de sete etapas do TJ3 **nunca foi executado** como experimento único; a migration 015 não existe; a S0.2 não foi implementada nem validada operacionalmente. Governança: a `main` não tem proteção de branch nem checks obrigatórios configurados (conferido via API do GitHub nas auditorias da v3.4 e da v3.5; a consulta de proteção devolve 403 "Upgrade to GitHub Pro or make this repository public", isto é, o recurso não está disponível no plano atual deste repositório privado); "três checks verdes" é convenção destes documentos, não regra imposta pelo GitHub.

**Identificadores usados:** AF = achado no código atual; E/EXP = experimento relatado pelo autor, executado em banco descartável e não reproduzido de forma independente; testes S0.2 **planejados** (inexistentes) têm prefixo de duas letras (TL, TR, TB, TT, TP, TW, TJ, TF, TD, TA, TO, TQ, TK, TU, TV, TG, TH, TC, TMT, TY, TZ) ou nome próprio (TMIG15, TREG); testes S0.1 **existentes** são citados como `S0.1-T<n>` (`tests/market-feed-*.test.ts`); P = decisão; R-* e C1–C3 = regras de parâmetros; TX0 = transação de limpeza/liberação prévia da fonte (só fontes não arquivo; até a v3.4 chamada "(L)"); TX1/TX2/TX3 = transações de criação da run, lote e finalização; TX-F = transação de fechamento da run por exceção, abort, `shutdown` ou `lease_lost`; RC-1 a RC-3 = categorias da reconciliação (seção 5.3). Na ordem de locks, **L** designa **somente** a classe `market_listings` (e demais tabelas de anúncio). Nas matrizes, **ANT** = worker antigo (possivelmente sem posse), **NOVO** = novo dono, **MNT** = manutenção; as instruções da recuperação são **(R-a)** e **(R-b)**; o parâmetro `BATCH_TX_MAX_SECONDS` é **BT**.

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
| AF16 | O `fail()` com relançamento só cobre o `try` do laço de páginas (linhas 241–266). Uma exceção depois de criada a run e **fora** desse `try` (`loadAliases`, linha 238; contagem de ausências e atualização final, linhas 269–296) sai **sem** `fail()`: a run fica `running` até a limpeza de 60 min e, em feed de arquivo, o upload fica `ready` | `ingestion.service.ts` linhas 238, 241–266, 269–296 |
| AF17 | `jobs.cleanup` apaga jobs `succeeded`/`dead` com `finished_at` acima de 14 dias; `market_ingestion_runs.job_id` não tem FK nem índice. Depois da exclusão, nada liga mais uma run ao estado final do seu job | `shared/job-handlers.ts` linhas 6 e 10; `014_job_leases.sql` linhas 15–19 |

### Evidência experimental relatada pelo autor (descartável, não versionada, não reproduzida)
**Natureza desta evidência (v3.5, NV7):** todos os experimentos abaixo foram executados **pelo autor da especificação**, em bancos descartáveis já removidos, com scripts que **não estão no repositório**; as contagens (por exemplo 6/6, 8/8) são **resultado relatado pelo autor**. A revisão independente da v3.4 **não os reproduziu** (considerou o comportamento esperado pela documentação do PostgreSQL, sem executar). Nenhum é teste da aplicação. Comprovam, no máximo, o **comportamento do PostgreSQL** nas formas de instrução usadas, não o código do worker (que não existe), não a migration 015 (que não existe), não o `migrate` da aplicação no PostgreSQL 14 e não a operação real. Nenhum banco persistente foi tocado. "—" = não executado naquela versão. Os testes planejados (TEST_STRATEGY) são a evidência que será versionada.
| ID | O que comprova | PG 16.15 | PG 14.25 |
|---|---|---|---|
| E1–E9 | E1 `FOR KEY SHARE` na run não bloqueia `UPDATE` comum; E2 `FOR SHARE` bloqueia e, após `COMMIT`/`ROLLBACK` do lote, o `UPDATE` prossegue vendo/não vendo o efeito; E3 `SKIP LOCKED` pula, `NOWAIT`/`lock_timeout` → `55P03`; E4 heartbeat em `jobs` não é bloqueado por `FOR SHARE` na run nem por `FOR KEY SHARE` em `jobs`, é bloqueado por `FOR SHARE` em `jobs`; recuperação com `FOR UPDATE SKIP LOCKED` pula linhas com `KEY SHARE`/`SHARE`; E5 fence do lote espera a liberação e vê a run `failed`; E6 checagem de prazo na **mesma instrução** que espera lock aprova lease vencido, em **duas instruções** rejeita; recuperação e heartbeat concorrentes: o perdedor vê 0 linhas; E7 `FOR SHARE`+`UPDATE` da mesma linha e inversão de ordem → `40P01`; E8 `statement_timeout` → `57014`, `idle_in_transaction_session_timeout` com `SET LOCAL` encerra a sessão (`25P03`); E9 finalizador que perde para a liberação não acha a run e desfaz tudo | 20/20 | 20/20 |
| EXP2 | Revogação × lote aberto: sem índice, conclusão, falha, liberação, mudança só de `status`/`lease_token` e recuperação sem `FOR UPDATE` revogam com o lote aberto; com `SELECT … FOR UPDATE` ou com o índice `(id, status, lease_token)`, esperam; heartbeat continua livre; claim não reivindica; vários `lease_token` nulos convivem com o índice | 32/32 | 32/32 |
| EXP3 | Regravar o **mesmo** valor de `status`/`lease_token` não é alteração de chave (não espera); valor novo espera | 4/4 | 4/4 |
| EXP-R3 | Heartbeat confirmado **depois do início** da instrução (R-a) da recuperação e antes do lock: a recuperação reavalia na versão nova e não seleciona o job (controle sem heartbeat seleciona) | 2/2 | 2/2 |
| EXP-B2 | Formas do índice: completo `(id, status, lease_token)` protege; `(id) INCLUDE (status, lease_token)` **não** protege; índice parcial **não** protege; constraint `UNIQUE … DEFERRABLE` **também** protege; sem índice não protege | — | 5/5 |
| EXP-MIG14 | Arquivos SQL das migrations 001–014 aplicados, revertidos (014 → 005) e reaplicados via `psql` (não pelo `migrate` da aplicação) | — | OK |
| EXP-M9 | Quatro verificações, cada uma sem e com o índice (8 no total): **M9-a** revogação com token inválido recebe 0 linhas em menos de 500 ms mesmo com lote aberto (`FOR KEY SHARE`) do novo dono, sem alterar o job; **M9-b** com revogação concorrente não confirmada, espera e, após o commit dela, vê 0 linhas; **M9-c** dono com o próprio lote preso recebe `55P03` (`lock_timeout` de 800 ms no experimento, não os 5 s da especificação) com job inalterado; **M9-d** com o lote preso, `FOR UPDATE SKIP LOCKED` pula a linha; depois do `ROLLBACK` do lote e com o prazo **envelhecido por SQL** além do grace, a seleção (forma simplificada, sem `COALESCE`) devolve a linha. **Sem heartbeats.** **Não cobre (v3.6.7, V366-08):** uma atualização ainda **não confirmada** que faria a linha passar a satisfazer o filtro (caso da liberação do claim, seção 5); o M9-a trata de um token diferente já confirmado. Esse cenário **não foi executado** (a v3.6.7 não autoriza banco); a liberação do claim se apoia na semântica documentada do READ COMMITTED e é verificada no PR 2 pelo TY3 (e3) e (e4) | 8/8 | — |
| EXP-NQ | Preparação (não contada): lote aberto com `FOR KEY SHARE` e dois `UPDATE` de heartbeat (SQL manual, não o código) confirmados durante o lote, criando versões novas da linha. Três verificações, cada uma sem e com o índice (6 no total): **NQ-1** a revogação explícita (`SELECT … FOR UPDATE` filtrado pelo token) recebe `55P03` (`lock_timeout` de 800 ms); **NQ-2** o `UPDATE` manual de `status`/`lease_token` recebe `55P03` com o índice e conclui sem ele (já documentado); **NQ-3** `FOR UPDATE SKIP LOCKED` (forma simplificada, sem o predicado de prazo) pula a linha. **Não inclui** o fim do lote, o vencimento do lease nem a recuperação posterior: essas etapas só aparecem no M9-d, sem heartbeats | 6/6 | — |

Medições como "3 s de atraso de `now()`" do E6 vieram de instruções em autocommit, em que o início da transação coincide com o da instrução (ver seção 6.1). O mapeamento entre as etapas do teste futuro TJ3 e estes experimentos está em [TEST_STRATEGY.md](TEST_STRATEGY.md#tj1tj9-revogação-da-posse-do-job-com-lote-aberto).

### 1. Modelo de posse e dois caminhos de execução
- **Posse do job** = `jobs.lease_token` da reivindicação, com `status='running'`. Protege o **estado do job**. É **revogada** por qualquer transação que altere `lease_token` **ou** `status` (recuperação, conclusão, falha, liberação graceful, intervenção manual); só o claim gera token novo. **Toda revogação adquire `FOR UPDATE` na linha do job, filtrando pelo token esperado** (seção 2.2), **com uma exceção única:** a liberação do claim com `COMMIT` de resultado desconhecido trava só pelo `id` e confere o token no CAS do `UPDATE` (seção 5; v3.6.6, precisado na v3.6.7, V366-03); o heartbeat não revoga.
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
| **TX0** limpeza/liberação prévia da fonte (só fontes não arquivo; seção 3.1) | R | R `FOR UPDATE` (órfãs e legadas), transação própria com LT, ST e IT (§3.4; ST e IT na v3.6.5, V364-04) |
| TX1 criação da run (todas as fontes; as não arquivo passam a tomar S) | S → R → J → U → (INSERT de R) | S `NO KEY UPDATE`; R `FOR UPDATE` (órfãs e legadas, só feeds de arquivo); J `FOR KEY SHARE` (próprio job, caminho J); U `FOR UPDATE` (arquivo) |
| TX2 lote | R → J → L | R `FOR SHARE`; J `FOR KEY SHARE` (caminho J); escritas em L |
| TX3 finalização | R → J → U → F → L → (UPDATE de R já travado) | R `FOR NO KEY UPDATE`; J `FOR KEY SHARE` (caminho J); U CAS; F `DELETE`; L ausências |
| TX-F (falha por exceção, abort, `shutdown`, `lease_lost`) e encerramento da run no SIGTERM | R → J | R `FOR NO KEY UPDATE` + CAS; J `FOR KEY SHARE` (caminho J) |
| Métricas da run (fora da TX3) | J | J `FOR KEY SHARE` + INSERT em `market_run_metrics` |
| Liberação de órfãs e limpeza legada (manutenção) | R | R `FOR UPDATE SKIP LOCKED`; lê J sem lock |
| Heartbeat | J (uma linha) | `UPDATE` sem alterar `status`/`lease_token` (= `FOR NO KEY UPDATE`) com CAS, em transação própria na conexão dedicada; lock mantido até o `COMMIT` (§5; v3.6.5) |
| Conclusão, falha, liberação graceful (revogações voluntárias) | J (uma linha) | `SELECT … WHERE id AND lease_token AND status='running' FOR UPDATE` e depois `UPDATE` com CAS, na mesma transação, com LT (5 s), ST e IT (§3.4; v3.6.5, V364-11) |
| Claim | J (linhas `queued`) | `FOR UPDATE SKIP LOCKED`, em transação própria com ST e IT; lock mantido até o `COMMIT` (§5; v3.6.5) |
| Liberação do claim com `COMMIT` desconhecido (v3.6.6) | J (uma linha) | `SELECT … WHERE id FOR UPDATE` (sem filtro de token; espera até LT) e `UPDATE` com CAS pelo token, com LT, ST e IT (§5) |
| Recuperação | J (várias, `running`) | `FOR UPDATE SKIP LOCKED` |
| Schedules | `job_schedules` → INSERT em J | `FOR UPDATE SKIP LOCKED` |
| `jobs.cleanup` com guarda de retenção (PR 4) e registro de reconciliação (PR 6; seção 5.3) | lê J e R sem lock → INSERT no registro → `DELETE` em J | o `DELETE` trava (`FOR UPDATE`) só linhas `succeeded`/`dead`, que nenhuma transação de dados trava (o fence exige `status='running'`); o registro é tabela nova, fora da ordem S<R<J<U<F<L, sem lock em linha existente |

**Locks implícitos de FK** (inserir em L trava S e R em `FOR KEY SHARE`; F trava U) ficam fora da ordem, mas `FOR KEY SHARE` só conflita com `FOR UPDATE`, e nenhuma transação toma `FOR UPDATE` em S (ninguém apaga fontes) nem espera em R enquanto segura L.

**Por que não há ciclo envolvendo J:** o único modo que conflita com `FOR KEY SHARE` é `FOR UPDATE`, tomado apenas por **transações de revogação**, que **só tocam a linha (ou linhas) de J e não seguram nenhum outro lock**: a recuperação e o claim com `SKIP LOCKED`, e a conclusão, a falha e a liberação com espera limitada por `lock_timeout`. Uma transação de dados só espera em J se uma revogação já **detém** o `FOR UPDATE`, e quem já o detém não espera mais nada. Uma revogação que **espera** o lote ainda não detém nada que o lote precise. O heartbeat espera no máximo uma revogação em andamento (`lock_timeout` 2 s).

**Único ciclo possível:** inversão de ordem entre linhas de **L** de fontes diferentes (`assignGroup` atualiza anúncios de outras fontes; E7 comprova o mecanismo, não a incidência). Tratamento na seção 3.4. Regra adicional: **nenhuma transação segura `FOR SHARE` numa linha e depois a atualiza** (E7: o upgrade gera deadlock); o lote nunca atualiza a própria run.

### 2.1 Matriz de concorrência
ANT = worker antigo (possivelmente sem posse), NOVO = novo dono, MNT = manutenção. "Espera" = uma transação aguarda o lock da outra. Na coluna de evidência, **E#/EXP** são experimentos já executados; os IDs **T…** são testes planejados ([TEST_STRATEGY.md](TEST_STRATEGY.md#catálogo-por-pr)).

| # | Operações concorrentes | Locks em disputa | Quem espera | Resultado esperado | Deadlock / tratamento | Evidência |
|---|---|---|---|---|---|---|
| 1 | TX2(ANT) × heartbeat(ANT) | R `SHARE` + J `KEY SHARE` × J `NO KEY UPDATE` | ninguém (compatíveis) | lote e renovação prosseguem | — | E4; EXP-NQ só como preparação (os heartbeats não são verificação contada); TJ1 |
| 2 | TX2(ANT) × recuperação(MNT) | J `KEY SHARE` × J `FOR UPDATE SKIP LOCKED` | ninguém: MNT pula | job não é recuperado com o lote aberto; recupera após o fim (≤ 75 s, C2) | — | E4; TJ2 |
| 3 | recuperação(MNT) × heartbeat(ANT) | J `FOR UPDATE` × J `NO KEY UPDATE` | heartbeat (≤ 2 s) | se MNT recuperou: heartbeat 0 linhas, ANT aborta; senão ANT renova | MNT nunca espera | E6, EXP-R3; TR3 |
| 4 | recuperação × recuperação (réplicas) | J `FOR UPDATE SKIP LOCKED` | ninguém | conjuntos disjuntos | — | TR5 |
| 5 | recuperação(MNT) × claim(NOVO) | J `FOR UPDATE SKIP LOCKED` (`running` × `queued`) | ninguém | NOVO só reivindica após o commit de MNT | — | TL1 |
| 6 | conclusão/falha tardia(ANT) × job já de NOVO | `SELECT … AND lease_token=$tokANT … FOR UPDATE` | ninguém | **0 linhas imediatamente** (o token não confere); ANT não espera o lote de NOVO nem altera o job (exceção: linha 6e) | — | TJ8, TL4 |
| 7 | liberação graceful(ANT) × recuperação(MNT) | J `FOR UPDATE` (ambos) | a liberação espera a recuperação (ms) ou a recuperação pula | quem perde vê 0 linhas | — | TL4 |
| 6a | TX2 do próprio dono aberto × conclusão/falha do mesmo dono (**só existe por defeito**: no fluxo normal o handler fecha todas as transações de dados antes de concluir o job) | J `KEY SHARE` × J `FOR UPDATE` | conclusão/falha | revogação só confirma **depois** do commit/rollback do lote; uma transação de dados aberta depois disso (também só por defeito) falha em (2) | `lock_timeout` 5 s → `55P03` → até 3 tentativas, depois desiste (seção 5.1) | EXP2; TJ3, TJ4, TJ9 |
| 6b | TX2 do próprio dono aberto × liberação graceful do mesmo dono (só por defeito ou no SIGTERM antes do fim do lote) | idem | liberação | idem | idem | EXP2; TJ5 |
| 6c | TX2(ANT) aberto × mudança de `status`/`lease_token` sem `FOR UPDATE` (manual, código fora do padrão) | J `KEY SHARE` × `FOR UPDATE` implícito (com 015) / `FOR NO KEY UPDATE` (sem 015) | com 015: a mudança; sem 015: ninguém (**inseguro**) | com 015: só confirma após o lote | migration 015 (P11) | EXP2; TJ6a, TJ6b |
| 6d | TX2(ANT) aberto × claim | claim só seleciona `queued` com `FOR UPDATE SKIP LOCKED` | ninguém | job `running` não é candidato; mesmo forçado a `queued`, o claim pula a linha travada | — | EXP2; TJ7 |
| 6e | liberação do claim(ANT; claim de ANT não confirmou) × job já de NOVO, com lote, heartbeat ou outra transação de NOVO segurando a linha (v3.6.7, V366-03) | J `FOR UPDATE` só pelo `id` × J `KEY SHARE` / `NO KEY UPDATE` / `FOR UPDATE` | a liberação, até LT por execução | nenhuma escrita: `55P03` e nova execução no orçamento, ou lock obtido depois que NOVO solta a linha e CAS com 0 linhas (o token de NOVO não confere); NOVO não é alterado | J só; a liberação não pega outro lock depois, sem ciclo | TY3 (e5) |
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
- **Primeira camada, explícita no código (PR 2):** conclusão, falha e liberação graceful executam `SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE` antes do `UPDATE`, na mesma transação, com `lock_timeout` 5 s. **Exceção única (v3.6.6, V365-01):** a liberação do claim com `COMMIT` de resultado desconhecido trava a linha **só pelo `id`** (`SELECT … WHERE id=$1 FOR UPDATE`), porque precisa esperar a transação do próprio claim, cuja versão ainda não confirmada não satisfaz o filtro de token; o token continua no CAS do `UPDATE` (seção 5). A recuperação usa `FOR UPDATE SKIP LOCKED`; o claim só atua sobre `queued` com `FOR UPDATE SKIP LOCKED`.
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
| Liberação do claim (`COMMIT` desconhecido; v3.6.6, linha acrescentada na v3.6.7, V366-03) | sim, só se o CAS confirmar o token do claim (`running` → `queued`, token `NULL`) | `FOR UPDATE` explícito, **só pelo `id`**, e implícito | idem; o explícito espera qualquer portador da linha (até LT), por isso a liberação não usa o filtro de token |
| `UPDATE` manual ou fora do padrão | sim | `FOR UPDATE` implícito | **o caso que só o índice cobre**: espera o lote |
| `jobs.cleanup` (`DELETE`) | — | `FOR UPDATE` (sempre, por ser `DELETE`) | nenhum; só apaga `succeeded`/`dead` |
| `enqueue` (`INSERT`) | — | — | verificação de unicidade trivial, nunca conflita |

#### 2.2.3 Matriz por operação
| Operação | SQL (resumo) | Lock adquirido | Mantido até | × `KEY SHARE` do lote | × `FOR SHARE` (proibido em J) | Com o lote aberto | Timeout / rollback / deadlock |
|---|---|---|---|---|---|---|---|
| Heartbeat | `UPDATE … SET locked_at, lease_expires_at WHERE id AND lease_token AND status='running'` | `FOR NO KEY UPDATE` | `COMMIT` da transação do batimento (desde a v3.6.4; pior caso, processo congelado ou máquina perdida, 2 × HBQ = 20 s, §6.2; v3.6.5, V364-02) | compatível | conflita | prossegue (renova) | transação própria na conexão dedicada, um batimento por vez, com `SET LOCAL lock_timeout` = HBL (2 s), `statement_timeout` = HBQ (10 s) e `idle_in_transaction_session_timeout` = HBQ (v3.6.4, F-08; IT na v3.6.5, V364-01); qualquer erro → `ROLLBACK` ou conexão dedicada recriada (§5; V364-03); falha conta para o auto-fence |
| Conclusão / falha / liberação | `SELECT … WHERE id AND lease_token AND status='running' FOR UPDATE` + `UPDATE` com CAS | `FOR UPDATE` | `COMMIT` | **conflita**: espera (só se o token for do próprio dono) | conflita | espera o fim do lote; depois CAS 1 linha | `SET LOCAL` LT (5 s), ST (30 s) e IT (30 s) (v3.6.4, F-08); seção 5.1: 0 linhas = posse perdida, sem retry; `55P03`, `57014` ou resultado desconhecido = até 3 execuções no total (seção 3.4), depois desiste |
| Mudança fora do padrão | `UPDATE jobs SET status=…` | com 015: `FOR UPDATE` implícito; sem 015: `FOR NO KEY UPDATE` | fim da transação | com 015: conflita; sem 015: compatível (**inseguro**) | conflita | com 015: espera; sem 015: revoga com o lote aberto | **proibida operacionalmente** em jobs `running`, mesmo com a 015 |
| Recuperação (R-a) | `SELECT … FOR UPDATE SKIP LOCKED` | `FOR UPDATE` nas linhas obtidas | `COMMIT` | conflita: pula a linha | conflita | não recupera; tenta no ciclo seguinte | nunca espera; transação com `SET LOCAL lock_timeout` 2 s, `statement_timeout` 10 s e `idle_in_transaction_session_timeout` 10 s, **constantes fixas**, não configuráveis (seção 5.2; v3.6.4, F-08; IT na v3.6.5, V364-01) |
| Recuperação (R-b) | `UPDATE … WHERE id=ANY($ids) AND <vencido com clock_timestamp()>` | já detém `FOR UPDATE` | `COMMIT` | — | — | — | `statement_timeout` 10 s e `idle_in_transaction_session_timeout` 10 s, constantes fixas da transação de recuperação (v3.6.4, F-08; IT na v3.6.5) |
| Novo claim | `UPDATE … WHERE id=(SELECT … status='queued' … FOR UPDATE SKIP LOCKED)` | `FOR UPDATE` na linha `queued` | `COMMIT` do claim (desde a v3.6.4; pior caso ST + IT = 60 s, §6.2; v3.6.5, V364-02) | conflita: pula | conflita | job `running` não é candidato | nunca espera; transação própria com `SET LOCAL statement_timeout` = ST e `idle_in_transaction_session_timeout` = IT (v3.6.4, F-08; IT na v3.6.5, V364-01); o handler só começa depois do `COMMIT` confirmado (§5) |
| Liberação do claim (`COMMIT` desconhecido; v3.6.6, V365-01) | `SELECT … WHERE id FOR UPDATE` + `UPDATE` com CAS (token, `status='running'`) | `FOR UPDATE` | `COMMIT` | conflita: espera (até LT) | conflita | espera, até LT por execução, qualquer portador da linha (lista completa na seção 5; v3.6.7, V366-04); depois CAS com 0 linhas se o job não for do claim | `SET LOCAL` LT, ST e IT; orçamento de 3 execuções (§3.4); esgotado, nenhuma escrita (§5) |
| Liberação de órfã / limpeza legada | `SELECT … FOR UPDATE [SKIP LOCKED]` em R | `FOR UPDATE` em R | `COMMIT` | (R) conflita com `FOR SHARE` do lote | — | espera/pula o lote | TX1: `lock_timeout` 5 s → `55P03` → 409; TX0 e manutenção com os timeouts da tabela da §3.4 (v3.6.5, V364-04) |

**Ordem global:** as revogações passam de `FOR NO KEY UPDATE` para `FOR UPDATE` em J, mas só tocam J e não adquirem nenhum outro lock depois; a ordem não muda. **`market_ingestion_runs.job_id` continua sem FK** (decisão da 014): uma FK faria cada INSERT de run pegar `KEY SHARE` implícito em J e criaria dependência da limpeza de 14 dias.

### 3. Protocolo das transações de dados
#### 3.1 TX1 — criação da run (corrigida na v3.3, M2; diagnóstico corrigido na v3.4, N-A)
**Comportamento atual da limpeza legada (fato, `ingestion.service.ts`):**
- **Feeds de arquivo (`claimFeedRun`, linhas 66–72):** a limpeza de 60 min roda **dentro** da transação (passa `db`), depois do lock da fonte. Se o upload não está pronto, a função faz `return null` (linha 72): retorno normal, `withTransaction` faz **COMMIT** e a limpeza **é confirmada**. Se há run `running`, lança 409 e a limpeza é desfeita junto com o resto.
- **Fontes não arquivo (`runSource`, linha 218):** a limpeza é um `UPDATE` em autocommit, **fora** de qualquer transação, antes do INSERT da run; fica confirmada qualquer que seja o resultado seguinte.

**Comportamento especificado (desde a v3.4; TX0 nomeada na v3.5), preservando essa semântica em cada caminho:**
```sql
-- TX0 — fontes NÃO arquivo: limpeza/liberação da fonte em transação PRÓPRIA, antes da TX1 (como hoje: confirmada independentemente da TX1)
BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults; ST e IT na v3.6.5, V364-04)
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
- **Guarda F-03 (v3.6, decisão aprovada; seção 5.4):** em fonte não arquivo, caminho J, a TX1 consulta, **depois** dos fences do job e **antes** do `INSERT`, se o job já tem run confirmada; se tiver, termina com COMMIT sem criar run. Leitura sem lock: a ordem de locks acima não muda. Não se aplica a feed de arquivo nem ao caminho D.
- **O que já é assim no código (v3.5, NV13):** a conferência do upload **antes** do INSERT da run já existe em `claimFeedRun` (`SELECT … FOR UPDATE` do upload na linha 71, INSERT na linha 78). A S0.2 **mantém** essa ordem e acrescenta os fences do caminho J e o predicado `job_id IS NULL` da limpeza; não há reordenação do código atual.
- **Mudanças de comportamento que permanecem (justificadas):** (1) a limpeza legada passa a ter o predicado `job_id IS NULL` (M1) e a pegar `FOR UPDATE` antes de alterar (protocolo de locks da run); (2) a liberação por perda de posse, regra (a), é nova; (3) nas fontes não arquivo, a limpeza continua fora da TX1, agora numa transação própria (TX0) em vez de autocommit, para poder pegar o lock; (4) as fontes não arquivo passam a tomar o lock de S na TX1, o que serializa a criação de run por fonte (hoje só o índice parcial serializa) e faz a disputa resultar em 409 antes do INSERT.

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
- **TX3 com resultado desconhecido ou 0 linhas no fence (v3.5, NV9):** se a conexão cair durante a TX3 ou no `COMMIT`, ou se a primeira instrução da TX3 devolver 0 linhas, o worker **relê a run por `id`, sem lock, numa conexão nova**: (i) run terminal com um código **exclusivo da TX3** (seção 3.5) e `job_lease_token = $tok` (a igualdade do token é só conferência de consistência: o token gravado na run não muda depois da TX1) → a TX3 deste dono confirmou (só ele pode ter gravado esse estado: o CAS exige o token e nenhuma outra transação grava esses códigos, teste TO9) → segue para a conclusão do job; (ii) run `running` → não confirmou → nova execução dentro do orçamento da seção 3.4 (se a sessão antiga ainda estiver aberta, a nova execução espera o lock dela até `lock_timeout` e a sessão antiga termina em até ST + IT); (iii) run terminal com outro código → posse perdida, fim. Se a releitura for impossível (banco indisponível), o worker não escreve mais nada; o lease vence e, se a TX3 tinha confirmado, o caso é encontrado pela reconciliação (seção 5.3).
- **Métricas da run:** continuam **fora** da transação da coleta (decisão S0 preservada) e nunca lançam; no caminho J, passam a ser gravadas numa transação própria que primeiro executa (2); sem posse, nada é gravado e a run fica sem métrica (semântica S0: "não medida").

#### 3.4 Erros transitórios e novas tentativas (política exata na v3.5, NV5/NV9; `55P03` em todos os pontos desde a v3.4)
**Regra geral (inalterada):** nenhum timeout, erro ou nova tentativa autoriza liberar posse, renovar lease ou alterar job ou run de outro dono. Toda nova execução reexecuta o fence desde a instrução (1) com o **mesmo** par `($job, $tok)` obtido no claim; o token **nunca** é relido do job. Se a posse foi perdida, o fence ou o CAS devolve 0 linhas e não há nova tentativa.

**Definições:**
- **Unidade de nova tentativa** = uma transação lógica: cada **TX2** (um lote, isto é, uma página), a **TX3**, a **TX-F**, cada **revogação** (conclusão, falha, liberação graceful) e a **liberação do claim** com `COMMIT` desconhecido (v3.6.7, V366-05). TX0 e TX1 não têm novas tentativas.
- **Execução** = uma instância da unidade, do `BEGIN` ao `COMMIT` ou `ROLLBACK`.
- **Contador** = número de execuções da unidade que terminaram com erro contável. **Escopo: a unidade.** Não é compartilhado entre unidades (um lote não consome o orçamento do lote seguinte, da TX3, da TX-F nem das revogações), não é por job e não é global. "Compartilhado" quer dizer apenas que, **dentro da mesma unidade**, todos os erros contáveis (`40P01`, `55P03`, resultado desconhecido) e todos os pontos de espera somam no mesmo contador.
- **Incremento:** ao terminar (`ROLLBACK`) uma execução com erro contável. **Reinício:** nunca dentro da unidade; cada nova unidade começa em zero.
- **Pontos de espera** que podem gerar `55P03`: TX2 instrução (1) (liberação, limpeza ou finalização concorrente da mesma run); TX2 instrução (2) (só enquanto uma revogação detém `FOR UPDATE` na linha do job, milissegundos); escritas em **L** (`market_listings`, linhas de outra fonte disputadas por `assignGroup`); TX3 (em R, U ou L); TX-F (em R ou, por milissegundos, em J).

| Unidade | Erros contáveis | Orçamento | Pausa entre execuções | Ao esgotar |
|---|---|---|---|---|
| TX2 (cada lote) | `40P01`, `55P03` | 1 execução + até **3 novas** (4 no total) | com jitter; valor definido e documentado no PR 4 (não é default desta especificação) | TX-F com `error_code='error'` |
| TX3 | `40P01`, `55P03`, resultado desconhecido (após a releitura da seção 3.3) | 1 + até 3 novas (4) | idem | TX-F com `error` |
| TX-F | `40P01`, `55P03`, `57014`, resultado desconhecido | 1 + até 3 novas (4), **orçamento próprio** (não herda o que sobrou da TX2/TX3); **no SIGTERM, uma única execução** (seção 9, v3.5.1) | idem | desiste sem escrever: a run fica `running`; o handler lança; o job segue a revogação de falha (orçamento próprio); a run é liberada depois pela regra (a) da seção 8, quando o job não tiver mais aquele token (TX1 ou TX0 seguinte da fonte, ou manutenção); o upload continua `ready` e as linhas brutas são preservadas |
| Liberação do claim com `COMMIT` desconhecido (v3.6.6, V365-01 e V365-09; revista na v3.6.7, V366-01, V366-05 e V366-10) | `55P03`, `57014`, resultado desconhecido (**sem releitura**: nova execução direta) | **3 execuções no total**, pausas de 1 s e 2 s (≈ 3 × LT + 3 s = 18 s com os defaults); **no SIGTERM, uma única execução** (seção 9, passo 1) | fixa | nenhuma escrita a mais; o estado final é o da transação antiga do claim: `ROLLBACK` → job `queued` sem tentativa consumida; `COMMIT` → job `running` sem execução, recuperado depois de TTL + G com a tentativa consumida e backoff (seção 5) |
| Revogação (conclusão, falha, liberação) | `55P03`, `57014`, resultado desconhecido | **3 execuções no total** (1 + 2 novas), pausas de 1 s e 2 s | fixa | sequência da seção 5.1; na liberação do SIGTERM, uma única execução (seção 9) |
| TX0, TX1 | — | 1 execução | — | TX0: `ROLLBACK` só da limpeza e segue para a TX1; TX1: 409 ou erro → política de falha do job (backoff) |

**Erros que não contam e não geram nova tentativa:**
- `57014` e `TxDeadlineExceeded` na TX2 ou na TX3: prazo esgotado não melhora com nova tentativa; vão direto à TX-F, que grava `failed` com `error_code='timeout'` (código próprio desde a v3.5.1, para distinguir prazo esgotado de exceção genérica).
- **Por que `57014` conta como erro com nova tentativa na TX-F, mas não na TX2/TX3 (v3.5.2, NA-12):** a TX-F só fecha a run (um CAS em R e um `FOR KEY SHARE` em J); não carrega dados e é curta por construção. Um `57014` nela não vem do volume de trabalho, mas de uma condição do servidor ou de um cancelamento manual (`pg_cancel_backend`), que o SQLSTATE não distingue. Repetir é seguro (CAS idempotente, sem escrita fora da posse) e limitado (4 execuções, ou 1 no SIGTERM); esgotado, a TX-F desiste sem escrever, e nenhum código é gravado por ela (a run fica `running` até a regra (a)). Na TX2 e na TX3, ao contrário, o prazo esgotado tende a se repetir com o mesmo volume. **Limitação:** não há medição de que a nova tentativa da TX-F ajude na prática; a decisão se apoia na assimetria de custo e segurança, não em dados.
- `40P01`, `55P03` e `57014` terminam a execução com `ROLLBACK` no servidor: o resultado é **conhecido** (não confirmou) e não há releitura; a releitura vale só para o resultado desconhecido (conexão perdida).
- **Resultado desconhecido na TX2** (conexão perdida durante o lote ou o `COMMIT`): sem nova tentativa, porque um lote eventualmente confirmado seria reaplicado com contadores errados; vai à TX-F com `error`, e a coleta inteira é refeita numa nova tentativa do job. Os contadores em memória que a TX-F grava podem incluir esse lote; o efeito fica restrito à telemetria de uma run `failed`, sem tocar anúncios nem o upload.
- 0 linhas no fence ou no CAS: posse perdida (`LeaseLostError` → TX-F, que sem posse não escreve), salvo a releitura da TX3 (seção 3.3).
- `40001` não ocorre em READ COMMITTED (nível de todas as transações); não é caso esperado.

**Resultado desconhecido (NV9):** antes de contar a execução, o worker relê sem lock, numa conexão nova. **TX3:** regra da seção 3.3. **TX-F:** idempotente (CAS em `status='running'`); a nova execução devolve 0 linhas se a anterior confirmou. **Revogação:** relê o job por `id`; `status='running' AND lease_token=$tok` → não confirmou → nova execução dentro do orçamento; caso contrário → para sem escrever (pode ter sido a própria revogação ou outra; nos dois casos não há o que fazer). Releitura impossível (banco indisponível) → nenhuma escrita a mais; segue a seção 5.1. **Liberação do claim (v3.6.7, V366-01): não usa esta releitura.** Uma leitura sem lock pode ver a versão `queued` enquanto a transação antiga do claim não terminou e levar a uma conclusão errada; o resultado desconhecido de uma execução leva **direto a uma nova execução** dentro do orçamento, e o próprio `SELECT … WHERE id FOR UPDATE` é a leitura que decide.

**Desistência prematura (vivacidade, não segurança):** como o orçamento é por unidade, falhas em lotes anteriores não reduzem o orçamento dos seguintes nem o da TX3, da TX-F ou das revogações. O risco residual é uma unidade esgotar as 4 execuções (cerca de 4 × LT = 20 s mais as pausas) enquanto um lote legítimo de **outra fonte** segura linhas de L por até BT + ST = 75 s (`assignGroup`). Consequência: TX-F com `error`, upload `ready`, linhas preservadas, uma tentativa do job consumida e nova tentativa com backoff; nenhuma perda de dado nem de posse. **Os defaults não foram alterados** (não há medição que justifique); a frequência deve ser medida em homologação pelos logs estruturados do PR 6 antes de qualquer ajuste.

**Prazo esgotado repetido no mesmo upload (v3.5.1, P2-7; reescrito na v3.5.2, NA-1: sinal operacional, não diagnóstico causal):** uma TX3 que estoura `statement_timeout` ou BT por volume (por exemplo, um feed de até 50 mil linhas brutas a apagar, risco já registrado em P3) pode falhar **da mesma forma em várias tentativas do job**. O que acontece, sem nenhum mecanismo novo: cada tentativa termina na TX-F com `failed`/`timeout`; o upload fica `ready` e as linhas brutas preservadas (atomicidade e contadores intactos, porque a transação inteira volta); o job repete **só até `max_attempts`** (default 5, `005_jobs.sql:9`) com backoff (`shared/jobs.ts:16`) e termina `dead` (RC-3). Não é repetição infinita, mas cada tentativa reprocessa o arquivo nas TX2 e renova `last_seen_at` dos anúncios vistos, o que o código quer evitar (`partner-feed.service.ts:162–163`). **Limites do sinal:** (i) SQLSTATE `57014` (`query_canceled`) cobre tanto `statement_timeout` quanto cancelamento manual (`pg_cancel_backend`) e outras interrupções do servidor; (ii) o mesmo código `timeout` é gravado para prazo esgotado na **TX2 e na TX3** (e para `TxDeadlineExceeded`); (iii) duas ocorrências em backoff de 30 a 240 s não excluem carga transitória do servidor (I/O, autovacuum, checkpoint); (iv) o critério só existe para feed de arquivo, porque fontes não arquivo não têm `feed_upload_id`. Por isso, **duas ou mais runs do mesmo `feed_upload_id` com `error_code='timeout'` são um sinal operacional para encaminhar à análise, não a prova de que o problema é determinístico ou está na TX3.** **O que o operador tem e não tem (v3.5.4, A-08):** *evidências persistidas*: `error_code`, `feed_upload_id`, `started_at`/`finished_at`, contadores e o número de runs com `timeout` do mesmo upload; *sinais auxiliares de diagnóstico*: o texto livre de `error_message` (por exemplo, "canceling statement due to statement timeout" × "canceling statement due to user request") e a carga do banco no horário, que **não constituem classificação estruturada nem confiável** da causa; *classificação estruturada futura*: a pendência F-02 abaixo (não existe hoje, nem o seu formato); *o que o operador ainda não pode concluir com segurança*: se a causa foi volume, carga transitória ou cancelamento, e em qual transação ocorreu. A gravação da transação no `error_message` pela TX-F do PR 4 é requisito, mas, sendo texto livre, também é só sinal auxiliar. **Pendência F-02 (antes do PR 4):** o texto livre não basta para classificar (a mensagem é truncada em 500 caracteres por `fail()` em `ingestion.service.ts`, `message.slice(0, 500)`; depende do idioma do servidor; `TxDeadlineExceeded` não tem mensagem do servidor); é preciso definir um formato legível por máquina com transação, etapa, SQLSTATE e tempo decorrido comparado com ST/BT. Esta especificação não propõe mudança de schema. A detecção automática (log estruturado e item no `/admin/jobs/health`) é do PR 6; até lá, a consulta é manual (DEPLOYMENT). **Saídas possíveis após a análise (decisão do operador):** aguardar e coletar de novo se a causa foi carga transitória; um envio novo do parceiro (que substitui o upload pendente e apaga as linhas brutas dele, seção 5.1 e DEPLOYMENT); ou ajuste de ST/BT dentro das regras C1–C3 e R-SG. **Não existe** redução automática de lote nem divisão da TX3; qualquer mudança no volume da TX3 altera a atomicidade aprovada (P3) e exige **decisão de desenho ainda não tomada** (pendência, medir em homologação).

**Timeouts por unidade do protocolo (decisão F-08, v3.6.4; revista na v3.6.5, V364-01 a V364-06 e V364-10, e na v3.6.6, V365-01 a V365-15).** Toda unidade do protocolo S0.2 roda numa transação explícita que começa com `SET LOCAL` dos seus timeouts. **Toda transação explícita do protocolo tem `idle_in_transaction_session_timeout`** (IT, ou a constante da recuperação, ou HBQ no heartbeat): **a partir do `SET LOCAL` desse timeout**, nenhuma janela entre instruções, nem entre a última instrução e o `COMMIT`, fica sem limite no servidor. Antes dele (entre o `BEGIN` e os `SET LOCAL`) vale o padrão do servidor, que pode ser 0; nessa janela ainda não há lock de linha, e a implementação envia `BEGIN` e os `SET LOCAL` em sequência imediata, sem trabalho do cliente entre eles (ou numa única consulta simples) (v3.6.6, V365-06). **Nenhum timeout é configurado como padrão de sessão** (pool, banco ou role), e a API (inclusive `uploadFeed`) e os handlers do worker fora do protocolo (`jobs.cleanup`, `market.aggregate`, `market.freshness_snapshot`, `market.alerts`, `market.sync_schedules`, `credits.monthly_grant`) mantêm o comportamento atual. Valores: os defaults da tabela de parâmetros (DEPLOYMENT), **ainda não validados por medição de produção**.

| Unidade | `lock_timeout` | `statement_timeout` | `idle_in_transaction_session_timeout` | PR |
|---|---|---|---|---|
| TX0 (limpeza prévia da fonte, §3.1) | LT | **ST** | **IT** | 4 |
| TX1, TX2, TX3 | LT | ST | IT | 4 |
| TX-F | LT | ST | IT | 4 |
| Métricas da run (transação própria, §3.3) | LT | **ST** | **IT** | 4 |
| Revogações: conclusão e falha / liberação graceful | LT | ST | IT | 2 / 3 |
| Claim | — (`SKIP LOCKED`, nunca espera) | ST | **IT** | 2 |
| Liberação do claim com `COMMIT` desconhecido (§5; v3.6.6) | LT | ST | IT | 2 |
| Recuperação (R-a, R-b; seção 5.2) | 2 s, constante | 10 s, constante | **10 s, constante** | 2 (no laço de manutenção a partir do PR 3) |
| Liberação de órfãs e limpeza legada na manutenção (§8) | — (`SKIP LOCKED`, nunca espera) | **ST** | **IT** | 3 (regra (a), que depende do vínculo run→job, no PR 4) |
| Schedules da manutenção (§9) | **LT** (o `INSERT … ON CONFLICT` pode esperar uma inserção concorrente da mesma chave) | **ST** | **IT** | 3 |
| Heartbeat (conexão dedicada) | HBL | HBQ | **HBQ** | 2 |

Em negrito, o que a v3.6.5 acrescentou ou explicitou em relação à v3.6.4; a linha da liberação do claim é da v3.6.6. **CC (`client_connection_check_interval`, V365-13):** a tabela não tem coluna de CC porque as unidades em que ele é aplicado são definidas no PR 2; a escolha é **critério de aceite do PR 2** (ROADMAP): antes do merge, o PR 2 acrescenta a coluna CC a esta tabela, e o TY1 confere o valor nessas unidades. Fora desta tabela não há transação do protocolo: o `uploadFeed` é da API, e o `enqueue` e o `jobs.cleanup` não seguram lock em job `running` (§2).

- **Por que IT = HBQ no heartbeat, e não o parâmetro IT (V364-01):** a transação do batimento tem uma instrução; entre a resposta do `UPDATE` e o `COMMIT` só há o tempo do cliente. Com HBQ, o batimento inteiro segura a linha do job no servidor por no máximo 2 × HBQ (instrução + ociosidade), o que fica abaixo de 2 × HB por R-HBT e mantém o limite da §6.2 implicado pelas regras existentes, sem regra nova. Com o parâmetro IT (30 s) o limite dependeria de uma relação que nenhuma regra valida. **Limite:** com HBQ configurado muito baixo (R-HBT permite a partir de HBL + 1 ms), uma pausa do laço de eventos do worker entre a resposta do `UPDATE` e o envio do `COMMIT` pode encerrar a sessão (`25P03`); é falha de batimento (vivacidade), tratada como abaixo.
- **Rollback e reconexão (V364-03):** qualquer erro numa unidade termina a transação com `ROLLBACK` no cliente (`withTransaction`, PR 2). Se o `ROLLBACK` falhar, se a conexão tiver sido encerrada ou se o resultado for desconhecido, a conexão é **descartada** (`release(true)` no pool; na conexão dedicada, `end()` e uma conexão nova para o batimento seguinte) e nunca volta a ser usada com uma transação abortada (que devolveria `25P02` a todas as instruções seguintes).
- **Erro assíncrono da conexão (V364-05):** o servidor pode encerrar a sessão enquanto o cliente está ocioso dentro da transação (`25P03`, por IT) ou por outro motivo (`57P01`, perda de rede). No `pg` 8.23.1, sem consulta ativa, isso chega como evento `'error'` do `Client` (`node_modules/pg/lib/client.js:416–433`), e o `pg-pool` 3.14.0 remove o seu listener enquanto o cliente está emprestado (`node_modules/pg-pool/index.js:344`). **Regra:** toda conexão usada numa unidade do protocolo, e a conexão dedicada do heartbeat, tem um listener `'error'` próprio enquanto está emprestada; o listener registra o SQLSTATE, marca a conexão como inutilizável e impede que o evento sem tratamento encerre o processo. A instrução seguinte falha com "Client has encountered a connection error and is not queryable", sem SQLSTATE (`client.js:767`); a unidade trata esse caso, o `25P03` recebido numa consulta ativa e a perda de conexão como **resultado desconhecido**: releitura (NV9, acima; v3.6.6, V365-05) e contagem no orçamento da unidade, conforme as tabelas acima. Por unidade (v3.6.6, V365-14): TX2 → TX-F com `error`, sem nova tentativa; TX3 → releitura da seção 3.3; TX-F → nova execução idempotente; revogações → releitura NV9 e nova execução no orçamento; liberação do claim → nova execução direta no orçamento, sem releitura (v3.6.7, V366-01); TX0 e TX1 → a execução única falha (TX0 segue para a TX1; TX1 segue a política de falha do job); métricas da run → nada gravado (nunca lançam, §3.3); heartbeat → falha de batimento; claim → regra do claim na seção 5; recuperação, liberação de órfãs e limpeza legada na manutenção e schedules → o passo é registrado e tenta no ciclo seguinte (seção 9). A classificação é conservadora: um `25P03` observado de fato implica `ROLLBACK`, mas o cliente nem sempre distingue esse caso de uma conexão perdida.
- **Erro em conexão ociosa do pool (v3.6.6, V365-15):** fora de uma unidade, uma conexão ociosa no pool do worker que o servidor encerre (`57P01`, reinício, rede) faz o `pg-pool` 3.14.0 removê-la e emitir `'error'` no próprio `Pool` (`node_modules/pg-pool/index.js:56–62`); sem listener, o evento encerra o processo. **Regra (PR 2):** o processo do worker registra `pool.on('error')`, que só registra o evento (SQLSTATE, sem dados da conexão) e não faz nada mais: a conexão já foi descartada pelo `pg-pool`, e a próxima unidade obtém outra. **Onde (v3.6.7, V366-09):** o registro fica no ponto de entrada do worker (`apps/api/src/worker.ts`, ao iniciar), **não** em `apps/api/src/db/pool.ts`, que é compartilhado com a API: a API roda em outro processo (`server.ts`), com a sua própria instância do pool, e não executa `worker.ts`, de modo que nenhum comportamento muda na API. Hoje `db/pool.ts:9` não registra esse listener; o mesmo risco existe na API, que fica fora da S0.2 e não é alterada por esta especificação.
- **Por quê (decisão da v3.6.4):** um padrão de sessão no pool do worker atingiria os handlers fora do protocolo, cujas instruções (por exemplo, o `DELETE` do `jobs.cleanup` e as agregações do `market.aggregate`) não têm duração medida; parâmetros de sessão também não valem sob PgBouncer em modo transação; `SET LOCAL` vale com qualquer padrão do servidor (o CI usa `postgres:16`, sem timeout) e é o padrão que a TX1–TX3 já seguem. **Não há parâmetro novo nem regra de parâmetro nova** (R-*, C*; a matriz V1–V13 não muda); as regras novas da v3.6.5 e da v3.6.6 são de desenho (listener, batimento único, claim confirmado, liberação do claim), não de parâmetro (V365-14). As unidades usam LT, ST, IT, HBL e HBQ, e R-LT (LT < ST) garante que uma espera por lock termina com `55P03` antes do `57014`. As constantes de 2 s e 10 s da recuperação não são configuráveis e não entram na tabela de parâmetros. CC (`client_connection_check_interval`, parâmetro do PR 2) segue o mesmo padrão por transação; as unidades em que ele é aplicado são definidas no PR 2 (V364-14). **Alternativas descartadas:** padrão de sessão no pool do worker; configuração no banco ou no role (depende do ambiente e atingiria todos os handlers); só `query_timeout` do cliente (não cancela a instrução no servidor nem libera locks); manter unidades só com LT (instruções sem limite no servidor e premissa do `57014` contável perdida); pool separado para o protocolo (dobra conexões e tem a mesma limitação sob PgBouncer); claim e heartbeat em autocommit com parâmetros de sessão na conexão dedicada (contraria a regra de nenhum padrão de sessão e não vale sob PgBouncer).
- **Consequências:** (i) com ST valendo na TX-F e nas revogações, um `57014` nelas vem de ST ou de cancelamento, e a justificativa NA-12 (acima, na lista de erros) mantém a premissa; (ii) cada execução da TX-F e da liberação tem teto de ST no servidor; o prazo nominal do encerramento (seção 9) continua nominal, e o limite rígido continua sendo o timer; (iii) **as garantias temporais foram revistas por unidade na §6.2 (v3.6.5, V364-01):** C1, C2, C3 e R-SG continuam com o mesmo enunciado; C1 cobre as unidades com ST e IT, e o heartbeat, o claim e a recuperação têm limites próprios, implicados pelas regras existentes; o `jobs.cleanup` só apaga jobs `succeeded`/`dead`; (iv) claim e heartbeat passam a ter `BEGIN`/`COMMIT` explícitos: **idas a mais ao banco por execução: até quatro no claim (`BEGIN`, dois `SET LOCAL`, `COMMIT`) e até cinco no heartbeat (`BEGIN`, três `SET LOCAL`, `COMMIT`), mais uma em cada unidade em que o PR 2 aplicar o `SET LOCAL` de CC** (até cinco e seis; v3.6.7, V366-10), no protocolo estendido, em que cada uma é uma mensagem própria; ficam duas se `BEGIN` e os `SET LOCAL` forem enviados numa única consulta simples; custo não medido (V364-06; corrigido na v3.6.6, V365-02); (v) o lock do claim e o do heartbeat passam a ser mantidos até o `COMMIT`, não até o fim da instrução (§2.2.3; V364-02).
- **Fora da F-08:** se o heartbeat terá também um `query_timeout` do cliente para rede caída (o `statement_timeout` do servidor não responde sem rede) é decisão da **F-15** (PR 3; ROADMAP), que passou a incluir esse ponto (V364-07); o auto-fence por SF já limita, pelo tempo, o período sem renovação confirmada.
- **Testes:** TP4 e TY1–TY5 (TEST_STRATEGY).

#### 3.5 Classificação dos desfechos da coleta (v3.4, N-C)
O código atual (`ingestion.service.ts:255–296`, `partner-feed.service.ts:172–186`) distingue **resultado de negócio** (o `runSource` **retorna** um status diferente de `succeeded`) de **exceção** (o `runSource` chama `fail()` e **relança**). **Ressalva (v3.5, NV11):** o `fail()` com relançamento só existe dentro do `try` do laço de páginas (linhas 241–266); exceções depois de criada a run e fora desse `try` (linha 238 e linhas 269–296) saem hoje **sem** `fail()` e deixam a run `running` (AF16). Na S0.2 todo o caminho depois da TX1 termina na TX3 ou na TX-F, inclusive essas exceções (teste TO7). A S0.2 preserva a distinção entre resultado de negócio e exceção e acrescenta os desfechos novos (abort, `shutdown`, `lease_lost`):

| Desfecho | Como surge | Run | Upload (feed de arquivo) | Linhas brutas | Transação |
|---|---|---|---|---|---|
| sucesso | percorreu a fonte | `succeeded` | `ingested` (+ `ingested_at`) | apagadas | TX3 |
| `all_rejected` | resultado de negócio | `failed` | **`failed`** | apagadas | TX3 |
| `empty_response` | resultado de negócio | `failed` | **`failed`** | apagadas | TX3 |
| `page_limit` | resultado de negócio | `partial` | **`failed`** | apagadas | TX3 |
| `rate_limited` | resultado de negócio (com novo job de retry, como hoje) | `partial` | **`failed`** | apagadas | TX3 (+ `enqueue` só se o CAS da run afetar 1 linha) |
| exceção (`error`, `unavailable`, `timeout` para `57014`/`TxDeadlineExceeded`, tentativas esgotadas) | `runSource` lança | `failed` com o código | **permanece `ready`** (retry) | **preservadas** | TX-F |
| abort por `ctx.signal` (auto-fence) | o handler para na fronteira de instrução | `failed`, `error_code='lease_lost'` | **permanece `ready`** | **preservadas** | TX-F |
| `shutdown` (SIGTERM) | abort por encerramento | `failed`, `error_code='shutdown'` | **permanece `ready`** | **preservadas** | TX-F (passo 5 da seção 9) |
| `lease_lost` detectado num fence (0 linhas) | `LeaseLostError` | `failed`, `error_code='lease_lost'` **só se o CAS ainda passar**; se a run já foi liberada por outro, nada é escrito | **permanece `ready`** | **preservadas** | TX-F |

```sql
-- TX-F: falha por exceção, abort, shutdown ou lease_lost (nunca toca o upload nem as linhas brutas)
BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults; ST e IT desde a v3.6.4, F-08)
UPDATE market_ingestion_runs SET status='failed', finished_at=clock_timestamp(), error_code=$code, error_message=$msg, <contadores>
 WHERE id=$run AND status='running' AND job_id=$job AND job_lease_token=$tok;   -- caminho D: AND job_id IS NULL; 0 linhas = run já não é deste dono: nada a fazer
-- caminho J: SELECT 1 FROM jobs WHERE id=$job AND lease_token=$tok AND status='running' FOR KEY SHARE;  (0 => ROLLBACK: não escreve sem posse)
COMMIT;
```
- **Abort (`ctx.signal`) e `shutdown` não passam pelo `fail()` genérico** do `catch` atual de `runSource`: o handler identifica o motivo do abort e vai direto à TX-F com o código próprio, para que nenhum caminho de abort marque o upload `failed` nem grave `error` no lugar de `shutdown`/`lease_lost`. Isso resolve o conflito com o passo 5 do SIGTERM (seção 9), que usa a mesma TX-F.
- A ordem dos locks na TX-F é R → J (a mesma da TX2/TX3, seção 2). Novas tentativas da TX-F: orçamento próprio de 1 + 3 execuções; esgotado, desiste sem escrever (seção 3.4).
- Toda transação que marca o upload `failed` é a TX3; nenhuma outra toca o upload depois da TX1.

**Conjunto fechado de códigos por transação (v3.5; base da reconciliação, seção 5.3; teste TO9):**
| Quem grava | Estados terminais da run | Upload (feed de arquivo) |
|---|---|---|
| TX3 | `succeeded` (`error_code` nulo); `partial` com `page_limit` ou `rate_limited`; `failed` com `all_rejected` ou `empty_response` | `ingested` ou `failed`, com `run_id` da run |
| TX-F | `failed` com `error`, `unavailable`, `timeout`, `lease_lost` ou `shutdown` | não toca (`ready`) |
| Liberação de órfã, regra (a) (seção 8) | `failed` com `lease_lost` | não toca |
| Limpeza legada, regra (b) (só caminho D) | `failed` com `stale` | não toca |
Nenhuma transação grava um código fora da sua linha. Por isso, numa run do caminho J, os estados da linha TX3 provam que a TX3 **daquele token** confirmou o trabalho.

### 4. Teorema: o worker antigo não produz efeitos após a perda efetiva da posse (caminho J)
Seja ANT o worker antigo, `t_J` o commit que tira o token de ANT da linha do job e `t_R` o commit que tira a run de ANT de `running`.
1. **`t_J` não ocorre dentro de uma transação de dados aberta de ANT:** TX1/TX2/TX3 seguram `FOR KEY SHARE` em J de (2) até o fim, e **toda** transação que revoga precisa de `FOR UPDATE` em J: recuperação e claim com `SKIP LOCKED` (pulam a linha, E4), conclusão, falha e liberação com `SELECT … FOR UPDATE` explícito (esperam o fim do lote, EXP2), a liberação do claim com `SELECT … WHERE id FOR UPDATE` explícito (também espera; seção 5; v3.6.7, V366-03) e, com a 015, qualquer outro `UPDATE` dessas colunas. Se a revogação confirmou antes de (2), (2) devolve 0 linhas e a transação faz rollback (EXP2). **Com a 015 aplicada, a garantia vale também para SQL manual; sem ela, vale só para o código que segue o padrão.**
2. **`t_R` não ocorre dentro de TX2/TX3 abertas de ANT:** `FOR SHARE`/`FOR NO KEY UPDATE` em R conflitam com o `FOR UPDATE` da liberação (E2, E5, E9). A limpeza legada não alcança runs do caminho J (`job_id IS NULL`).
3. **Depois de `t_J`**, toda TX1/TX2/TX3 de ANT falha em (2); toda conclusão, falha ou liberação de ANT devolve 0 linhas já no `SELECT … FOR UPDATE` (token não confere); a liberação do claim de ANT, que trava só pelo `id`, obtém a linha (depois de esperar, até LT, quem a segurar) e afeta **0 linhas no CAS** do `UPDATE` (token não confere), sem escrita (v3.6.7, V366-03); todo heartbeat de ANT afeta 0 linhas; métricas também falham em (2). **Depois de `t_R`**, toda TX2/TX3 de ANT falha em (1)/no CAS da run.
4. Portanto, após `min(t_J, t_R)`, nenhuma escrita de ANT no inventário da seção 7 pode ser confirmada. Entre `t_R` e `t_J`, ANT ainda é dono do job e só pode registrar a falha do job (CAS válido), o que é legítimo.
5. **Caminho D:** não há job; a exclusão vem do lock de S, do índice de run ativa e do fence (1) do caminho D. Só a limpeza legada de 60 min pode tirar a run de `running`.
6. Efeitos fora do banco: nenhum handler atual escreve em sistemas externos; um adaptador futuro com efeito externo exigirá fence próprio no recurso.

### 5. Claim, heartbeat, recuperação e conclusão
```sql
-- claim: token novo por reivindicação; SKIP LOCKED não espera, então now() em run_at só afeta a latência
BEGIN; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- ST, IT (defaults; ST na v3.6.4, F-08; IT na v3.6.5, V364-01)
UPDATE jobs SET status='running', attempts=attempts+1, locked_by=$worker,
       locked_at=clock_timestamp(), claimed_at=clock_timestamp(),
       lease_token=gen_random_uuid(), lease_expires_at=clock_timestamp()+make_interval(secs=>$ttl)
 WHERE id=(SELECT id FROM jobs WHERE status='queued' AND run_at<=now() ORDER BY run_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
   AND status='queued'
RETURNING id, type, payload, attempts, max_attempts, lease_token, lease_expires_at;
COMMIT;   -- o handler só começa depois deste COMMIT confirmado (v3.6.5, V364-15)

-- liberação do claim: só quando o COMMIT acima tem resultado desconhecido; conexão nova (v3.6.6, V365-01)
BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults)
SELECT status, lease_token FROM jobs WHERE id=$1 FOR UPDATE;   -- SÓ pelo id: espera (até LT) a transação antiga do claim terminar; 55P03 => nova execução no orçamento
-- se status='running' AND lease_token=$2 (o claim confirmou):
UPDATE jobs SET status='queued', attempts=GREATEST(attempts-1,0), run_at=clock_timestamp(), last_error='claim não confirmado; liberado sem executar',
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running';
-- caso contrário (o claim não confirmou, ou o job já é de outro): nenhuma escrita
COMMIT;

-- heartbeat (conexão dedicada; um batimento por vez); 0 linhas = posse perdida
BEGIN; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='10s';   -- HBL, HBQ, HBQ (defaults; v3.6.4, F-08; IT = HBQ na v3.6.5, V364-01)
UPDATE jobs SET locked_at=clock_timestamp(), lease_expires_at=clock_timestamp()+make_interval(secs=>$ttl)
 WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING lease_expires_at;
COMMIT;   -- a renovação só vale depois deste COMMIT confirmado; qualquer erro => ROLLBACK ou conexão recriada (v3.6.5, V364-03)

-- conclusão / falha / liberação graceful são REVOGAÇÕES: transação própria; o SELECT filtra pelo token ANTES de esperar o lock
BEGIN; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults; ST e IT desde a v3.6.4, F-08)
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

**Claim e heartbeat em transação explícita (v3.6.5, V364-03 e V364-15; revisto na v3.6.6, V365-01, V365-03, V365-04, V365-09, V365-10 e V365-14):**
- **Claim confirmado:** o handler só começa depois de o `COMMIT` do claim ser confirmado; antes disso o worker não tem posse. Erro antes do `COMMIT` (`57014`, `25P03`, perda de conexão antes do `UPDATE` responder) → `ROLLBACK` ou conexão descartada; o job continua `queued`, sem tentativa consumida.
- **`COMMIT` do claim com resultado desconhecido (v3.6.6, V365-01; substitui a releitura sem lock da v3.6.5; revisto na v3.6.7, V366-01, V366-04, V366-05, V366-08 e V366-10):** o handler **não** executa. O worker abre uma conexão nova e faz a **liberação do claim** (bloco acima), uma transação própria com LT, ST e IT: o `SELECT … FOR UPDATE` **só pelo `id`** espera, até LT, que a transação antiga do claim termine. Isso é necessário porque, enquanto ela não termina, a versão visível da linha ainda é `queued`, e um `SELECT` filtrado pelo token devolveria 0 linhas **sem esperar**, levando o worker a concluir "não confirmou" antes da hora; era a falha da v3.6.5. **Premissa:** semântica documentada do READ COMMITTED (as condições do `WHERE` são avaliadas na versão visível no snapshot; uma linha que casa e está sendo atualizada por transação em andamento faz o `FOR UPDATE` esperar e, depois, reavaliar a versão nova); o EXP-M9 não cobre este cenário e nenhum experimento foi executado (V366-08); a verificação é o TY3 (e3) e (e4) no PR 2. Depois de obter o lock, a transação antiga terminou, e a linha lida é definitiva: `status='running'` com o token do claim → o claim confirmou, e o `UPDATE` com CAS devolve o job a `queued` com `attempts − 1`, sem executar e sem backoff (como o claim em voo do SIGTERM, seção 9, passo 1), com `last_error='claim não confirmado; liberado sem executar'`; qualquer outro estado → o claim não confirmou (ou o job já é de outro worker), e nada é escrito.
  - **Orçamento** (tabela da §3.4): 3 execuções, pausas de 1 s e 2 s; **no SIGTERM, uma única execução** (seção 9, passo 1; V366-05). `55P03` e `57014` contam. **Resultado desconhecido** de uma execução (por exemplo, a conexão da liberação cai durante a espera ou o `25P03` por IT) leva **direto a uma nova execução**, sem releitura sem lock (V366-01): uma leitura sem lock poderia ver `queued` com a transação antiga ainda pendente e repetir a falha da v3.6.5; o próprio `SELECT … WHERE id FOR UPDATE` é a releitura que decide, e o CAS torna a nova execução idempotente (se a anterior já tinha liberado, a linha está `queued` sem o token e nada é escrito).
  - **Esgotado:** nenhuma escrita a mais; o estado final é o da transação antiga: se ela fizer `ROLLBACK`, o job continua `queued`, sem tentativa consumida; se ela confirmar mais tarde, o job fica `running` sem execução e sem heartbeat, e a recuperação o devolve depois de TTL + G, **com a tentativa consumida e backoff** (na última tentativa, `dead` sem ter executado).
  - **Orçamento × IT (V366-10):** a transação antiga só segura a linha enquanto não termina. Se o `COMMIT` chegou ao servidor, ela termina em milissegundos e a liberação obtém o lock na primeira execução. Se o `COMMIT` não chegou, a sessão antiga fica ociosa em transação até o servidor perceber o socket fechado ou até IT (30 s), e então faz `ROLLBACK`. Com IT > 3 × LT + 3 s (30 > 18 com os defaults), o orçamento pode se esgotar antes desse `ROLLBACK`; o desfecho é o correto (job `queued`, sem tentativa consumida), porque o `ROLLBACK` acontece de qualquer forma; com IT ≤ 3 × LT + 3 s, a última execução obtém o lock depois do `ROLLBACK`, vê `queued` e não escreve. Nos dois casos não há escrita errada. **Risco residual:** o `COMMIT` chega ao servidor depois de esgotado o orçamento (atraso de rede entre ≈ 18 s e IT, ou espera de replicação síncrona no `COMMIT`); o job fica `running` sem execução até a recuperação, com a tentativa consumida. Não é testável de forma determinística além do TY3 (e3); fica registrado.
  - **Segurança:** a liberação nunca escreve sem que o CAS confirme o token e `status='running'`, e o worker nunca executa sem `COMMIT` confirmado.
  - **Custo da exceção ao filtro de token (lista completa na v3.6.7, V366-04):** o `SELECT … WHERE id FOR UPDATE` conflita com **qualquer** lock na linha e, por execução, espera até LT por: (a) a transação antiga do próprio claim (o caso pretendido); (b) se o claim não confirmou e outro worker já assumiu o job: a TX1, a TX2, a TX3, a TX-F e as métricas dele (`FOR KEY SHARE`), o heartbeat dele (`FOR NO KEY UPDATE`, até 2 × HBQ) e as revogações dele (`FOR UPDATE`); (c) o claim de outro worker ainda aberto sobre a mesma linha (`FOR UPDATE`, até ST + IT); (d) a recuperação com a linha travada (até 20 s, constantes da §5.2). Em todos, o desfecho é `55P03` e nova execução no orçamento, ou lock obtido e CAS com 0 linhas quando o job não é do claim; nunca escrita errada. **Não comprovado:** se um pedido `FOR UPDATE` em espera atrasa locks compatíveis pedidos depois dele (por exemplo, o `FOR KEY SHARE` do lote seguinte do outro dono) ou, ao contrário, é ultrapassado por eles e fica sem o lock até `55P03`; a v3.6.6 afirmava o primeiro sem evidência, e a frase foi retirada (V366-04). Em qualquer dos dois comportamentos o efeito é de vivacidade, limitado a LT por execução, e só neste caminho raro; a verificação experimental fica para antes do PR 2, em banco descartável e com autorização.
- **Um batimento por vez:** o timer do heartbeat é encadeado (`setTimeout` agendado no fim do batimento anterior): o próximo batimento começa em max(início do anterior + HB, fim do anterior), e nunca há dois batimentos em voo na conexão dedicada (instruções de dois batimentos intercaladas fariam um `COMMIT` confirmar os dois). "Fim" inclui o `ROLLBACK` e o descarte da conexão em caso de erro.
- **Erro no batimento:** `55P03`, `57014`, `25P03`, perda de conexão ou `COMMIT` com resultado desconhecido → `ROLLBACK` (0 linhas no `UPDATE` não é erro: é posse perdida, seção 9; v3.6.6, V365-14); se ele falhar ou a conexão estiver encerrada, a conexão dedicada é descartada e o batimento seguinte abre outra, com tempo de conexão limitado a HBQ no cliente. O batimento conta como **falha** (renovação não confirmada), mesmo que o `COMMIT` desconhecido tenha confirmado (nesse caso o lease só foi estendido, com o mesmo token). Depois de o timer do heartbeat ser parado (conclusão, desistência, encerramento), não há reconexão.
- **Auto-fence por tempo:** SF conta o tempo desde o início do `UPDATE` da última renovação **confirmada pelo `COMMIT`** (h, abaixo), não o número de batimentos; um batimento atrasado, pulado ou falho só pode antecipar o auto-fence (vivacidade), nunca adiá-lo além de SF.
- **Instante h (precisado na v3.6.6, V365-10):** é o instante, **no relógio do worker**, em que o `UPDATE` do batimento é enviado (o `BEGIN` e os `SET LOCAL` vêm antes e não entram em h). O lease é gravado pelo **relógio do servidor** (`clock_timestamp()` durante esse `UPDATE`) + TTL, e o `UPDATE` dura no máximo HBQ; daí `h + TTL ≤ lease_expires_at ≤ h + HBQ + TTL` (seção 5.1), **desconsiderando** a diferença entre os dois relógios e a latência de rede (milissegundos com NTP), que estas cotas não modelam. O `COMMIT` só torna a renovação visível; se ele não acontecer, vale o lease anterior. O auto-fence usa só o relógio do worker (SF desde h), e a segurança não depende dessas cotas (token e CAS). **No claim**, h é o instante do envio do `UPDATE` do claim: o lease inicial é gravado nele, e o auto-fence conta SF a partir dele mesmo que o `COMMIT` chegue depois. O primeiro batimento começa em max(h + HB, confirmação do `COMMIT` do claim), e a confirmação pode levar até ST (o `UPDATE`) mais o `COMMIT`; por isso a garantia do primeiro batimento vem de C3 e R-SF, não de R-HBT (seção 6.2; corrigido na v3.6.7, V366-07).

#### 5.1 Resultados de uma revogação voluntária (M9; sequência completa na v3.4, N-B)
| Situação | O que acontece no `SELECT … FOR UPDATE` | Resultado | Retry |
|---|---|---|---|
| Token não confere / job já pertence a outro worker / job não está mais `running` | a linha não satisfaz o predicado na versão visível: **0 linhas sem esperar lock**, mesmo que o novo dono tenha um lote aberto (EXP-M9) | posse perdida: `ROLLBACK`, log `job.fenced`, **nenhuma alteração**, handler encerrado | **nenhum** |
| Token confere, mas uma revogação concorrente (recuperação) detém o lock e confirma a troca do token | espera (ms); o PostgreSQL reavalia o predicado na versão nova: **0 linhas** (EXP-M9) | idem: posse perdida | nenhum |
| Token confere e uma transação de dados do **próprio** dono está aberta (só por defeito: o fluxo é sequencial e fecha as transações de dados antes de concluir) | espera até `lock_timeout` (5 s) | `55P03` → `ROLLBACK`; job **inalterado** (EXP-M9) | **até 3 tentativas no total**, com 1 s e 2 s entre elas (≈ 18 s com `55P03`); esgotadas, desiste (sequência abaixo). `57014` (ST) e resultado desconhecido somam no mesmo orçamento de 3 execuções (§3.4), e com `57014` cada execução pode durar até ST (v3.6.5, V364-11) |
| Token confere e nada impede | lock imediato | CAS do `UPDATE` afeta 1 linha | — |

**Sequência completa quando o dono desiste depois de 3 `55P03`** (h = início do `UPDATE` da última renovação confirmada pelo `COMMIT`, seção 5; precisado na v3.6.5, V364-15; tempos com os defaults):
1. **Desistência:** log `job.revoke_timeout`; o worker **para o heartbeat** e aguarda o batimento em voo; nenhuma escrita de estado do job é feita. O lease fica como estava: `lease_expires_at` = relógio do servidor no momento em que a última renovação foi gravada + TTL. Como essa gravação ocorre **depois** de h (até o timeout da consulta do heartbeat, HBQ = 10 s), vale **`h + TTL ≤ lease_expires_at ≤ h + HBQ + TTL`**, isto é, entre h + 120 s e h + 130 s (v3.5, NV10: a v3.4 dizia "≤ h + 120 s", desigualdade invertida).
2. **Transação presa:** o motivo do `55P03` é uma transação de dados do próprio dono (com `FOR KEY SHARE` na linha do job). Quanto ela dura (seção 6.2): **ST + IT = 60 s** desde que travou, se a sessão ficar ociosa ou o processo congelar (a instrução corrente acaba em até `statement_timeout` e a sessão ociosa em transação é encerrada por `idle_in_transaction_session_timeout`); **BT + ST = 75 s**, se o processo continuar ativo, emitindo instruções e aplicando o prazo total BT antes de cada instrução (comportamento especificado para o PR 4; no PR 2, a transação presa do TJ9 é de teste); **sem limite no servidor** no PostgreSQL 14–16, se o processo continuar vivo emitindo instruções nessa transação (defeito; a recuperação fica bloqueada; risco residual). A v3.4 citava só os 60 s (NV10). Os três casos só ocorrem por defeito: no fluxo correto, o lote do próprio dono já terminou antes da revogação (linha 6a da seção 2.1).
3. **Grace:** a recuperação só considera o job depois de `lease_expires_at + G`, isto é, **entre h + 150 s e h + 160 s** (h + TTL + G até h + HBQ + TTL + G).
4. **Manutenção:** o próximo ciclo de recuperação roda em até MI + MJ = 35 s (no PR 2 a recuperação ainda roda no laço do worker; a partir do PR 3, no laço de manutenção). Enquanto a transação presa existir, (R-a) **pula** a linha (`SKIP LOCKED`, EXP-M9) e tenta no ciclo seguinte.
5. **Recuperação:** com o lease vencido além do grace e sem portador de `FOR KEY SHARE`, (R-a) trava a linha e (R-b) aplica a política: `attempts` (já contado no claim) **< `max_attempts`** → `status='queued'`, `run_at = agora + backoff`, token `NULL`; **≥ `max_attempts`** → `status='dead'`, `finished_at`, `last_error='lease expirado (worker perdido)'`.
6. **Depois:** um job `queued` é reivindicado de novo com **token novo**. Se nenhuma tentativa anterior desse job confirmou a TX3, o handler reexecuta normalmente (reexecução operacional, legítima). Se uma tentativa anterior **já confirmou a TX3**, a nova tentativa **não pode** repetir a execução confirmada (regra F-03 abaixo); o que essa tentativa faz foi definido pela decisão F-03 aprovada na v3.6 (seção 5.4): em fonte não arquivo, a guarda da TX1 normalmente a conclui sem run nova, salvo o 409 antes da guarda (seção 5.4, regra A: o job pode terminar `dead`, RC-2, sem repetição); em feed de arquivo, ela escolhe o upload `ready` mais recente, que nunca é o confirmado. Um job `dead` não volta sozinho; uma coleta posterior da fonte por outro job é nova coleta legítima.

Tempo total, desde h: recuperável a partir de h + 150 s a h + 160 s e efetivamente recuperado até ≈ h + 195 s, desde que a transação presa já tenha terminado (nos dois primeiros casos do passo 2 ela termina antes); caso contrário, (R-a) continua pulando a linha a cada ciclo até ela terminar.

**Consequência que precisa ficar explícita: conclusão do trabalho de negócio ≠ conclusão do job.** Se a TX3 já confirmou o trabalho (**qualquer** estado da linha TX3 da seção 3.5: `succeeded`, `partial` com `page_limit`/`rate_limited`, `failed` com `all_rejected`/`empty_response`) e a revogação final do job não acontece, a recuperação **não sabe** disso:
- com `attempts < max_attempts`, o job volta a `queued` e **é reexecutado**;
- com `attempts ≥ max_attempts`, o job termina **`dead` com "lease expirado", embora o trabalho de negócio esteja confirmado**.

A revogação abandonada desta seção **não é a única causa** (v3.5, NV9). O mesmo estado surge, sem nenhum defeito de código, quando: (i) o processo morre entre o `COMMIT` da TX3 e a conclusão do job (o caminho mais provável em produção); (ii) o resultado do `COMMIT` da TX3 é desconhecido e a releitura da seção 3.3 é impossível; (iii) o processo fica parado depois da TX3 por mais que o lease e o grace, e a recuperação assume antes da conclusão (que então devolve 0 linhas); (iv) o SIGTERM chega depois do `COMMIT` da TX3 e antes da conclusão do job (seção 9). Em todos, a run guarda a prova do trabalho e a seção 5.3 é o caminho para encontrá-lo.

**Regra obrigatória (v3.5.3, F-03): depois que a TX3 confirmou, a ingestão correspondente não pode ser executada de novo como se não tivesse ocorrido.** TX3 confirmada significa trabalho persistido: run terminal com um estado da linha TX3 do conjunto fechado (seção 3.5), upload `ingested`/`failed` com `run_id` da run, linhas brutas apagadas, contadores e ausências gravados. O encerramento do worker e a recuperação do job precisam preservar essa informação, e o caminho que resolve o estado do job **não pode repetir a coleta já confirmada**. **Conflito com o texto abaixo:** a reexecução descrita em "O que a reexecução faz" é o comportamento que o desenho atual produziria no caso `queued`; para fontes não arquivo, ela **viola** esta regra (coleta nova, processamento duplicado, `missed_runs` somando mais uma vez, com risco de anúncios passarem a `not_seen`). **Solução técnica:** decisão F-03 **aprovada na v3.6** (seção 5.4: guarda na TX1 e regra de encerramento); até a v3.5.9 era decisão de desenho pendente (seção 9 e seção 11.6). Testes: TG6 e TG7 (TEST_STRATEGY, dependentes dessa decisão).

**Escopo da regra (v3.5.4, A-02; formulação revista na v3.5.6, S7-01):** ela vale **só para a execução de ingestão cuja TX3 confirmou**. A v3.5.4 descrevia essa execução como "o mesmo job (`job_id`) depois de uma tentativa com run confirmada"; **essa expressão é provisória e insuficiente**: um job tem várias tentativas, e uma tentativa posterior do mesmo job pode encontrar trabalho que ainda não foi feito (cenário 4 abaixo). Três coisas distintas (v3.5.9, SF-03): **(A) regra de negócio já definida:** em fonte não arquivo, uma coleta feita por tentativa posterior do mesmo job depois de uma TX3 confirmada é repetição da unidade confirmada (seção 9, parte fixada do item (v)); **(B) mecanismo técnico pendente:** como reconhecer e impedir essa repetição entre tentativas, nos dois tipos de fonte, e, em feed de arquivo, onde fica a fronteira entre repetição e processamento de um upload mais novo, é a decisão F-03 (contrato (v)), **definida na v3.6** (seção 5.4: guarda na TX1 para fonte não arquivo; em feed de arquivo, o upload é a unidade); **(C) o que a regra não pode bloquear:** uma nova unidade de trabalho por job novo (lista abaixo) e, em feed de arquivo, o processamento de um upload mais novo ainda não processado (requisito (vi)). Esta observação não é regra de implementação. **Continuam legítimas e fora do alcance da regra:** coletas agendadas (`schedule:<nome>`); coletas `:manual`, `:upload` e `:retry` (o job de retry enfileirado pela própria TX3 `rate_limited` é continuação, não repetição); reexecuções solicitadas pelo operador como execução nova (DEPLOYMENT, passo 6 da reconciliação); e qualquer coleta posterior da mesma fonte por um job novo. A regra não proíbe nova coleta; proíbe tratar a execução já confirmada como se não tivesse ocorrido.

**Conceitos que a decisão F-03 precisa manter separados (v3.5.6, S7-01; nenhum equivale a outro):**
- **Execução de ingestão confirmada:** uma run cuja TX3 confirmou um estado do conjunto fechado (seção 3.5) e, em feed de arquivo, o upload que ela fechou (`ingested`/`failed` com `run_id` da run). É o que a regra protege.
- **Tentativa do job:** um claim, com token próprio (gravado em `job_lease_token` na run); cria no máximo uma run (seção 5.3, item 3). Uma tentativa nova não é, por si, repetição: só é repetição se refizer a execução confirmada.
- **Identidade do job:** `job_id`, comum a todas as tentativas. O mesmo job pode ter uma tentativa com TX3 confirmada e outras sem.
- **Upload associado:** em feed de arquivo, o upload que a run reivindicou. **Não é fixado pelo job:** cada tentativa escolhe o upload `ready` mais recente da fonte (`partner-feed.service.ts:169`), então tentativas diferentes do mesmo job podem tratar uploads diferentes.
- **Nova coleta legítima:** coleta de trabalho ainda não feito (por exemplo, uma coleta agendada posterior ou um upload ainda não processado), por qualquer dos caminhos legítimos acima. Se ela pode ocorrer **dentro** de uma tentativa posterior do mesmo job: em **fonte não arquivo, não** (a coleta feita por tentativa posterior do mesmo job depois de uma TX3 confirmada é repetição, classificada como violação na seção 9 desde a v3.5.3; fixado na v3.5.8, S9-01); em **feed de arquivo**, sim quando trata outro upload, que é outra unidade (decisão F-03, v3.6, seção 5.4).

**Requisito pendente da decisão F-03: upload legítimo mais novo (v3.5.5, N-03; condição precisada na v3.5.6, S7-01/S7-02).** **Comportamento atual, conferido no código:** o envio de um arquivo grava o upload e enfileira um job com a chave `market.ingest:<code>:upload` (`partner-feed.service.ts:154`); se já houver um job ativo (`queued` ou `running`) dessa chave, nenhum job novo é criado (`ON CONFLICT … DO NOTHING`, `shared/jobs.ts:23`; AF11, correção prevista no PR 5). O efeito depende de onde está o job ativo J quando chega o upload mais novo B:
- J ainda não escolheu o upload: B passa os `ready` anteriores a `superseded` (`partner-feed.service.ts:149–150`) e J processa B; nada se perde.
- J com run `running` na fonte: o envio de B é recusado com 409 e nada é gravado.
- J já escolheu o upload anterior A (`partner-feed.service.ts:169`) e ainda não o reivindicou: B passa A a `superseded`, a reivindicação de A não cria run e J termina "nada a coletar"; B fica `ready` sem job.
- J já fechou a run de A (finalização confirmada) e ainda não foi concluído: B é aceito (não há run `running`), o job de B é descartado e B fica `ready` sem job.
- J fechou a run de A como **falha por exceção** (`runSource` marca a run `failed` com `error`/`unavailable` e relança a exceção, `ingestion.service.ts:255–265`; A continua `ready`) e B chega antes de a falha do job ser gravada: B é aceito (não há run `running`), passa A a `superseded` e o job de B é descartado (J ainda está `running`). Se era a última tentativa (`attempts >= max_attempts`), J termina `dead` (`finish`, `shared/jobs.ts:50–55`) e B fica `ready` sem job; se não era, J volta a `queued` com backoff e a tentativa seguinte escolhe B (v3.5.7, S8-06). Aqui A não tem TX3 confirmada: a regra F-03 não se aplica, e a perda é só do comportamento atual.

Nos três últimos casos, se J termina sem processar B (concluído normalmente, ou `dead` na última tentativa), B fica sem processamento até outra coleta da fonte (ação manual `POST /admin/market/sources/:id/run`, que coleta o upload `ready`, ou um envio novo; feeds de arquivo não têm agendamento, `jobs.ts:39`): **essa perda já existe hoje, sem a regra F-03** (AF11; correção prevista no PR 5 da S0.2, não iniciado). Se J não é concluído e volta a `queued` (hoje, v3.5.8, S9-05: por falha do handler numa tentativa que não é a final, com backoff, `finish`, `shared/jobs.ts:50–55`, enquanto na tentativa final a falha leva a `dead`; ou por processo morto, com `recoverStale` devolvendo o job sem backoff depois de 15 min, `shared/jobs.ts:29–34`; na S0.2, também a revogação abandonada da seção 5, risco documentado do desenho, não comportamento atual), a tentativa seguinte de J escolhe o `ready` mais recente e processaria B; nesse caso, hoje, é o **único caminho automático** para B. **Risco documentado:** uma leitura literal de "o mesmo job não repete" bloquearia essa tentativa e deixaria B sem processamento. **Decisão futura (F-03, item (vi) do contrato):** distinguir a recuperação da execução confirmada do processamento de B. Esta especificação **não** afirma que B será processado, que outro job será criado nem que a tentativa seguinte será permitida, e não propõe chave, mecanismo de deduplicação ou transição de estado. **v3.6:** o que é da F-03 está atendido pela seção 5.4 (a guarda não se aplica a feed de arquivo; uma tentativa posterior processa B); a perda por deduplicação (AF11) **continua pendente do PR 5**.

**Cenários da regra F-03 (v3.5.6, S7-01; ampliados na v3.5.7, S8-01/S8-06): o que o contrato atual decide e o que fica para a decisão.** Nenhum teste S0.2 existe; "testes podem afirmar" é o que um teste conseguirá afirmar sem a decisão.

**Comportamento atual de referência (código, sem S0.2; v3.5.7, S8-05):** não há TX3, lease, liberação nem revogação. O SIGTERM aguarda o job em curso por até 20 s e não o devolve (`worker.ts:20–22`); um job `running` abandonado volta a `queued` depois de 15 min **sem backoff** ou vai a `dead` (`recoverStale`, `shared/jobs.ts:29–34`). A run é fechada dentro de `runSource`, e o upload é marcado `ingested`/`failed` numa instrução separada (`partner-feed.service.ts:179–185`, AF10): uma morte entre as duas deixa o upload `ready`, e a tentativa seguinte **o reprocessa**. Numa fonte não arquivo, a tentativa seguinte faz uma coleta nova. Os cenários abaixo descrevem o desenho S0.2. **v3.6:** a coluna "Depende da decisão F-03" foi respondida pela seção 5.4, que traz a matriz de comportamento e de testes; esta tabela fica como registro da análise.

| Cenário | Permitido pelo contrato atual | Proibido | Depende da decisão F-03 | Testes podem afirmar sem a decisão | Não pode ser apresentado como implementado |
|---|---|---|---|---|---|
| 1. Recuperação da mesma execução já confirmada (S0.2, tudo depois da TX3: SIGTERM cuja revogação pelo encerramento tem efeito, conclusão ou liberação, coberto pelo TG6; processo morto, revogação do encerramento sem efeito ou timer, seguidos de recuperação, cobertos pelo TG7; revogação abandonada, desistência após 3 `55P03`, montada no TJ9-L (b)/(c) **só em feed de arquivo**; em fonte não arquivo, essa combinação não tinha cenário montado (lacuna da v3.5.9, SF-01), e a v3.6 torna obrigatória a variante de fonte não arquivo do TJ9-L no PR 4; v3.5.8, S9-02) | resolver o job (definição na seção 9) preservando a run confirmada | refazer essa execução: reprocessar o upload confirmado; coletar de novo, em nome dela, uma fonte não arquivo; somar de novo as ausências dela | o mecanismo pelo qual o encerramento e a tentativa seguinte reconhecem a TX3 confirmada; em que estado o job termina; em feed de arquivo, a fronteira da unidade protegida com o upload mais novo (itens (i), (ii), (v) e (vi)); em fonte não arquivo, a regra já está fixada (seção 9; v3.5.9, SF-03) | upload confirmado não é reprocessado (CAS `status='ready'`); a tentativa posterior de fonte não arquivo não faz nova coleta (V1 do TG6/TG7; critério fixado pela seção 9); a run confirmada guarda o `job_lease_token` da sua tentativa; evidência para RC-1 no subcaso (a) do TJ9-L (o estado `dead` é condicionado à decisão) | qualquer forma de resolver o job (concluído, `succeeded` por "nada a coletar" ou outro estado) |
| 2. Nova coleta legítima (agendada, `:manual`, `:upload`, `:retry`, reexecução do operador como execução nova) | coletar normalmente, inclusive depois do cenário 1 | tratá-la como repetição ou bloqueá-la por causa da regra | como ela é distinguida da repetição (itens (iv) e (v)) | o comportamento atual das chaves de deduplicação (`shared/jobs.ts:23`); a ação administrativa existente (TC4, PR 6) | a distinção automática entre nova coleta e repetição |
| 3. Reexecução sem TX3 confirmada (nenhuma tentativa anterior confirmou) | reexecução normal (passo 6 acima) | — | nada: a regra não se aplica | na S0.2, a recuperação devolve a `queued` com backoff (P1) ou marca `dead` conforme `attempts` (TJ9, PR 2) | a recuperação por lease e o backoff nela (PR 2): hoje `recoverStale` devolve a `queued` **sem backoff** depois de 15 min (`shared/jobs.ts:29–34`); a reexecução em si é comportamento atual |
| 4. Upload mais novo B cujo job foi descartado pela deduplicação (as cinco condições acima; nas três últimas, inclusive J que escolheu A sem reivindicá-lo e J `dead` depois de fechar A como falha, a perda já existe hoje) | processar B não é repetição da execução confirmada | deixar B sem processamento **por causa da regra** (item (vi)) | se, quando e por qual mecanismo B é processado; se a tentativa seguinte do job ativo pode fazê-lo | que B fica `ready` sem job nas condições acima (estado persistido, comportamento atual) | que B será processado, que outro job será criado ou que a tentativa seguinte será permitida |
| Misto: a TX3 de A confirma na tentativa k; supondo que a tentativa k+1 trate B (o que já depende do cenário 4) e falhe; ocorre a tentativa k+2 | — | refazer A | **conflito não decidido:** se a falha de B é exceção, abort, `shutdown`, `lease_lost` ou `timeout`, B continua `ready` (seção 3.5) e a tentativa k+2 é, ao mesmo tempo, recuperação de uma execução confirmada (A, que não pode ser repetida) e o único caminho automático para B (que não pode ficar sem processamento por causa da regra). Também não estão decididos como essas tentativas contam em `max_attempts` nem o que a reconciliação mostra se o job chegar a `dead` (pela regra atual da seção 5.3, RC-2). Se a falha de B é de negócio, B também fica confirmado e a tentativa k+2 cai no cenário 1 | só os invariantes do cenário 1 | qualquer comportamento da tentativa k+2 |

**Efeito em `missed_runs` (v3.5.4, A-02; corrigido na v3.5.5, N-02):**
- **Comportamento atual, conferido no código (`ingestion.service.ts:268–290`):** depois do laço de páginas, duas guardas encerram a coleta **antes** de qualquer contagem de ausência: `all_rejected` (fonte percorrida, itens vistos e todos rejeitados) e `empty_response` (fonte percorrida, zero itens vistos e havia anúncios observados); nesses casos nenhuma ausência é somada. Só então, se a coleta é completa (`complete = exhausted && coverage === 'full'`; amostra nunca conta ausência), **todo** anúncio `observed` da fonte que não foi visto nessa coleta (`last_seen_at < started_at` da run) recebe `missed_runs + 1`, e os que atingem `missed_runs_threshold` da fonte (default 3, `006_market_data.sql:19`) passam a `not_seen`. Anúncios vistos e disponíveis na coleta têm `missed_runs` zerado (`ingestion.service.ts`, atualização em `processBatch`).
- **Risco operacional:** uma repetição indevida que satisfaça essas condições soma uma ausência a **todos** os anúncios ausentes nela, não só aos que estão a um passo do limite; para cada um deles, a passagem a `not_seen` fica antecipada em uma coleta se o anúncio continuar ausente nas coletas seguintes (os que estavam a um passo passam a `not_seen` já nessa repetição). Um anúncio que volte a aparecer tem o contador zerado. Não há efeito em coleta incompleta, em amostra, nos desfechos `all_rejected`/`empty_response` nem em feed de arquivo sem nova coleta. Se a repetição ocupar uma janela que o agendamento usaria (a chave `schedule:<nome>` absorve a janela enquanto o job está ativo), o número de coletas no período pode nem mudar. Nem toda recuperação, reexecução ou duplicação produz esse efeito.
- **Regra futura:** a regra F-03 acima, cuja solução é pendente.
- **Não testado:** nenhum desses cenários tem teste hoje; TG6, TG7 e TZ1–TZ9 (PR 4) cobrem a decisão F-03 aprovada na v3.6 (seção 5.4).

**O que a reexecução faz (v3.5, NV12; a v3.4 afirmava "nada a coletar" sem ressalva):**
- **Feed de arquivo:** `ingestPartnerFeed` escolhe o upload `ready` **mais recente da fonte** (`partner-feed.service.ts:169`), não o upload do job. Na S0.2, o upload já confirmado pela TX3 (`ingested`/`failed`) **nunca** é reprocessado (o CAS exige `status='ready'`). Se não houver upload `ready`, termina como "nada a coletar"; se houver um mais novo (inclusive um cujo job foi descartado por `dedupKey`, AF11, até o PR 5), a reexecução o processa, que é o trabalho correto para aquele upload. **Atual × planejado (v3.5.7, S8-05):** a escolha do `ready` mais recente e o CAS na reivindicação existem hoje; a TX3 atômica não (PR 4). Hoje a run é fechada em `runSource` e o upload é marcado numa instrução separada (`partner-feed.service.ts:179–185`, AF10); uma morte entre as duas deixa o upload `ready`, e a tentativa seguinte **o reprocessa**. A garantia de nunca reprocessar o upload confirmado só passa a valer com a TX3 do PR 4. Depois de uma TX3 confirmada, essa tentativa continua a existir e processa o upload mais novo (decisão F-03, v3.6, seção 5.4); a perda por deduplicação (AF11) segue pendente do PR 5.
- **Fontes não arquivo:** pelo desenho atual, faz uma coleta nova (**proibido pela regra acima quando ela repete uma execução cuja TX3 confirmou numa tentativa anterior; solução: guarda na TX1, decisão F-03 aprovada na v3.6, seção 5.4**). Anúncios e catálogo são idempotentes por UPSERT, mas **as ausências não são**: uma coleta completa a mais soma mais uma observação em `missed_runs` (`ingestion.service.ts:277–289`), como uma coleta agendada a mais; nenhum dado é duplicado, mas o contador de ausências avança uma vez a mais. Fica uma run a mais no histórico.
- **Demais handlers:** idempotentes (P9).

**Reconciliação:** a consulta da v3.4 (só `r.status='succeeded'`) era incompleta (NV1–NV3). O contrato completo, a retenção da evidência e a sequência de PRs estão na seção 5.3.

#### 5.2 Recuperação (transação própria, duas instruções)
```sql
BEGIN; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='10s';   -- constantes fixas (IT na v3.6.5, V364-01)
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

#### 5.3 Reconciliação de jobs `dead` com trabalho confirmado (v3.5, NV1–NV3; nada disto existe hoje)
**Princípio:** a evidência durável é a **run**, não o job. O código da aplicação **nunca apaga** runs (não há `DELETE` em `market_ingestion_runs`; só o `ON DELETE CASCADE` de uma fonte apagada, operação que a aplicação não oferece), e a partir do PR 4 cada run do caminho J grava `job_id` e `job_lease_token`. O job é efêmero: `jobs.cleanup` apaga `dead`/`succeeded` com mais de 14 dias (AF17). A reconciliação **só lê** jobs, runs e uploads e **nunca altera** nenhum deles.

**Contrato:**
1. **Trabalho confirmado pela TX3** = run do caminho J (`job_id IS NOT NULL`) num estado da linha TX3 do conjunto fechado da seção 3.5. Só a TX3 grava esses estados (teste TO9), e cada um tem um significado de negócio:

   | Run | `error_code` | Upload (feed) | Significado |
   |---|---|---|---|
   | `succeeded` | nulo | `ingested` | coleta concluída (completa ou amostra) |
   | `partial` | `page_limit` | `failed` | parou no limite de páginas; o que foi lido está confirmado |
   | `partial` | `rate_limited` | `failed` | parou no limite da fonte; o que foi lido está confirmado; a mesma TX3 enfileirou o job de retry (`dedupKey` `market.ingest:<code>:retry`) |
   | `failed` | `all_rejected` | `failed` | resultado de negócio confirmado (nenhum item válido) |
   | `failed` | `empty_response` | `failed` | resultado de negócio confirmado (resposta vazia não tratada como remoção) |

   **Não confirmado:** run `running`; `failed` com `error`, `unavailable`, `timeout`, `lease_lost` ou `shutdown` (TX-F ou regra (a)); ausência de run. `stale` só existe no caminho D.
2. **Status da run ≠ status do job.** O desfecho de negócio está na run; o job só registra se o handler terminou. Para `market.ingest`, todo estado da tabela acima corresponde a um handler que **retorna normalmente** (o `runSource` não lança nesses casos, `ingestion.service.ts:255–296`), então o estado final correto do job seria `succeeded`, **inclusive** quando a run é `partial` ou `failed`. Um job `dead` com run confirmada é divergência de **registro**, não perda de dado.
3. **Tentativa.** Cada claim gera um token único, e a run criada naquela tentativa o grava em `job_lease_token`: o token **identifica a tentativa de cada run**. Cada tentativa cria **no máximo uma** run (o handler chama a coleta uma vez; um 409 na TX1 não cria run), verificado por TC2. A **tentativa final** do job é a reivindicada em `jobs.claimed_at`, gravado em todo claim e **não** alterado pela recuperação, pela falha nem pela conclusão (seção 5). Como a TX1 começa depois do claim, no mesmo relógio do servidor, a run da tentativa final é a única com `r.started_at >= j.claimed_at`; as de `started_at` menor são de tentativas anteriores. **Origem dos horários (v3.6.3, V362-07; requisito do PR 4):** `started_at` é o `DEFAULT now()` da coluna (migration 006), isto é, o início da transação da TX1, que **não** grava `started_at` explicitamente; `claimed_at` é o `clock_timestamp()` do claim (seção 5). Os dois vêm do relógio do servidor PostgreSQL; o PR 4 não pode gravá-los com o relógio do worker. O token do job não serve para isso, porque a recuperação e a conclusão o zeram. **Limitações:** `claimed_at` nulo (job reivindicado por código anterior à S0.2) deixa a tentativa final indeterminada (vai para RC-2); um recuo do relógio do servidor (ajuste NTP) pode classificar mal uma tentativa. Por isso a classificação é **informativa** e a decisão é do operador.
4. **Correlação job ↔ run ↔ tentativa ↔ upload:** `r.job_id = j.id` reúne todas as tentativas; `r.job_lease_token` distingue cada uma; `r.started_at >= j.claimed_at` marca a final; em feed de arquivo, `u.run_id = r.id` com `u.status IN ('ingested','failed')` confirma a atomicidade da TX3 (seção 3.3). Qualquer divergência nesse último ponto é **anomalia** e é sempre encaminhada para análise.
5. **Categorias** (só jobs `market.ingest` em `dead`):
   - **RC-1, confirmado na tentativa final:** a run da tentativa final está na tabela do item 1. Decisão: **encerrar**; nunca reexecutar por causa dela.
   - **RC-2, confirmado só em tentativa anterior ou tentativa final indeterminada:** alguma run do job está na tabela, mas não a da tentativa final. Decisão: **encaminhar para análise** (procedimento em DEPLOYMENT).
   - **RC-3, sem trabalho confirmado:** nenhuma run do job na tabela. Não é divergência: é um dead-letter comum, tratado pela operação normal. Não entra no registro; é listável como job `dead` de `market.ingest` sem nenhuma linha na consulta abaixo (o monitoramento de jobs `dead` já é recomendado em DEPLOYMENT).
6. **Posse atual nunca é afetada.** Entram só jobs `dead`: nenhum claim, heartbeat ou recuperação os seleciona, e o fence das transações de dados exige `status='running'`, então nenhuma delas trava essas linhas. A reconciliação não compara `jobs.lease_token` e não escreve em `jobs`; num job `dead` não existe posse atual com que uma tentativa antiga possa ser confundida. Jobs `queued`, `running` e `succeeded` **nunca** entram. Reexecutar é sempre criar um **job novo** (claim novo, token novo), nunca reanimar o `dead`.
7. **Sem repetição, duplicação nem alteração:** a reconciliação não escreve em runs, uploads, anúncios nem jobs existentes. A única ação com efeito é a reexecução, feita pela ação administrativa que **já existe**, `POST /admin/market/sources/:id/run` (`admin.service.ts:69`; `dedupKey` `market.ingest:<code>:manual`: com um job ativo dessa chave, nada é enfileirado). Ela herda as garantias da coleta: upload confirmado não é reprocessado (CAS `status='ready'`); fonte não arquivo faz uma coleta nova, com o efeito em `missed_runs` descrito na seção 5.1. O registro de resolução muda de estado por CAS, então resolver duas vezes não tem efeito.

**Consulta (planejada para o PR 6; não existe no código):**
```sql
-- uma linha por (job dead de market.ingest, run confirmada pela TX3); só leitura, sem lock
SELECT j.id AS job_id, j.attempts, j.max_attempts, j.claimed_at, j.finished_at, j.last_error,
       r.id AS run_id, r.job_lease_token, r.status AS run_status, r.error_code, r.started_at, r.finished_at AS run_finished_at,
       CASE WHEN j.claimed_at IS NULL THEN NULL ELSE r.started_at >= j.claimed_at END AS tentativa_final,
       u.id AS upload_id, u.status AS upload_status,
       (r.feed_upload_id IS NULL OR (u.run_id = r.id AND u.status IN ('ingested','failed'))) AS upload_coerente
  FROM jobs j
  JOIN market_ingestion_runs r ON r.job_id = j.id
  LEFT JOIN market_feed_uploads u ON u.id = r.feed_upload_id
 WHERE j.status = 'dead' AND j.type = 'market.ingest'
   AND (   r.status = 'succeeded'
        OR (r.status = 'partial' AND r.error_code IN ('page_limit','rate_limited'))
        OR (r.status = 'failed'  AND r.error_code IN ('all_rejected','empty_response')))
 ORDER BY j.id, r.started_at, r.id;
```
- **Determinística:** ordem total por identificadores persistentes; não depende de logs nem da memória do processo.
- **Classificação por job:** RC-1 se alguma linha tem `tentativa_final = true`; RC-2 nos demais casos (inclusive `NULL`); RC-3 é o job `dead` sem nenhuma linha. `upload_coerente = false` é anomalia.
- **Upload apagado:** `market_feed_uploads` pode ser excluído (`feed_upload_id` tem `ON DELETE SET NULL`, comportamento coberto por `tests/migrations.test.ts`), e então `upload_coerente` fica verdadeiro por vacuidade. Numa fonte de arquivo, run confirmada com `feed_upload_id` nulo é **anomalia** e a implementação do PR 6 deve marcá-la (critério de TC2).
- **Sem falso positivo de fonte não arquivo:** um job cuja tentativa anterior teve sucesso e cuja tentativa final falhou de verdade aparece como RC-2 (não RC-1), porque a run confirmada não é a da tentativa final. **Dependência da decisão F-03 (v3.5.6, S7-04):** a classificação de estados persistidos não depende da decisão; **se e como** o fluxo real chega a esse estado depende dela, porque exige uma tentativa posterior à TX3 confirmada, e o que essa tentativa faz é o que a decisão define (seção 5.1, cenários). Para fonte não arquivo, uma tentativa posterior que coleta de novo é violação (seção 9, parte fixada do item (v); v3.5.8, S9-01). **RC-2 isoladamente não prova violação (v3.5.9, SF-04):** depois da S0.2, o estado também surge sem repetição, por exemplo quando a tentativa final perde o lease (ou o processo morre) antes de reconhecer a TX3 confirmada e a recuperação leva o job a `dead`; e surge de execuções do código anterior à S0.2 (inclusive `claimed_at` nulo). Repetição indevida, perda de lease ou morte do processo, falha na recuperação e código anterior se distinguem pelas runs de cada tentativa (`job_lease_token`, `started_at`), consultadas no procedimento de DEPLOYMENT; RC-2 continua sendo encaminhado para análise. **v3.6:** com a guarda (seção 5.4), o fluxo real chega a RC-2 quando uma tentativa posterior à confirmada não conclui (perda de lease, morte do processo ou 409 por outra coleta da fonte) antes da guarda ou da conclusão.
- **Índice:** `market_runs_job_idx ON market_ingestion_runs (job_id) WHERE job_id IS NOT NULL`, criado no PR 4. É **não único**: não torna `job_id` coluna-chave e não muda os locks de R (só índices únicos fazem isso, seção 2.2.1). `job_id` continua sem FK (decisão da 014).

**Retenção da evidência (NV2): alternativas avaliadas**
| Alternativa | Consistência | Idempotência | Custo operacional | Impacto no modelo | Decisão |
|---|---|---|---|---|---|
| A. Aumentar a retenção de todos os jobs `dead` | adia a perda, não a evita | trivial | tabela `jobs` maior; nada a operar | nenhum | rejeitada isoladamente |
| B. Retenção condicionada (guarda no `jobs.cleanup`) | o job permanece enquanto tiver run confirmada e nenhum registro; uma única instrução `DELETE` com predicado | sim (o predicado é o mesmo a cada execução) | `jobs` cresce só com casos raros; exige o índice acima | índice não único em R; nenhuma escrita nova no caminho quente | **adotada (PR 4)** |
| C. Registro persistente de reconciliação | o retrato do caso é gravado na **mesma transação** que poderia apagar o job; sobrevive à exclusão | `INSERT … ON CONFLICT (job_id) DO NOTHING`; resolução por CAS | uma tabela pequena; fluxo de resolução para o operador | tabela nova, sem FK; nenhuma mudança em `jobs`, runs ou uploads | **adotada (PR 6)**, combinada com B |
| D. Histórico mínimo de tentativas (`job_attempts`) | completo | exige escrita em todo claim e toda revogação | alto: escrita no caminho quente; nova tabela travada nas revogações | muda o SQL aprovado das revogações e a ordem de locks | rejeitada |
| E. Copiar o desfecho do job para a run | — | — | — | a revogação teria de escrever em R depois de J, invertendo a ordem R < J | rejeitada |

**Gatilho, elegibilidade e ordem do registro (v3.5.1, P2-1):**
- **Gatilho:** toda execução do `jobs.cleanup` (hoje diária: `registerSchedule('jobs.cleanup', …, 24 * 3600)`, `shared/job-handlers.ts:16`) e, no PR 6, a ação administrativa de mudança de estado, que faz o mesmo `INSERT … ON CONFLICT DO NOTHING` do job em questão **antes** do CAS de estado, na mesma transação. Assim, um caso detectado pela consulta pode ser resolvido antes da próxima execução diária.
- **Elegibilidade:** todo job `dead` de `market.ingest` com pelo menos uma run confirmada pela TX3, **sem condição de idade**. Os 14 dias valem só para o `DELETE`.
- **Ordem:** na mesma transação, primeiro o `INSERT` do registro, depois o `DELETE` guardado; um job nunca é apagado sem que o seu registro tenha sido confirmado na mesma transação ou antes.
- **Fonte da lista no `/admin/jobs/health` (PR 6):** a consulta acima (sempre atual), com o estado do registro anexado por `LEFT JOIN` em `job_id`; jobs já apagados aparecem só pelos registros em `pendente` ou `em_analise`.

**Guarda de retenção (PR 4) e registro (PR 6), no mesmo `jobs.cleanup`:**
```sql
BEGIN;
-- PR 6: registra, a cada execução e sem condição de idade, todo job dead de market.ingest com run confirmada (consulta acima, agregada por job)
INSERT INTO job_reconciliations (job_id, …) SELECT … ON CONFLICT (job_id) DO NOTHING;
-- PR 4 (guarda): não apaga job dead com run confirmada; PR 6: passa a apagá-lo só depois de registrado
DELETE FROM jobs j
 WHERE j.status IN ('succeeded','dead') AND j.finished_at < now() - interval '14 days'
   AND NOT (j.status = 'dead'
            AND EXISTS (SELECT 1 FROM market_ingestion_runs r WHERE r.job_id = j.id AND <estado da linha TX3>)
            AND NOT EXISTS (SELECT 1 FROM job_reconciliations c WHERE c.job_id = j.id));   -- esta linha só a partir do PR 6
COMMIT;
```
No PR 4 a guarda não tem a última linha: o job fica retido até o PR 6 criar o registro. A guarda não afeta jobs sem run vinculada (todos os tipos que não são `market.ingest` e os jobs anteriores à S0.2); o teste existente "limpeza remove só jobs concluídos antigos" (`tests/jobs.test.ts`) usa jobs sem run e, pela leitura, continua válido; a confirmação só vem com a execução no PR 4.

**Registro de reconciliação (PR 6; tabela e migration próprias, ainda não criadas):** `job_reconciliations` com `job_id uuid` chave primária (sem FK, porque o job será apagado); retrato do job (`job_type`, código da fonte do payload, `attempts`, `max_attempts`, `claimed_at`, `finished_at`, `last_error`); `categoria` (`RC-1` ou `RC-2`); `confirmed_run_ids uuid[]` em ordem de `started_at`; `final_run_id uuid` (nulo se indeterminada); `upload_coerente boolean`; `detected_at`; `estado` (`pendente` → `em_analise` → `resolvido`, transições por CAS no estado anterior); `resolucao` (`encerrado` ou `reexecutado`, obrigatória só em `resolvido`); `resolvido_por` (usuário admin), `resolvido_em`, `nota`. Cada resolução também gera um `audit_event`. Não guarda dado pessoal além do id do admin; a retenção do registro segue a política de `audit_events` (decisão de negócio pendente, DEPLOYMENT).

**Quem executa e quando (sem dependência circular):**
| PR | Entrega | Testes |
|---|---|---|
| 4 | vínculo run→job (já previsto); TX3 com o conjunto fechado de códigos; migration própria do índice `market_runs_job_idx` (número definido na implementação, depois da 015; não criada), com `SET LOCAL lock_timeout = '5s'`; guarda de retenção no `jobs.cleanup` | TJ9-L (só estados persistidos, **sem** depender da consulta), TO9, TC1 |
| 6 | consulta acima exposta no `/admin/jobs/health`; tabela `job_reconciliations` (migration própria); passo de registro no `jobs.cleanup` antes do `DELETE`, na mesma transação; guarda passa a exigir o registro; ação administrativa de mudança de estado do registro (rota definida e documentada em API_DOCUMENTATION.md no PR 6); procedimento operacional em DEPLOYMENT | TC2–TC5, TV1 |
| entre o 4 e o 6 | **não há detecção no produto.** A guarda impede que a evidência seja apagada; o operador pode executar a consulta acima como SQL somente leitura, com acesso autorizado | — |

O PR 6 depende do PR 4 (vínculo, índice e guarda); o PR 4 não depende do PR 6.

#### 5.4 Decisão F-03: unidade de trabalho, guarda na TX1 e regra de encerramento (v3.6, APROVADA; não implementada)
**Decisão aprovada (alternativa A1):** guarda de leitura na TX1 para fontes não arquivo, associada a uma regra de encerramento depois da TX3 confirmada. Fecha a lacuna da seção 9 (SIGTERM depois da TX3) e responde aos itens (i)–(vi) do contrato F-03. **Não altera** lease, heartbeat, fencing, ordem de locks, TX3, revogações nem recuperação (desenho da v3.4); os dez blocos SQL da v3.5.9 continuam idênticos byte a byte (nove estão antes desta seção e um depois, na seção 8), e esta seção acrescenta um bloco novo (a guarda). Precisão histórica (v3.6.2, PUB-01): a v3.4 (`44b36b4`) tinha **oito** blocos; seis continuam iguais, dois foram ajustados na v3.5 (TX0/TX1 da seção 3.1 e o da seção 8) e dois foram acrescentados na v3.5.x (consulta e limpeza da seção 5.3). O desenho de segurança é o da v3.4; os blocos preservados são os da v3.5.9. Implementação: regra de encerramento no PR 3; guarda, conclusão depois da TX3 e testes no PR 4. Nada disto existe no código.

**1. Unidade de trabalho protegida contra repetição (item (v)):**
- **Fonte não arquivo: o job** (`job_id`). Uma run do mesmo `job_id` num estado confirmado (item 2) impede que qualquer tentativa posterior **desse job** crie outra run.
- **Feed de arquivo: o upload** (`feed_upload_id`). A proteção já está no desenho: o CAS `status='ready'` na TX1 (seção 3.1) e a TX3, que marca o upload `ingested`/`failed` na mesma transação que confirma a run (seção 3.3). Um upload confirmado deixa de estar `ready` e nunca é reprocessado; **um upload novo é outra unidade de trabalho** e continua elegível, inclusive para uma tentativa posterior do mesmo job (requisito (vi)).
- **A guarda de fonte não arquivo não se aplica** ao feed de arquivo nem ao caminho D (sem job). Jobs novos (agendados, `:manual`, `:upload`, `:retry`, reexecução do operador) são outras unidades e nunca são alcançados por ela (item (iv)).

**2. Estados considerados confirmados:** exatamente o conjunto fechado da seção 5.3: `succeeded`; `partial` com `page_limit` ou `rate_limited`; `failed` com `all_rejected` ou `empty_response`. **Não** se usa `status <> 'running'` nem outra simplificação. Estados fora do conjunto (`running`; `failed` com `error`, `unavailable`, `timeout`, `lease_lost`, `shutdown` ou `stale`) **não** autorizam concluir que a unidade foi confirmada. A semântica de status e de código de erro não muda.

**3. Guarda na TX1 (só fonte não arquivo, caminho J), sequência obrigatória:**
1. A TX0 (limpeza da fonte) roda antes, em transação própria, como na seção 3.1. Inicia-se a TX1 com os mesmos `SET LOCAL`.
2. Locks e fences na ordem da seção 3.1, sem alteração: S (`FOR NO KEY UPDATE`); verificação de run `running` na fonte (409); fence do job por token e `status='running'` com `FOR KEY SHARE`; prazo do lease com `clock_timestamp()`. Qualquer falha aqui é exceção e ROLLBACK, como hoje.
3. **Guarda:** a consulta abaixo, **na mesma TX1**, sem lock.
4. Se ela devolver uma linha: a TX1 termina com **retorno normal (COMMIT) sem `INSERT`** e sem nenhuma escrita (em fonte não arquivo a TX1 não escreve nada antes do `INSERT`; a limpeza é da TX0).
5. Se não devolver: segue o `INSERT` da run com `job_id` e `job_lease_token`, como na seção 3.1.
```sql
-- Guarda F-03 (v3.6): só fonte NÃO arquivo, caminho J; DENTRO da TX1, DEPOIS dos fences do job (token, status, prazo) e ANTES do INSERT da run; sem lock
SELECT 1 FROM market_ingestion_runs r
 WHERE r.job_id = $job
   AND (   r.status = 'succeeded'
        OR (r.status = 'partial' AND r.error_code IN ('page_limit','rate_limited'))
        OR (r.status = 'failed'  AND r.error_code IN ('all_rejected','empty_response')))
 LIMIT 1;   -- 1 linha => unidade já confirmada: COMMIT sem INSERT; 0 linhas => segue para o INSERT
```
- **Proibido:** consultar fora da TX1, antes dos fences, decidir por memória do processo ou por logs, criar a run antes da guarda e alterar a ordem de locks.
- **Requisito estrutural, verificado por inspeção do SQL e revisão de código (v3.6.1):** a guarda fica dentro da TX1, depois dos fences, antes do `INSERT`, sem leitura antecipada fora da transação. Nenhum teste a detecta por mutação: uma guarda lida fora da TX1 ou antes dos fences, mas depois do claim, produz o mesmo resultado de segurança (item 6), então essa mutação seria equivalente e não é usada como critério. A mutação que troca o conjunto fechado por `status <> 'running'` continua sendo detectada pelo TZ2.
- **Locks e índice:** a leitura não pega lock de linha, então não entra na ordem S < R < J < U < F < L nem cria espera nova. Usa o índice não único `market_runs_job_idx` (já previsto no PR 4, seção 5.3), que não torna `job_id` coluna-chave e não muda os locks de R. Não há migration nova.
- **Filtro:** só `job_id` do job cujo fence acabou de passar. Runs sem `job_id` (caminho D ou anteriores ao PR 4) e runs de outros jobs da mesma fonte nunca casam. Várias runs históricas do mesmo job são todas consideradas: basta uma confirmada.

**4. Resultado da guarda quando existe run confirmada:** a TX1 não cria run; o handler retorna um resultado explícito "já confirmada" (nome definido na implementação), que **não é falha de ingestão**; o job segue a conclusão normal (revogação por token, seção 2.2 e seção 5) e termina **`succeeded`**, que é o estado que a seção 5.3, item 2, já prescreve para um handler de `market.ingest` que terminou. Não há coleta, não há ausência somada (`missed_runs`, `last_seen_at` e disponibilidade inalterados), não há métricas de run nova e nenhum indicador já confirmado muda. O `succeeded` registra o fim do handler; a prova do trabalho é a run confirmada.

**5. Regra de encerramento (vale para SIGTERM, perda de lease, falha de conclusão e encerramento sem SIGTERM; fecha a lacuna da seção 9):**
- **A. TX3 confirmada** (`COMMIT` confirmado, ou caso (i) da releitura da seção 3.3): o trabalho está concluído. O handler é **"concluído"** e segue para a conclusão do job **mesmo com abort pendente ou SIGTERM**; não inicia ingestão nova e **nunca libera** o job para nova tentativa por causa do sinal. No encerramento, a conclusão tem uma execução (seção 9, passo 7). Se ela não acontecer (0 linhas, `55P03`, timer, processo morto), nada mais é escrito: o lease vence e a recuperação (seção 5.1, passo 5) devolve o job a `queued`, e então a tentativa seguinte normalmente encontra a guarda (fonte não arquivo) ou só uploads ainda `ready` (feed de arquivo) e termina `succeeded`; ou marca `dead` (tentativas esgotadas), e o caso vai para a reconciliação (RC-1 quando a tentativa final é a que confirmou). **Exceção (v3.6.1): 409 antes da guarda.** A verificação de run `running` na fonte vem antes dos fences e da guarda na TX1 (ordem da v3.4, inalterada); se outro job legítimo estiver coletando a fonte, a tentativa recebe 409, que segue a política normal de falha e backoff e consome a tentativa; esgotadas as tentativas, o job termina `dead` e é classificado **RC-2**, embora uma tentativa anterior tenha confirmado. Isso **não** é repetição da unidade confirmada: nenhuma run nova é criada, e a run confirmada e os indicadores (`missed_runs`, `last_seen_at`, marca d'água) ficam intactos. `succeeded` **não** é resultado garantido de toda tentativa posterior à TX3 (testes TZ8 e TZ9). **Feed de arquivo (v3.6.2, PUB-05; corrigido na v3.6.3, V362-01):** a guarda F-03 não se aplica; a proteção é o upload confirmado não estar mais `ready`. A seleção do upload `ready` mais recente acontece **fora da TX1, antes dela**: sem upload `ready`, o handler termina "nada a coletar" sem TX1, sem coleta e **sem 409**. Com upload `ready` (por exemplo, o B que J2 está processando), a verificação de run `running` da TX1, que vale para todas as fontes (seção 3.1), pode devolver 409 **dentro da TX1, antes da reivindicação do upload**; o upload confirmado não é tocado e o efeito sobre as tentativas é o mesmo da fonte não arquivo.
- **B. TX3 não confirmada** (exceção, abort, `shutdown`, `lease_lost` ou `timeout` pela TX-F; ou interrupção antes da TX3): no SIGTERM vale a liberação graceful com `attempts − 1` (P2); nos demais casos, a política de falha ou de recuperação. A unidade continua elegível: a guarda não encontra run confirmada e o upload continua `ready`.
- **C. Resultado desconhecido:** o worker relê a run (seção 3.3, casos (i)–(iii)). Se a releitura for impossível, **não presume** confirmação nem ausência dela, não usa memória nem logs como prova e não escreve mais nada; o lease vence e a tentativa seguinte decide pelo **estado persistido**, pela guarda (fonte não arquivo) ou pelo CAS `ready` (feed de arquivo). Não há estado novo.
- **Antes do PR 4** (PR 3, sem TX3): a mesma regra vale para o fechamento atual da run: depois que `runSource` retornou, o handler não lança abort e conclui; a liberação vale só antes disso.

**6. Fundamentação de concorrência (relação com o teorema da seção 4):** (1) o claim que dá o token novo exige o commit `t_J`, que revoga o token anterior; (2) `t_J` não ocorre enquanto uma TX3 antiga está aberta **e já passou da instrução (2)**, segurando `FOR KEY SHARE` no job (`FOR KEY SHARE` × `FOR UPDATE`/`SKIP LOCKED`); se a revogação pegou o `FOR UPDATE` antes, a instrução (2) da TX3 espera, reavalia o predicado depois do commit da revogação, devolve 0 linhas e a TX3 faz rollback (ela não escreve nada antes de (2)); depois de `t_J`, toda TX3 com o token antigo falha no fence (2) e não confirma; (3) logo, antes do commit do claim novo, toda TX3 de tentativas anteriores já confirmou ou nunca confirmará; a **condição suficiente** para a guarda não ler estado obsoleto é a **TX1 começar depois do claim**, pois o snapshot de qualquer instrução dela já vê essas TX3. A posição depois dos fences e antes do `INSERT` é exigida por outro motivo: só o dono vigente do token decide não criar a run, sob os mesmos locks (requisito estrutural do item 3); (4) com várias réplicas, só o dono do token passa do fence; (5) nada depende da memória do worker. **Natureza da evidência:** (a) o argumento acima é **formal**, desta especificação; (b) o comportamento de locks em que ele se apoia vem dos experimentos E/EXP **relatados pelo autor**, em banco descartável, **não reproduzidos** de forma independente; (c) a comprovação ainda depende dos testes automatizados do PR 2 (TJ1–TJ9) e do PR 4 (TK1, TZ7, TZ8, TZ9). O teorema **não** está comprovado empiricamente.

**7. Garantias e limites:**
- **Garantia da F-03:** uma fonte não arquivo não é coletada de novo pelo mesmo job depois de uma TX3 confirmada; a guarda nunca bloqueia job novo nem upload novo.
- **Garantia de idempotência por upload** (TX1 + TX3, PR 4): um upload confirmado não é reprocessado.
- **Pendência AF11 (PR 5, não resolvida):** com um job `:upload` ativo, o job de um upload novo pode ser descartado pela deduplicação (seção 5.1, condições). Nesses casos **não há processamento automático garantido** do upload novo; a F-03 não resolve nem piora isso. Quando o job ativo não termina e volta à fila, a tentativa seguinte processa o upload novo (cenário 5 abaixo).
- **Transição:** runs sem `job_id` nunca casam com a guarda; um job em voo no deploy do PR 4, cuja tentativa anterior rodou com o código antigo, pode coletar de novo **uma vez** (comportamento atual).
- **409 antes da guarda:** a verificação de run `running` na fonte vem antes dos fences na TX1 da v3.4, que não muda. Se outro job legítimo estiver coletando a fonte, a tentativa que encontraria a guarda recebe 409 e segue a política de falha (backoff); pode esgotar as tentativas e terminar `dead` (RC-2), sem violação.
- **Repetição indevida diagnosticável sem categoria nova:** duas ou mais runs confirmadas com o mesmo `job_id` numa fonte não arquivo (contagem por job sobre a consulta da seção 5.3). É asserção dos testes (TZ6), não categoria de reconciliação. RC-2 continua a não provar violação (seção 5.3); a distinção das causas pode exigir também `jobs.last_error` (ressalva SE-03, mantida).

**8. Matriz de comportamento e de testes (PR 4, salvo indicação):**
| # | Cenário | Comportamento especificado | Estado final esperado | Testes |
|---|---|---|---|---|
| 1 | Fonte não arquivo, TX3 confirmada, perda do lease antes da conclusão | recuperação; tentativa seguinte passa pelos fences; guarda encontra a run; nenhuma run nova | normalmente `succeeded`; `dead` com RC-1 se a recuperação esgotar as tentativas; `dead` com RC-2 se as tentativas seguintes receberem 409 antes da guarda por outra run `running` na fonte (linha 17), sem repetição | TG7, TZ1, TZ6, TZ8 |
| 2 | Fonte não arquivo, SIGTERM depois da TX3 | handler concluído; conclusão do job; sem liberação, `attempts` não é devolvido | `succeeded` | TG6, TZ5 |
| 3 | Fonte não arquivo, falha na conclusão (0 linhas, `55P03`, timer) | lease vence; recuperação; guarda na tentativa seguinte, salvo 409 antes da guarda por outra run `running` na fonte (linha 17) | normalmente `succeeded`; `dead` se esgotar, inclusive por 409 (RC-2), sem repetição | TG7, TJ9-L (b) de fonte não arquivo, TZ6, TZ8 |
| 4 | Fonte não arquivo, TX3 não confirmada | TX-F ou regra (a); guarda não encontra run confirmada; coleta normal | conforme a tentativa | TG4-L, TZ2 |
| 5 | Feed de arquivo, A confirmado, upload B novo `ready` | tentativa posterior escolhe B (seleção fora da TX1) e o processa (guarda não se aplica); se outra run `running` na fonte estiver processando B (J2), a tentativa recebe 409 dentro da TX1, antes de reivindicar B, e segue a política de falha | conforme B; `dead` (RC-2) se o 409 esgotar as tentativas, sem reprocessar A | TZ3 |
| 6 | Feed de arquivo, A confirmado, sem upload novo | sem upload `ready`, a seleção (fora da TX1) termina "nada a coletar" antes da TX1: sem coleta e **sem 409**; A não é reprocessado | `succeeded` | TG6, TG7, TJ9-L (b) |
| 7 | Feed de arquivo, B falha e é tentado de novo | exceção: B continua `ready` e a tentativa seguinte o tenta de novo; falha de negócio: B fica `failed` (confirmado) | `succeeded`, ou `dead` com RC-2 se esgotar (B continua `ready` para a ação manual existente) | TJ9-L (c), TZ3 |
| 8 | Upload novo antes da seleção | B substitui A; o job atual processa B | conforme B | (comportamento atual; TZ3) |
| 9 | Upload novo entre seleção e reivindicação | A vira `superseded`; job termina "nada a coletar"; o job de B é descartado (**AF11**) | `succeeded`; B sem processamento automático | PR 5 (TU1–TU2) |
| 10 | Upload novo durante o processamento | envio recusado com 409; nada gravado | — | (comportamento atual) |
| 11 | Upload novo depois da TX3 e antes da finalização | B aceito; o job de B é descartado (**AF11**); com conclusão normal, B fica sem processamento automático; se o job voltar à fila, cenário 5 | `succeeded` | PR 5; TZ3 para o retorno à fila |
| 12 | Upload novo depois de o job terminar | o job de B é criado normalmente | conforme B | (comportamento atual) |
| 13 | Run histórica sem `job_id` | a guarda não a considera | conforme a tentativa | TZ4 |
| 14 | Job em voo durante o deploy do PR 4 | tentativa anterior sem `job_id`: pode coletar de novo uma vez | conforme a tentativa | TZ4 (mecanismo); DEPLOYMENT (transição) |
| 15 | Job que termina `dead` depois de perda de lease | RC-1 se a tentativa final é a que confirmou; RC-2 se uma tentativa posterior não concluiu (sem violação) | `dead` | TJ9-L (a)/(c), TC2 (PR 6) |
| 16 | Repetição indevida (duas ou mais runs confirmadas do mesmo job em fonte não arquivo) | não pode ocorrer com a guarda | — | TZ6 (asserção em todos os testes de fonte não arquivo); mutação "remover a guarda" |
| 17 | Fonte não arquivo, TX3 confirmada, lease perdido, outro job (J2) com run `running` na fonte (v3.6.1; em feed de arquivo, o 409 só ocorre com upload `ready`, dentro da TX1 e antes da reivindicação dele, linha 5) | cada tentativa de J1 recebe 409 antes dos fences e da guarda: política de falha e backoff, sem run nova; se J2 termina antes de esgotar as tentativas, a tentativa seguinte de J1 alcança a guarda | `dead` com RC-2 (J2 ainda `running` até o fim); ou `succeeded` (J2 terminou antes) | TZ8, TZ9 |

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
| Processo ativo, emitindo instruções e aplicando o prazo total BT antes de cada instrução (comportamento especificado para o PR 4) | `BT + ST` = 45 + 30 = **75 s** | a última instrução começa antes do prazo e dura até `statement_timeout` |
| Congelado (processo vivo sem enviar nada) | `ST + IT` = 30 + 30 = **60 s** | a instrução corrente termina; a sessão é encerrada após `idle_in_transaction` |
| Processo morto, socket fechado pelo sistema operacional (FIN/RST) | ocioso: imediato; no meio de uma instrução: ≤ `ST` (**30 s**), menos com `client_connection_check_interval` | o servidor percebe o socket fechado ao ler ou ao responder |
| Máquina do worker perdida (sem FIN, rede caída) | **≤ `ST + IT` = 60 s** | o servidor não percebe a queda; a instrução termina e a sessão ociosa em transação é encerrada por `idle_in_transaction`. O keepalive de TCP só afeta a limpeza da sessão ociosa fora de transação, que não segura locks |
| Vivo com defeito, emitindo instruções após o prazo | **sem limite no servidor em 14–16** | risco residual; coberto pela mutação "remover a checagem de prazo" e, em 17+, por `transaction_timeout` |

**Por unidade do protocolo (v3.6.5, V364-01):** tempo máximo em que cada unidade segura locks com o processo congelado ou com a máquina perdida (a instrução corrente termina em até o seu `statement_timeout`, e a sessão ociosa em transação é encerrada pelo seu `idle_in_transaction_session_timeout`; com o socket fechado, menos). Defaults entre parênteses.
| Unidade | Limite | Linha travada e efeito | Garantia |
|---|---|---|---|
| TX0, TX1, TX-F, revogações, liberação do claim, métricas, liberação de órfãs e limpeza legada na manutenção, schedules | `ST + IT` (60 s) | runs, fonte, job, upload ou `job_schedules`, conforme a unidade | **C1** (`ST + IT < TTL + G`), com a ressalva abaixo |
| TX2, TX3 (as duas sujeitas a BT; v3.6.6, V365-11) | `ST + IT` (60 s) congelado; `BT + ST` (75 s) ativo | idem | C1; C2 |
| Claim | `ST + IT` (60 s) | linha `queued`, que outros claims pulam; com o `ROLLBACK`, o job continua `queued` e nenhuma tentativa é consumida | não afeta a recuperação (só considera jobs `running`); só atrasa o claim desse job (vivacidade) |
| Heartbeat | `2 × HBQ` (20 s) | linha `running` do próprio job; a renovação não confirmada não vale; a recuperação pula a linha nesse intervalo | **com renovação recente** (corrigido na v3.6.6, V365-04; hipóteses explicitadas na v3.6.7, V366-07). **Hipóteses:** o timer do heartbeat dispara no horário (laço de eventos livre; ver o limite do mecanismo na seção 9) e a duração do `COMMIT` e as latências de rede são desprezíveis (milissegundos, não modeladas). **Batimentos seguintes:** seja h a última renovação confirmada; o batimento dela termina até h + HBQ, e o seguinte começa em max(início do anterior + HB, fim do anterior) ≤ h + HB (R-HBT: HBQ < HB); nele, a conexão recriada leva até HBQ sem lock de linha, e o `UPDATE` e a ociosidade, até 2 × HBQ; a linha fica livre até h + HB + 3 × HBQ/1000 < h + 4 × HB ≤ h + TTL + HB ≤ h + TTL + G (R-HBT, R-HB, R-G). **Primeiro batimento depois do claim:** começa em max(h + HB, confirmação do claim) ≤ h + max(HB, ST/1000); no caso ST, a linha fica livre até h + ST/1000 + 3 × HBQ/1000 ≤ h + TTL + G − SF + 3 × HBQ/1000 ≤ h + TTL + G − 2 × HB + 2 × HBQ/1000 < h + TTL + G (C3: ST/1000 ≤ TTL + G − SF; R-SF: SF ≥ 2 × HB + HBQ/1000; R-HBT: HBQ < HB). Valem para toda combinação permitida, sem regra nova, sob as hipóteses acima; **sem elas** (timer atrasado por trabalho síncrono, rede lenta), o batimento começa mais tarde e a recuperação pode pular a linha por mais ciclos: vivacidade, não segurança |

| Recuperação | 10 s + 10 s = 20 s (constantes) | linhas `running` já vencidas, que outras réplicas pulam; heartbeat ou revogação atrasados desses jobs esperam até HBL ou LT e falham (a posse já estava perdida) | 20 s < 35 s ≤ TTL + G (R-TTL e R-G); só atrasa a recuperação dessas linhas |

**Pior caso com auto-fence (vivacidade, como na ressalva da C1):** se o heartbeat já vinha falhando até perto de SF e o processo congela durante um batimento, a linha fica travada até SF + 2 × HBQ desde a última renovação confirmada (120 s ≤ TTL + G = 150 s com os defaults; não é regra validada, e combinações permitidas podem passar de TTL + G); para as unidades com ST e IT, o pior caso continua SF + ST + IT (160 s > 150 s). Em todos, a recuperação só pula a linha por mais ciclos; a segurança não depende desses tempos. **C3 não muda:** trata da última instrução de uma transação de dados depois do auto-fence; o batimento em voo nesse momento termina em ≈ HBQ com o processo ativo (`UPDATE` até HBQ e `COMMIT` logo depois; mais até HBQ de conexão, se ela foi recriada nesse batimento) e segura a linha por até 2 × HBQ no servidor se o processo parar antes do `COMMIT`; se confirmar, só renova o lease com o mesmo token (corrigido na v3.6.6, V365-03).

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
| Registro de reconciliação (PR 6) | `jobs.cleanup` | só `INSERT … ON CONFLICT DO NOTHING` em tabela própria; não altera jobs, runs nem uploads (seção 5.3) |
| Métricas da run | transação própria | (2) |
| Estado do job | transação de revogação | `FOR UPDATE` filtrado pelo token + CAS (seção 5); na liberação do claim, `FOR UPDATE` só pelo `id` + CAS pelo token (v3.6.7, V366-03) |
| Auditoria de bloqueio, logs | — | informativos, sem efeito de execução |
| Handlers `aggregate`, `freshness_snapshot`, `alerts`, `credits.monthly_grant`, `jobs.cleanup`, `sync_schedules` | — | idempotentes por UPSERT/`ON CONFLICT`/chave de idempotência (P9); handler novo com efeito não idempotente exige fence no recurso |

### 8. Liberação de runs órfãs e limpeza legada (corrigida na v3.3, M1)
Duas regras, **mutuamente exclusivas** pelo `job_id`, na mesma transação. Onde roda e **como trava** (v3.5, NV13): na **manutenção**, `FOR UPDATE SKIP LOCKED` sobre todas as fontes (nunca espera; linhas travadas ficam para o ciclo seguinte); para feeds de arquivo, **dentro** da TX1, e para fontes não arquivo, na **TX0** que precede a TX1 (seção 3.1), sempre com filtro `source_id=$src` e `FOR UPDATE` **com espera** limitada por `lock_timeout` 5 s (sem `SKIP LOCKED`: a coleta precisa saber se a fonte tem run `running` antes de criar a sua; `55P03` → TX1: 409; TX0: segue para a TX1), como as limpezas atuais de `claimFeedRun` e `runSource` (esta hoje em autocommit):
```sql
BEGIN;   -- TX1/TX0: SET LOCAL LT, ST, IT; manutenção: SET LOCAL ST, IT (tabela da §3.4; v3.6.5, V364-04)
SELECT id FROM market_ingestion_runs WHERE status='running' [AND source_id=$src] FOR UPDATE [SKIP LOCKED];   -- SKIP LOCKED só na manutenção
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
- **Manutenção (PR 3)** em laço próprio (`setTimeout` encadeado, sem sobreposição local; 30 s ± 5 s de jitter entre réplicas), independente do handler. Passos isolados por `try/catch` (recuperação, liberação de órfãs e limpeza legada, schedules); erro de banco é registrado no máximo uma vez por minuto e o laço continua. Schedules em uma instrução (`job_schedules … FOR UPDATE SKIP LOCKED` → `UPDATE last_enqueued_at` → `INSERT INTO jobs … ON CONFLICT DO NOTHING`), sem perder janela se o processo cair entre as etapas. Cada passo da manutenção que escreve roda em transação própria com os timeouts da tabela da §3.4 (v3.6.5, V364-04). A liberação de órfãs na manutenção depende do vínculo run→job (PR 4).
- **Heartbeat no caminho normal (PR 2; v3.4, N-J/B8):** um timer próprio renova o lease a cada HB enquanto o handler executa. Cada batimento é um CAS (token + `status='running'`): **1 linha** = renovado; **0 linhas** = posse perdida, o worker aborta `ctx.signal` e **nunca** conclui, falha nem renova o job a partir daí (nenhuma escrita de estado do job sem posse). Ao terminar o handler (com sucesso ou exceção), na ordem: (1) todas as transações de dados já estão fechadas; (2) **o timer é parado e o batimento em voo é aguardado**; se esse batimento voltou com 0 linhas, a posse foi perdida e não há escrita final; (3) a revogação final (conclusão ou falha, seção 5) é feita; o lease ainda está válido, porque a última renovação tem menos de HB. Como o batimento em voo é aguardado antes da escrita final, **nenhum batimento corre depois da conclusão**. Há no máximo um batimento em voo, e ele é uma transação própria na conexão dedicada; o erro leva a `ROLLBACK` ou à conexão recriada, e depois de o timer parar não há reconexão (seção 5; v3.6.5, V364-03).
- **SIGTERM (PR 3; o passo 5 depende do PR 4), ordem fixa:**
  1. para de reivindicar; um claim em voo é liberado sem executar (com `COMMIT` confirmado, pela liberação graceful; com `COMMIT` de resultado desconhecido, pela liberação do claim da seção 5, de uma execução no encerramento; v3.6.6);
  2. aborta `ctx.signal`; o handler para na próxima fronteira de instrução;
  3. o heartbeat continua enquanto houver transação de dados ou espera pelo handler;
  4. espera até `SHUTDOWN_GRACE_SECONDS`;
  5. handler interrompido: **primeiro** a run é fechada pela **TX-F** com `error_code='shutdown'` (seção 3.5; R → J, CAS na run + (2)), com **uma única execução** (v3.5.1, P2-4: no encerramento a TX-F não usa o orçamento de novas tentativas da seção 3.4; `55P03` ou erro → desiste sem escrever; a run fica `running` e é liberada pela regra (a) da seção 8 depois que o job perde a posse); o upload permanece `ready` e as linhas brutas são preservadas; esse caminho **não** passa pelo `fail()` genérico;
  6. **depois**, o heartbeat é parado e o batimento em voo é aguardado, exatamente como no caminho normal;
  7. então o job é concluído (handler concluído) ou liberado com `attempts − 1` (handler interrompido), com **uma** tentativa (seção 5.1; `55P03` ou 0 linhas não geram novas tentativas no encerramento);

  **SIGTERM depois da TX3 confirmada (v3.5.3, F-03): lacuna de desenho até a v3.5.9, fechada na v3.6 pela decisão da seção 5.4** (handler concluído, conclusão do job, nunca liberação; a análise abaixo fica como registro). Vale a regra obrigatória da seção 5.1: depois que a TX3 confirmou, a ingestão correspondente não pode ser executada de novo como se não tivesse ocorrido. A ordem acima **não define** se um abort percebido depois do `COMMIT` da TX3 classifica o handler como "concluído" ou "interrompido". Se o tratar como interrompido: a TX-F `shutdown` afeta 0 linhas (o CAS exige `running`) e não escreve; a liberação devolve o job com `attempts − 1`; a nova tentativa, num feed de arquivo sem upload `ready`, termina como "nada a coletar" com o job `succeeded` (o que **não atesta** trabalho: a tentativa final não tem run, e a reconciliação, que só olha jobs `dead`, não vê o caso); numa fonte não arquivo, faz uma coleta nova (viola a regra); se a TX3 tinha sido `rate_limited`, o job de retry enfileirado por ela também coleta, e um conflito entre os dois consome tentativas. Se a liberação falhar ou o timer disparar, o lease vence e a recuperação produz o mesmo efeito (caso `queued`) ou `dead` com trabalho confirmado (RC-1, seção 5.3). **Contrato que a solução precisa cumprir (a solução em si não está escolhida):** (i) com a TX3 confirmada, o encerramento resolve o job sem nova ingestão; (ii) se o processo não conseguir resolver (timer, banco indisponível), a recuperação e a tentativa seguinte também não podem repetir a coleta confirmada; (iii) nada disso pode enfraquecer o fencing por token, a ordem de locks ou a proteção contra conclusão tardia; (iv) **uma nova coleta legítima deve continuar possível, sem ser confundida com a recuperação ou repetição da execução já confirmada** (escopo na seção 5.1; v3.5.4, A-02); (v) o critério de reconhecimento de "mesma execução já confirmada" precisa ser definido nessa decisão, inclusive a unidade de trabalho protegida contra repetição ("o mesmo job" das versões anteriores é formulação provisória, seção 5.1; v3.5.6, S7-01). **Parte já fixada (v3.5.8, S9-01):** em fonte não arquivo, uma coleta feita por tentativa posterior do mesmo job depois de uma TX3 confirmada é repetição; isso decorre da classificação "viola a regra" deste parágrafo (v3.5.3) e não depende da decisão. **Continua pendente:** o mecanismo de reconhecimento nos dois tipos de fonte e, em feed de arquivo, a fronteira entre repetição e processamento de um upload mais novo; (vi) **um upload legítimo mais novo, ainda não processado, não pode ficar sem processamento** por causa da regra (cenário na seção 5.1; v3.5.5, N-03); a decisão também precisa definir o comportamento do cenário misto da seção 5.1 (TX3 confirmada numa tentativa, upload mais novo falhando numa tentativa posterior, mais uma tentativa), hoje sem resposta (v3.5.6, S7-01). **Significado de "resolver o job" no item (i) (v3.5.7, S8-01):** levar o job, a partir do encerramento, a um estado em que **nem ele nem nenhuma tentativa posterior dele** execute de novo a unidade de trabalho já confirmada. Pode ser um estado terminal (`succeeded`, `dead`) ou não terminal (job liberado para nova tentativa), desde que a tentativa posterior também cumpra o item (ii). **Qual estado é escolhido, e o que a tentativa posterior pode fazer além de não repetir (requisito (vi)), é a decisão F-03:** esta especificação não escolhe `succeeded`, `dead`, `queued` nem outro estado (até a v3.5.9; **na v3.6, a decisão da seção 5.4 resolve o job como `succeeded` pela conclusão normal**, estado já prescrito na seção 5.3, item 2). Termos que não se confundem: *encerramento* (caminho do SIGTERM no processo), *liberação* (devolução do job pelo encerramento, `attempts − 1`, P2), *recuperação* ((R-a)/(R-b) depois do lease vencido), *tentativa* (novo claim, token novo), *execução de ingestão* (run) e *estado terminal* do job. A tentativa posterior à liberação está **dentro** do escopo dos itens (i) e (ii) e é coberta pelo TG6 (que cobre o encerramento cuja revogação tem efeito, por conclusão ou liberação; a liberação não é condição universal); a posterior à recuperação sem revogação efetiva do encerramento, pelo TG7; a revogação abandonada (desistência após 3 `55P03`), pelo TJ9-L (b)/(c), em feed de arquivo e, desde a v3.6, também na variante obrigatória de fonte não arquivo (TEST_STRATEGY; v3.5.8, S9-02/S9-05; v3.5.9, SF-01; v3.6, seção 5.4). A decisão é **critério de aceite do PR 3** (DEVELOPMENT_ROADMAP). Testes TG6 e TG7 (TEST_STRATEGY).
  8. fecha as conexões e sai com 0.
  **Prazo total de encerramento (requisito de implementação, PR 3, completado no PR 4; não existe hoje; v3.5.1, P2-4; precisado na v3.5.2, NA-2):**
  - **O que o timer limita:** o tempo entre o SIGTERM e a saída do processo. É iniciado no SIGTERM com o valor nominal **SG + LT + HBQ + LT** = 40 + 5 + 10 + 5 = **60 s** com os defaults (espera do handler, TX-F de uma execução, batimento em voo, liberação de uma execução); LT e HBQ são configurados em milissegundos e entram na conta em segundos. A parcela HBQ do batimento em voo é a do processo ativo; com a conexão recriada nesse batimento, ele pode levar até 2 × HBQ (seção 6.2; v3.6.6, V365-03). A soma é **nominal**: um passo pode demorar mais do que a sua parcela (a TX-F pode esperar lock em R e em J e está sujeita a ST), e por isso o limite vale pelo timer, não pela soma.
  - **O caminho do timer não aguarda nada:** ao disparar, ele **não** espera o batimento em voo, **não** espera `pool.end()` nem a operação em andamento; registra o evento, destrói as conexões e chama `process.exit(1)`. Batimento em voo: o resultado fica desconhecido; se confirmou, só renovou o lease, que vence normalmente (até h + HBQ + TTL). `pool.end()` aguardando: é abandonado; o servidor desfaz a transação aberta quando a conexão cai. TX-F ou liberação interrompidas: resultado desconhecido, e os dois desfechos são consistentes (CAS idempotente; a run fica para a regra (a) e o job para a recuperação).
  - **Limite do mecanismo:** um timer do Node só dispara quando o laço de eventos do worker está livre. Trabalho síncrono longo **no worker** (por exemplo, o laço de normalização de uma página em `runSource`, `adapter.normalize` + `normalizeCandidate`, `ingestion.service.ts:248`) atrasa o disparo do callback do timer e, antes disso, a própria execução do handler de SIGTERM que o inicia; o encerramento efetivo atrasa na mesma medida. O orquestrador conta o prazo a partir do envio do sinal, não do início do timer. O timer não garante execução pontual nesse caso. (O parse do CSV acontece na API, no envio do arquivo, não no worker.)
  - **Pendência F-15 (PR 3):** implementar e testar o encerramento real das conexões conforme o `pg-pool` instalado (3.14.0): `pool.end()` espera, sem limite, a devolução dos clientes emprestados, e a biblioteca não expõe API pública para destruí-los; hoje, quem fecha os sockets é o fim do processo. A conexão dedicada do heartbeat precisa do mesmo tratamento. A F-15 também decide se o heartbeat terá um `query_timeout` do cliente para rede caída (deixado para ela pela v3.6.4; V364-07). O timer limita a espera; não garante encerramento imediato.
  - **Evidência:** o worker atual tem um timer de 20 s com `process.exit(1)` (`worker.ts:20`), mas o seu caminho normal faz `await w.stop()` e `await pool.end()` (`worker.ts:21–22`); isso **não** comprova o mecanismo especificado aqui. O teste específico é o TG5, **previsto para o PR 4** (com a TX-F), não implementado; o PR 3, que introduz o timer, não tem teste próprio dele (ressalva).
  - Sem esse timer, a v3.5 não tinha limite efetivo: com o orçamento de 4 execuções, a TX-F podia acrescentar cerca de 20–25 s.
  Prazo estourado ou banco indisponível: para o heartbeat, descarta as conexões e sai com 1; o servidor desfaz a transação aberta (seção 6); o heartbeat já parado deixa o lease vencer (até h + 130 s, seção 5.1), e a recuperação assume depois do grace pela sequência da seção 5.1 (tentativa consumida); a run que ficou `running` é liberada pela regra (a). O prazo do orquestrador entre SIGTERM e SIGKILL deve cobrir esse limite (DEPLOYMENT).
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
| Rollback do código S0.2, 014 + 015 aplicadas | 014 + 015 | OK: o código anterior ignora as colunas; jobs em execução seguem a regra de 15 min por `locked_at` (mantido fresco pelo heartbeat até a parada). **A partir do PR 4**, reverter o código também remove a guarda de retenção e só é feito com a exportação prévia descrita abaixo ("Reversão do código do PR 4"); **a partir do PR 6**, o código vem antes da tabela, e a tabela só é removida com a exportação prévia de `job_reconciliations` |
| Código anterior ao PR 4 | + migration do índice do PR 4 | OK: o índice é ignorado |
| Código anterior ao PR 6 | + migration da tabela de reconciliação do PR 6 | OK: a tabela é ignorada; os registros não são lidos nem apagados (só a guarda do PR 4 atua) |
| Novo avanço para o S0.2 depois de um rollback | 014 + 015 | exige drenagem: o código anterior não zera `lease_token`/`lease_expires_at`, então um job reivindicado por ele carregaria um `lease_expires_at` antigo e seria recuperado de imediato. Com o worker antigo parado (drenagem obrigatória), isso só acelera a recuperação de um job que já não tem dono; com o antigo ainda ativo seria frota mista, proibida (B9). Nenhum SQL manual é necessário |

**Migration 015 (B10):** roda dentro da transação do `migrate` (`BEGIN` … `COMMIT`, com `ROLLBACK` e sem registro em `schema_migrations` em caso de erro), começa com `SET LOCAL lock_timeout = '5s'` e não pode usar `CONCURRENTLY`. O `CREATE UNIQUE INDEX` precisa de lock `SHARE` em `jobs`: espera transações que escrevem em `jobs` e, enquanto espera, bloqueia novos escritores; o `lock_timeout` limita isso a 5 s. Se estourar, `55P03` → `ROLLBACK` completo (nenhum índice parcial, nada registrado) → repetir fora de pico. Depois que o lock é obtido, a construção bloqueia escritas em `jobs` pelo tempo de construção (tabela pequena).

**Down da 015 (v3.4, N-M):** `SET LOCAL lock_timeout = '5s'; DROP INDEX jobs_ownership_key_uq;` — o `DROP INDEX` pega `ACCESS EXCLUSIVE` em `jobs`; com o `lock_timeout`, um `55P03` desfaz a reversão inteira (o `migrate:down` também é transacional) e ela é repetida fora de pico. **Índice já existente sem registro em `schema_migrations`** (por exemplo, criado à mão num teste): o `CREATE UNIQUE INDEX` falha com `42P07` (já existe), o `migrate` faz `ROLLBACK` e **não registra** nada, então a falha é visível, não silenciosa. Procedimento: conferir a definição pela consulta a `pg_index` (seção 2.2.1); remover o índice avulso (`DROP INDEX`, com `lock_timeout`, fora de pico) e rodar o `migrate`, que o recria com a definição oficial e o registra. **Não** usar `CREATE UNIQUE INDEX IF NOT EXISTS` (aceitaria em silêncio um índice com definição errada) e **não** inserir linhas à mão em `schema_migrations`.

**Migration do índice `market_runs_job_idx` (PR 4; número definido na implementação, depois da 015; não criada; v3.5, NV1/NV2):** `SET LOCAL lock_timeout = '5s'; CREATE INDEX market_runs_job_idx ON market_ingestion_runs (job_id) WHERE job_id IS NOT NULL;`. Aditiva e não única (não muda os locks de R); compatível com o código anterior, que não lê `job_id`; o `CREATE INDEX` pega lock `SHARE` em `market_ingestion_runs` pelo tempo de construção, então é aplicada fora de pico; `55P03` → `ROLLBACK` completo e repetição. Down: `SET LOCAL lock_timeout = '5s'; DROP INDEX market_runs_job_idx;`. Ordem: o índice só é removido **depois** de revertido o código do PR 4. Enquanto o código do PR 4 estiver ativo, o índice deve permanecer: sem ele a guarda continua correta, mas cada execução do `jobs.cleanup` fica lenta.

**Migration da tabela `job_reconciliations` (PR 6; número definido na implementação; não criada; v3.5.1, P2-2):** aditiva (tabela nova, sem FK), compatível com o código anterior. Down = `DROP TABLE job_reconciliations`, que **apaga os registros**, inclusive os de jobs já excluídos pelo `jobs.cleanup`, para os quais o registro é a **única** evidência do estado final do job (as runs permanecem, mas sem esse estado). **Não executar** esse down sem, nesta ordem: (1) reverter o código do PR 6; (2) backup recente; (3) exportação completa da tabela (`\copy (SELECT * FROM job_reconciliations) TO …` pelo `psql`, somente leitura) guardada com o backup. **Não há procedimento de reimportação definido** (pendência do PR 6): a exportação preserva a evidência para consulta, mas não existe forma documentada de devolvê-la ao banco.

**Reversão do código do PR 4 (v3.5.1, P2-2):** o `jobs.cleanup` anterior (`shared/job-handlers.ts:10`) apaga **sem guarda** os jobs `dead` com mais de 14 dias, inclusive os que a guarda estava retendo; isso acontece na primeira execução diária depois da reversão. Antes de reverter, exportar o resultado da consulta da seção 5.3 (SQL somente leitura) e guardá-lo com o backup; sem essa exportação, não reverter. As runs continuam no banco, mas o estado final do job se perde.

**Ordem de deploy da S0.2 (PR 2):** backup → conferir `schema_migrations` → aplicar **014 e 015** (um único processo) → validar a definição do índice pela consulta a `pg_index` da seção 2.2.1 → drenar e parar o worker atual → subir o worker S0.2. **Rollback:** sempre o **código primeiro**. Reverter a 015 (`DROP INDEX`) só depois, com motivo, e **nunca** com o worker S0.2 ativo.

**Ordem de reversão das migrations (v3.5.1, P2-3; reescrita na v3.5.4, A-01/A-03):**
- **Existentes no repositório:** 001–014; a mais recente é a 014. **Previstas, não criadas:** 015 (PR 2), migration do índice (PR 4), migration da tabela de reconciliação (PR 6); os números das duas últimas são definidos na implementação.
- **Mecanismo real** (`db/migrate.ts`, função `rollback`): `migrate:down --steps=N` lê as N linhas de `schema_migrations` de **maior nome** (`ORDER BY name DESC`), confere **apenas** que todas têm `.down.sql` (001–004 não têm, e o pedido que as alcance é recusado inteiro antes de qualquer reversão) e então as desfaz uma a uma, **cada uma na sua própria transação**. **O pedido não é atômico:** se um down do meio falhar, os anteriores já ficaram confirmados e os seguintes continuam aplicados. N é sempre contado em `schema_migrations` no momento, nunca fixo.
- **Execução recomendada (v3.5.5, N-05): um passo por vez.** Rodar `migrate:down --steps=1`; conferir em `schema_migrations` qual migration foi desfeita e qual é agora a de maior nome; fazer as reversões de código e as exportações exigidas antes do passo seguinte ("Ordem segura"); só então repetir. Um único `--steps=N` que cubra vários passos pula essas reversões e exportações intercaladas e não deve ser usado com a S0.2. A tabela de destinos abaixo é só para saber quantos passos separam o estado atual do destino, sob a premissa que ela declara.
- **Terminologia:** "**estado após a NNN**" = a NNN continua aplicada e tudo o que veio depois dela foi desfeito; "**down da NNN**" = a NNN é desfeita (o banco volta ao estado após a migration anterior). A especificação não usa "chegar à NNN".
- **Onde o `migrate:down` roda: artefato de reversão × build da aplicação (v3.5.6, S7-03; conferido em `db/migrate.ts`, `server.ts`, `db/bootstrap-admin.ts` e `apps/api/package.json`).** Os scripts `migrate` e `migrate:down` executam `tsx src/db/migrate.ts`, e `migrate.ts` lê as migrations do diretório `migrations` **ao lado do próprio arquivo**. O down da NNN só funciona a partir de um **artefato de reversão, definido pelo conteúdo** (v3.5.7, S8-08): uma cópia do código-fonte do repositório (não o `dist/`: o `build` é `tsc`, que não copia arquivos `.sql`) num commit que contenha os `.down.sql` de **todas** as migrations que serão desfeitas, isto é, as que estão em `schema_migrations` acima do destino. **Não se presume** que o commit em execução sirva: o DEPLOYMENT permite aplicar migrations antes de publicar o código que as usa ("Ordem em ambiente existente"), e então o build em execução pode não ter os arquivos; também não serve qualquer commit anterior. Antes de cada passo, conferir: (a) qual é a migration de maior nome em `schema_migrations` e que o `.down.sql` dela existe no artefato; (b) que o arquivo de subida com o mesmo nome existe no artefato e corresponde ao que foi aplicado (`schema_migrations` guarda só o nome, então a correspondência do conteúdo é conferida pelo histórico do repositório); (c) que `tsx` e as demais dependências estão instaladas (`tsx` é `devDependency`); (d) acesso ao banco com as mesmas variáveis de ambiente da API (`migrate.ts` importa o `pool`, que valida o ambiente). **Um build anterior não serve como artefato de reversão:** o build anterior ao PR que trouxe a NNN não tem `NNN_*.down.sql`, e o `rollback` recusa o pedido ("não é reversível"). Origem dos arquivos existentes: 012 no PR #15, 013 no PR #16, 014 no PR #18; a 015 virá no PR 2, a do índice no PR 4 e a da tabela no PR 6. **O artefato de reversão nunca é iniciado como API nem como worker**, e nele não se rodam `migrate`, `seed` nem `bootstrap:admin` (os três chamam `migrate()`, que reaplicaria as migrations desfeitas). O **build da aplicação** em execução é o de cada etapa [código] da "Ordem segura", distinto do artefato de reversão.
- **Comandos que executam migrations × processos que só executam a aplicação (v3.5.6, S7-03; ampliado na v3.5.7, S8-07; código conferido):** executam `migrate()`: `npm run migrate` (inclusive quando é etapa do "Passo a passo" de deploy ou de qualquer etapa automática de pipeline), `seed` (`db/seed.ts`; recusa produção), `bootstrap:admin` (`db/bootstrap-admin.ts`; qualquer ambiente) e a **API fora de produção**, no boot (`server.ts`: com `NODE_ENV` diferente de `production`, `migrate()` roda antes de abrir a porta e aplica toda migration que o build conhece e que não está em `schema_migrations`). Só executam a aplicação: a API em produção, que não migra no boot, e o worker, que não chama `migrate()`.
- **Proibição (preservar o rollback):** durante e depois da sequência, **não rode** `npm run migrate`, `seed`, `bootstrap:admin` nem etapa automática de deploy que invoque `migrate()` a partir de um build ou artefato que contenha uma migration já desfeita (inclusive o artefato de reversão), e **não inicie nem reinicie** a API fora de produção a partir desse build: qualquer um deles reaplicaria o que foi desfeito. Também não inicie nem reinicie API ou worker com um build que dependa de schema já removido (regra geral de DEPLOYMENT, "Reverter").
- **Não é ordem de parar serviço:** uma API ou um worker em execução, cujo build é compatível com o schema resultante, **não precisa ser parado** por causa da reversão; o que se evita é o início ou reinício de um build que reaplique migrations ou dependa de schema incompatível. No passo 4 da "Ordem segura", fora de produção, o build anterior ao PR 2 (que contém os arquivos da 014, mas nenhum código que use as colunas dela) pode continuar em execução depois do down da 014, mas não pode ser reiniciado: o próximo início da API usa o build anterior ao PR 1 (#18). Nenhuma interrupção de serviço é recomendada sem essa necessidade técnica.
- **Limitação declarada (informação necessária antes de um rollback real):** esta documentação não define como os artefatos de homologação e de produção são montados nem onde rodam (o provedor não está escolhido): se contêm `src/db/migrations` e `tsx`, e quais migrations o build de cada etapa conhece (um build iniciado com `npm start` usa `dist/db/migrate.js`, que procura `dist/db/migrations`; o conteúdo desse diretório depende da montagem; por inferência do código, sem execução, se ele não existir, `migrate()` falha no boot da API fora de produção ao listar o diretório). Antes de um rollback nesses ambientes é preciso confirmar (a) onde o artefato de reversão roda, com acesso ao banco, e (b) quais migrations cada build da aplicação contém; sem essas informações, o procedimento não é executável com segurança naquele ambiente, e esta especificação não as presume.

**Destinos de rollback**, contados com a **015 aplicada e nada depois** (se a migration do índice do PR 4 e a da tabela do PR 6 também estiverem aplicadas, somar uma unidade a N para cada uma, e os passos destrutivos dessas duas vêm antes, ver "Ordem segura"):
| Destino | `--steps` | Desfaz | `runs.job_id`, `runs.job_lease_token`, `jobs.claimed_at` | `runs.feed_upload_id` | Outras perdas |
|---|---|---|---|---|---|
| 1. Estado após a 014 | 1 | só a 015 (índice `jobs_ownership_key_uq`) | **permanecem** | permanece | nenhuma coluna |
| 2. Down da 014 (estado após a 013) | 2 | 015 e 014 | **removidas** (com `jobs.lease_token`, `jobs.lease_expires_at` e o índice `jobs_lease_expiry_idx`) | permanece | — |
| 3. Down da 013 (estado após a 012) | 3 | 015, 014 e 013 | removidas | **removida** (com `runs.source_as_of`) | `market_feed_uploads.regressive` e `prior_reference`; `market_listings.source_as_of` e `first_source_as_of` (base da marca d'água S0.1) |
| 4. Down da 012 (estado após a 011) | 4 | 015, 014, 013 e 012 | removidas | removida | tabelas `market_run_metrics` e `market_freshness_snapshots` (telemetria S0) |
Nenhum desses downs apaga `market_feed_rows` nem `market_feed_uploads.run_id`. Hoje (sem a 015), cada destino exige um passo a menos.

**Exportações obrigatórias, por momento** (todas pelo `psql`, `\copy (…) TO '<arquivo>' WITH (FORMAT csv, HEADER)`, somente leitura, guardadas com o backup recente; **não há procedimento de reimportação** em nenhum caso: a exportação preserva a evidência para consulta, não para devolvê-la ao banco; e **nada impede tecnicamente** o operador de seguir sem ela, porque `migrate:down` não tem trava: a proteção é este procedimento):
- **Antes do down da tabela do PR 6** (primeiro passo destrutivo da ordem; a tabela só existe até aqui): `SELECT * FROM job_reconciliations`.
- **Antes de reverter o código do PR 4** (o `jobs.cleanup` anterior volta a apagar jobs `dead` antigos sem guarda): o resultado da consulta da seção 5.3.
- **Antes do down da 014** (destino 2 ou além): (E1) `SELECT r.id, r.source_id, r.job_id, r.job_lease_token, r.status, r.complete, r.error_code, r.started_at, r.finished_at, r.feed_upload_id, r.seen_count, r.created_count, r.updated_count, r.price_changes, r.rejected_count FROM market_ingestion_runs r WHERE r.job_id IS NOT NULL`; (E2) `SELECT id, type, payload, dedup_key, status, attempts, max_attempts, claimed_at, finished_at, last_error FROM jobs`. As duas só funcionam **antes** desse down (depois dele, `job_id` e `claimed_at` não existem). E2 contém **só os jobs que ainda existem** no momento da exportação. Podem já ter sido apagados pelo `jobs.cleanup` (retenção de 14 dias para `succeeded`/`dead`, `shared/job-handlers.ts:10`): enquanto o código do PR 4 esteve ativo, os jobs não retidos pela guarda; depois da reversão do PR 4 (passo 2), também os jobs `dead` com run confirmada, na execução diária seguinte. Para os apagados, a evidência que resta é: o retrato no registro `job_reconciliations`, se o PR 6 existiu e o job tinha run confirmada (exportação do passo 1); o resultado da consulta da seção 5.3, para os jobs `dead` com run confirmada que ainda existiam no passo 2; e o `job_id` gravado nas próprias runs (E1). **Não são recuperáveis por nenhuma exportação:** o estado final, `attempts`, `claimed_at` e `last_error` de jobs apagados que não estavam nesses dois conjuntos (por exemplo, jobs `succeeded` antigos ou de outros tipos).
- **Antes do down da 013** (destino 3 ou além): (E3) `SELECT id, source_id, status, started_at, finished_at, feed_upload_id, source_as_of FROM market_ingestion_runs WHERE feed_upload_id IS NOT NULL` (todas as runs com upload, de qualquer caminho, não só as do caminho J); (E4) `SELECT id, source_id, status, as_of, regressive, prior_reference, run_id, sha256, created_at, ingested_at FROM market_feed_uploads`; (E5) `SELECT id, source_id, source_as_of, first_source_as_of FROM market_listings`.
- **Antes do down da 012** (destino 4): as tabelas `market_run_metrics` e `market_freshness_snapshots`, se a telemetria precisar ser preservada.

**Ordem segura, inversa à de deploy (v3.5.4; código S0.1 e S0 incluídos na v3.5.5, N-04).** Três tipos de passo, nunca atômicos entre si: **[código]** voltar API e worker a um build anterior (o que reverte também o código de todos os PRs posteriores, inclusive os PRs 5 e 3, que não têm migration); **[exportação]** somente leitura; **[migration]** um `migrate:down --steps=1`.
1. [código] build anterior ao PR 6 → [exportação] `job_reconciliations` → [migration] tabela do PR 6;
2. [exportação] consulta da seção 5.3 → [código] build anterior ao PR 4 → [migration] índice do PR 4;
3. [código] build anterior ao PR 2 (código atual, sem S0.2) → [migration] 015;
4. [exportação] E1, E2 → [migration] 014 → fora de produção, antes de qualquer início ou reinício da API (a API em execução, compatível, não precisa ser parada): [código] build anterior ao PR 1 (#18), cujo código de aplicação é o mesmo do build anterior ao PR 2 (o PR #18 só acrescentou os arquivos da 014 e testes), mas que não contém a 014;
5. [código] build anterior à S0.1 (PR #16), que deixa de gravar e de ler `feed_upload_id`, `source_as_of`, `regressive` e `prior_reference` → [exportação] E3–E5 (estáveis, porque nada mais grava essas colunas) → [migration] 013;
6. [código] build anterior à S0 (PR #15), que deixa de gravar a telemetria → [exportação] telemetria, se for preciso preservá-la → [migration] 012.
Cada [migration] roda no **artefato de reversão** (acima), nunca no build da aplicação da etapa. Nenhum down é executado com código ativo que dependa do que ele remove (regra geral de DEPLOYMENT, "Reverter"). Respeitar a ordem **não torna** o rollback seguro: ela evita falhas de dependência, não perda de evidência.
- **Terceiro caminho destrutivo (v3.5.3, F-01): o down da 014 depois do PR 4.** `014_job_leases.down.sql` remove `market_ingestion_runs.job_id` e `job_lease_token` e `jobs.claimed_at` (além de `lease_token` e `lease_expires_at`). A partir do PR 4, esses campos são a **evidência durável** que liga cada run ao seu job e à sua tentativa (seção 5.3); o comentário do próprio arquivo ("perde apenas valores gravados depois da 014") vale só enquanto nenhum código os grava (correção do comentário: no PR 4, sob autorização). O down da 013, que vem em seguida, remove `feed_upload_id`, a ligação run → upload usada na coerência da reconciliação.

### 11. Rastreabilidade das auditorias independentes
Localização canônica de toda a rastreabilidade da S0.2 (v3.5, NV8): 11.1 (auditoria da v3.2), 11.2 (auditoria da v3.3), 11.3 (auditoria da v3.4), 11.4 (segunda auditoria, da v3.5), 11.5 (terceira auditoria, da v3.5.1), 11.6 (quarta auditoria, da v3.5.2), 11.7 (quinta auditoria, da v3.5.3), 11.8 (sexta auditoria, da v3.5.4). Até a v3.4, a tabela 11.2 ficava por engano fora desta seção, depois de "Dívidas técnicas conhecidas".

#### 11.1 Auditoria da v3.2 → v3.3
| Achado | Correção na v3.3 | Onde |
|---|---|---|
| M1 limpeza legada sem `job_id IS NULL` | regras (a)/(b) mutuamente exclusivas; caso 10/10a; teste TO4 | §8, §2.1; TEST_STRATEGY |
| M2 a **especificação v3.2** inseria a run antes de conferir o upload e usava `return null` (COMMIT); o **código** sempre conferiu o upload antes do INSERT (`claimFeedRun`, linhas 71 → 78) | upload conferido antes do INSERT; `UploadNotClaimableError` com ROLLBACK; `null` só fora da transação (**ROLLBACK revertido na v3.4, N-A**: mantida a conferência antes do INSERT; upload não elegível confirma só a limpeza) | §3.1 |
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
| I2 proteção de branch | **falso positivo**; nada alterado (**reavaliado na v3.5**, §11.3: a `main` não tem proteção nem checks obrigatórios; o item vira limitação de governança registrada) | — |
| I3 tabela AF incompleta; vivacidade × segurança | AF6, AF11, AF13, AF14 incluídos; nota em §6.2 | tabela AF, §6 |
| I4 contagem de testes | **não confirmado**: 217 é a contagem executada pelo vitest no PR #18; nada alterado (a auditoria da v3.4 confirmou 217 testes no log do CI do PR #19) | — |
| N1 limpeza fora da transação | **premissa falsa** (identificada na auditoria da v3.3): em `claimFeedRun` a limpeza roda dentro da transação; só a de `runSource` roda fora. A v3.3 baseou nela uma correção errada (ROLLBACK no upload não elegível), desfeita na v3.4 | AF15, §3.1, §8 |
| N2 fundamento de "não adiável" | ver B2 | §2.2.1 |

#### 11.2 Auditoria da v3.3 → v3.4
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
| N-Q cenário combinado | EXP-NQ (PG 16.15, 6/6) e TJ3 ampliado (atribuição das etapas corrigida na v3.5, NV7: as etapas 5–7 vêm do EXP-M9) | evidências; TEST_STRATEGY |
| Resíduos B7, B8, B12, B15 | §3.4; §9; IDs; DEPLOYMENT "Reverter" e linha 110 | — |

#### 11.3 Auditoria da v3.4 → v3.5
Classificação: **corrigido documentalmente** = texto corrigido nesta versão, sem implementação; **dependência futura** = o comportamento só existe quando o PR indicado for implementado e testado; **ressalva mantida** = limitação conhecida, registrada e não resolvida por documentação.

| Achado | Tratamento na v3.5 | Classificação | Onde |
|---|---|---|---|
| NV1 consulta de reconciliação incompleta | todos os estados confirmados pela TX3 (conjunto fechado), tentativa identificada por `job_lease_token` e `claimed_at`, classificação RC-1/RC-2/RC-3, coerência do upload, índice não único em `job_id` | corrigido documentalmente; dependência futura (índice no PR 4, consulta no PR 6) | §3.5, §5.3; DATABASE_SCHEMA |
| NV2 retenção de 14 dias apaga a evidência | cinco alternativas avaliadas; guarda de retenção (PR 4) e registro persistente (PR 6) na mesma transação do `jobs.cleanup` | corrigido documentalmente; dependência futura (PR 4, PR 6) | §5.3; DEPLOYMENT; DATABASE_SCHEMA; BUSINESS_RULES |
| NV3 TJ9-L dependia da consulta do PR 6; sem procedimento | TJ9-L afere só estados persistidos; consulta, registro e testes TC2–TC5/TV1 no PR 6; procedimento do operador; ausência de detecção entre o PR 4 e o PR 6 declarada | corrigido documentalmente; dependência futura | §5.3; TEST_STRATEGY; ROADMAP; DEPLOYMENT |
| NV4 testes existentes que vão quebrar | regra de autorização explícita (apresentar teste atual, comportamento esperado e justificativa; proibido alterar ou remover para a suíte passar); lista dos afetados conhecidos; TREG reescrito | corrigido documentalmente (regra); a alteração dos testes é dependência futura sujeita a autorização | TEST_STRATEGY; ROADMAP |
| NV5 escopo do contador ambíguo; TX-F sem regra | unidade, execução, contador por unidade, incremento, reinício, esgotamento; TX-F com orçamento próprio; desistência prematura analisada sem mudar defaults | corrigido documentalmente; dependência futura (PR 2, PR 4) | §3.4; BUSINESS_RULES; ROADMAP P4; TEST_STRATEGY TQ4 |
| NV6 "L" com dois sentidos | limpeza prévia renomeada para TX0; L designa só `market_listings` | corrigido documentalmente | §2, §3.1, §3.4, §8; TEST_STRATEGY; ROADMAP |
| NV7 etapas do EXP-M9 atribuídas ao EXP-NQ | verificações reais de cada experimento descritas; evidência marcada como relatada pelo autor e não reproduzida; TJ3 descrito como teste futuro com mapa etapa → evidência; cenário combinado declarado como nunca executado | corrigido documentalmente | Evidências; TEST_STRATEGY; CHANGELOG |
| NV8 tabela da v3.4 fora da seção S0.2 | seção 11 canônica com 11.1, 11.2 e 11.3 | corrigido documentalmente | §11 |
| NV9 resultado desconhecido, `57014`, COMMIT incerto | releitura sem lock por token; TX2 sem nova tentativa em resultado desconhecido; causas adicionais de `dead` com trabalho confirmado | corrigido documentalmente; dependência futura (PR 2 revogações, PR 4 TX3/TX-F; testes TL6, TQ5) | §3.3, §3.4, §5.1 |
| NV10 desigualdade invertida; 60 s × 75 s | `h + TTL ≤ lease_expires_at ≤ h + HBQ + TTL`; três casos de duração da transação presa | corrigido documentalmente | §5.1 |
| NV11 exceções fora do `try` | AF16; ressalva em §3.5; TO7 cobre o caminho na S0.2 | corrigido documentalmente; o defeito atual permanece até o PR 4 | AF16, §3.5; TEST_STRATEGY |
| NV12 "nada a coletar" e `missed_runs` | texto da reexecução corrigido (upload mais recente, AF11, ausências) | corrigido documentalmente | §5.1 |
| NV13 TO1–TO6; "TX1 reordenada"; `SKIP LOCKED` × espera; M2 | célula TO1–TO9; texto do ROADMAP; §8 distingue manutenção e TX1/TX0; linha M2 | corrigido documentalmente | TEST_STRATEGY; ROADMAP; §3.1, §8, §11.1 |
| NV14 guard do `global-setup` aceita o banco K14 | guard por nome exato nas duas configurações exigido no PR 2; a mudança no `global-setup.ts` existente depende de autorização | dependência futura (PR 2), sujeita a autorização | TEST_STRATEGY |
| I2 `main` sem proteção de branch | limitação de governança registrada; configurar a proteção é decisão do responsável pelo repositório, fora deste PR | ressalva mantida | cabeçalho da S0.2; TEST_STRATEGY; ROADMAP |

#### 11.4 Auditoria da v3.5 → v3.5.1
| Achado | Tratamento na v3.5.1 | Classificação | Onde |
|---|---|---|---|
| P2-1 momento do registro indefinido | gatilho (toda execução do `jobs.cleanup` e a ação administrativa), elegibilidade sem idade, ordem `INSERT` → `DELETE`, fonte da lista | corrigido documentalmente; dependência futura (PR 6) | §5.3; DEPLOYMENT; BUSINESS_RULES; DATABASE_SCHEMA; TC3/TC4 |
| P2-2 rollback das migrations futuras | down da tabela do PR 6 e reversão do código do PR 4 só com exportação prévia; sem reimportação definida | corrigido documentalmente; ressalva mantida (reimportação) | §10; DEPLOYMENT "Reverter" |
| P2-3 `--steps=2` fixo | regra relativa; existentes 001–014 × previstas; ordem inversa completa | corrigido documentalmente | §10; DEPLOYMENT |
| P2-4 SIGTERM sem limite com TX-F de 4 execuções | TX-F de uma execução no SIGTERM; prazo total por timer (60 s com os defaults); orquestrador ≥ 65 s; TG5 | **parcialmente corrigido** (terceira auditoria): mecanismo do timer precisado na v3.5.2 (NA-2), mas sem teste no PR 3 e dependente dos PRs 3/4; compatibilidade do orquestrador registrada (NA-3) | §3.4, §9; DEPLOYMENT; TEST_STRATEGY |
| P2-5 `migrations.test.ts` no PR 6 | tabela de testes existentes com PRs 2, 4 e 6 e linhas 79, 122 e 149; testes novos fora da regra | **parcialmente corrigido** (terceira auditoria, NA-4): a mudança do teste de cadeia (`CHAIN`, `migrations.test.ts:28–58`) não está descrita na tabela; ressalva mantida | TEST_STRATEGY; ROADMAP |
| P2-6 reexecução de feed de arquivo | 400 sem upload `ready`; só um novo envio coleta de novo; `queued: false` e 409 de outra chave documentados | corrigido documentalmente; limitação mantida (não há reprocessamento de upload confirmado, por desenho) | DEPLOYMENT passo 6 |
| P2-7 `57014` determinístico | código `timeout`; identificação por duas runs do mesmo upload; limite `max_attempts`; encaminhamento; sem redução automática | **parcialmente corrigido** (terceira auditoria, NA-1): o critério foi rebaixado a sinal operacional na v3.5.2; a gravação da transação no `error_message` é requisito do PR 4; decisão de desenho pendente (volume da TX3) | §3.4, §3.5; BUSINESS_RULES; DEPLOYMENT; TO10 |
| P2-8 TJ9-L × RC-2 | subcasos (a) RC-1, (b) `succeeded`, (c) RC-2 | corrigido documentalmente | TEST_STRATEGY |
| P3 diversos | "aprovada" residual; origem atual de `dead` confirmado; CHANGELOG do DATABASE_SCHEMA; "016" retirado; TL6; TO7; TJ3 E4–E7; guard K14 configurável; RC-3 listável; upload apagado; preparação do EXP-NQ; token na releitura; contadores da TX-F; 403 da proteção | corrigido documentalmente | vários |

#### 11.5 Terceira auditoria (da v3.5.1) → v3.5.2
| Achado | Tratamento na v3.5.2 | Classificação | Onde |
|---|---|---|---|
| NA-1 `timeout` como diagnóstico | critério de duas runs rebaixado a sinal operacional; limites do `57014` (cancelamento manual, TX2 × TX3, carga transitória); análise pela mensagem do servidor; saídas possíveis | corrigido documentalmente; requisito futuro (PR 4: transação no `error_message`) | §3.4; BUSINESS_RULES; DEPLOYMENT |
| NA-2 mecanismo do timer | o que limita; não aguarda batimento, `pool.end()` nem operação; laço de eventos bloqueado; TG5 no PR 4 | corrigido documentalmente; ressalva mantida (sem teste no PR 3) | §9 |
| NA-3 orquestrador | prazo nominal, margem, mínimo recomendado e risco de SIGKILL com tolerância menor | corrigido documentalmente | DEPLOYMENT |
| NA-4 teste de cadeia de `migrations.test.ts` | não tratado nesta versão | ressalva mantida | TEST_STRATEGY |
| NA-5 rótulos de versão desatualizados no corpo do texto (segundo a transcrição do autor do parecer da terceira auditoria; o parecer original não está em arquivo) | na v3.5.2: rótulos do corpo corrigidos em TEST_STRATEGY, ROADMAP e DEPLOYMENT, mantidos o título e as âncoras da seção; na v3.5.3 corrigidos o estado atual do CHANGELOG e o título do BUSINESS_RULES; **restaram** rótulos "v3.5.2" como estado atual em DEPLOYMENT, TEST_STRATEGY e ROADMAP e o texto de abertura do BUSINESS_RULES, corrigidos só na v3.5.4 (A-05). **Correção da v3.5.3 (F-14):** até a v3.5.2 esta linha descrevia como NA-5 a reclassificação de P2-4, P2-5 e P2-7, que foi pedida pelo usuário sob o rótulo "NA-5 — Rastreabilidade" e não é o achado da auditoria; a reclassificação está registrada na linha seguinte | corrigido documentalmente | TEST_STRATEGY; ROADMAP; DEPLOYMENT; CHANGELOG; BUSINESS_RULES |
| Reclassificação de P2-4, P2-5 e P2-7 (pedido do usuário, rotulado "NA-5" no prompt da v3.5.2) | marcados como parciais na §11.4 | corrigido documentalmente | §11.4 |
| NA-6 `timeout` em listas | BUSINESS_RULES e ROADMAP P7 | corrigido documentalmente; implementação futura (PR 4) | BUSINESS_RULES; ROADMAP |
| NA-7 substituição de upload | envio novo substitui `ready` anteriores e apaga as linhas brutas deles; reprocessar o mesmo arquivo renova `last_seen_at` | corrigido documentalmente (código conferido) | DEPLOYMENT |
| NA-8 compatibilidade × exportação | linha de rollback do código remete à exportação; reimportação inexistente declarada | corrigido documentalmente | §10 |
| NA-9 SIGTERM depois da TX3 confirmada | não tratado na v3.5.2; na v3.5.3 (F-03), registrado como lacuna de desenho com regra obrigatória e contrato, nas seções 5.1 e 9 | ressalva mantida (decisão pendente antes dos PRs 3 e 4) | §5.1, §9, §11.6 |
| NA-10 409 de outra chave em feed de arquivo | documentado também para feed de arquivo, como erro interno do job | corrigido documentalmente (código conferido) | DEPLOYMENT |
| NA-11 "vivo e correto" | descrição objetiva; casos só por defeito | corrigido documentalmente | §5.1 |
| NA-12 `57014` na TX-F | justificativa por finalidade, duração e custo; limitação: sem medição | corrigido documentalmente; ressalva mantida (sem evidência empírica) | §3.4 |

#### 11.6 Quarta auditoria (da v3.5.2) → v3.5.3
| Achado | Tratamento na v3.5.3 | Classificação | Onde |
|---|---|---|---|
| F-01 down da 014 (e da 013) apaga evidência sem aviso | terceiro caminho destrutivo, com exportação prévia obrigatória e sem reimportação, no ponto em que se consulta a ordem de rollback | corrigido documentalmente | §10; DEPLOYMENT "Reverter" e migration 015 |
| F-03 SIGTERM depois da TX3 confirmada | regra obrigatória (não repetir ingestão confirmada), conflito com a reexecução de fonte não arquivo explicitado, contrato da solução, TG6/TG7 | **pendência de desenho** (solução não escolhida; antes dos PRs 3 e 4) | §5.1, §9; TEST_STRATEGY; ROADMAP |
| F-04 "vivo e correto" na §6.2 | substituído pela mesma descrição objetiva da §5.1 | corrigido documentalmente | §6.2 |
| F-05 "mínimo de 60 s" | 60 s é o orçamento nominal com os defaults; limites configuráveis e margem separados | corrigido documentalmente | DEPLOYMENT |
| F-07 exemplo do parse de CSV | exemplo trocado pelo laço de normalização no worker; atraso no início do handler | corrigido documentalmente | §9 |
| F-10 linha do conflito de fonte não arquivo | referência por símbolo (`runSource`, `23505`) | corrigido documentalmente | DEPLOYMENT |
| F-14 NA-5 da §11.5 | achado original (rótulos) descrito, com a limitação da transcrição; reclassificação em linha própria | corrigido documentalmente | §11.5 |
| F-02 formato de classificação do `timeout` | **pendência** antes do PR 4: formato legível por máquina (transação, etapa, SQLSTATE, tempo decorrido), sem depender de texto livre, idioma do servidor ou mensagem truncada; sem mudança de schema nesta versão | não tratado (pendência registrada) | §3.4; ROADMAP |
| F-08 onde vale `statement_timeout` na TX-F e nas revogações | **pendência** antes do PR 2 | não tratado (pendência registrada) | §3.4; ROADMAP |
| F-15 encerramento real das conexões | **pendência** do PR 3: implementar e testar conforme o `pg-pool` instalado (3.14.0; `pool.end()` espera a devolução dos clientes emprestados); o timer limita a espera, não garante encerramento imediato | não tratado (pendência registrada) | §9; ROADMAP |
| F-06, F-09, F-11, F-12, F-13, F-16 (P3) | fora do escopo pedido para a v3.5.3 | ressalvas mantidas | — |

#### 11.7 Quinta auditoria (da v3.5.3) → v3.5.4
| Achado | Tratamento na v3.5.4 | Classificação | Onde |
|---|---|---|---|
| A-01 "chegar à 014/013" ambíguo | terminologia "estado após a NNN" × "down da NNN"; tabela de destinos com `--steps` e colunas por estado; mecanismo `ORDER BY name DESC` | corrigido documentalmente | §10; DEPLOYMENT "Reverter" |
| A-02 escopo de F-03 | regra limitada à mesma execução lógica; coletas legítimas listadas; requisito (iv) no contrato; decisão F-03 nos critérios do PR 3; cadeia causal de `missed_runs` com condições | corrigido documentalmente; decisão de desenho continua pendente | §5.1, §9; ROADMAP; BUSINESS_RULES; TEST_STRATEGY |
| A-03 exportação antes do down da 013; posição da de `job_reconciliations` | exportações por momento (tabela do PR 6, código do PR 4, down da 014, down da 013, down da 012), com consultas conferidas no schema; ordem com os pontos de exportação | corrigido documentalmente; sem reimportação | §10; DEPLOYMENT |
| A-04 aviso no DATABASE_SCHEMA | aviso do down da 014 pós-PR 4, remetendo ao procedimento | corrigido documentalmente | DATABASE_SCHEMA |
| A-05 rótulos e afirmação falsa da §11.5 | rótulos de estado atual atualizados para v3.5.4; §11.5 corrigida sem antecipar a data da correção | corrigido documentalmente | vários; §11.5 |
| A-06 CHANGELOG da v3.5.2 sem nota sobre o F-14 | nota histórica acrescentada ao "(NA-5)" | corrigido documentalmente | CHANGELOG |
| A-07 três trechos de reexecução sem remissão | BUSINESS_RULES regra 3, §5.1 passo 6, DEPLOYMENT "Plataforma" (iv): distinção entre recuperação da execução confirmada, nova coleta legítima e reexecução de execução sem TX3 confirmada | corrigido documentalmente (classificação original da v3.5.4). **Evolução:** a sexta auditoria (N-01) mostrou que o TJ9-L e o ROADMAP ainda tratavam como esperada a reexecução de job com TX3 confirmada; tratado na v3.5.5 (seção 11.8, N-01). A v3.5.5 havia substituído esta classificação pela evolução; a classificação original foi restaurada na v3.5.6 (S7-07), sem apagar a evolução | BUSINESS_RULES; §5.1; DEPLOYMENT (v3.5.4); TEST_STRATEGY; ROADMAP (v3.5.5) |
| A-08 `error_message` como evidência | evidência persistida × sinal auxiliar × classificação futura (F-02) × o que o operador não pode concluir | corrigido documentalmente; F-02 continua pendente | §3.4; DEPLOYMENT; ROADMAP |
| A-09 a A-11 (P3) | fora do escopo pedido | ressalvas mantidas | — |

#### 11.8 Sexta auditoria (da v3.5.4) → v3.5.5
| Achado | Tratamento na v3.5.5 | Classificação | Onde |
|---|---|---|---|
| N-01 TJ9-L (b)/(c) e ROADMAP esperavam reexecução de job com TX3 confirmada | subcasos marcados como dependentes da decisão F-03, sem reexecução da ingestão confirmada como resultado esperado; TJ9-L não é executável por inteiro antes da decisão | corrigido documentalmente; dependência da decisão F-03 | TEST_STRATEGY; ROADMAP; §11.7 |
| N-02 cadeia de `missed_runs` | todos os anúncios ausentes; guardas `all_rejected`/`empty_response`; comportamento atual × risco × regra futura × não testado | corrigido documentalmente (código conferido) | §5.1; BUSINESS_RULES; ROADMAP P13 |
| N-03 upload legítimo mais novo após deduplicação | registrado como requisito (vi) da decisão F-03 e nas pendências antes do PR 3 | **requisito pendente** (sem solução escolhida) | §5.1, §9; ROADMAP; TEST_STRATEGY |
| N-04 código S0.1 e S0 na ordem de rollback | passos [código]/[exportação]/[migration], com os builds anteriores à S0.1 e à S0 antes das exportações e dos downs da 013 e da 012 | corrigido documentalmente | §10; DEPLOYMENT |
| N-05 não atomicidade de `migrate:down` | cada down na sua transação; falha no meio deixa estado parcial; um `--steps=1` por vez | corrigido documentalmente (`migrate.ts` conferido) | §10; DEPLOYMENT |
| N-06 setup K14 com `--steps=1` | **não corrigido nesta versão**; registrado como pendência do PR 4 | pendência (PR 4) | TEST_STRATEGY; ROADMAP |
| N-07 TO10 e `error_message` | texto livre como sinal auxiliar; classificação é a F-02 | corrigido documentalmente | TEST_STRATEGY |
| N-08 E2 | o que existe, o que pode ter sido apagado, o que resta e o que não é recuperável | corrigido documentalmente | §10 |
| N-09 CHANGELOG "P1–P11" | P12 e P13 incluídas, com o estado de cada uma | corrigido documentalmente | CHANGELOG |

#### 11.9 Sétima auditoria (da v3.5.5) → v3.5.6
Veredito da sétima auditoria: correções documentais necessárias (um P2, S7-01; seis P3), sem P0/P1, com os blocos SQL e o desenho de segurança da v3.4 preservados. Tudo abaixo é documental; **nenhuma decisão de desenho foi tomada** e as correções da v3.5.5 (seção 11.8) continuam atribuídas a ela.
| Achado | Tratamento na v3.5.6 | Classificação | Onde |
|---|---|---|---|
| S7-01 (P2) "mesmo job" como escopo da F-03 bloquearia o único caminho atual para um upload mais novo; TG7 e TJ9-L pressupunham "outro job"; TG6 com "nenhuma run nova" | "mesmo job" registrado como formulação provisória e insuficiente até a decisão definir a unidade de trabalho protegida; cinco conceitos separados; matriz dos quatro cenários e do cenário misto (§5.1); contrato (v) e (vi) completados (§9); regra 13 e P13 reescritas; "outro job" substituído por "pelo mecanismo que vier a ser definido na decisão F-03" | corrigido documentalmente; **decisão F-03 continua pendente** (cenários 1, 2, 4 e misto sem solução escolhida) | §5.1, §9; TEST_STRATEGY; BUSINESS_RULES; ROADMAP |
| S7-01, mudança semântica de TG6 e TG7 | **TG6:** o critério passa a ser o texto do item (i) ("o encerramento resolve o job sem nova ingestão"), com escopo no encerramento; sai "nenhuma run nova para ela" e sai a ressalva do upload mais novo que a v3.5.5 tinha acrescentado ao TG6. **TG7:** coletas legítimas sem "upload mais novo" entre elas; upload mais novo e cenário misto sem resultado esperado antes da decisão, sem pressupor outro job ou a tentativa seguinte | alteração do plano de testes (nenhum teste existe) | TEST_STRATEGY |
| S7-02 ROADMAP com contrato (i)–(v) e perda do upload mais novo atribuída à F-03 | (i)–(vi); condição temporal (job ativo que já fechou a run ou já escolheu o upload anterior); perda atual independente da F-03 (AF11, PR 5) × risco × decisão futura | corrigido documentalmente | ROADMAP; §5.1 |
| S7-03 rollback com `migrate:down` a partir de build sem `.down.sql` | artefato de reversão (código-fonte da versão em execução antes do rollback) × build da aplicação; artefato nunca iniciado; API fora de produção reaplica migrations no boot; `bootstrap:admin` também migra; [código] do build anterior ao PR 1 antes de reiniciar a API depois do down da 014; limitação sobre a montagem dos artefatos de homologação e produção | corrigido documentalmente, **com limitação declarada** | §10; DEPLOYMENT |
| S7-04 RC-2 dependente da F-03 | TJ9-L separa o aferível sem a decisão do que depende dela; o desfecho RC-2 pelo fluxo real deixa de ser critério executável antes da decisão; TC2 com estados montados; §5.3; DEPLOYMENT; ROADMAP | corrigido documentalmente; critérios do RC-1 e da retenção mantidos | TEST_STRATEGY; §5.3; DEPLOYMENT; ROADMAP |
| S7-05 P12 e P13 sob "Decisões fechadas"; rótulo "v3.5.3" | tabela própria para a proposta P12 e a regra P13 com solução pendente; rótulo da lista de pendências | corrigido documentalmente | ROADMAP; CHANGELOG |
| S7-06 TMIG15 fora da N-06 | TMIG15 incluído na pendência N-06 do PR 4 (o "desce" com `--steps=1` deixa de desfazer a 015 com a migration do índice) | **pendência (PR 4)**; testes e setup inalterados | TEST_STRATEGY; ROADMAP |
| S7-07 rastreabilidade | classificação original do A-07 restaurada com a evolução anotada (§11.7); esta seção; entrada da v3.5.6 no CHANGELOG | corrigido documentalmente | §11.7, §11.9; CHANGELOG |

#### 11.10 Oitava auditoria (da v3.5.6) → v3.5.7
Veredito da oitava auditoria: correções documentais necessárias (um P2, S8-01; sete P3), sem P0/P1, com os blocos SQL, o desenho de segurança da v3.4 e o histórico preservados; S7-04 a S7-07 aprovados. Tudo abaixo é documental; **nenhuma decisão de desenho foi tomada**, e as correções da v3.5.6 (seção 11.9) continuam atribuídas a ela.
| Achado | Tratamento na v3.5.7 | Classificação | Onde |
|---|---|---|---|
| S8-01 (P2) TG6 excluía a tentativa posterior e TG7 cobria só o processo morto; "resolver o job" sem significado | "resolver o job" definido (nem o job nem tentativa posterior executam de novo a unidade confirmada; o estado escolhido fica para a decisão); termos encerramento, liberação, recuperação, tentativa, execução e estado terminal separados (§9); TG6 passa a cobrir encerramento com liberação **e** a tentativa posterior, inclusive fonte não arquivo; TG7 cobre a recuperação sem liberação; cada um com V1 (não duplicação, critério do contrato) e V2 (resolução do job, pela decisão) | corrigido documentalmente; estado final do job continua pendente (F-03) | §9, §5.1; TEST_STRATEGY; ROADMAP |
| S8-02 TJ9-L atribuía ao TG7 a exigência de "conclusão" | frase substituída: o critério de não duplicação é o V1 do TG7, que não exige conclusão; estado final pela decisão | corrigido documentalmente | TEST_STRATEGY |
| S8-03 TJ9-L (a) com `dead`/RC-1 como aferível sem a decisão | evidência (run da tentativa final, token, não reprocessamento) separada do estado esperado; `dead` em (a) declarado como resultado da política de recuperação especificada, condicionado à decisão | corrigido documentalmente | TEST_STRATEGY; §5.1; ROADMAP |
| S8-04 subcasos (b) e (c) citados sem definição | montagem recuperada do texto da v3.5.4 (que a trazia desde a v3.5.1), sem restaurar os resultados esperados pendentes da F-03 ("nada a coletar" com `succeeded` em (b) não volta) | corrigido documentalmente (evidência: diffs da v3.5.1 e da v3.5.4) | TEST_STRATEGY |
| S8-05 atual × futuro misturados | AF10: hoje o upload pode ser reprocessado; a garantia é da TX3 (PR 4). `recoverStale` sem backoff; backoff só na falha do handler; P1 e P2 da S0.2. "Revogação abandonada" classificada como risco do desenho S0.2. "Corrigida no PR 5" → correção prevista no PR 5 da S0.2 (não iniciado) | corrigido documentalmente (código conferido) | §5.1, "Estado atual" de Jobs e worker; BUSINESS_RULES |
| S8-06 condições faltantes do upload mais novo | J que fecha A como falha por exceção e termina `dead` na última tentativa; J que escolheu A sem reivindicá-lo (regra 13); três condições de perda atual alinhadas em §5.1, regra 13 e ROADMAP | corrigido documentalmente; sem mecanismo de recuperação inventado | §5.1; BUSINESS_RULES; ROADMAP |
| S8-07 proibição não cobria `npm run migrate` e `seed`; "a API fica parada" | comandos que executam migrations × processos que só executam a aplicação; proibição de `migrate`, `seed`, `bootstrap:admin` e etapas automáticas; proibição recai sobre iniciar ou reiniciar; API compatível não precisa ser parada; ENOENT com `dist/` anotado como inferência | corrigido documentalmente | §10; DEPLOYMENT |
| S8-08 artefato de reversão definido como "versão em execução" | definido pelo conteúdo (`.down.sql` de todas as migrations a desfazer), com as conferências (a)–(d); não se presume o commit em execução nem qualquer commit anterior | corrigido documentalmente; montagem dos artefatos de homologação e produção continua **pendência operacional** | §10; DEPLOYMENT |

#### 11.11 Nona auditoria (da v3.5.7) → v3.5.8
Veredito da nona auditoria: aprovada com ressalvas não bloqueantes, sem P0/P1/P2, com seis P3; blocos SQL, desenho de segurança da v3.4 e histórico preservados. Tudo abaixo é documental; **nenhuma decisão de desenho pendente foi tomada**, e as correções da v3.5.7 (seção 11.10) continuam atribuídas a ela.
| Achado | Tratamento na v3.5.8 | Classificação | Onde |
|---|---|---|---|
| S9-01 V1 de fonte não arquivo decidia implicitamente parte do item (v) | **interpretação escolhida:** a seção 9 já fixa, desde a v3.5.3 ("viola a regra"), que em fonte não arquivo a coleta por tentativa posterior do mesmo job depois de uma TX3 confirmada é repetição; registrado como parte fixada do item (v); continuam pendentes o mecanismo de reconhecimento e, em feed de arquivo, a fronteira com o upload mais novo; §5.1 (conceito), §5.3 e TC2 alinhados | corrigido documentalmente | §9, §5.1, §5.3; TEST_STRATEGY |
| S9-02 revogação abandonada atribuída ao TG7 | atribuída ao TJ9-L (b)/(c), que usa o V1 do TG7; TG7 sem ela | corrigido documentalmente | §5.1, §9; TEST_STRATEGY |
| S9-03 regra 13: "antes da chegada" valia também para a conclusão do job | formulação da N-03: o job escolhe ou fecha a run do anterior antes da chegada; termina (concluído ou `dead`) depois; a deduplicação descarta o job do mais novo nessa janela | corrigido documentalmente | BUSINESS_RULES |
| S9-04 lacuna S0.1 (1) com janela única | as duas janelas da regra 13 reconhecidas (escolha → reivindicação; fim da execução, com sucesso ou falha → término do job) | corrigido documentalmente | BUSINESS_RULES |
| S9-05 "TG6 exige a liberação"; "hoje" sem a volta a `queued` com backoff | TG6 = encerramento cuja revogação tem efeito (conclusão ou liberação); TG7 = sem revogação efetiva, com recuperação; "hoje" com falha do handler (backoff, ou `dead` na tentativa final) e `recoverStale` (sem backoff) | corrigido documentalmente | TEST_STRATEGY; §5.1, §9 |
| S9-06 PR 5 como correção já feita | "correção prevista no PR 5 da S0.2, não iniciado" no ROADMAP e na §5.1 | corrigido documentalmente | ROADMAP; §5.1 |

#### 11.12 Auditoria final direcionada (da v3.5.8) → v3.5.9
Veredito da auditoria: aprovada com ressalvas não bloqueantes, sem P0/P1/P2, com quatro P3; S9-01, S9-03 a S9-06 resolvidos e S9-02 parcialmente resolvido. Tudo abaixo é documental; **nenhuma decisão de desenho pendente foi tomada**, nenhum teste foi criado, e as correções da v3.5.8 (seção 11.11) continuam atribuídas a ela.
| Achado | Tratamento na v3.5.9 | Classificação | Onde |
|---|---|---|---|
| SF-01 TJ9-L dito cobrir a revogação abandonada com o V1 do TG7, inclusive fonte não arquivo, mas só monta feed de arquivo | TJ9-L restrito ao que monta (feed de arquivo); a combinação fonte não arquivo × desistência após 3 `55P03` registrada como **lacuna**, com teste futuro indicado para o PR 4; o TG7 cobre em fonte não arquivo a recuperação e a tentativa seguinte por outras causas de lease vencido, e a equivalência para a desistência é inferência, não cobertura | corrigido documentalmente; lacuna de teste declarada | TEST_STRATEGY; §5.1, §9 |
| SF-02 regra 13 citava só fechamento com sucesso ou por exceção | resultados de negócio que retornam normalmente (`succeeded`, `partial` com `page_limit`, `failed` com `all_rejected`/`empty_response`: upload `ingested`/`failed`, job `succeeded`) separados da exceção (`error`/`unavailable`: upload `ready`, job falha); `rate_limited` fica de fora como causa de perda em feed de arquivo, porque nenhum adaptador lança `RateLimitedError` hoje (`sources/types.ts:44`) e, se lançasse, o job `:retry` escolheria o upload mais recente; código conferido | corrigido documentalmente | BUSINESS_RULES |
| SF-03 trechos tratavam unidade e critério como inteiramente pendentes | (A) regra definida em fonte não arquivo, (B) mecanismo pendente, (C) o que não pode ser bloqueado, nos quatro trechos | corrigido documentalmente | §5.1 (escopo, matriz); ROADMAP P13 e critérios do PR 3; BUSINESS_RULES |
| SF-04 RC-2 em fonte não arquivo tratado como indício de violação | RC-2 isoladamente não prova violação: surge também por perda de lease ou morte do processo antes de reconhecer a TX3, e por código anterior; valor diagnóstico e encaminhamento mantidos; sem categoria nova | corrigido documentalmente | §5.3; TEST_STRATEGY (TC2) |

#### 11.13 Decisão F-03 aprovada → v3.6
Depois da auditoria de encerramento da v3.5.9 ("aprovada com ressalvas não bloqueantes", SE-01 a SE-03) e do commit local da v3.5.9, foi feita uma análise técnica da F-03 (somente leitura, código e especificação) e o usuário aprovou a **alternativa A1**. A v3.6 registra essa decisão como **aprovada na v3.6**; as análises das versões anteriores, que a tratavam como pendente, ficam como registro (§5.1, §9 e §11.6 a §11.12 não foram reescritas como se a decisão existisse antes).
| Item | Registro na v3.6 | Situação | Onde |
|---|---|---|---|
| F-03 (lacuna do SIGTERM depois da TX3; itens (i)–(vi)) | unidade protegida (job em fonte não arquivo; upload em feed de arquivo); guarda na TX1 depois dos fences e antes do `INSERT`, com o conjunto fechado da §5.3; resultado "já confirmada" com job `succeeded`; regra de encerramento A/B/C; fundamentação no teorema da §4, com a natureza da evidência declarada; matriz de 16 cenários | **decisão aprovada**, não implementada (PRs 3 e 4) | §5.4; §3.1; §5.1; §9; BUSINESS_RULES regras 3 e 13; TEST_STRATEGY; ROADMAP |
| N-03 (upload mais novo) | atendido no que é da F-03 (a guarda não se aplica a feed de arquivo; tentativa posterior processa o upload novo) | resolvido como decisão; **AF11 continua pendente (PR 5)** | §5.4; ROADMAP |
| SE-01 (lacuna da revogação abandonada em fonte não arquivo) | variante de fonte não arquivo do TJ9-L obrigatória no PR 4 | registrado como critério do PR 4 | TEST_STRATEGY; ROADMAP |
| SE-02, SE-03 | sem mudança; SE-03 (`jobs.last_error` no diagnóstico) mantida como ressalva | ressalvas mantidas | §5.4, item 7 |
| Testes | TZ1–TZ7, variante de fonte não arquivo do TJ9-L, V2 de TG6/TG7 e mutações (remover a guarda, aplicá-la ao feed, liberar depois da TX3, ler fora da TX1) | critérios de aceite do PR 4 | TEST_STRATEGY; ROADMAP |
| Preservação | dez blocos SQL anteriores idênticos; um bloco novo (guarda, §5.4); lease, heartbeat, fencing, ordem de locks, TX3, revogações e recuperação inalterados; sem migration nova | — | — |
| Pendências independentes | F-08 (antes do PR 2), F-15 (PR 3), F-02 (antes do PR 4), N-06 (PR 4), AF11 (PR 5) | continuam abertas | ROADMAP |

#### 11.14 Revisão independente direcionada (da v3.6) → v3.6.1
Veredito da revisão: aprovada com ressalvas, sem P0/P1/P2, quatro P3; o argumento de segurança da guarda foi considerado correto. A v3.6.1 aplica só os ajustes documentais; **a decisão A1, a ordem da TX1, os fences, os locks, a TX3, o heartbeat, o lease, a recuperação, as revogações e os dez blocos SQL anteriores não mudaram**, e não há tabela, coluna nem migration nova. As correções da v3.6 (seção 11.13) continuam atribuídas a ela.
| Achado | Tratamento na v3.6.1 | Classificação | Onde |
|---|---|---|---|
| A-1 frases sem condição sobre `succeeded` depois da TX3 | ressalva do 409 antes da guarda (política de falha e backoff; possível `dead` com RC-2; sem repetição; run confirmada e indicadores intactos) | corrigido documentalmente | §5.4 regra A e matriz (linhas 1 e 17); §5.1 passo 6; BUSINESS_RULES regra 13; TEST_STRATEGY TG7; ROADMAP |
| A-2 cenário J1/J2 sem teste | TZ8 (409 até `dead`, RC-2) e TZ9 (409 transitório, depois `succeeded`) como critérios do PR 4; variante multi-réplica TZ8-H registrada para homologação, não concluída sem execução autorizada | registrado como critério do PR 4 | TEST_STRATEGY; ROADMAP |
| A-3 mutação "fora da TX1 ou antes dos fences" equivalente | retirada como mutação; ordem da guarda registrada como requisito estrutural verificado por inspeção do SQL e revisão de código; mutação `status <> 'running'` mantida no TZ2 | corrigido documentalmente | §5.4 item 3; TEST_STRATEGY; ROADMAP |
| A-4 precisão do argumento | item 6(2): TX3 antiga aberta **e já depois de (2)**; item 6(3): condição suficiente = TX1 começar depois do claim; teorema continua não comprovado empiricamente | corrigido documentalmente | §5.4 item 6 |
| Orientação RC-2 por 409 | no procedimento de reconciliação: com `last_error` do 409 e run confirmada de tentativa anterior, preservar a run, não coletar de novo a mesma unidade, encerrar pelo passo 7 | corrigido documentalmente | DEPLOYMENT |

#### 11.15 Auditoria anterior à publicação (dos commits da v3.5.9 e da v3.6.1) → v3.6.2
Veredito da auditoria: aprovada com ressalvas, sem P0/P1/P2, seis P3, nenhum impedindo o push. A v3.6.2 corrige só esses seis pontos; a decisão A1, a ordem da TX1, os locks, a TX3, o desenho da v3.4 e os onze blocos SQL não mudam. As correções da v3.6.1 (seção 11.14) continuam atribuídas a ela, e os registros das seções 11.13 e 11.14 ficam como foram escritos.
| Achado | Tratamento na v3.6.2 | Onde |
|---|---|---|
| PUB-01 contagem dos blocos SQL atribuída à v3.4 e "anteriores a esta seção" | 44b36b4 tinha oito blocos (seis iguais, dois ajustados na v3.5, dois novos na v3.5.x); os dez preservados são os da v3.5.9 (nove antes da §5.4, um na §8); a guarda é o 11º | §5.4 (introdução); CHANGELOG |
| PUB-02 frase sem condição no SIGKILL depois da TX3 | ressalva do 409 antes da guarda e explicitação de que a guarda não se aplica ao feed de arquivo; procedimento de reconciliação inalterado | DEPLOYMENT ("Plataforma", item (iv)) |
| PUB-03 pendência F-03 com "TZ1–TZ7" | "TZ1–TZ9" | ROADMAP |
| PUB-04 TZ8 dependia da consulta da §5.3 (PR 6) | o TZ8 confere diretamente o estado persistido que define RC-2 (job `dead`; run confirmada do job com `started_at < jobs.claimed_at`; nenhuma run do job com `started_at >= claimed_at`); a consulta e a classificação no produto continuam do PR 6 (TC2) | TEST_STRATEGY |
| PUB-05 matriz (linhas 3 e 6) e TJ9-L (b) sem o 409; regra A genérica | ressalva do 409 nas linhas 3 e 6 e no TJ9-L (b); em feed de arquivo, o 409 ocorre antes da reivindicação do upload, sem guarda; linha 17 com remissão | §5.4 (regra A, matriz); TEST_STRATEGY |
| PUB-06 rótulos e status | status: v3.6.1 commitada localmente, sem push, merge ou publicação; v3.6.2 aguarda decisão de commit; título com "v3.5" mantido para preservar a âncora, com explicação | cabeçalho da seção; TEST_STRATEGY; BUSINESS_RULES; ROADMAP; DEPLOYMENT; CHANGELOG |

#### 11.16 Auditoria da v3.6.2 → v3.6.3
Veredito da auditoria: aprovada com ressalvas, sem P0/P1, um P2 (V362-01) e seis P3; a semântica de RC-2 do TZ8 foi considerada correta com ressalvas. A v3.6.3 corrige só esses sete pontos; a decisão A1, a TX1, a TX3, os locks, o desenho da v3.4 e os onze blocos SQL não mudam. As correções da v3.6.2 (seção 11.15) continuam atribuídas a ela.
| Achado | Tratamento na v3.6.3 | Onde |
|---|---|---|
| V362-01 (P2) 409 em feed de arquivo atribuído ao cenário sem upload `ready` | a seleção do upload `ready` acontece fora da TX1, antes dela; sem upload `ready`, "nada a coletar" sem TX1 e sem 409; com upload `ready`, o 409 pode ocorrer dentro da TX1, antes da reivindicação; guarda F-03 (fonte não arquivo) separada da proteção do upload (feed) | §5.4 regra A, matriz linhas 5, 6 e 17; TEST_STRATEGY (TJ9-L (b)) |
| V362-02 TZ8 sem `claimed_at IS NOT NULL` | asserção acrescentada | TEST_STRATEGY (TZ8) |
| V362-03 TZ8 mais estrito que RC-2 sem dizer | declarado: no cenário do 409 não deve existir run nenhuma da tentativa final; a definição geral de RC-2 exige só a ausência de run confirmada | TEST_STRATEGY (TZ8) |
| V362-04 CHANGELOG da v3.6.2 sem a linha 17 | incluída | CHANGELOG |
| V362-05 DEPLOYMENT sem o 409 em feed | feed de arquivo também pode terminar `dead` (RC-2) por 409 quando há upload `ready`, sem recuperação automática | DEPLOYMENT ("Plataforma", item (iv)) |
| V362-06 entrada v3.6.1 com "sem commit e sem push" | estado histórico distinguido do atual: commitada localmente depois, sem push nem merge | CHANGELOG |
| V362-07 origem de `started_at` implícita | `started_at` = `DEFAULT now()` da TX1 (migration 006), `claimed_at` = `clock_timestamp()` do claim, ambos do servidor; requisito do PR 4 | §5.3 item 3; ROADMAP (critério 13 do PR 4) |

#### 11.17 Decisão F-08 → v3.6.4
Depois da integração da v3.6.3 à `main` (PR #19), uma auditoria técnica de leitura (código e especificação) examinou onde `statement_timeout` deve valer, e o usuário autorizou formalizar a decisão. A v3.6.4 registra a **F-08 resolvida**; a decisão A1, a ordem de locks, a TX1, a TX3, o fencing e o desenho de segurança da v3.4 não mudam, e não há código, migration nem parâmetro novo.
| Item | Registro na v3.6.4 | Onde |
|---|---|---|
| F-08 (onde vale `statement_timeout` na TX-F e nas revogações) | `SET LOCAL` por transação em todas as unidades do protocolo; nenhum padrão de sessão; tabela por unidade; justificativa, alternativas descartadas e consequências | §3.4 |
| Blocos SQL | TX-F e revogações com `SET LOCAL statement_timeout` e `idle_in_transaction_session_timeout`; claim e heartbeat (no mesmo bloco da seção 5) em transação explícita com ST e HBL/HBQ; os outros nove blocos inalterados | §3.5, §5 |
| Matriz por operação | heartbeat com HBL/HBQ; revogações com LT/ST/IT; claim com ST; recuperação com as constantes de 2 s e 10 s | §2.2.3 |
| P8 e TP4 | timeouts só no worker, aplicados por `SET LOCAL` nas unidades do protocolo, nunca como padrão de sessão; TP4 revisto e TY1–TY5 novos | ROADMAP; TEST_STRATEGY |
| Valores | defaults **ainda não validados por medição de produção** | §3.4; DEPLOYMENT |
| Fora da F-08 | `query_timeout` do cliente no heartbeat para rede caída, deixado para a decisão da F-15 (PR 3) | §3.4 |
| Pendências | F-08 retirada; F-15, F-02, N-06, AF11 e SE-03 inalteradas | ROADMAP; SE-03 em §5.4, item 7 (local corrigido na v3.6.5, V364-08) |

#### 11.18 Auditoria independente da v3.6.4 → v3.6.5
A auditoria independente, de leitura, do PR #20 (commit `b1ab050`) considerou a v3.6.4 **reprovada**: um P1, quatro P2 e dez P3, sem P0 (fencing, token, CAS, `SKIP LOCKED`, ordem de locks e teorema intactos). A v3.6.5 corrige todos, só na documentação; decisão A1, F-08 (`SET LOCAL` por transação, nenhum padrão de sessão), TX1, TX3, fencing e desenho da v3.4 inalterados; sem parâmetro novo, regra de parâmetro nova (R-*, C*) ou mudança da matriz V1–V13 (a v3.6.5 acrescenta regras de desenho; formulação precisada na v3.6.6, V365-14).
| Achado | Severidade | Correção na v3.6.5 | Onde |
|---|---|---|---|
| V364-01 claim e heartbeat em transação explícita sem `idle_in_transaction_session_timeout` | P1 | regra: toda transação explícita do protocolo tem IT; claim com IT, heartbeat com IT = HBQ (justificado), recuperação com constante de 10 s; garantias temporais revistas por unidade | §3.4; §5; §5.2; §6.2; §2.2.3; TY1, TY3; DEPLOYMENT |
| V364-02 matriz com "fim da instrução" para heartbeat e claim | P2 | lock mantido até o `COMMIT`, com o pior caso | §2.2.3; §2 |
| V364-03 caminho de erro e serialização do heartbeat | P2 | `ROLLBACK` ou conexão recriada; um batimento por vez (`setTimeout` encadeado); conexão nova limitada a HBQ; auto-fence por tempo; sem reconexão depois de parado | §3.4; §5; §9; TY3 |
| V364-04 tabela por unidade incompleta; TX0 só com LT | P2 | linhas de métricas da run, liberação de órfãs e limpeza legada na manutenção e schedules; TX0 com ST e IT (bloco SQL da TX0) | §3.4; §3.1; §2; §8; §9; TY4, TY5 |
| V364-05 observação do `25P03` pelo cliente | P2 | listener `'error'` obrigatório nas conexões do protocolo e na dedicada; falha seguinte tratada como resultado desconhecido | §3.4; TY3, TY5 |
| V364-06 "duas idas a mais" | P3 | "de duas a quatro", conforme o envio | §3.4 |
| V364-07 F-15 sem o `query_timeout` do heartbeat | P3 | F-15 inclui o ponto | ROADMAP; §9; §3.4 |
| V364-08 SE-03 apontada no ROADMAP | P3 | local corrigido na tabela da §11.17 | §11.17 |
| V364-09 prefixos TY e TZ ausentes | P3 | acrescentados | TEST_STRATEGY |
| V364-10 decisão dentro da lista "Erros que não contam" | P3 | parágrafo próprio no fim da §3.4 | §3.4 |
| V364-11 §5.1 e §2 sem ST, IT e `57014` | P3 | texto ajustado | §5.1; §2 |
| V364-12 mecanismos do TY1/TY3 e mutações faltantes | P3 | *wrapper* de observação e gatilho de teste com `pg_sleep` definidos; mutações de IT em revogação, liberação, claim, heartbeat, listener, rollback e serialização | TEST_STRATEGY |
| V364-13 entradas antigas do CHANGELOG | P3 | anotação "depois integrada à `main` pelo PR #19" | CHANGELOG |
| V364-14 DEPLOYMENT sem CC; nome do HBQ | P3 | CC incluído; HBQ é `statement_timeout` do servidor (e IT do heartbeat), não `query_timeout` do cliente | DEPLOYMENT |
| V364-15 instante h; `COMMIT` desconhecido do claim | P3 | h = início do `UPDATE` confirmado; claim com `COMMIT` desconhecido não executa e libera ou deixa a recuperação agir | §5; §5.1 |

#### 11.19 Auditoria independente da v3.6.5 → v3.6.6
A auditoria independente, de leitura, do commit `ebc3bbe` considerou a v3.6.5 **aprovada com ressalvas**: sem P0/P1, um P2 novo e catorze P3 (três correções incompletas da v3.6.5). A v3.6.6 corrige todos, só na documentação; fencing, token, CAS, `SKIP LOCKED`, ordem de locks, teorema da §4, decisão A1, guarda na TX1 e F-08 inalterados; sem parâmetro novo, regra de parâmetro nova ou mudança da matriz V1–V13. **Divergência registrada (V365-01):** a auditoria propôs a liberação com o `SELECT … FOR UPDATE` filtrado pelo token; esse filtro devolveria 0 linhas sem esperar a transação antiga do claim (a versão visível ainda é `queued`; EXP-M9), e por isso a liberação do claim trava **só pelo `id`** e mantém o token no CAS do `UPDATE`.
| Achado | Severidade | Correção na v3.6.6 | Onde |
|---|---|---|---|
| V365-01 claim com `COMMIT` desconhecido: releitura sem lock vê `queued` antes do fim da transação antiga | P2 | liberação do claim (transação própria, `SELECT … WHERE id FOR UPDATE` com LT, CAS pelo token, orçamento de 3 execuções); exceção única ao filtro de token documentada | §5 (bloco SQL e texto); §2; §2.2; §2.2.3; §3.4; §9 passo 1; BUSINESS_RULES; ROADMAP (P11, PR 2); TY3 (e) |
| V365-02 idas ao banco | P3 | até quatro no claim, até cinco no heartbeat | §3.4 (iv) |
| V365-03 batimento em voo "até HBQ" | P3 | ≈ HBQ ativo; até 2 × HBQ no servidor; mais HBQ de conexão | §6.2; §9; DEPLOYMENT (C3) |
| V365-04 premissa da garantia do heartbeat | P3 | cadeia h + HB + 3 × HBQ < h + 4 × HB ≤ h + TTL + G, para toda combinação permitida | §6.2 |
| V365-05 "NV9, abaixo" | P3 | "acima" | §3.4 |
| V365-06 janela antes do `SET LOCAL` de IT | P3 | afirmação restrita; `BEGIN` e `SET LOCAL` em sequência imediata | §3.4 |
| V365-07 prefixos TY/TZ na SYSTEM_ARCHITECTURE | P3 | acrescentados | identificadores (início da seção) |
| V365-08 CHANGELOG v3.5.8 e v3.5.9 | P3 | anotada a integração pelo PR #19 | CHANGELOG |
| V365-09 liberação do claim fora das tabelas; `last_error`; PR | P3 | linha própria nas tabelas de orçamento e de timeouts (PR 2) e na de tentativas; mensagem própria | §3.4; §5; BUSINESS_RULES |
| V365-10 definição de h | P3 | relógio do worker × do servidor, latência não modelada, h do claim | §5 |
| V365-11 TX3 sem BT na §6.2 | P3 | TX3 com TX2 | §6.2 |
| V365-12 lacunas de observação nos testes | P3 | instrução observada por unidade; listener exercitado em TX0, TX1, TX3 e métricas; ramos determinísticos do TY3 (e) | TEST_STRATEGY |
| V365-13 CC sem rastreamento | P3 | critério de aceite do PR 2 (coluna CC na tabela antes do merge; TY1 confere) | §3.4; ROADMAP; TEST_STRATEGY |
| V365-14 ambiguidades | P3 | "0 linhas" separado de erro; "sem regra de parâmetro nova"; lista por unidade completa | §3.4; §5; §11.18; CHANGELOG; DEPLOYMENT |
| V365-15 erro em conexão ociosa do pool | P3 | `pool.on('error')` obrigatório no `Pool` do worker (PR 2) | §3.4; ROADMAP; TY3 (f) |

#### 11.20 Auditoria independente da v3.6.6 → v3.6.7
A auditoria independente, de leitura, do commit `15c6151` considerou a v3.6.6 **aprovada com ressalvas**: sem P0/P1, dois P2 e oito P3, com V365-01, V365-09 e V365-12 parciais. A v3.6.7 corrige os dez, só na documentação; fencing, token, CAS, `SKIP LOCKED`, ordem de locks, teorema da §4 (só a redação dos itens 1 e 3 acompanha a exceção já existente), decisão A1, guarda na TX1, F-08 e a matriz V1–V13 inalterados; nenhum bloco SQL alterado; sem parâmetro novo nem regra de parâmetro nova. **A v3.6.7 não foi auditada**; esta tabela registra o que a redação corrigiu, não a validação.
| Achado | Severidade | Correção na v3.6.7 | Onde |
|---|---|---|---|
| V366-01 resultado desconhecido da liberação do claim levado à releitura NV9 sem lock | P2 | nova execução direta no orçamento, sem releitura; o `SELECT … WHERE id FOR UPDATE` decide | §3.4 (tabela de orçamento, NV9, lista por unidade); §5; TY3 (e6); mutação nova |
| V366-02 ramos faltantes do TY3 (e); mutação mal atribuída; CAS sem token sem teste; condição do (e3) | P2 | ramos (e4) confirma durante a espera, (e5) outro dono, (e6) resultado desconhecido e ociosidade na liberação; condição IT > 3 × LT + 3 s no (e3); mutação do filtro de token atribuída a (e4) e (e3); mutação do CAS sem token detectada por (e5) | TEST_STRATEGY |
| V366-03 exceção ao filtro de token ausente de textos vigentes | P3 | §1, §2.1 (linha 6 e nova 6e), §2.2.2, teorema da §4 (itens 1 e 3), §7 | SYSTEM_ARCHITECTURE |
| V366-04 análise de custo incompleta; frase sem evidência | P3 | lista completa de esperas; frase sobre a fila de lock retirada e registrada como não comprovada | §5; §2.2.3 |
| V366-05 SIGTERM de uma execução fora das tabelas | P3 | linha da tabela de orçamento e definição de unidade de nova tentativa | §3.4; §5 |
| V366-06 posição da exceção na BUSINESS_RULES; coluna Decisão | P3 | exceção movida para o fim da regra 3; Decisão = V365-01 (v3.6.6) | BUSINESS_RULES |
| V366-07 premissa do batimento seguinte; claim | P3 | hipóteses declaradas; primeiro batimento depois do claim por C3 e R-SF | §6.2; §5; DEPLOYMENT |
| V366-08 EXP-M9 citado além do que cobre; "/1000" | P3 | escopo do EXP-M9 declarado (cenário não executado; verificação no TY3); expressão corrigida | §1 (tabela EXP); §5; DEPLOYMENT |
| V366-09 onde fica o `pool.on('error')` | P3 | em `worker.ts`, não em `db/pool.ts`; a API não muda | §3.4; ROADMAP |
| V366-10 idas com CC; ociosidade na liberação; mutação `SET LOCAL`; orçamento × IT | P3 | +1 ida com CC; TY3 (e6); mutação de `SET LOCAL` da liberação do claim; reconciliação e risco residual | §3.4; §5; TEST_STRATEGY |

**Não verificado empiricamente (para a auditoria):** o comportamento do `SELECT … WHERE id FOR UPDATE` diante de uma atualização não confirmada (semântica documentada do READ COMMITTED; nenhum experimento); se um `FOR UPDATE` em espera atrasa ou é ultrapassado por locks compatíveis posteriores; a implementabilidade do *wrapper*/proxy dos ramos (e1)–(e6) do TY3; a classificação do `25P03` pelo `pg` 8.23.1 fora do que o código mostra. **Risco residual registrado:** `COMMIT` do claim que chega ao servidor depois de esgotado o orçamento da liberação (§5).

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
