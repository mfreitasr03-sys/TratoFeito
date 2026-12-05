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
> **Estado da revisão:** o desenho de segurança (token por claim, fencing, ordem de locks, TX-F, revogações, teorema da seção 4) foi considerado consistente pela auditoria independente da v3.4 ("aprovado com ressalvas não bloqueantes"). A v3.5 trata essas ressalvas (NV1–NV14) **sem alterar esse desenho**; a segunda auditoria independente (da v3.5) a considerou "aprovada com ressalvas não bloqueantes", sem P0/P1, e a **v3.5.1** trata as oito ressalvas P2 e observações P3 simples (seção 11.4). A terceira auditoria (da v3.5.1) a considerou "aprovada com ressalvas não bloqueantes", com P2-4, P2-5 e P2-7 parcialmente corrigidos e um P2 novo (NA-1); a **v3.5.2** trata esses pontos sem alterar o desenho (seção 11.5). A quarta auditoria (da v3.5.2) pediu correções documentais, sem P0/P1; a **v3.5.3** corrige F-01, F-03 (como lacuna de desenho registrada), F-04, F-05, F-07, F-10 e F-14 e registra as pendências F-02, F-08 e F-15 (seção 11.6). A quinta auditoria (da v3.5.3) pediu correções documentais, sem P0/P1, com os blocos SQL idênticos aos da v3.5.2; a **v3.5.4** corrige A-01 a A-08 (seção 11.7). A sexta auditoria (da v3.5.4) pediu correções documentais, sem P0/P1, com os blocos SQL idênticos; a **v3.5.5** corrige N-01, N-02, N-04, N-05, N-07, N-08 e N-09, registra N-03 como requisito da decisão F-03 e N-06 como pendência do PR 4 (seção 11.8). A sétima auditoria (da v3.5.5) pediu correções documentais, sem P0/P1, com os blocos SQL idênticos; a **v3.5.6** corrige S7-01 a S7-07, sem decidir a F-03 (seção 11.9). A oitava auditoria (da v3.5.6) pediu correções documentais (um P2, S8-01; sete P3), sem P0/P1, com os blocos SQL idênticos; a **v3.5.7** corrige S8-01 a S8-08, sem decidir a F-03 (seção 11.10). A nona auditoria (da v3.5.7) a considerou "aprovada com ressalvas não bloqueantes", sem P0/P1/P2, com seis P3; a **v3.5.8** corrige S9-01 a S9-06, sem decidir a F-03 (seção 11.11). A auditoria final direcionada (da v3.5.8) a considerou "aprovada com ressalvas não bloqueantes", sem P0/P1/P2, com quatro P3; a **v3.5.9** corrige SF-01 a SF-04, sem decidir a F-03 (seção 11.12). A auditoria de encerramento (da v3.5.9) a considerou "aprovada com ressalvas não bloqueantes" (SE-01 a SE-03), e a v3.5.9 foi commitada localmente. A **v3.6** registra a **decisão F-03 aprovada** (alternativa A1, seção 5.4), sem alterar o desenho de segurança da v3.4 (seção 11.13). Uma revisão independente direcionada da v3.6 a aprovou com ressalvas (sem P0/P1/P2, quatro P3); a **v3.6.1** aplica esses ajustes sem mudar a decisão A1, a ordem da TX1 nem os locks (seção 11.14). A **v3.6.2** corrigiu os achados PUB-01 a PUB-06 da auditoria anterior à publicação (seção 11.15), e a **v3.6.3** corrigiu os achados V362-01 a V362-07 da auditoria da v3.6.2 (seção 11.16); a v3.6.3 foi integrada à `main` pelo PR #19 (squash). A **v3.6.4** registra a **decisão técnica da F-08** (timeouts por transação em todas as unidades do protocolo, seção 3.4; rastreabilidade na seção 11.17), a **v3.6.5** corrige os achados V364-01 a V364-15 da auditoria independente da v3.6.4 (seção 11.18), a **v3.6.6** corrige os achados V365-01 a V365-15 da auditoria independente da v3.6.5 (seção 11.19), a **v3.6.7** corrige os achados V366-01 a V366-10 da auditoria independente da v3.6.6 (seção 11.20), a **v3.6.8** corrige os achados V367-01 a V367-12 da auditoria independente da v3.6.7, com as decisões de desenho aprovadas pelo usuário para V367-01 e V367-02 (seção 11.21), e a **v3.6.9** corrige os achados V368-01 a V368-12 da auditoria independente da v3.6.8, com as decisões aprovadas para V368-03 (contador persistido de devoluções antes do início) e V368-06 (`statement_timeout=0` antes do `COMMIT`) (seção 11.22), e a **v3.6.10** corrige os achados V369-01 a V369-10 da auditoria independente da v3.6.9, com as decisões aprovadas para V369-01 (**reverter** o `statement_timeout=0` antes do `COMMIT`) e V369-04 (tabela própria de evidências duráveis) (seção 11.23), e a **v3.6.11** corrige os achados V3610-01 a V3610-11 da auditoria independente da v3.6.10, com a decisão aprovada para V3610-01 (**cancelar o processo órfão** do `COMMIT` por conexão separada depois do estouro de QT) (seção 11.24), e a **v3.6.12** corrige os achados V3611-01 a V3611-13 da auditoria independente da v3.6.11 ("aprovada com ressalvas"), com a decisão aprovada para V3611-02 (**`query_timeout` finito no heartbeat regular desde o PR 2** e contenção de todo `COMMIT` pendente, inclusive por detecção posterior) (seção 11.25), e a **v3.6.13** corrige os achados V3612-01 a V3612-11 da auditoria independente da v3.6.12 ("aprovada com ressalvas"), com a decisão aprovada para V3612-01 (**pool exclusivo do protocolo** no worker, sem alterar `db/pool.ts`) (seção 11.26), e a **v3.6.14** corrige os achados V3613-01 a V3613-09 da auditoria independente da v3.6.13 ("aprovada com ressalvas") (seção 11.27), e a **v3.6.15** corrige os achados V3614-01 a V3614-08 da auditoria independente da v3.6.14 ("aprovada com ressalvas", sem P2) (seção 11.28), e a **v3.6.16** corrige os achados V3615-01 a V3615-07 da auditoria independente da v3.6.15 ("aprovada com ressalvas") (seção 11.29), e a **v3.6.17** corrige os achados V3616-01 a V3616-09 da auditoria independente da v3.6.16 ("aprovada com ressalvas") (seção 11.30); as catorze estão na `main` pelo PR documental #20 (squash `6fe18f7`), e a v3.6.17 foi auditada depois ("aprovada com ressalvas", cinco P3). A **v3.6.18** fixa o modo de transação de toda unidade (decisão A + C do V3617-03), define a fase de abertura com quatro grupos, o envoltório comum e o inventário fechado, a geração da pausa, o intervalo global da sonda, o prefixo `tfp1:` verificado em todo processo, a separação dos caminhos J e D e a janela entre o PR 2 e o PR 4 (seção 11.31). A v3.6.18 foi **reprovada** na auditoria independente (um P2 e quinze P3), a **v3.6.19** corrige esses achados (seção 11.32) e foi **aprovada com ressalvas** (sem P0, P1 ou P2; doze P3), a **v3.6.20** corrige esses doze P3 (seção 11.33) e foi **aprovada com ressalvas** (sem P0, P1 ou P2; nove P3), a **v3.6.21** corrige esses nove P3 (seção 11.34) e foi **reprovada** (um P2, V3621-01, e cinco P3), e a **v3.6.22** corrige esses achados (seção 11.35). A v3.6.22 foi **aprovada com ressalvas** na auditoria independente (seis P3, V3622-01 a V3622-06), **congelada como base da implementação** por decisão do responsável, e os seis P3 são tratados como errata no PR 2a (seção 11.36). Os valores de timeout continuam sendo **defaults ainda não validados por medição de produção**. O título desta seção mantém "v3.5" para preservar a âncora usada por outros documentos; a versão vigente é a indicada neste parágrafo. Rastreabilidade de todas as auditorias na seção 11.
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
| **D — direto, sem job** | chamadas diretas de `runSource`/`claimFeedRun` sem `ctx`, **exclusivamente** em testes (`apps/api/tests/`) e scripts de medição (`apps/api/scripts/`), contra banco de teste (v3.6.18, F4). As runs com `job_id` nulo criadas antes da S0.2 são **dados**, tratados pela regra (b) da seção 8 dentro das unidades J e da manutenção, e não executores | `job_id` e `job_lease_token` **nulos** | `status='running' AND job_id IS NULL` | **não há** (não existe job) | **só** a regra legada de 60 min (`stale`), seção 8 |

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
- Em produção, o worker usa sempre o caminho J **a partir do PR 4**; o TJD1 garante que o handler `market.ingest` passa o `ctx`, e a S5 garante que só testes e scripts importam o ponto de entrada D (v3.6.18, D-4). Até o PR 4, o handler ainda não passa o `ctx` (`market-radar/jobs.ts:13–17`): ver "Janela entre o PR 2 e o PR 4" (seção 5).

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

**Por que não há ciclo envolvendo J:** o único modo que conflita com `FOR KEY SHARE` é `FOR UPDATE`, tomado apenas por **transações de revogação**, que **só tocam a linha (ou linhas) de J e não seguram nenhum outro lock**: a recuperação e o claim com `SKIP LOCKED`, e a conclusão, a falha, a liberação graceful e a liberação do claim (esta travando só pelo `id`, seção 5; v3.6.8, V367-09) com espera limitada por `lock_timeout`. Uma transação de dados só espera em J se uma revogação já **detém** o `FOR UPDATE`, e quem já o detém não espera mais nada. Uma revogação que **espera** o lote ainda não detém nada que o lote precise. O heartbeat espera no máximo uma revogação em andamento (`lock_timeout` 2 s).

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
| 6e | liberação do claim(ANT) × job já de NOVO (o claim de ANT não confirmou, ou confirmou e o job já foi devolvido e reivindicado por NOVO antes de a liberação rodar; v3.6.7, V366-03; generalizado na v3.6.8, V367-02), com lote, heartbeat ou outra transação de NOVO segurando a linha | J `FOR UPDATE` só pelo `id` × J `KEY SHARE` / `NO KEY UPDATE` / `FOR UPDATE` | a liberação, até LT por execução; e, no sentido inverso, NOVO, enquanto a liberação segura o `FOR UPDATE` depois de obtê-lo (milissegundos, com `ROLLBACK` imediato; até IT se ANT parar; v3.6.8, V367-03) | nenhuma escrita: `55P03` e nova execução no orçamento, ou lock obtido depois que NOVO solta a linha e CAS com 0 linhas (o token de NOVO não confere); NOVO não é alterado | J só; a liberação não pega outro lock depois, sem ciclo | TY3 (e5) |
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
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults; ST e IT na v3.6.5, V364-04)
SELECT id FROM market_ingestion_runs WHERE status='running' AND source_id=$src FOR UPDATE;   -- 55P03 => ROLLBACK da limpeza; segue para a TX1
-- regras (a) e (b) da seção 8, restritas a $src
COMMIT;

-- TX1 (todas as fontes)
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';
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
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';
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
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>;  -- mesmos SET LOCAL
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
- **TX3 com resultado desconhecido ou 0 linhas no fence (v3.5, NV9):** se a conexão cair durante a TX3 ou no `COMMIT`, ou se a primeira instrução da TX3 devolver 0 linhas, o worker **relê a run por `id`, sem lock, numa conexão nova**: (i) run terminal com um código **exclusivo da TX3** (seção 3.5) e `job_lease_token = $tok` (a igualdade do token é só conferência de consistência: o token gravado na run não muda depois da TX1) → a TX3 deste dono confirmou (só ele pode ter gravado esse estado: o CAS exige o token e nenhuma outra transação grava esses códigos, teste TO9) → segue para a conclusão do job; (ii) run `running` → não confirmou → nova execução dentro do orçamento da seção 3.4 (se a sessão antiga ainda estiver aberta, a nova execução espera o lock dela até `lock_timeout` e a sessão antiga termina em até ST + IT, ou, se estiver no `COMMIT` em espera de replicação síncrona, pela contenção do órfão, v3.6.11; v3.6.12); (iii) run terminal com outro código → posse perdida, fim. Se a releitura for impossível (banco indisponível), o worker não escreve mais nada; o lease vence e, se a TX3 tinha confirmado, o caso é encontrado pela reconciliação (seção 5.3).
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
| Liberação do claim com `COMMIT` desconhecido (v3.6.6, V365-01 e V365-09; revista na v3.6.7, V366-01, V366-05 e V366-10, e na v3.6.8, V367-01 e V367-08) | `55P03`, `57014`, resultado desconhecido (**sem releitura**: nova execução direta) | **imediata:** 3 execuções no total, pausas de 1 s e 2 s (≈ 3 × LT/1000 + 3 = 18 s com os defaults); **no SIGTERM, uma única execução** (seção 9, passo 1); **adiada:** uma execução em t0 + IT/1000 + ST/1000 + LT/1000 (65 s), só se esse instante for anterior a t0 + TTL (seção 5) | fixa | nenhuma escrita a mais; o estado final é o da transação antiga do claim: `ROLLBACK` → job `queued` sem tentativa consumida; `COMMIT` → job `running` sem início confirmado, devolvido pela execução adiada ou, de forma durável, pela recuperação **sem consumir tentativa** (`dead` só pelo limite de devoluções antes do início; v3.6.9) (seção 5.2) |
| Batimento inicial (v3.6.8, V367-01; revisto na v3.6.9, V368-05) | `55P03`, `57014`, `25P03`, resultado desconhecido (inclusive estouro de QT_HB, que abre a contenção do `COMMIT` pendente; v3.6.12) | novas execuções, uma por vez, com pausa de HBL entre elas, até confirmar ou até h + SF (h do claim); em h + SF o timer destrói a conexão dedicada mesmo com batimento em voo | HBL | o handler **não** começa; devolução antes do início por liberação graceful, repetida até o lease vencer (linha abaixo); se ela não tiver efeito, a recuperação decide pelo estado gravado (seção 5.2) |
| Devolução antes do início por liberação graceful (v3.6.9, V368-02; revista na v3.6.10, V369-09, na v3.6.11, V3610-11, e na v3.6.12, V3611-04 e V3611-05) | `55P03`, `57014`, `40P01`, resultado desconhecido (releitura NV9: válida, porque o filtro de token espera o batimento pendente): repetem até o prazo e **não** contam como `ERROR`; `ERROR` = qualquer outro erro do servidor (SQLSTATE fora dessa lista): no máximo **3 seguidos** (v3.6.12, V3611-05) | execuções repetidas até uma resposta definitiva (1 linha: devolvido; 0 linhas: o token já não é o do claim) **ou até o prazo máximo** h_u + QT_HB/1000 + TTL + G + LT/1000 no relógio do worker (h_u = envio do `UPDATE` do último batimento inicial tentado; o termo LT/1000 é margem para latência e diferença de relógio, hipótese: menor que LT com NTP); roda como **tarefa separada do laço de claims**, **no máximo uma por processo** (uma única vaga), e o laço de claims **não** a espera nem é suspenso por ela (v3.6.13, V3612-09; a suspensão de claims da v3.6.12 foi retirada): com a vaga ocupada, outro job que precisaria da devolução graceful **não** gera segunda tarefa, nem concorrente nem em sequência; fica para a devolução durável da recuperação (log `job.graceful_slot_busy`); no SIGTERM, uma única execução | 1 s, 2 s, depois LT | prazo, 3 `ERROR` seguidos ou fim do processo: nenhuma escrita a mais; a recuperação decide pelo estado gravado (devolução antes do início sem batimento confirmado; com batimento inicial confirmado, execução iniciada com evidência `o14_suspect`) |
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

**Modo de transação de toda unidade do protocolo (v3.6.18, V3617-03; decisão A + C):** toda unidade do protocolo, no caminho J, abre com **`BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE`**, seguido dos `SET LOCAL` da unidade (tabela abaixo). O modo da transação é fixado nesse `BEGIN`, e não por `default_transaction_isolation` nem por `default_transaction_read_only` da sessão, da role, do banco ou do servidor. Um reload durante a operação só muda os padrões das transações seguintes; como cada unidade declara o próprio modo, nenhuma unidade muda de modo por reload. O worker **não** altera a configuração do banco, da role ou do servidor. Num servidor em recuperação, `READ WRITE` é recusado com erro já no `BEGIN`, antes de qualquer lock (documentação do PostgreSQL 14 e 16, §27.4.1 "Hot Standby": `BEGIN READ WRITE` está entre as ações que produzem erro, e `transaction_read_only` é sempre verdadeiro e não pode ser mudado; o SQLSTATE não aparece ali e fica para a homologação; v3.6.19, V3618-15). A proibição de reload do DEPLOYMENT complementa esta regra; ela não é a garantia. A pressuposição "`40001` não ocorre" passa a valer por construção. A transação do autoteste não é unidade e fica fora desta regra.

**Fase de abertura (v3.6.18):** vai do envio do `BEGIN` até o envio do primeiro comando do corpo da unidade. O `BEGIN` e os `SET LOCAL` vão numa única consulta simples ou em sequência imediata, como a F-08 já permite; nos dois casos, a contagem de idas ao banco não muda. **Na sequência imediata, cada instrução só é enviada depois do `ReadyForQuery` da anterior** (o envoltório aguarda a resolução da consulta anterior, que no `pg` acontece no `ReadyForQuery`), e **nunca é enfileirada** no `Client` antes disso: o `pg` 8.23.1 envia sozinho a próxima consulta da fila ao receber um `ReadyForQuery` (`client.js:388–395`, `_handleReadyForQuery` → `_pulseQueryQueue`), inclusive o que segue uma `ErrorResponse`, e o protocolo não pode depender de instruções já enfileiradas (v3.6.20, V3619-05). **Modo `pipeline` proibido (v3.6.21, V3620-04):** o pool do protocolo e os `Client` dedicados (heartbeat, varredura, contenção, autoteste) são criados com `pipeline` ausente ou falso. No `pg` 8.23.1, com `pipeline: true` (`client.js:101`), o `Client` envia as consultas da fila sem esperar o `ReadyForQuery` da anterior (`_pulseQueryQueue` → `_pulsePipelinedQueryQueue`, `client.js:617–619`): os `SET LOCAL` e até o corpo já estariam no servidor quando a resposta da abertura chegasse, o que invalida a regra acima e a atribuição de avisos à abertura (que supõe uma consulta por vez). A `DATABASE_URL` não pode ligar esse modo, porque `pipeline` não está na lista fechada de parâmetros. Verificação: S7 (estática) e R1 (`client.pipeline === false` em toda conexão `tfp1:`). O `db/pool.ts` fica fora da proibição: as conexões dele não executam unidades do protocolo, e nada nelas depende dessa regra. Com a consulta simples única, o próprio servidor deixa de executar as instruções seguintes depois de um erro. **Antes de enviar o `BEGIN`**, o envoltório confere `client.getTransactionStatus() === 'I'` (método público do `Client` no `pg` 8.23.1, `client.js:795–797`, que devolve o estado do último `ReadyForQuery`). Qualquer outro valor (`'T'`, `'E'` ou nulo) é anomalia do grupo 3: a conexão é destruída sem que nada seja enviado. Essa conferência não depende de avisos, que um `client_min_messages` padrão mais restritivo na role ou no banco suprimiria, porque o `SET LOCAL client_min_messages` só vale depois do `BEGIN` (v3.6.19, V3618-06). A consulta de inicialização lê `client_min_messages` só como diagnóstico (`worker.tx_default_unexpected`, quando o nível suprime `WARNING`). O envoltório (abaixo) só envia o corpo depois da resposta **completa** da abertura, e só se, ao mesmo tempo:
- chegou `ReadyForQuery` depois da última instrução da abertura;
- não houve `ErrorResponse`;
- não houve `NoticeResponse` atribuída à abertura (sem o modo `pipeline`, proibido abaixo, o `pg` executa uma consulta por vez em cada `Client`, e o aviso recebido entre o envio e a resposta é atribuído a ela);
- os resultados foram exatamente `BEGIN` seguido de um `SET` por `SET LOCAL`, na ordem;
- a conexão continua válida.

Nenhum comando do corpo vai na mesma mensagem da abertura. A linha de abertura não trava nada, não grava nada e não contém `COMMIT`. Por isso, **qualquer desfecho diferente desse sucesso significa que o corpo não executou**, mesmo quando não se sabe se o servidor chegou a processar a abertura. Nesses desfechos, a conexão é **destruída, sem `ROLLBACK`**: `release(true)` no pool; `end()` e destruição do socket na conexão dedicada do heartbeat. O SQLSTATE refina a consequência; nunca prova execução. A regra "nenhum `ROLLBACK`" da abertura é específica desta fase e não altera a classificação do `COMMIT` nem a regra de conexão suspeita.

**Fim da fase de abertura e `ErrorResponse` (v3.6.19, V3618-05):** no `pg` 8.23.1, a promessa da consulta é rejeitada já na `ErrorResponse` (`client.js:426–441`: `_activeQuery = null` e `handleError`, `query.js:122–131`), antes do `ReadyForQuery`, e o `query_timeout` dessa consulta deixa de valer. Por isso:
- **Prazo da fase:** o de cada instrução da abertura, QT (QT_HB nos batimentos), contado do envio, como na F-08. Não há prazo novo.
- **Depois da `ErrorResponse`:** o envoltório não envia nada e espera, **pelo resto do prazo da instrução**, o primeiro de três eventos: `ReadyForQuery`, fim da conexão (eventos `'end'` ou `'error'` do `Client`) ou fim do prazo. Com `ReadyForQuery`, o desfecho é `ERROR`, classificado pelo SQLSTATE (grupos 1, 2 ou 4). Com fim da conexão ou fim do prazo sem `ReadyForQuery`, é grupo 3. Em todos os casos, a conexão é destruída em seguida.
- **Como o `ReadyForQuery` é observado:** por um ouvinte de `'readyForQuery'` na `Connection` do `Client` (`client.connection`, o mesmo evento que o `pg` registra em `client.js:261`), instalado pelo envoltório antes do envio da abertura. É uma interface interna do `pg` 8.23.1, não documentada; a versão está fixada, e o (m19)(g) confere esse comportamento a cada atualização do `pg`. Se o ouvinte não puder ser instalado, o desfecho de toda `ErrorResponse` na abertura é do grupo 4, que é a classificação conservadora.
- **Fim da fase:** com sucesso, quando chega o `ReadyForQuery` da última instrução e as cinco condições acima valem; com falha, quando o desfecho é decidido por uma das regras acima ou pelos eventos do grupo 3. Só depois disso a conexão é destruída e a consequência no canal é aplicada.

**Grupos da fase de abertura (v3.6.18; listas comprovadas vazias até a homologação):**
- **Leitura da resposta:** uma `ErrorResponse` seguida de `ReadyForQuery` é `ERROR`. Uma `ErrorResponse` seguida do fim da conexão, ou sem `ReadyForQuery` até o fim do prazo da instrução, é grupo 3 ("Fim da fase de abertura", acima). A classificação não lê o campo de severidade, que pode vir localizado.
- **Listas comprovadas:** um SQLSTATE só entra no grupo 1 ou no grupo 2 com evidência registrada nesta especificação: homologação em PostgreSQL 14 e 16, ou fonte primária. **Até a homologação real em PostgreSQL 14 e 16, as duas listas de produção estão vazias** (v3.6.18 a v3.6.20; frase corrigida na v3.6.20, V3619-06). Candidatos a verificar na homologação: `57014` e a classe `53` (grupo 1); o erro de `READ WRITE` num servidor em recuperação, `22023` e `42704` num `SET LOCAL` (grupo 2; os valores dos `SET LOCAL` são validados no boot, então `22023` e `42704` não deveriam ocorrer). Até lá, todo `ERROR` da abertura é do grupo 4.
- **Lista de teste (v3.6.20, V3619-07):** os testes dos grupos 1 e 2 usam uma lista **injetada só na suíte de componentes**, pela fábrica de teste descrita abaixo (não há "configuração de teste" no envoltório de produção; frase corrigida na v3.6.22, V3621-04), com códigos fictícios de uma classe que o PostgreSQL não usa (por exemplo, `ZT001` para o grupo 1 e `ZT002` para o grupo 2; a classe é conferida no apêndice "PostgreSQL Error Codes" da documentação antes do uso). Essa lista não existe em produção, não é evidência de homologação e não altera as listas de produção, que continuam vazias. **Fronteira e proteção (v3.6.21, V3620-05):** as listas de produção são **constantes vazias e congeladas** (`Object.freeze([])`) no módulo do envoltório, e o envoltório de produção é construído sempre com elas, sem parâmetro de configuração, variável de ambiente nem chave da URL que as altere. A lista de teste só entra por uma função de fábrica exportada de um **módulo de suporte a testes**, que a S8 só deixa importar de `apps/api/tests/` e que lança erro se `NODE_ENV` não for `test`. **Entrada interna (v3.6.22, V3621-04):** o construtor interno do envoltório que aceita listas fica num módulo interno próprio, que **só o módulo de suporte a testes** importa (S8); o módulo público do envoltório, usado pelo worker, só expõe a construção com as constantes congeladas. O TSQ1 confere, por identidade (`===`), que o envoltório do worker usa as constantes de produção. **Gancho do (m19)(o) (errata do PR 2a, V3622-03):** o envoltório tem um único gancho só de teste, `onRfqListenerInstall`, chamado no ponto em que instala o ouvinte de `'readyForQuery'` em `client.connection`; ele é **inerte por padrão** e só é aceito pelo **construtor interno** (o mesmo que aceita listas, restrito pela S8); o módulo público do envoltório não o exporta nem o aceita como opção. Quando configurado, só pode fazer a instalação falhar, o que leva ao grupo 4 e à pausa (o lado seguro). No boot, `worker.boot` registra o tamanho das duas listas, que precisa ser 0 e 0 enquanto não houver homologação (TSQ1). Quando a homologação comprovar um código, ele entra nas constantes de produção por alteração desta especificação, citando a evidência.

| Grupo | Evidência | Estado da abertura | Corpo enviado | Conexão | Retentativa | Consequência no canal | Evento | Contadores |
|---|---|---|---|---|---|---|---|---|
| **1. Falha transitória conhecida** | `ERROR` com SQLSTATE da lista comprovada do grupo 1 | falhou (conhecido) | não | destruída, sem `ROLLBACK` | nenhuma retentativa imediata da abertura; o canal segue o orçamento e o ritmo dele | a da aquisição estourada | `worker.unit_open_failure`, `warn` | `attempts` nunca; só o orçamento do canal onde ele já existe |
| **2. Falha permanente conhecida** | `ERROR` com SQLSTATE da lista comprovada do grupo 2 | falhou (conhecido) | não | destruída, sem `ROLLBACK` | nenhuma retentativa imediata da abertura; o canal segue o orçamento e o ritmo dele; **pausa de reivindicação** (motivo `unit_open_permanent`) | aquisição estourada, mais a pausa | `worker.unit_open_failure`, `error`; `worker.claim_pause` | idem |
| **3. Falha de conexão ou protocolo** | `getTransactionStatus()` diferente de `'I'` antes do envio; estouro de QT (QT_HB nos batimentos); destruição local (timer de SF, encerramento); fim do socket ou evento `'error'`; `ErrorResponse` seguida do fim da conexão ou sem `ReadyForQuery` até o fim do prazo; `NoticeResponse` na abertura; resultados diferentes de `BEGIN` + n × `SET`; erro de análise da mensagem no `pg` | desconhecido (anômalo no aviso e na tag inesperada) | não | destruída, ou já destruída | nenhuma retentativa imediata da abertura; o canal segue o orçamento e o ritmo dele; **três falhas consecutivas do grupo 3 na abertura do claim** acionam a pausa (motivo `unit_open_repeated`; constante fixa, não parâmetro) | aquisição estourada | `worker.unit_open_failure`, `warn`; na escalada, `error` e `worker.claim_pause` | idem |
| **4. Não classificado** | `ERROR` com SQLSTATE fora das listas comprovadas, ou desfecho que não se encaixa em 1 a 3 | falhou, com causa desconhecida | não | destruída, sem `ROLLBACK` | nenhuma retentativa imediata da abertura; o canal segue o orçamento e o ritmo dele; **pausa de reivindicação** (motivo `unit_open_unclassified`) | aquisição estourada, mais a pausa | `worker.unit_open_failure`, `error`; `worker.claim_pause` | idem |

- **Retentativa (v3.6.19, V3618-07):** "nenhuma retentativa imediata da abertura" quer dizer que o envoltório nunca reenvia a abertura que falhou nem abre outra conexão para a mesma execução da unidade. A execução seguinte é a que o canal já prevê, com o orçamento e o ritmo dele, descritos no item seguinte; nos grupos 2 e 4, a pausa bloqueia só novos claims.
- **Contagem do grupo 3 (v3.6.19, V3618-08):** a contagem das falhas consecutivas do grupo 3 é por processo e só considera a abertura do claim. Ela vai a zero quando uma abertura do claim tem sucesso, quando uma abertura do claim falha por outro grupo e em toda entrada na pausa, de qualquer motivo. A saída da pausa não a altera (ela já é zero desde a entrada).
- **"A da aquisição estourada", por canal:** claim, no ciclo seguinte (ou nenhum, se em pausa); batimento inicial e regular, batimento não renovado, com as retentativas atuais limitadas por SF e o auto-fence; liberação, devolução e revogações, uma execução do orçamento; recuperação, no ciclo seguinte; sonda, a pausa continua; unidades de dados (PR 4), a unidade não executou e vale a regra de erro conhecido antes do primeiro comando daquela unidade.
- **`worker.unit_open_failure`:** campos tipo da unidade, canal, grupo, categoria, SQLSTATE (se houver), texto bruto da severidade, `worker_id`, pid (se conhecido) e tempo decorrido; no máximo um evento por minuto por combinação de tipo de unidade, grupo e SQLSTATE, com o número de suprimidos.
- **Garantias:** nenhum grupo autoriza handler, porque só o sucesso da abertura leva ao corpo; nenhum `ROLLBACK` é enviado na abertura; o caminho do `COMMIT` não muda, então um `COMMIT` desconhecido nunca autoriza handler e nunca recebe `ROLLBACK`; na abertura não há `COMMIT` enviado, então timeout ou desconexão nela nada dizem sobre `COMMIT` anterior (uma conexão com `COMMIT` desconhecido nunca volta ao pool); `attempts` só muda em instruções do corpo (claim, devolução antes do início, liberação graceful e recuperação), nunca na abertura, então nenhum cancelamento ou falha de abertura o altera (corrigido na v3.6.19, V3618-02; a v3.6.18 dizia "só no claim").

**Envoltório comum de unidade (v3.6.18):** toda unidade do caminho J roda **exclusivamente** pelo envoltório, que concentra a obtenção da conexão (CA, ou a conexão dedicada do heartbeat), a linha de abertura, o `query_timeout` de cada consulta, a classificação da abertura e do `COMMIT`, a contenção, a regra do canal, a cota e, quando houver, a evidência. O corpo recebe a transação já aberta, num tipo marcado (`UnitTx`) que só o envoltório cria, e **nunca** abre, confirma ou desfaz transação. Cada unidade declara um tipo (`unitKind`) de uma lista fechada no código, igual à coluna "Tipo" do inventário abaixo; o envoltório recusa tipo desconhecido. Nenhum módulo do protocolo envia `BEGIN` fora do envoltório; a única exceção é a transação do autoteste, que não é unidade.

**Corpos compartilhados e `TxHandle` (v3.6.19, V3618-04):** um corpo usado também fora do protocolo (o corpo da seção 8; as instruções da TX0 a TX3 e da TX-F que o caminho D reutiliza) fica num **módulo de corpos**, que **não** é módulo do protocolo. O corpo recebe um `TxHandle`, interface mínima com `query` apenas, e não importa `pg` nem `db/pool.js`, não chama `connect()` e não envia `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` nem `SET TRANSACTION` (S3, estendida aos corpos). No caminho J, o `TxHandle` é o `UnitTx` criado pelo envoltório, e só módulos do protocolo o criam. No caminho D, em testes e scripts, o `TxHandle` é o `PoolClient` do `withTransaction` de `db/pool.ts`. A S2, que proíbe `PoolClient` e `Queryable` como parâmetro, vale para os módulos do protocolo; o módulo de corpos aceita só `TxHandle`. Assim, o mesmo corpo roda em unidade J (com abertura A, `SET LOCAL` e envoltório) ou em transação D (sem nada disso), e a garantia do protocolo é sempre a da unidade J que o chama.

| Tipo (`unitKind`) | Unidade (caminho J) | Bloco | Abertura | Canal ou conexão | PR |
|---|---|---|---|---|---|
| `probe` | sonda da pausa | prosa da pausa de reivindicação | própria | canal da sonda | 2b |
| `claim` | claim | §5 | própria | unidade do job | 2c |
| `claim_release` | liberação do claim, imediata e adiada; desfechos: devolução antes do início (quando o claim confirmou, o mesmo `UPDATE` da §5) ou nenhuma mudança (quando não confirmou). A devolução no ramo do claim **não é transação independente** (v3.6.20, V3619-04) | §5 | própria | unidade do job; liberação adiada | 2c |
| `prestart_return_graceful` | devolução antes do início por liberação graceful | §5 | própria | devolução graceful | 2c (completa no 3) |
| `heartbeat_initial` | batimento inicial | §5 | própria | conexão dedicada do heartbeat | 2c |
| `heartbeat` | batimento regular | §5 | própria | conexão dedicada do heartbeat | 2c |
| `revoke_complete` | revogação por conclusão | §5 | própria | unidade do job | 2c |
| `revoke_fail` | revogação por falha | §5 | própria | unidade do job | 2c |
| `revoke_graceful` | revogação por liberação graceful | §5 | própria | devolução graceful | 2c (completa no 3) |
| `recovery` | recuperação | §5.2 | própria | manutenção (laço próprio no 3) | 2c |
| `orphan_release` | liberação de órfãs na manutenção (corpo da seção 8) | §8 | própria (só neste contexto) | manutenção | 3 (regra (a) no 4) |
| `schedules_enqueue` | schedules da manutenção (`enqueueDueSchedules`, `shared/jobs.ts:82–89`, hoje em autocommit) | §9, sem bloco | própria | manutenção | 3 |
| `probe_cleanup` | limpeza de `worker_commit_probe` (linhas com `probed_at` de mais de 7 dias) | §3.4, pausa, sem bloco | própria | manutenção | 3 |
| `tx0` | TX0, com o corpo da seção 8 (fontes não arquivo; substitui a limpeza em autocommit de `ingestion.service.ts:218`) | §3.1 | a do bloco da §3.1 | unidade do job | 4 |
| `tx1` | TX1, com o corpo da seção 8 nos feeds de arquivo e a guarda F-03 (substitui `claimFeedRun` e o `INSERT` em autocommit de `:220`) | §3.1 | a do bloco da §3.1 | unidade do job | 4 |
| `tx2` | TX2 (lote) | §3.2 | própria | unidade do job | 4 |
| `tx3` | TX3: status final da run (`:257`, `:293`), status do upload e `DELETE` das linhas brutas (`partner-feed.service.ts:180, 183, 185`), ausências e, no `rate_limited`, o `enqueue` do retry (`:259`) só se o CAS da run afetar 1 linha (§3.5) | §3.3 | própria | unidade do job | 4 |
| `run_metrics` | métricas da run | §3.3, sem bloco | própria | unidade do job | 4 |
| `txf` | TX-F (substitui o `fail` em autocommit de `:196`) | §3.5 | própria | unidade do job | 4 |
| `ingest_blocked_audit` | registro de auditoria `market.ingest_blocked` (`ingestion.service.ts:201`), antes de qualquer run | sem bloco | própria | unidade do job | 4 |

- **Conexões `tfp1:` que não executam unidade:** consulta de inicialização; varredura e lote de término; verificação da contenção; CancelRequest; consulta de colisão; verificação de `synchronous_commit`, `synchronous_standby_names` e `pg_stat_replication` no boot e no início de cada pausa (DEPLOYMENT), só leitura, em autocommit, numa conexão do pool do protocolo; e a transação do autoteste (`BEGIN` simples numa conexão `tfp1:` dedicada, isenta da abertura A; nos testes, a isenção é avaliada por uma **marca explícita**: o módulo do autoteste, ao pedir A e B ao módulo dos `Client` dedicados, marca cada um com o papel `autotest` numa propriedade não enumerável (`Symbol.for('tf.protocol.role')`); o R1 lê essa marca, e a pilha de chamada fica só como diagnóstico. A marca é metadado e não muda nenhum comportamento de produção; sem ela, não há isenção. v3.6.20, V3619-09; v3.6.21, V3620-06).
- **Releituras NV9 (errata do PR 4, H3, decisão D-H3-3):** as releituras do resultado desconhecido (revogações, devolução antes do início e TX3) são execuções **só de leitura da própria unidade**, pelo envoltório (abertura A e timeouts do tipo), no canal da unidade e **depois de esperar o canal livre** (contenção do `COMMIT` órfão); numa conexão nova, porque a anterior é suspeita; sem `FOR UPDATE`; não contam no orçamento e não são tipo próprio (S4/R4). A releitura da TX3 é do tipo `tx3`. Nenhuma releitura roda em autocommit nem fora do envoltório.
- **Fora do protocolo, em `db/pool.ts`:** o registro das agendas no boot do worker (`registerSchedule`, chamado por `registerCoreSchedules`, `registerMarketSchedules` e `registerCreditSchedules`, `worker.ts:11, 13, 15`) e o handler `market.sync_schedules`, que gravam `job_schedules` sem lock em job `running`; a conferência de paridade e a do prefixo no boot; `db/migrate.ts`, `seed.ts` e `bootstrap-admin.ts`; os handlers fora do protocolo; o `jobs.cleanup`; e o processo da API.
- **Caminho D (D-4):** chamadas diretas sem `ctx`, só em testes e scripts de medição, pelo `withTransaction` de `db/pool.ts`, com `BEGIN` simples e sem `SET LOCAL`, fora do protocolo e do envoltório. Executa os corpos compartilhados com o `PoolClient` como `TxHandle` (§1, tabela de caminhos; referência corrigida na v3.6.20, V3619-10).
- **Verificação:** S1–S8 (estáticas) e R1–R5 (em execução), TCOV e o modo hostil do PostgreSQL (TEST_STRATEGY). A S4 compara o conjunto de identificadores da coluna "Tipo" desta tabela **com PR menor ou igual ao PR corrente** (o primeiro PR da coluna; "2c (completa no 3)" entra no 2c) com a lista fechada de tipos do código; o R4 exige observar só esses tipos. Desfechos de um mesmo tipo, como a devolução dentro de `claim_release`, são cobertos por casos próprios, não por tipos (v3.6.20, V3619-04). **Limite declarado:** a cobertura não é absoluta. Um caminho que contorne o envoltório e não seja exercitado em nenhum teste escapa das verificações em execução; SQL montado por concatenação escapa da S3; o *patch* do R1 só vê o `pg` resolvido pela aplicação; a R5 reduz esse risco sem eliminá-lo.

**Timeouts por unidade do protocolo (decisão F-08, v3.6.4; revista na v3.6.5, V364-01 a V364-06 e V364-10, e na v3.6.6, V365-01 a V365-15).** Toda unidade do protocolo S0.2 roda numa transação explícita que começa com `SET LOCAL` dos seus timeouts. **Toda transação explícita do protocolo tem `idle_in_transaction_session_timeout`** (IT, ou a constante da recuperação, ou HBQ no heartbeat): **a partir do `SET LOCAL` desse timeout**, nenhuma janela entre instruções, nem entre a última instrução e o `COMMIT`, fica sem limite no servidor. Antes dele (entre o `BEGIN` e os `SET LOCAL`) vale o padrão do servidor, que pode ser 0; nessa janela ainda não há lock de linha, e a implementação envia `BEGIN` e os `SET LOCAL` em sequência imediata, sem trabalho do cliente entre eles (ou numa única consulta simples) (v3.6.6, V365-06). Isso vale para os timeouts; o isolamento e o modo de escrita já são os da unidade desde o `BEGIN`, que os declara (v3.6.18, V3617-03). **Nenhum timeout é configurado como padrão de sessão** (pool, banco ou role), e a API (inclusive `uploadFeed`) e os handlers do worker fora do protocolo (`jobs.cleanup`, `market.aggregate`, `market.freshness_snapshot`, `market.alerts`, `market.sync_schedules`, `credits.monthly_grant`) mantêm o comportamento atual. Valores: os defaults da tabela de parâmetros (DEPLOYMENT), **ainda não validados por medição de produção**.

| Unidade | `lock_timeout` | `statement_timeout` | `idle_in_transaction_session_timeout` | CC (`client_connection_check_interval`) | PR |
|---|---|---|---|---|---|
| TX0 (limpeza prévia da fonte, §3.1) | LT | **ST** | **IT** | CC (definido no PR 4, D4-6) | 4 |
| TX1, TX2, TX3 | LT | ST | IT | CC (definido no PR 4, D4-6) | 4 |
| TX-F | LT | ST | IT | CC (definido no PR 4, D4-6) | 4 |
| Métricas da run (transação própria, §3.3) | LT | **ST** | **IT** | CC (definido no PR 4, D4-6) | 4 |
| Revogações: conclusão e falha / liberação graceful | LT | ST | IT | CC | 2 / 3 |
| Claim | — (`SKIP LOCKED`, nunca espera) | ST | **IT** | CC | 2 |
| Liberação do claim com `COMMIT` desconhecido (§5; v3.6.6), imediata e adiada (v3.6.8) | LT | ST | IT | CC | 2 |
| Batimento inicial (antes do handler; §5; v3.6.8) | HBL | HBQ | HBQ | CC | 2 |
| Devolução antes do início por liberação graceful (§5; v3.6.9) | LT | ST | IT | CC | 2 |
| Recuperação (R-a, R-b; seção 5.2) | 2 s, constante | 10 s, constante | **10 s, constante** | CC | 2 (no laço de manutenção a partir do PR 3) |
| Liberação de órfãs e limpeza legada na manutenção (§8) | — (`SKIP LOCKED`, nunca espera) | **ST** | **IT** | CC (definido no PR 3, D3-2) | 3 (regra (a), que depende do vínculo run→job, no PR 4) |
| Schedules da manutenção (§9) | **LT** (o `INSERT … ON CONFLICT` pode esperar uma inserção concorrente da mesma chave) | **ST** | **IT** | CC (definido no PR 3, D3-2) | 3 |
| Heartbeat (conexão dedicada) | HBL | HBQ | **HBQ** | CC | 2 |
| Sonda da pausa de reivindicação (`worker_commit_probe`; v3.6.11; linha acrescentada na v3.6.12, V3611-09) | LT | ST | IT | CC | 2 |
| Limpeza de `worker_commit_probe` (`probe_cleanup`; manutenção; v3.6.19, V3618-03) | LT | ST | IT | CC (definido no PR 3, D3-2) | 3 |
| Auditoria `market.ingest_blocked` (`ingest_blocked_audit`; `ingestion.service.ts:201`; v3.6.19, V3618-03) | LT | ST | IT | CC (definido no PR 4, D4-6) | 4 |

Em negrito, o que a v3.6.5 acrescentou ou explicitou em relação à v3.6.4; a linha da liberação do claim é da v3.6.6. **CC (`client_connection_check_interval`, V365-13):** a tabela não tem coluna de CC porque as unidades em que ele é aplicado são definidas no PR 2; a escolha é **critério de aceite do PR 2** (ROADMAP): antes do merge, o PR 2 acrescenta a coluna CC a esta tabela, e o TY1 confere o valor nessas unidades. **Coluna acrescentada no PR 2c-1 (decisão A-1 do responsável):** CC se aplica a todas as unidades do PR 2, inclusive a sonda, por `SET LOCAL client_connection_check_interval = <CC>` enviado sempre (também com CC = 0), na sequência imediata da abertura, depois do `idle_in_transaction_session_timeout` (+1 ida, V366-10). Não se aplica fora das unidades: API, handlers fora do protocolo, consulta de inicialização, varredura, verificação da contenção, colisão, verificação de `synchronous_commit` e a transação do autoteste. As linhas dos PRs 3 e 4 ficam para esses PRs. Fora desta tabela não há transação do protocolo: o `uploadFeed` é da API, e o `enqueue` e o `jobs.cleanup` não seguram lock em job `running` (§2). No caminho J, o `enqueue` do retry (`ingestion.service.ts:259`) roda dentro da TX3, condicionado ao CAS da run (§3.5), e o `audit` de `:201` é a unidade `ingest_blocked_audit` (PR 4; v3.6.19). O inventário fechado está em "Envoltório comum de unidade" (v3.6.18).

**`COMMIT`: limite, classificação da resposta e contenção do processo órfão (v3.6.10, V369-01 e V369-02; corrigido na v3.6.11, V3610-01, V3610-02, V3610-06 e V3610-07, e na v3.6.12, V3611-01 a V3611-04 e V3611-07 a V3611-10; decisões aprovadas: cancelar o processo órfão por conexão separada, na v3.6.11, e `query_timeout` finito no heartbeat regular desde o PR 2, com contenção de todo `COMMIT` pendente, na v3.6.12):**
- **ST não limita o `COMMIT` (correção da v3.6.11, V3610-01):** a v3.6.10 afirmava que o `statement_timeout` continuava valendo no `COMMIT`. **Está errado:** o servidor desliga o `statement_timeout` antes de processar o `COMMIT` (`finish_xact_command()` chama `disable_statement_timeout()` antes de `CommitTransactionCommand()`, segundo o código do PostgreSQL consultado pela auditoria; dedução, não verificada por execução). Um `COMMIT` em espera de replicação síncrona, portanto, não termina por ST nem pela desconexão do cliente; termina com a confirmação da réplica, com um **cancelamento** (o servidor responde **sucesso com aviso**, e a transação fica confirmada só localmente), com o **término** da sessão ou com a mudança de `synchronous_standby_names`. A reversão do `SET LOCAL statement_timeout=0` (v3.6.10) continua valendo, porque ST limita as demais instruções; quem limita o `COMMIT` é a **contenção do processo órfão** (abaixo), sob hipótese.
- **Entrega dos avisos (V369-02):** toda transação do protocolo começa com `SET LOCAL client_min_messages='warning'` (blocos SQL das seções 3.1, 3.2, 3.3, 3.5, 5, 5.2 e 8), o que sobrepõe o valor do role, do banco e do servidor: os avisos de nível `WARNING` chegam ao cliente, e os de nível `NOTICE`, `INFO`, `LOG` e `DEBUG` não são enviados. O `pg` 8.23.1 emite cada aviso como evento `'notice'` do `Client` (`node_modules/pg/lib/client.js:539–541`), sem vínculo com a consulta; como as mensagens chegam em ordem, um listener armado antes do envio do `COMMIT` vê o aviso antes de a consulta resolver.
- **Classificação da resposta ao `COMMIT`, por severidade e pela tag (v3.6.11, V3610-06):** (a) resposta com tag de comando **`COMMIT`** (`result.command === 'COMMIT'` no `pg`) **sem aviso** → **confirmado**; (a') tag **`ROLLBACK`** (o `COMMIT` de uma transação já abortada responde assim, sem erro e sem aviso) → **não confirmado**; (b) qualquer `WARNING` (ou, se chegar apesar do `client_min_messages`, aviso de qualquer nível) durante o `COMMIT` → **desconhecido**; (c) `ERROR` sem encerramento da sessão → **não confirmado** (a transação foi desfeita; resultado conhecido; hipótese a confirmar em homologação: todo `ERROR` no `COMMIT` implica rollback); (d) `FATAL`, término da sessão (por exemplo `57P01`), perda de conexão, evento `'error'`, estouro de QT ou de QT_HB, destruição da conexão pelo timer de SF ou de encerramento, ou qualquer resposta depois de um cancelamento → **desconhecido**. Só (a) confirma. **Nenhum resultado desconhecido nem não confirmado autoriza iniciar o handler** (claim e batimento inicial exigem (a)); a contenção do órfão nunca transforma um resultado em confirmado, nem quando observa a tag `COMMIT` depois do estouro (v3.6.12).
- **Depois de desconhecido (ordem corrigida na v3.6.12, V3611-10):** a conexão é marcada **suspeita** e nunca mais recebe consulta, **nem `ROLLBACK`**. O `pg` não cancela a consulta presa, e um `ROLLBACK` ficaria na fila atrás dela. Se o socket ainda estiver aberto (estouro de QT ou de QT_HB), ele **continua aberto** até o passo (3) da contenção (abaixo), para que a resposta tardia possa ser observada; só então é destruído (`release(true)` no pool; `end()` na conexão dedicada). Se o socket já estiver fechado (evento `'error'`, queda, destruição pelo timer de SF ou de encerramento), a contenção segue sem o passo (3). A unidade segue o tratamento de resultado desconhecido (releitura, nova execução ou liberação, conforme a unidade); a contenção roda em paralelo, como tarefa própria, e a unidade não espera por ela.
- **Observação da resposta tardia no `pg` 8.23.1 (v3.6.12, V3611-10):**
  - No estouro de `query_timeout`, o `pg` chama o callback da consulta com erro e o troca por uma função vazia (`node_modules/pg/lib/client.js:702–731`). Fora do modo pipeline, porém, mantém o socket e a consulta ativa. As mensagens que chegam depois passam pelos listeners da conexão (`client.js:258–271`) e não chegam a `result.command`.
  - Por isso, antes de enviar cada `COMMIT` do protocolo, o código registra listeners em `client.connection` para `commandComplete` (texto da tag), `errorMessage` e `readyForQuery`, além do evento `'notice'` do `Client`. A resposta conta como recebida quando chega `readyForQuery` depois do `COMMIT` suspeito.
  - Depois de um estouro, a classificação continua desconhecida, qualquer que seja a tag observada: ela só prova que o processo ficou livre.
  - `client.end()` com consulta ativa destrói o socket (`client.js:822–824`). Por isso a destruição da conexão suspeita só ocorre depois do passo (3).
- **Pool exclusivo do protocolo (v3.6.13, V3612-01 e V3612-10; decisão aprovada: opção 1):**
  - **Separação:** o worker cria, no ponto de entrada (`apps/api/src/worker.ts`), um `Pool` próprio, o **pool do protocolo**, distinto do pool de `db/pool.ts`, que **não é alterado**.
    - **No pool do protocolo ficam:** o claim, a liberação do claim, as devoluções antes do início (graceful e adiada), as revogações, a recuperação, a sonda, as unidades de dados TX0–TX3, a TX-F e as métricas da run (PR 4), e a liberação de órfãs e os schedules da manutenção (PR 3).
    - **Em `Client` dedicados com a mesma configuração:** o heartbeat, a conexão de verificação da contenção e a varredura.
    - **No pool de `db/pool.ts`, sem prefixo e sem nenhuma mudança de comportamento:** os handlers fora do protocolo (`jobs.cleanup`, `market.aggregate`, `market.freshness_snapshot`, `market.alerts`, `market.sync_schedules`, `credits.monthly_grant`) e as consultas dos handlers feitas fora das unidades.
  - **Configuração sem string de conexão:**
    - **Origem (completada na v3.6.14, V3613-04):** a configuração é montada a partir da mesma `DATABASE_URL` já validada, decomposta com `pg-connection-string` (dependência do `pg`). **Lista fechada (v3.6.15, V3614-04; substitui o "todos os parâmetros" da v3.6.14):**
      - **Estrutura real do `parse` (corrigida na v3.6.16, V3615-03):** o `pg-connection-string` 2.14.1 copia **todos** os parâmetros da query string como chaves de **primeiro nível** (`index.js:40–42`). `sslmode`, `sslcert`, `sslkey`, `sslrootcert`, `sslnegotiation` e `uselibpqcompat` continuam no primeiro nível. O `ssl` vira `true`, `false` ou um objeto (`:69–100`): com `sslcert`, `sslkey`, `sslrootcert` ou `sslmode`, recebe `cert`, `key`, `ca`, `rejectUnauthorized` e `checkServerIdentity`, conforme o modo (`:102–158`). Na forma `socket:`, `db` e `encoding` viram `database` e `client_encoding` (`:48–50`). A v3.6.15 dizia que essas chaves iam "dentro" de `ssl`, o que estava errado.
      - **Regra:** o pool do protocolo recebe o **mesmo objeto** devolvido pelo `parse`, com as chaves no nível em que o `parse` as deixa, menos as descartadas. Assim, o `pg` (`connection-parameters.js`, que lê `sslnegotiation` no primeiro nível, linha 104, e `client_encoding`, linha 114) trata as duas configurações do mesmo jeito, e os dois pools ficam em paridade de SSL e de codificação.
      - **Aceitas e repassadas (lista fechada):**
        - estruturais: `host`, `port`, `user`, `password`, `database`, `ssl`, `client_encoding`;
        - de SSL: `sslmode` (qualquer valor que o `pg` aceite: `disable`, `prefer`, `require`, `verify-ca`, `verify-full`, `no-verify`; **`sslmode=require` é aceito**), `sslcert`, `sslkey`, `sslrootcert`, `sslnegotiation` (`postgres` ou `direct`, validado pelo `pg`, `connection-parameters.js:105–112`), `uselibpqcompat`;
        - `options` (regra abaixo);
        - os nomes de origem `db` e `encoding` da forma `socket:`.
      - **`client_encoding`:** **tem efeito** no cliente. Define a codificação JS da `Connection` (`client.js:97`) e vai no startup. É repassado sem alteração, para manter a paridade com os handlers; a v3.6.15 dizia que era "só por coerência", o que estava errado.
      - **Descartados no pool do protocolo:** `application_name` e `fallback_application_name`.
      - **Certificados em disco (v3.6.17, V3616-05):**
        - **Leitura:** o `parse` lê `sslrootcert`, `sslcert` e `sslkey` do disco **no momento em que é chamado** (`index.js:88–100`). O pool do protocolo recebe o objeto montado **uma vez, no boot**, e passa a usar sempre esse conteúdo.
        - **Divergência:** o pool de `db/pool.ts` usa `connectionString`, e o `pg` refaz o `parse` a cada `Client` novo (`connection-parameters.js:59–60`; `pg-pool/index.js:241`), relendo os arquivos. Depois de uma rotação em disco, os dois pools **divergem**: as conexões novas dos handlers usam o certificado novo, e as do protocolo, o antigo.
        - **Efeito:** quando o certificado antigo vence ou é revogado, as conexões novas do protocolo falham. As consequências são aquisição estourada, varredura em falha e portão fechado: falha segura, mas os claims param.
        - **Conexões existentes:** nenhuma conexão já aberta, de nenhum dos pools, é atualizada pela rotação.
        - **Procedimento seguro de rotação:**
          1. gravar os arquivos novos;
          2. **reiniciar** os processos do worker, um por vez (caminho do SIGTERM, §9);
          3. conferir, em cada processo novo, que as conexões sobem e que o autoteste passa;
          4. só depois revogar o certificado antigo.
        - **Atualização automática:** a especificação não supõe atualização automática.
        - **Alternativa no PR 2:** o PR 2 pode refazer o `parse` a cada criação de conexão do pool do protocolo, por exemplo com uma subclasse de `Client` passada na opção `Client` do `pg-pool`. Se o fizer, deve registrar isso e testar.
      - **Recusados explicitamente (violação de configuração, saída 1):** `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` e `query_timeout`, porque contradiriam os limites explícitos do protocolo: os três primeiros iriam no startup como padrão de sessão (`client.js:558–566`), e `query_timeout` viraria o prazo padrão do cliente (`client.js:702`). Também `replication`.
      - **Fora da lista:** qualquer outra chave é recusada por padrão. A recusa vem com log que **nomeia a chave** (`worker.url_param_rejected`), para que uma chave legítima de provedor (por exemplo, `channel_binding`, que o `pg` 8.23.1 não lê) seja acrescentada à lista por decisão documentada, ou retirada da URL. Antes do PR 2, conferir a `DATABASE_URL` real (DEPLOYMENT).
    - **Sem `connectionString`:** o objeto entregue ao `Pool` **não** tem `connectionString`, porque no `pg` 8.23.1 ela é aplicada por cima do resto da configuração (`connection-parameters.js:59–60`).
    - **`application_name` explícito:** a configuração define `application_name` diretamente, o que também faz o `pg` ignorar `PGAPPNAME` (`connection-parameters.js:119`).
    - **Parâmetros da URL:** `application_name` e `fallback_application_name` vindos da `DATABASE_URL` são descartados no pool do protocolo.
    - **`options` e `PGOPTIONS` (v3.6.14, V3613-04):** `options` é resolvido como no pool de `db/pool.ts`: o da URL ou, na falta dele, `PGOPTIONS` (`connection-parameters.js:83`). O valor é repassado explicitamente, para que as sessões do protocolo tenham o mesmo `search_path` e as mesmas opções que as dos handlers. Se esse valor contiver `application_name`, `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` ou, desde a v3.6.17 (V3616-06 e V3616-07), `role`, `session_authorization`, `default_transaction_isolation`, `default_transaction_read_only` ou `idle_session_timeout`, é violação de configuração (saída 1; timeouts incluídos na v3.6.15, V3614-04). A detecção aceita as duas grafias que o PostgreSQL aceita, `-c nome=valor` e `--nome=valor`, e trata `-` e `_` no nome como equivalentes (v3.6.16, V3615-03).
    - **Paridade:** no boot, o worker compara `current_setting('search_path')` e `session_user` (com `current_user = session_user` nas duas; v3.6.17, V3616-06) entre uma conexão do pool de `db/pool.ts` e uma do pool do protocolo. Divergência é violação de configuração (saída 1). A paridade de `client_encoding` foi retirada, por ser trivial (v3.6.15, V3614-04).
  - **Identificador (limite de 63 bytes):**
    - **Formato:** `application_name = 'tfp1:' || <id>`, em que `<id>` são 128 bits aleatórios sorteados no boot, em base32 minúsculo (26 caracteres ASCII). O total tem **31 bytes**, abaixo de 63 bytes (NAMEDATALEN − 1), então não há truncamento.
    - **Reuso:** o mesmo `<id>` é o `worker_id` da sonda e entra em `locked_by`, junto de hostname e pid, que ficam só em `locked_by`, coluna sem limite de tamanho.
    - **Colisão:** com 128 bits, a probabilidade é desprezível. Mesmo assim, no boot, uma consulta só de leitura confere que nenhuma outra sessão usa o mesmo `application_name`; se houver, o worker sorteia outro `<id>` (log `worker.app_name_collision`), em **no máximo 3 tentativas** no total. Cada tentativa tem a consulta de colisão (`query_timeout` C_q = 1 s) e o autoteste completo com o `<id>` novo, no máximo 20 s por tentativa e cerca de 60 s no total. Esgotadas as tentativas, o worker sai com código 1 e `worker.app_name_collision` com `exhausted = true` (v3.6.18, V3617-05).
    - **Prefixo reservado, verificado em todo processo (v3.6.18, F3; origens e níveis completados na v3.6.19, V3618-10, e na v3.6.20, V3619-08):** o prefixo `tfp1:` é exclusivo das conexões do pool do protocolo do worker e das conexões dedicadas dele.
      - **Origens possíveis do `application_name` de uma conexão de `db/pool.ts`:** (1) parâmetro `application_name` da `DATABASE_URL`; (2) variável `PGAPPNAME`, só na falta de (1) (`connection-parameters.js:119`); (3) parâmetro `fallback_application_name` da URL, usado só se (1) e (2) faltarem (`connection-parameters.js:120`, sem variável de ambiente; `client.js:551`); (4) `-c application_name=…` em `options` da URL, em `PGOPTIONS` ou em `pg.defaults.options` (`connection-parameters.js:83`; `defaults.js:59`; a última variante na v3.6.22, V3621-06); (5) `ALTER ROLE … SET application_name` e `ALTER DATABASE … SET application_name`; (6) `postgresql.conf` ou `ALTER SYSTEM`; (7) `SET application_name` executado pelo próprio código depois de conectar; (8) `pg.defaults.application_name` e `pg.defaults.fallback_application_name`, atribuídos por código, usados quando não há valor na configuração nem em `PGAPPNAME` (`connection-parameters.js:9–23, 119–120`; `defaults.js:55, 57`; origem acrescentada na v3.6.20, V3619-08). As origens (5) e (6) só se veem no servidor; (7), (8) e a variante de (4) por `pg.defaults.options` são proibidas pela S3.
      - **Validação antecipada (diagnóstico, não autoritativa):** `config/env.ts` recusa, no carregamento, cinco casos: `PGAPPNAME`, o parâmetro `application_name` e o parâmetro `fallback_application_name` da `DATABASE_URL` que comecem com `tfp1:`, `PGOPTIONS` com `application_name` e `options` da URL com `application_name` (regra existente de `options`; contagem alinhada ao TID2 na v3.6.22, V3621-06). Ela não vê as origens (5) a (8) nem a variante de (4) por `pg.defaults.options` (esta, proibida pela S3; errata do PR 2a, V3622-06).
      - **Valor efetivo no servidor:** `current_setting('application_name')`, lido numa conexão do pool de `db/pool.ts`. Cobre todas as origens.
      - **Verificação autoritativa no boot:** é a leitura do valor efetivo, feita **antes** de qualquer outra operação de banco do processo: na API (`server.ts`), antes do `migrate()` e do `listen`; no worker (`worker.ts`), antes do registro das agendas e de qualquer claim; nos CLIs `db/migrate.ts`, `db/seed.ts` e `db/bootstrap-admin.ts`, antes da primeira escrita. Se o valor começar com `tfp1:`, é violação de configuração, e o processo sai com código 1. Os CLIs entram porque uma sessão deles com o prefixo, esperando `SyncRep` por A_t, poderia ser encerrada pela varredura (por exemplo, uma migration em produção).
      - **Código:** nenhum código fora do módulo do pool do protocolo executa `SET application_name`, `SET SESSION application_name` ou `set_config('application_name', …)`, nem atribui `pg.defaults.application_name`, `pg.defaults.fallback_application_name` ou `pg.defaults.options` (S3; a segunda parte na v3.6.20, e `pg.defaults.options`, que é outro caminho para a origem (4) por `connection-parameters.js:83` e `defaults.js:59`, na v3.6.21, V3620-03). O caminho D e os handlers usam exclusivamente `db/pool.ts` e, com a verificação no boot, nunca recebem o prefixo.
      - **Motivo:** na v3.6.17, só o worker conferia o prefixo; uma sessão da API com `tfp1:` e a mesma role, esperando `SyncRep` por A_t, poderia ser encerrada pela varredura.
      - **Implementação:** PR 2b, que passa a incluir `server.ts`, `config/env.ts`, `db/migrate.ts`, `db/seed.ts` e `db/bootstrap-admin.ts`; `db/pool.ts` não muda.
  - **Validação:**
    - **Por conexão:** a consulta de inicialização (abaixo) lê `current_setting('application_name')`, que precisa ser **exatamente** o valor esperado.
    - **No boot:** o worker obtém uma conexão do pool de `db/pool.ts`, só para leitura, e confere que o `application_name` dela **não** começa com `tfp1:`. A API faz a mesma conferência no próprio boot (v3.6.18, F3; item anterior).
    - **Falha:** qualquer divergência é violação de configuração (saída 1).
  - **Tamanho e custo de conexões:**
    - **`max` do pool do protocolo (corrigido na v3.6.14, V3613-02):** **8 no PR 2** e **10 a partir do PR 3**, ou seja, **duas conexões por canal que usa pool**. Os canais são unidade do job, devolução graceful, liberação adiada e sonda, mais a manutenção a partir do PR 3.
      - **Por que duas:** um canal pode ter, ao mesmo tempo, a conexão suspeita, ainda emprestada até o passo 3 da contenção, e uma conexão nova, pedida pela liberação imediata do claim ou pelas releituras NV9/TX3.
      - **Erro corrigido:** a v3.6.13 dizia que "um canal nunca usa duas", o que era falso.
      - **Por que não mais que duas:** a regra do canal impede um segundo `COMMIT` enquanto houver órfão não confirmado, então uma terceira conexão não é necessária.
    - **Fora do `max`:** a conexão dedicada do heartbeat (1), a da varredura (1, mantida aberta entre execuções; v3.6.16) e as de verificação da contenção (no máximo uma por órfão em contenção, até a cota). As conexões de cancelamento não abrem sessão.
    - **Pior caso de sessões no servidor por processo do worker:**
      - PR 2: 10 (pool de `db/pool.ts`, inalterado) + 8 + 1 + 1 + 5 (verificações) + 5 (órfãos já fora do pool) = **30**;
      - a partir do PR 3: 10 + 10 + 1 + 1 + 6 + 6 = **34** (v3.6.14, V3613-02; antes, 26 e 29);
      - em uso sem órfão: no máximo 10 + 4 (ou 5) + 1 + 1 = 16 (17); conexões ociosas do pool do protocolo ficam abertas até `idleTimeoutMillis` (10 s no `pg-pool`), até o `max`, o que pode levar a 20 (22);
      - antes da S0.2: 10.
    - **Dimensionamento:** `max_connections` precisa cobrir esse pior caso para todas as réplicas do worker, além da API (DEPLOYMENT).
    - **Aquisição:** a aquisição no pool do protocolo tem prazo CA, que cobre a conexão **e** o `onConnect`. Pool esgotado é resultado conhecido: a unidade não executou.
    - **Criação de conexão com prazo (v3.6.15, V3614-07):**
      - **Configuração:** o pool do protocolo é criado com `connectionTimeoutMillis = CA`, permitido agora que ele é exclusivo e não afeta o pool de `db/pool.ts`, que continua sem essa opção. No `pg-pool` 3.14.0, o timer da criação (`index.js:250–262`) destrói o socket, ou encerra o cliente, se a conexão não se completar em CA. Esse timer não cobre o `onConnect`, que tem o seu próprio `query_timeout` LT (abaixo).
      - **Conexões dedicadas:** os `Client` dedicados recebem a mesma opção do `pg` (`client.js:116` e `167–171`): CA na verificação e na varredura, HBQ no heartbeat.
      - **Ocupação das vagas:** no `pg-pool`, a conexão em criação já ocupa uma vaga (o `max` conta as conexões em criação). Cada vaga fica presa no máximo **CA + LT** por tentativa: CA na criação, LT na consulta de inicialização. Nenhuma conexão presa ocupa vaga indefinidamente.
      - **Tentativas concorrentes:** no máximo `max` (8 ou 10) criações ao mesmo tempo, já contadas no pior caso de sessões. Uma conexão em criação ainda não é sessão no servidor, ou é sessão em autenticação, contada no mesmo pior caso.
      - **Estouro na criação:** é resultado conhecido, porque nada foi enviado. Em cada canal, a consequência é a de uma aquisição estourada:
        - claim: não reivindica nesta volta;
        - liberação e revogações: contam uma execução no orçamento;
        - recuperação: tenta no ciclo seguinte;
        - sonda: falha conhecida, e a pausa continua;
        - varredura: **falha**, e o portão fica fechado;
        - verificação da contenção: o passo 4 não confirma, e o órfão fica no conjunto (falha segura);
        - heartbeat: falha de batimento.
      - **Estouros seguidos:** não abrem o portão. Ele só abre com uma varredura com sucesso.
    - **Consulta de inicialização com prazo (v3.6.14, V3613-02):** a consulta de inicialização roda no `onConnect` com `query_timeout` LT, porque o `pg-pool` não aplica prazo nesse trecho (`index.js:288–301`). O estouro rejeita o `onConnect`, o que faz o `pg-pool` destruir o cliente e liberar a vaga.
  - **Unidades executadas pelo código do handler (PR 4; v3.6.14, V3613-03):** TX0–TX3, a TX-F e as métricas da run rodam código de `market.ingest`, que hoje abre transações pelo `withTransaction` de `db/pool.ts` (`ingestion.service.ts:66`, `251` e `277`).
    - **Injeção:** o protocolo passa a conexão do pool do protocolo ao handler por `ctx`, por exemplo `ctx.unit(fn)`, que obtém a conexão, abre a transação com os `SET LOCAL` e chama `fn(client)`. As funções do serviço de ingestão chamadas pelo worker passam a receber o `client` como parâmetro, em vez de chamar `withTransaction`.
    - **Caminho D (corrigido na v3.6.18, F4 e D-4):** chamadas diretas sem `ctx`, só em testes e scripts de medição; a API não executa ingestão, só enfileira o job (`partner-feed.service.ts:154`; `market-radar/admin.service.ts:69`). O caminho D mantém o `withTransaction` de `db/pool.ts`, com `BEGIN` simples e sem `SET LOCAL`, fora do protocolo e do envoltório. A v3.6.17 dizia "Caminho D (API)", o que estava errado.
    - **Critério de aceite do PR 4:** nenhuma unidade do protocolo usa conexão do pool de `db/pool.ts`. Isso é conferido por um *wrapper* de teste que verifica o `application_name` da conexão de cada `BEGIN` de unidade.
    - **Escritas em autocommit (requisito do PR 4; v3.6.15, V3614-05):** o isolamento cobre também as escritas do caminho J feitas hoje em autocommit no pool de `db/pool.ts`, e não só as transações abertas por `BEGIN`. Hoje são:
      - `fail`/TX-F (`ingestion.service.ts:196`);
      - `audit(...)` (`:201`), registro de auditoria do bloqueio da fonte (`market.ingest_blocked`), antes de qualquer run (corrigido na v3.6.19: o texto anterior dizia "da falha"); vira a unidade `ingest_blocked_audit`;
      - limpeza `stale` (`:218`);
      - TX1 de fonte não arquivo, o `INSERT` da run (`:220`; a v3.6.15 citava `:226`, linha vazia; v3.6.16, V3615-04);
      - `partial` (`:257`);
      - `enqueue(...)` (`:259`), um `INSERT` em `jobs` em autocommit pelo pool de `db/pool.ts` (`shared/jobs.ts:19`), no caminho `rate_limited` (v3.6.16, V3615-04);
      - TX3 final (`:293`);
      - status do upload e `DELETE` das linhas brutas (`partner-feed.service.ts:180, 183, 185`), que passam para dentro da TX3 (§3.5; regra 7 das BUSINESS_RULES, "Finalização atômica"; v3.6.19, V3618-03);
      - métricas da run.

      No PR 4, **cada uma vira unidade do protocolo**: transação explícita com os `SET LOCAL`, `query_timeout`, classificação do `COMMIT`, contenção, regra do canal, cota e, quando aplicável, evidência. **Mover a escrita para o pool do protocolo, sem fazer dela uma unidade, não basta** (v3.6.17, V3616-08): o `COMMIT` implícito do autocommit ficaria fora de QT, da contenção, da regra do canal e da cota, embora visível para a varredura dos outros workers. A v3.6.16 admitia essa alternativa, que foi retirada. Uma conexão que faça escrita de ingestão no caminho J **não pode** continuar identificada como conexão de handler fora do protocolo, sem o prefixo `tfp1:`: o `COMMIT` dela ficaria fora do alcance da varredura.
      - **Critério adicional:** um *wrapper* no pool de `db/pool.ts`, só em teste, falha se qualquer `INSERT`, `UPDATE` ou `DELETE` em `jobs`, `market_ingestion_runs`, `market_listings`, `market_listing_changes`, `vehicle_catalog`, `market_run_metrics`, `market_feed_uploads`, `market_feed_rows` ou `audit_events` sair dele durante o caminho J (tabelas completadas na v3.6.19, V3618-03; `vehicle_catalog`, gravada pela TX2 em `ingestion.service.ts:123`, na v3.6.21, V3620-09). O `enqueue` (`:259`) passa para dentro da TX3, condicionado ao CAS da run (§3.5), e o `audit` (`:201`) vira a unidade própria `ingest_blocked_audit`; os dois ficam **no protocolo** (precisado na v3.6.19; a alternativa "só usar a conexão do protocolo" foi retirada na v3.6.18, porque contradizia a V3616-08); sem isso, o critério dispararia no caminho `rate_limited`, e o texto se contradiria (v3.6.16, V3615-04).
      - **Escopo:** é requisito do PR 4, sem implementação antecipada e sem ampliar o PR 2.
  - **Erros e timeouts:** o pool do protocolo registra `pool.on('error')` no ponto de entrada do worker, como o de `db/pool.ts` (v3.6.6, V365-15). Ele **não** recebe padrão de sessão de timeout: os timeouts continuam por `SET LOCAL` em cada unidade (decisão F-08), e a separação serve só para identificar as sessões do protocolo.
  - **Garantias:** G1, G2, fencing, token e CAS não dependem de qual pool fornece a conexão (lock e CAS no servidor); a separação não os altera.
- **Ciclo de vida dos `Client` dedicados (v3.6.17, V3616-01):**
  - **Alcance:**
    - a conexão da **varredura**, mantida aberta entre execuções;
    - as conexões de **verificação da contenção**, uma por contenção em curso;
    - as conexões **A e B do autoteste**, só no boot;
    - a **conexão de cancelamento**, um `Connection` cru que não abre sessão.

    A conexão dedicada do heartbeat continua com a regra própria, do listener `'error'` da v3.6.4 (V364-05).
  - **Por que é preciso:** no `pg` 8.23.1, um erro que chega sem consulta ativa vira `emit('error')` no `Client` (`client.js:416–433`). Sem listener, o Node encerra o processo. Isso acontece quando o servidor encerra uma sessão ociosa:
    - reinício ou failover;
    - `pg_terminate_backend` de um operador ou de outro worker;
    - `idle_session_timeout`, com `FATAL` 57P05;
    - queda de rede.

    **Um listener isolado não resolve todos os cenários.** Ele só evita a queda do processo. Por isso a especificação define a sequência inteira, abaixo.
  - **Sequência de tratamento:**
    1. **Registro:** os listeners `'error'` e `'end'` são registrados **na criação** do objeto, antes do `connect()`, e nunca removidos enquanto o objeto existir. Na conexão de cancelamento, o listener `'error'` vai no `Connection`.
    2. **Detecção:** a conexão é considerada perdida em qualquer destes casos:
       - evento `'error'` ou `'end'`;
       - erro de consulta com SQLSTATE de conexão (classe `08`, `57P01`, `57P02`, `57P03`, `57P05`) ou qualquer `FATAL`;
       - estouro de `connectionTimeoutMillis` ou de `query_timeout`;
       - resposta inesperada fora de consulta.
    3. **Invalidação:** a conexão é marcada `inválida` de forma síncrona, no próprio tratador. O código só envia consulta a um `Client` em estado `válida` e **sem consulta ativa**; essa conferência fica no envoltório comum desses `Client`.
    4. **Destruição:** imediata, com `client.connection.stream.destroy()`, sem esperar resposta e sem `end()` cortês, inclusive depois de **qualquer estouro de prazo**. Consultas pendentes são rejeitadas com erro local. Nada é enviado a uma conexão destruída.
    5. **Efeito na operação em curso:**
       - varredura: **falha**, com o portão fechado (ou mantido fechado);
       - verificação da contenção: o passo não confirma, e o órfão continua no conjunto não confirmado;
       - autoteste: **falha**, com saída 1 no boot;
       - conexão de cancelamento: o pedido conta como não enviado, e a contenção segue para o passo 4.

       Nenhum desses casos autoriza handler, altera contadores ou escreve em `jobs`. Fencing, CAS, a regra do canal e a cota não mudam, porque esses `Client` só fazem `SELECT` em autocommit e nunca enviam `COMMIT` de unidade.
    6. **Recriação:**
       - **varredura:** a conexão é recriada só no **início da próxima varredura** agendada, com CA na criação e LT na consulta de inicialização, e nunca num laço imediato. Há no máximo uma criação em voo, e uma criação que falha é falha da varredura, com o portão fechado. A recriação **não** abre o portão: ele só abre com uma varredura posterior conclusiva e sem órfão.
       - **verificação da contenção:** uma identidade que continua no conjunto ganha **nova tentativa de verificação a cada P_sw**, com um `Client` novo, até confirmar ou até a saída por TTL + G (falha segura). A varredura do próprio processo continua ignorando essas identidades, porque a contenção cuida delas.
       - **autoteste:** não há recriação; a falha é definitiva para aquele boot.
    7. **Retomada segura:** depois da recriação, a varredura começa com as 3 amostras completas, sem aproveitar nenhum resultado da conexão perdida. Uma varredura nunca fica presa atrás de outra: elas são sequenciais e o estado é conferido antes de cada uma.
  - **`idle_session_timeout` (v3.6.17):** a consulta de inicialização lê o valor efetivo em milissegundos, por `pg_settings` (`setting::bigint` e `unit`, que precisa ser `ms`; v3.6.18, V3617-04; `current_setting` devolveria texto com unidade, como `2min`) (condição (vi)), que precisa ser `0` (desligado) ou pelo menos **70 s**, o dobro do maior intervalo ocioso dos `Client` dedicados (P_sw = 35 s). Um valor menor é violação de configuração. O worker **não** altera o ajuste, nem por sessão nem no banco. Mesmo com o valor correto, um encerramento ocasional segue a sequência acima.
  - **Teste:** TY3 (m18), especificado e **não executado**.
- **Identidade da sessão (v3.6.11; conferência corrigida na v3.6.12, V3611-03, e na v3.6.13, V3612-04 e V3612-10):**
  - **Abertura da conexão:** toda conexão do protocolo (do pool do protocolo e os `Client` dedicados) é aberta com `application_name = 'tfp1:<id>'`, aplicado diretamente na configuração (acima).
  - **Consulta de inicialização:** logo depois de conectar, e antes de qualquer unidade, a conexão executa `SELECT pg_backend_pid() AS pid, to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS bs, current_setting('application_name') AS app, current_setting('track_activities') AS ta, current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro, (SELECT setting::bigint FROM pg_settings WHERE name = 'idle_session_timeout') AS ist, (SELECT unit FROM pg_settings WHERE name = 'idle_session_timeout') AS ist_unit, pg_is_in_recovery() AS rec, session_user AS su, current_user AS cu FROM pg_stat_activity WHERE pid = pg_backend_pid()` (no pool do protocolo, pelo `onConnect` do `pg-pool` 3.14.0, que é assíncrono e roda antes de a conexão ser entregue; `query_timeout` LT).
  - **Condições de uso:** a conexão só serve ao protocolo se (i) `pid` for igual ao `processID` recebido no BackendKeyData (`client.js:369–370`), (ii) a consulta devolver exatamente uma linha, (iii) `app` for **exatamente** o `application_name` esperado (v3.6.13, V3612-10), (iv) `ta` for `on` (v3.6.14, V3613-01), (v) `rec` for `false` (revista na v3.6.18: `iso` e `ro` passaram a ser só diagnóstico) e (vi) `cu` for igual a `su`, `ist_unit` for `ms` e `ist` for `0` ou pelo menos `70000` (v3.6.17, V3616-01, V3616-06 e V3616-07; leitura por `pg_settings` na v3.6.18, V3617-04; detalhes abaixo). A condição (iv) existe porque, com `track_activities` desligado (ajuste PGC_SUSET, que pode vir do servidor, do banco ou da role), a sessão aparece em `pg_stat_activity` com `state = 'disabled'` e sem `query_start`, e fica invisível para a varredura (dedução da documentação).
  - **Formato guardado e comparação (corrigidos na v3.6.13, V3612-04):** o worker guarda `processID`, `secretKey` e `bs`. O `bs` é texto em **formato fixo gerado pelo servidor**, `to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`: sempre em UTC e sempre com seis casas decimais, qualquer que seja o `TimeZone` ou o `DateStyle` da sessão. A comparação é sempre **por valor**, `backend_start = $bs::timestamptz`; a entrada ISO com deslocamento explícito é lida da mesma forma com qualquer `DateStyle` (dedução da documentação). Nunca se compara `backend_start::text`, cuja saída depende das configurações da sessão (a v3.6.12 fazia isso), nem um `Date` do JavaScript, que perde os microssegundos (o `pg` converte o tipo 1184 com `parseDate`, `pg-types/lib/textParsers.js`). O mesmo vale para `query_start` na varredura.
  - **Falha:** a conexão que não cumpre (i) a (vi) é destruída e registrada (`worker.identity_mismatch`, com a condição violada; v3.6.14, V3613-08; v3.6.17). No boot, a falha impede o primeiro claim e faz o worker sair com código 1. Em execução, a conexão não é usada, e a unidade segue como aquisição estourada.
  - **Condição (v), revista na v3.6.18 (antes, recusa por isolamento; v3.6.17, V3616-07):** como cada unidade declara o próprio modo no `BEGIN` (§3.4, "Modo de transação"), o padrão de isolamento deixou de ser requisito de segurança.
    - **Impossibilidade real:** `rec = true` significa servidor em recuperação, em que nenhuma unidade consegue abrir com `READ WRITE`. A conexão é recusada (`worker.identity_mismatch`, condição (v)); no boot, o worker sai com código 1; em execução, a unidade segue como aquisição estourada. Uma conexão aceita não passa a "em recuperação" sem reinício do servidor, que encerra a sessão: o servidor entra em modo standby só se `standby.signal` existir quando ele é iniciado, e a promoção só vai do standby para o modo normal (documentação do PostgreSQL 16, §27.2.2 "Standby Server Operation"; fonte acrescentada na v3.6.19, V3618-15).
    - **Diagnóstico, sem recusa:** a consulta de inicialização roda numa transação implícita própria, então `iso` e `ro` mostram o **padrão efetivo** da sessão, que pode vir de `ALTER ROLE … SET`, `ALTER DATABASE … SET` ou do servidor. Se `iso` for diferente de `read committed`, ou `ro` for `on` com `rec = false`, a configuração é **diagnosticamente inesperada**: o worker emite `worker.tx_default_unexpected` (nível `warn`, com os valores lidos, no máximo um por minuto por processo) e **usa a conexão**. Isso vale para as conexões do protocolo: com `default_transaction_read_only = on` na role ou no banco, as escritas do boot e dos handlers em `db/pool.ts` falham, e o boot do worker sai com código 1; essa configuração não é suportada (DEPLOYMENT; v3.6.19, V3618-11).
    - **Inconclusivo:** um valor ilegível de `iso`, `ro` ou `rec` recusa a conexão, como as demais condições.
    - **`options` da URL (D-2, mantida):** `default_transaction_isolation` e `default_transaction_read_only` em `options` continuam sendo violação de configuração (lista de `options`, abaixo), porque essa configuração está sob controle direto do deploy.
    - **O que não muda:** as condições (i) a (iv) e (vi), a identidade da sessão e a matriz V1–V13 (que trata de parâmetros, e nenhum parâmetro entra ou sai). O worker **não altera** a configuração do banco, da role ou do servidor.
  - **`session_user` e `current_user` (condição (vi); análise da v3.6.17, V3616-06):** a substituição **não** é mecânica.
    - **Na comparação com `pg_stat_activity.usename`:** `usename` é o usuário que **autenticou** a sessão, isto é, o `session_user` dela. `SET ROLE`, ou o GUC `role` vindo de `options` ou de `ALTER ROLE … SET role`, muda só o `current_user`. Por isso a "mesma role" das instâncias é comparada com **`session_user`**: na consulta da varredura e no filtro do lote de término.
    - **Nos privilégios:** a visibilidade das colunas de `pg_stat_activity` (`HAS_PGSTAT_PERMISSIONS`) e o direito de `pg_terminate_backend` (`has_privs_of_role`) são avaliados com o **`current_user`** (dedução do código do PostgreSQL; homologação). Se `current_user` fosse diferente de `session_user`, a varredura veria e encerraria sessões com privilégios de outra role.
    - **Regra:** a condição (vi) exige `current_user = session_user` em toda conexão do protocolo. Com ela, as duas comparações coincidem, e `options` com `role` ou `session_authorization` é recusado (lista de `options`, abaixo).
    - **Configuração inconclusiva:** se qualquer desses valores não puder ser lido, a conexão é recusada, e o portão fica fechado. No boot, isso impede o primeiro claim, e o worker sai com código 1, por violação da própria configuração (frase solta integrada na v3.6.18, V3617-01).
- **Autoteste do predicado (v3.6.12, V3611-03):**
  - **No boot**, antes de sair da pausa inicial, o worker abre duas conexões do autoteste, A e B, `Client` dedicados com os limites próprios abaixo e o ciclo de vida dos `Client` dedicados.
    - **Identidade cruzada:** B executa a consulta de verificação (o predicado do passo 5 da contenção) com a identidade de A e precisa encontrar **exatamente uma linha**. A executa a mesma consulta com a própria identidade e também se encontra.
    - **Desaparecimento:** depois que A é fechada, B repete a consulta e precisa deixar de encontrá-la.

    Todas essas consultas usam os prazos próprios do autoteste, **nunca LT** (v3.6.17, V3616-02).
  - **Atividade visível (v3.6.14, V3613-01; laço na v3.6.15, V3614-02; prazos próprios na v3.6.16, V3615-02; orçamento completo na v3.6.17, V3616-02):**
    - **Conexões isoladas:** A e B são `Client` dedicados, com a configuração do pool do protocolo (mesmo `application_name` e mesma consulta de inicialização), fora do pool e usados só no boot. Os limites são constantes próprios, independentes de LT, e não alteram nenhum limite do protocolo.
    - **Espera controlada, independente do `statement_timeout` padrão:** A envia, numa única consulta simples, `BEGIN; SET LOCAL statement_timeout = '3s'; SELECT pg_sleep(2); COMMIT;`, com `query_timeout` Q_at. O `SET LOCAL` neutraliza um `statement_timeout` padrão do servidor, do banco ou da role, inclusive um abaixo de 2 s, que na v3.6.16 cancelaria o `pg_sleep` e faria o boot sair com código 1. Ele vale só nessa transação, nessa sessão isolada, que não executa unidade do protocolo. A transação não grava nada, e o `COMMIT` dela não espera réplica.
    - **Sucesso inequívoco:** pelo menos uma amostra de B vê A com `state = 'active'`, `query_start` não nulo, `wait_event_type = 'Timeout'` e `wait_event = 'PgSleep'`, na mesma linha (mesmo `pid` e `backend_start`).
    - **Orçamento completo (corrigido na v3.6.17, V3616-02; o limite de 16 s da v3.6.16 omitia as consultas de identidade e o fechamento):**

      | Fase | A e B | Operação | Prazo | Usa LT? |
      |---|---|---|---|---|
      | 1 | **em paralelo** | criação de A e de B | `connectionTimeoutMillis` **C_at = 5 s** | não |
      | 2 | em paralelo, em sequência à fase 1 em cada conexão | consulta de inicialização de A e de B | `query_timeout` **C_at = 5 s** | não |
      | 3 | em paralelo | identidade cruzada (B com a identidade de A; A com a própria) | `query_timeout` **C_q = 1 s** | não |
      | 4 | A dorme; B amostra **durante** a fase | `pg_sleep(2)` em A; amostras de B a cada **50 ms** por no máximo **1,5 s** a partir do despacho, cada uma com `query_timeout` igual ao resto dessa janela (mínimo de 50 ms) | **Q_at = 4 s**, que contém a janela de 1,5 s | não |
      | 5 | sequência | fechamento de A (`end()`), depois da resposta de A, com a sessão ociosa | **E_at = 1 s**; estourado, destruição do socket | não |
      | 6 | sequência | laço de desaparecimento em B, a cada 50 ms, com `query_timeout` igual ao resto da janela | **D_at = 2 s** | não |
      | 7 | sequência | fechamento de B (`end()`), depois do laço de desaparecimento | **E_at = 1 s**; estourado, destruição do socket (v3.6.18, V3617-05) | não |

      - **Limite total:** C_at + C_at + C_q + Q_at + E_at + D_at + E_at = 5 + 5 + 1 + 4 + 1 + 2 + 1 = **19 s** por tentativa, qualquer que seja LT (fase 7 acrescentada na v3.6.18, V3617-05; antes, 18 s). Com a colisão de nome, no máximo 3 tentativas. Os dois prazos de 5 s ficam **em sequência dentro de cada conexão** (criação, depois inicialização), e A e B correm **em paralelo**, por isso cada um entra uma vez na soma.
      - **Prazos do protocolo:** nenhuma operação do autoteste usa LT, QT, CA ou W.
    - **Qualquer prazo excedido, erro ou condição não vista:** a sequência do ciclo de vida destrói a conexão, e o resultado é **falha**. A falha é violação de configuração no boot (saída 1), e o portão nunca abre. Isso inclui: nenhuma amostra ver A; A estourar Q_at; erro do `pg_sleep`; a sessão de A não desaparecer em D_at; e o estouro de qualquer prazo da tabela.
    - **Regra inalterada:** R-LT continua como está, sem LT mínimo.
    - **Prova:** a atividade das sessões do protocolo é visível para outra sessão da mesma role, que é a condição para que "nenhuma linha" na varredura signifique ausência de órfão visível.
  - **Efeito:** só depois desse autoteste a ausência de linha numa verificação passa a confirmar o término.
  - **Falha no boot** (zero linhas com a sessão viva, mais de uma linha, erro de permissão): violação de configuração, saída com código 1.
  - **Durante a execução:** se o autoteste não tiver passado, a ausência de linha nunca confirma, e o órfão continua no conjunto não confirmado.
  - **Visibilidade:** a mesma role vê `pid`, `backend_start`, `state`, `wait_event_type`, `wait_event` e `query_start` das próprias sessões; o PostgreSQL só oculta essas colunas das sessões de outras roles, para quem não tem `pg_read_all_stats` (dedução da documentação).
  - **Foto fresca:** cada verificação roda em autocommit, numa transação própria, porque `pg_stat_activity` é uma foto fixada na primeira leitura da transação.
- **PgBouncer, proxies e NAT (tratados à parte; v3.6.12, V3611-03):**
  - **Premissa recusada:** a especificação **não** presume que o `processID` visto pelo cliente seja o pid da sessão no servidor.
  - **PgBouncer:** em qualquer modo, o BackendKeyData é gerado pelo PgBouncer, e a sessão do servidor pode mudar a cada transação. A condição (i) falha, e o worker S0.2 **não inicia**.
  - **Conexão exigida:** conexão direta ao PostgreSQL, ou um proxy de camada 4 que preserve a sessão e o BackendKeyData, conferido pela mesma condição (i).
  - **Suporte futuro:** suporte a PgBouncer é decisão futura, fora da S0.2, e item de homologação. A API não é afetada, porque não executa o protocolo.
- **Contenção do `COMMIT` pendente (v3.6.11; cobertura e passos refeitos na v3.6.12, V3611-01, V3611-02 e V3611-10):**
  - **Definição:** um **`COMMIT` pendente** é um `COMMIT` do protocolo enviado e ainda sem resposta classificada.
  - **Quando abre:** no instante **t_e** em que o `COMMIT` pendente deixa de ser observável, o processo, se estiver vivo, abre a **contenção**.
  - **Passos:**
    1. Marca a conexão suspeita e põe a identidade (`processID`, `secretKey`, `pid`, `bs`) no **conjunto de órfãos não confirmados** do processo.
    2. Abre, em paralelo, a **conexão de cancelamento** e a **conexão de verificação**, cada uma com prazo CA = LT. Nenhuma das duas executa unidade do protocolo. A de verificação é um `Client` dedicado com a configuração do pool do protocolo (mesmo `application_name` e consulta de inicialização), fora do `max` do pool; a de cancelamento não abre sessão (v3.6.13). Pela primeira, envia o **CancelRequest** (`Connection.cancel(processID, secretKey)`, `node_modules/pg/lib/connection.js:155`); o servidor não responde e fecha a conexão. Limite: t_e + CA.
    3. Se o socket suspeito estiver aberto, espera nele uma resposta por até **W = LT**, até t_e + CA + W. Recebida a resposta, o processo está livre: confirmado, e a conexão suspeita é destruída.
    4. Sem resposta em W (socket aberto), ou **logo depois do passo 2, sem esperar W**, quando o socket já estava fechado (v3.6.13, V3612-06: com o socket perdido, o cancelamento e o término levam ao mesmo desfecho, e esperar W não ajuda), destrói a conexão suspeita, se ainda existir, e envia pela conexão de verificação, com `query_timeout` LT, a **verificação com término**: `SELECT state, wait_event_type, wait_event, pg_terminate_backend(pid) AS term FROM pg_stat_activity WHERE pid = $pid AND backend_start = $bs::timestamptz`. Limite: t_e + CA + W + LT com o socket aberto; t_e + CA + LT com ele fechado. Nenhuma linha → terminado (só vale depois do autoteste); uma linha → o término foi pedido.
    5. Se o término foi pedido, espera W e repete a verificação sem término (`SELECT 1 FROM pg_stat_activity WHERE pid = $pid AND backend_start = $bs::timestamptz`, `query_timeout` LT). Limite: t_e + CA + 2·W + 2·LT com o socket aberto; t_e + CA + W + 2·LT com ele fechado.
    6. **Confirmado** = resposta recebida no passo 3, ou nenhuma linha no passo 4 ou no 5. Confirmada, a identidade sai do conjunto.
  - **Sem escrita:** todas as consultas da contenção e da varredura (abaixo) são `SELECT` em autocommit, sem escrita, que não pedem identificador de transação nem gravam WAL e, por isso, não esperam a réplica (dedução).
  - **Ordem:** o passo 3 vem antes do 4 para que o cancelamento possa liberar o processo sem término; o término só é pedido depois de W.

| Caminho em que um `COMMIT` pendente deixa de ser observável (v3.6.12, V3611-02) | t_e | Quem contém ou detecta |
|---|---|---|
| Estouro de QT (claim, liberação do claim, devolução antes do início, revogações, TX0–TX3, TX-F, métricas da run, sonda, passos da manutenção) | envio + QT | o próprio processo (contenção completa) |
| Estouro de QT_HB (batimento inicial e regulares, **desde o PR 2**) | envio + QT_HB | o próprio processo (contenção completa) |
| Estouro do limite da recuperação (12 s) | envio + 12 s | o próprio processo (contenção completa) |
| Timer de SF destrói a conexão dedicada com batimento no `COMMIT` | h + SF | o próprio processo, sem o passo 3 e sem espera W (passo 4 logo depois do 2) |
| Evento `'error'` (queda do socket, `57P01`, falha de rede) com `COMMIT` pendente | instante do evento | o próprio processo, sem o passo 3 e sem espera W; se a rede até o servidor também estiver fora, a contenção não confirma → falha segura e detecção posterior |
| Caminho normal do SIGTERM (§9) com `COMMIT` pendente | instante do passo do encerramento | o próprio processo; o encerramento espera as contenções até o timer |
| Timer de encerramento (§9) | T − CA (fase de cancelamento) | **pedido de cancelamento com entrega confirmada, em duas fases (v3.6.13, V3612-05):** em T − CA, o timer envia o CancelRequest de cada `COMMIT` pendente e espera, até T, a confirmação de entrega (callback de escrita do socket seguido do fechamento da conexão pelo servidor, que a fecha depois de ler o pedido); em T, sai com código 1, com ou sem confirmação, e registra em `worker.orphan_unresolved` a identidade e se a entrega foi confirmada; a confirmação do término fica para a **varredura** |
| Morte do processo (SIGKILL, falha) ou máquina perdida | — | ninguém no processo; **varredura** por outro worker vivo ou pelo boot do substituto |
| Processo congelado (vivo, sem executar) | — | ninguém enquanto durar o congelamento; ao voltar, o QT vencido abre a contenção; antes disso, só a **varredura** de outro worker |

- **Varredura de órfãos `SyncRep` (detecção posterior; v3.6.12, V3611-02 e V3611-04; refeita na v3.6.13, V3612-01 e V3612-02):**
  - **Alcance:** só as sessões do pool do protocolo, identificadas pelo prefixo reservado `tfp1:`. As sessões dos handlers (pool de `db/pool.ts`, sem prefixo) **nunca** são alcançadas, e nenhum `COMMIT` de handler é encerrado pela varredura.
  - **Execução:** tarefa própria do processo, desde o PR 2, independente do laço de claims e do de manutenção.
    - **Conexão (revista na v3.6.16, V3615-05; ciclo de vida na v3.6.17, V3616-01):** `Client` dedicado, com a configuração do pool do protocolo, **mantido aberto entre varreduras**. Segue o **ciclo de vida dos `Client` dedicados** (acima). Antes de cada varredura, o worker confere o estado: conexão `inválida`, ausente ou com consulta ativa é destruída e recriada, nunca reutilizada. Assim, uma varredura nunca entra na fila atrás de uma consulta morta ou pendente.
      - **CA cobre só a criação** (`connectionTimeoutMillis = CA`).
      - **Consulta de inicialização:** tem prazo próprio, `query_timeout` LT, como no pool do protocolo.
      - **Consultas da varredura:** cada uma tem `query_timeout`, conforme as amostras (abaixo).
    - **Período:** **P_sw = 35 s** entre inícios; é constante, não parâmetro.
    - **Duração (v3.6.16):** D_sw ≤ P_am (amostras, prazo comum LT) + LT (término) + W + LT (reverificação), **qualquer que seja o número k de órfãos**, porque o término e a reverificação são uma consulta cada, em lote.
      - **Conexão já aberta:** D_sw ≤ 5 + 5 + 5 + 5 = **20 s**. O valor de 25 s das versões anteriores somava CA a toda execução e continua valendo como teto conservador.
      - **Conexão recriada:** soma CA (criação) + LT (consulta de inicialização): D_sw ≤ **30 s**, ainda menor que P_sw.
      - **Execução longa:** se uma execução passar de P_sw, a seguinte começa ao fim dela.
  - **Consulta:** `SELECT pid, to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS bs, to_char(query_start AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00' AS qs, application_name, extract(epoch FROM clock_timestamp() - query_start) AS age FROM pg_stat_activity WHERE left(application_name, 5) = 'tfp1:' AND (usename IS DISTINCT FROM session_user OR (state = 'active' AND wait_event_type = 'IPC' AND wait_event = 'SyncRep') OR state = 'disabled' OR state IS NULL)`, com `usename` na lista de saída.
    - **Sem `usename = current_user` no filtro (v3.6.15, V3614-01):** o filtro saiu do `WHERE` para que as sessões `tfp1:` de outra role apareçam. O `application_name` é visível para qualquer role, ao contrário de `state`, `wait_event` e `query_start`, que ficam nulos sem privilégio (dedução do código de `pg_stat_get_activity`; homologação).
    - **Sem limiar:** a consulta não filtra por idade; a classificação é feita no cliente.
    - **`left(…)`:** evita os curingas de `LIKE`.
    - **`query_start`:** é o início do processamento do `COMMIT` no servidor, não o envio pelo cliente; a diferença é a latência de rede (dedução).
  - **Amostras e releitura (v3.6.15, V3614-01 e V3614-08; regras fechadas na v3.6.16, V3615-06):**
    - **Quantidade:** concluir "sem órfão" exige **exatamente 3 amostras completas** (leituras da consulta inteira), todas conclusivas e nenhuma com órfão. A releitura depois de `state` nulo na terceira amostra (abaixo) é uma **quarta consulta parcial**, restrita às linhas nulas, e **não** uma quarta amostra completa (v3.6.17, V3616-03). Uma ou duas amostras **nunca** bastam: se o prazo comum acabar antes da terceira, o resultado é inconclusivo, e inconclusivo é falha.
    - **Prazo comum:** **P_am = LT**, contado do envio da primeira amostra.
      - O intervalo entre amostras é s = min(200 ms, LT/4), contado do **fim** de uma amostra até o envio da seguinte.
      - **Encaixe com LT baixo (hipótese; v3.6.17, V3616-03):** com LT = 100 ms, s = 25 ms. As 3 amostras, os 2 intervalos e a releitura parcial cabem em P_am só se cada consulta a `pg_stat_activity` completar em cerca de 15 ms. Isso **não** é garantia: é hipótese a verificar na homologação (varredura com LT = 100 ms). Se não couber, toda varredura é inconclusiva, e o portão fica fechado, o que é falha segura, mas para os claims.
      - O `query_timeout` de cada amostra é o **tempo que resta** de P_am no envio dela. Se restar menos de 1 ms, a amostra não é enviada, e o resultado é inconclusivo.
    - **Órfão:** se qualquer amostra mostrar um órfão, ele vale como encontrado. As amostras restantes não são necessárias para classificá-lo.
    - **`state` nulo na mesma role:**
      - **Origem:** numa sessão recém-criada, no PostgreSQL 14 e 16, é um intervalo **depois da autenticação**, entre `pgstat_bestart()` e o primeiro relatório `idle`, de microssegundos e sem espera do cliente. Antes de autenticar, a sessão nem aparece em `pg_stat_activity`; o estado `starting`, visível durante a autenticação, só existe a partir do PostgreSQL 18. A v3.6.15 situava o fenômeno "entre o início do processo e o primeiro relatório", o que estava errado (dedução do código e do histórico do PostgreSQL; V3615-01).
      - **Tratamento:** a linha **não** fecha o portão de imediato; é relida nas amostras seguintes.
      - **Inconclusivo:** se a mesma sessão (mesmo `pid` e `backend_start`) continuar com `state` nulo na terceira amostra.
      - **Nulo só na terceira amostra** (sessão nova, ausente nas anteriores): o worker faz **uma** releitura extra, só dessa linha, dentro do que resta de P_am e com `query_timeout` igual a esse resto. Nulo de novo, ou sem tempo para a releitura, é inconclusivo. Com a rotação de conexões do pool (`idleTimeoutMillis`), isso evita a falha espúria comum sem aceitar um nulo persistente.
    - **`state = 'disabled'`:** falha imediata, porque é estado persistente.
    - **Sessão `tfp1:` de outra role (`usename` diferente de `session_user`; v3.6.17, V3616-06):** **violação de configuração**, porque as instâncias do worker precisam usar a mesma role. É falha da varredura: portão fechado, log `worker.foreign_role_session` e alerta. **No boot, o worker não sai** por causa dela (corrigido na v3.6.17): fica em pausa, com o portão fechado, e continua varrendo e terminando os órfãos da própria role. Sair deixaria sem ninguém para terminá-los se todas as instâncias da role nova fizessem o mesmo. O worker só sai com código 1 por violações da **própria** configuração: condições (i) a (vi), autoteste. A linha é separada antes do lote de término e nunca entra nele (abaixo). **Risco registrado (v3.6.16):** uma rotação de credenciais que troque a role, como credenciais dinâmicas com role nova, fecha o portão de **todos** os workers até que todas as instâncias usem a mesma role. A rotação precisa trocar a senha, e não a role, ou ser feita com todas as instâncias paradas.
    - **Lacuna de amostragem do `wait_event` (V3614-08; efeito corrigido na v3.6.16, V3615-05):**
      - **O fenômeno:** o laço de `SyncRepWaitForLSN` volta do `WaitLatch` a cada sinalização do latch. Nesse instante, o `wait_event` da sessão fica nulo ou zerado por um intervalo curto antes de voltar a `SyncRep` (dedução do código; duração e frequência são hipótese). Uma amostra pode, portanto, não ver um órfão real. O término e a reverificação em lote também filtram por `wait_event = 'SyncRep'`, então a lacuna pode adiar também o término.
      - **Regra:** uma única amostra sem órfão **nunca** prova ausência.
      - **Mitigação:**
        - as 3 amostras de cada varredura;
        - as varreduras seguintes, a cada P_sw: o órfão continua em espera e reaparece;
        - a sonda: com o portão aberto, ela grava WAL e espera a réplica. Enquanto a réplica estiver fora, a sonda não confirma, a pausa não termina e o `COMMIT` dela vira órfão contido do canal 5, o que fecha o portão. Quando a réplica confirma a sonda, libera também os órfãos anteriores da mesma fila (`SyncRepReleaseWaiters`; dedução).
      - **Efeito máximo (corrigido):** com o portão aberto por uma varredura que não viu o órfão, **cada canal sujeito ao portão** pode gerar um órfão adicional. São a sonda e a recuperação, e, a partir do PR 3, os passos da manutenção, que também rodam com o portão aberto durante a pausa. Isso pode se repetir a cada varredura que não veja o órfão. O total continua limitado pela **regra do canal** e pela **cota** (5 ou 6 por processo). A v3.6.15 dizia "no máximo um órfão adicional", o que estava errado.
      - **O que a lacuna não faz:** não autoriza handler nem escrita sem posse.
      - **Tempo:** a lacuna atrasa a detecção e o término em um P_sw por varredura que não vê o órfão (Limites, abaixo).
      - **Garantia:** a especificação **não** afirma detecção instantânea nem absoluta.
  - **Classificação:**
    - sessão cuja identidade está no conjunto do próprio processo → ignorada, porque a contenção dela já está em curso;
    - `age > QT/1000` → **órfão `SyncRep`**;
    - mais nova → espera em curso, de um dono vivo ou de um órfão recente.
  - **Término de órfão alheio, em lote (v3.6.14, V3613-07):** os órfãos com `age ≥ A_t` (A_t = QT/1000 + B_c) recebem, todos numa só consulta, `SELECT a.pid, pg_terminate_backend(a.pid) AS term FROM unnest($pids::int[], $bss::text[], $qss::text[]) AS o(pid, bs, qs) JOIN pg_stat_activity a ON a.pid = o.pid AND a.backend_start = o.bs::timestamptz AND a.query_start = o.qs::timestamptz WHERE a.wait_event = 'SyncRep' AND left(a.application_name, 5) = 'tfp1:' AND a.usename = session_user`. A função na lista de saída só é avaliada para as linhas que passam o `JOIN` e o `WHERE`. Depois de W, uma única reverificação: a mesma junção, sem a função.
    - **Isolamento de outras roles (v3.6.16, V3615-06):** linhas de outra role **nunca** entram em `$pids`, porque o cliente as separa como violação antes de montar o lote, e a condição `a.usename = session_user` no `WHERE` (desde a v3.6.17; antes, `current_user`) é a defesa no SQL. Assim, com `pg_read_all_stats`, uma sessão `tfp1:` de outra role em `SyncRep` não chega ao `pg_terminate_backend`, cujo `ERROR` por falta de `pg_signal_backend` abortaria o lote inteiro. A violação continua fechando o portão, mas por classificação, não por erro do lote.
    - **Erro no lote:** se o lote ainda assim falhar com erro, a varredura é falha (portão fechado). Não se repete órfão por órfão nessa varredura; a próxima varredura tenta de novo.
    - **Lote numa varredura em falha (explicitado na v3.6.17, V3616-06):** o lote de término **roda mesmo quando a varredura já foi classificada como falha** por linha de outra role, `disabled` ou `state` nulo persistente, desde que a consulta tenha respondido. Ele termina os órfãos da própria role com `age ≥ A_t`. A falha continua mantendo o portão fechado. Se a falha for da própria consulta (erro, estouro de prazo, conexão perdida), não há linhas e não há lote.
  - **Resultado da varredura (v3.6.13, V3612-02):**
    - **Sucesso:** a consulta respondeu, com ou sem linhas de órfão; nenhuma linha era `disabled`, de outra role ou de `state` nulo persistente depois das amostras (v3.6.15); o autoteste do boot passou, inclusive o de atividade visível; e toda conexão do protocolo do próprio processo tem `track_activities = on`, conferido na abertura. Só assim "nenhuma linha" vale como ausência de órfão visível (v3.6.14, V3613-01).
    - **Falha:** CA (criação de conexão) ou `query_timeout` estourado, erro na consulta, linha `disabled`, linha de outra role, linha de `state` nulo persistente (inconclusiva), ou autoteste não aprovado (v3.6.15, V3614-01 e V3614-07).
    - **Inconclusivo = falha:** todo resultado inconclusivo é tratado como falha. O portão fica fechado, ou fecha se estiver aberto, até uma varredura posterior conclusiva e sem órfão (v3.6.15).
    - **Efeito da falha:** fecha o portão de trabalho novo (log `worker.sweep_failed`, no máximo uma vez por minuto) e **nunca** é lida como ausência de órfãos.
    - **Reabertura:** só depois de uma varredura **posterior com sucesso** que não encontre órfão, e com as demais condições do portão atendidas; até lá, a tentativa se repete a cada P_sw.
  - **Janela de boot (v3.6.13, V3612-02; delimitada na v3.6.14, V3613-09):** vai do início do processo até boot + QT/1000.
    - **Regra:** o portão fica fechado durante toda a janela. Depois dela, só abre com uma varredura com sucesso, feita depois da janela, que não encontre órfão.
    - **O que a regra "qualquer idade" faz de fato:** durante a janela, qualquer sessão `tfp1:` em `SyncRep` é tratada como órfão, de qualquer idade. Esta regra **não acrescenta cobertura própria**. O portão já não abre antes do fim da janela, e a reabertura segue a regra normal. Na prática, a janela é **esperar QT e então exigir uma varredura com sucesso**.
    - **Garantia precisa:** cobre os órfãos com `query_start` **anterior ao boot**, inclusive os de menos de QT de idade no boot (reinício rápido). No fim da janela eles já têm mais de QT, caem na regra normal e mantêm o portão fechado até serem terminados.
    - **Fora da garantia da janela:** um órfão criado por uma instância que morre **durante ou depois** da janela fica só na regra de regime. É invisível como órfão por até QT + P_sw (≈ 70 s), é terminado no prazo T_sw da seção Limites, **nas condições dela** (v3.6.17, V3616-04), e nenhum reinício desta instância o multiplica.
    - **Custo:** todo boot espera pelo menos QT (35 s) antes do primeiro claim, além da sonda.
  - **Hipótese:** o nome do evento de espera (`IPC`/`SyncRep`) vem da documentação do PostgreSQL 14 e 16 e de relatos para as versões 10 a 16 (dedução; homologação).
- **Limites (recontados na v3.6.12, V3611-01; todos são hipótese até a homologação):**
  - **Duração da contenção:** **B_c = CA + 2·W + 2·LT** depois de t_e, isto é, 5 + 10 + 10 = **25 s** com os defaults.
  - **Desde o envio do `COMMIT`, com o processo vivo:**
    - unidades com QT: **QT + B_c = 35 + 25 = 60 s**;
    - batimentos: **QT_HB + B_c = 12 + 25 = 37 s**;
    - recuperação: **12 + 25 = 37 s**;
    - destruição pelo timer de SF: até h + SF + B_c (125 s).
  - **Cancelamento com efeito no passo 3:** o processo é liberado até t_e + CA + W, ou seja, **45 s** desde o envio nas unidades com QT.
  - **Socket já fechado:** sem a espera do passo 3, a contenção leva até B_c − W = 20 s depois de t_e; B_c continua como teto (v3.6.13, V3612-06).
  - **Pela varredura de outro worker vivo (recontada na v3.6.13, V3612-02; condições explicitadas na v3.6.17, V3616-04):**
    - **Fórmula geral (limite calculado):** **T_sw ≤ A_t + max(P_sw, D_sw) + D_sw**, desde o envio do `COMMIT`, **desde o PR 2**. A varredura roda em tarefa própria, e a execução seguinte começa P_sw depois do início da anterior, ou ao fim dela, se durar mais.
    - **D_sw (limite calculado):**
      - conexão aberta: D_sw = P_am + LT + W + LT = **4·LT** (20 s com os defaults);
      - conexão recriada: soma CA + LT, e D_sw = **6·LT** (30 s).
    - **Condição necessária para a forma A_t + P_sw + D_sw:** **D_sw ≤ P_sw**, isto é, **LT ≤ 8,75 s com a conexão aberta** e **LT ≤ 5,83 s com ela recriada**. Nenhuma regra R-\* garante isso. Fora dessa faixa, vale a fórmula geral, com 2·D_sw no lugar de P_sw + D_sw.
    - **Com os defaults e sem lacuna de amostragem:** T_sw = 60 + 35 + 20 = **115 s** (≤ 120 s, teto usado desde a v3.6.13) com a conexão aberta, e 60 + 35 + 30 = **125 s** com ela recriada.
    - **Condições, juntas:** essas duas cifras valem só com **todas** estas condições:
      - os defaults, ou um LT dentro da faixa acima;
      - a primeira varredura depois de o órfão passar de A_t o ver, sem lacuna de amostragem;
      - a conexão e o servidor respondendo dentro dos prazos.
    - **Lacuna de amostragem:** cada varredura que não vê o órfão soma max(P_sw, D_sw). Não há teto fixo, só a hipótese de que a lacuna seja rara.
    - **Status:** todos esses números são **limites calculados sob hipótese**, nunca garantia temporal incondicional. A medição é da homologação.
    - **Textos corrigidos:** os que davam "120 s" sem condição (janela de boot, §6.2 (v) e ROADMAP) foram corrigidos na v3.6.17.
  - **Processo morto, uma única réplica:** até o boot do substituto (tempo do orquestrador, fora desta especificação) mais a varredura do boot.
  - **Processo congelado, uma única réplica:** **sem limite** enquanto durar o congelamento (risco residual de vivacidade).
  - **Hipótese de base:** esses números supõem que o CancelRequest e o `pg_terminate_backend` têm efeito sobre um processo em `SyncRepWaitForLSN`. É dedução do código do PostgreSQL feita pela auditoria (o laço de espera verifica `QueryCancelPending` e `ProcDiePending`), **não garantia comprovada** sem homologação.
  - **Números retirados:** os "QT + 3 × W = 50 s" da v3.6.11 estavam subcontados e foram retirados.
- **Corrida residual de pid (v3.6.12, V3611-07):**
  - **CancelRequest:** não tem essa corrida. O postmaster só o entrega se pid e `secretKey` corresponderem a um processo filho vivo, e a chave é sorteada por processo (dedução do código do PostgreSQL).
  - **Verificação e término por SQL:** **reduzem a janela a microssegundos, mas não a eliminam.** `pg_stat_activity` é uma foto tirada no início da consulta, e `pg_terminate_backend` valida o processo e só depois envia o sinal. Se, nesse intervalo, o processo terminar e o sistema operacional reutilizar o pid para outra sessão do servidor, o sinal pode atingi-la.
  - **Registro:** o próprio PostgreSQL reconhece essa corrida (`signalfuncs.c`) e a considera improvável. A especificação a registra como **risco residual**, sem afirmar que o predicado a elimina. O efeito seria encerrar uma sessão alheia que a role do worker tem privilégio de encerrar; não haveria escrita sem posse.
- **Falha segura e cota de órfãos (reescritas na v3.6.12, V3611-04):**
  - **Canais:** cada atividade do processo que envia `COMMIT` do protocolo é um **canal**:
    1. a unidade do job em curso: claim, liberação imediata do claim, unidades de dados e revogações; no PR 2, também a recuperação, que roda no mesmo laço, serial com o job;
    2. o heartbeat, na conexão dedicada, com um batimento por vez;
    3. a tarefa de devolução graceful, no máximo uma por processo: uma única vaga, sem segunda tarefa concorrente ou em sequência; outro job que precise dela fica para a recuperação (v3.6.13, V3612-09);
    4. a liberação adiada: **vaga única com transbordo para a recuperação** (v3.6.14, V3613-05; substitui a serialização pela pausa da v3.6.13, V3612-03, que suspendia os claims por pelo menos 65 s depois de todo claim desconhecido). Se a sonda retomar os claims e um novo claim tiver `COMMIT` desconhecido com a vaga ocupada, **não** se cria segunda liberação adiada, nem concorrente nem em sequência: esse job fica para a devolução durável da recuperação (log `job.deferred_slot_busy`). A liberação adiada não é garantia (§5), e a devolução durável já cobre esse caso;
    5. a sonda;
    6. a partir do PR 3, o laço de manutenção (recuperação, liberação de órfãs e schedules, em série).
  - **Regra do canal:** um canal com órfão não confirmado **não envia outro `COMMIT`** até a contenção confirmar. O heartbeat bloqueado deixa de renovar, e o auto-fence age por SF. A unidade do job bloqueada falha como resultado desconhecido.
  - **Cota:** daí **no máximo 5 órfãos por processo no PR 2, e 6 a partir do PR 3**, em qualquer instante e por qualquer tempo.
  - **Portão de trabalho novo:** claim, sonda e recuperação (e, a partir do PR 3, os passos da manutenção) só começam se o conjunto de órfãos não confirmados do processo estiver vazio, se a janela de boot já tiver passado **e** se a última varredura tiver **terminado com sucesso** sem encontrar órfão `SyncRep`. Uma varredura que falhou, ou a falta de qualquer varredura, mantém o portão **fechado** (v3.6.13, V3612-02). Com o portão fechado, o processo só termina o trabalho já começado, sempre sujeito à regra do canal, e só faz consultas sem escrita: varredura e contenção.
  - **Saída:** se o conjunto do próprio processo continuar não vazio por mais que TTL + G, o worker registra `worker.orphan_unresolved` (identidades, sem dados pessoais) e encerra pelo caminho do SIGTERM, com código 1.
  - **Reinício (completado na v3.6.13, V3612-02):** o processo novo começa em pausa e com o portão fechado (abaixo). Os órfãos do processo anterior aparecem na varredura e, enquanto existirem, o processo novo **não escreve nada**.
    - **Órfão com menos de QT no boot** (reinício rápido): a regra da janela de boot o detecta, porque toda sessão `tfp1:` em `SyncRep` vista na janela fecha o portão; no fim da janela, o órfão já tem mais de QT e cai na regra normal.
    - **Varredura que falha:** o portão continua fechado.
    - **Efeito:** os reinícios não acumulam órfãos. Há no máximo 5 (6 a partir do PR 3) por instância que tenha aberto o portão, e uma instância só o abre depois da janela, com uma varredura com sucesso que não encontrou órfão.
    - **Argumento auxiliar (dedução):** uma sonda confirmada sem aviso implica que a réplica confirmou um LSN maior; isso libera todos os `COMMIT` anteriores na mesma fila de `synchronous_commit` (`SyncRepReleaseWaiters`) e limita o dano se algum órfão escapar da varredura.
  - **Encerramento (§9):** o caminho normal espera as contenções em curso até o timer e sai com código 1 se o conjunto não estiver vazio.
  - **Escopo:** a afirmação da v3.6.11 ("no máximo uma por conexão em uso") ignorava as atividades concorrentes e os reinícios, e foi substituída por esta cota.
  - **Contadores (inalterado):** a contenção **não** escreve em `jobs` nem incrementa `attempts` ou `prestart_returns`. A unidade segue o seu tratamento de resultado desconhecido; por exemplo, claim → liberação do claim, que incrementa `prestart_returns` **uma** vez, como em qualquer devolução antes do início. A contenção não gera devolução adicional.
- **Pausa de reivindicação (v3.6.10; sonda corrigida na v3.6.11, V3610-02; boot, saída, falhas e logs na v3.6.12, V3611-04 e V3611-09):**
  - **Entrada:**
    - no **boot**: o processo sempre começa em pausa;
    - depois de qualquer `COMMIT` do protocolo com resultado desconhecido;
    - enquanto o portão de trabalho novo estiver fechado;
    - depois de falha na fase de abertura de uma unidade dos grupos 2 ou 4, ou de três falhas consecutivas do grupo 3 na abertura do claim (§3.4, "Grupos da fase de abertura"; motivos `unit_open_permanent`, `unit_open_unclassified` e `unit_open_repeated`; v3.6.18, D-3). É o mesmo mecanismo de pausa; não há uma segunda pausa.
  - **Logs da pausa:** a entrada registra `worker.claim_pause` (com o motivo, a geração `generation` e `renewed`, verdadeiro quando a pausa já estava ativa; v3.6.18). A entrada com a pausa inativa sempre gera o evento; as entradas com a pausa já ativa (`renewed = true`) geram **no máximo um evento por minuto por motivo**, com a geração mais recente e o número de entradas suprimidas. O incremento de `G_p` acontece em toda entrada, com evento ou não (v3.6.19, V3618-16); e cada 5 minutos de pausa registram `worker.claim_pause_ongoing`. A pausa sem fim, quando a réplica não volta, é intencional e fica visível nesses logs; o alerta é do PR 6.
  - **Saída:** quando, nesta ordem:
    1. a última varredura terminou **com sucesso** e não encontrou órfão `SyncRep`, depois da janela de boot (v3.6.13, V3612-02);
    2. o conjunto de órfãos do processo está vazio;
    3. uma **sonda** que capturou a geração vigente recebe a classificação (a), e a geração não mudou até a avaliação (abaixo, "Geração da pausa"; v3.6.18, F1). A v3.6.17 dizia "posterior ao último desconhecido", sem definir como os instantes eram comparados.

    A condição "não há liberação adiada pendente", da v3.6.13 (V3612-03), foi **retirada** na v3.6.14 (V3613-05): a vaga única com transbordo do canal 4 impede a segunda liberação adiada sem prolongar a pausa. A condição "nenhuma tarefa graceful", da v3.6.12, já tinha sido retirada pelo V3612-09.

    A saída registra `worker.claim_resume`, com `generation`.
  - **Geração da pausa (v3.6.18, F1):**
    - **Contador:** o processo mantém em memória um inteiro monotônico, `G_p`, que vale 1 no boot (o processo começa em pausa). Todo evento de entrada, de qualquer motivo e **inclusive com a pausa já ativa**, incrementa `G_p` **no mesmo bloco síncrono** que registra o motivo. A emissão de `worker.claim_pause` (com `renewed = true` se a pausa já estava ativa) segue o limite de frequência dos logs da pausa (acima): **o incremento de `G_p` acontece sempre; o evento pode ser suprimido** (corrigido na v3.6.20, V3619-03).
    - **Uma sonda por vez:** há no máximo uma sonda em voo por processo. Se a anterior ainda não terminou quando chega o intervalo, a próxima não começa. O pior caso de uma sonda (CA + 8 × QT) passa de HB, e sem esta regra duas sondas poderiam ficar em voo.
    - **Captura:** a sonda guarda `g = G_p` no bloco síncrono imediatamente anterior ao pedido de conexão, **no mesmo bloco síncrono em que chama `pool.connect()`**, sem continuação assíncrona entre a leitura de `G_p` e a chamada (S6; precisado na v3.6.22, V3621-06), e grava `g` em `worker_commit_probe.pause_generation`, como evidência persistente.
    - **Saída:** quando o `COMMIT` da sonda recebe a classificação (a), o worker avalia, **num único bloco síncrono, sem `await` entre a leitura e a mudança de estado**, se `g === G_p` e se as condições 1 e 2 da saída valem. Se valerem, o processo sai da pausa e emite `worker.claim_resume` com `generation = g`. Se não, a pausa continua, o worker emite `worker.claim_resume_stale` (nível info, no máximo um por minuto), e a próxima sonda segue o intervalo. **Nenhuma comparação de instantes decide a saída.**
    - **Verificação (v3.6.19, V3618-01):** o controlador da pausa expõe dois pontos de injeção **só de teste** (o gancho `onRfqListenerInstall` é do envoltório, não do controlador; ver "Lista de teste"): `onProbeClassified`, no mesmo bloco síncrono que recebe a classificação (a), antes da avaliação, e `onProbeConnectRequested`, logo depois da captura e antes do pedido de conexão. O TPG4 usa o primeiro para agendar, por microtarefa, um gatilho que chama **de forma síncrona** a função de entrada do controlador, sem banco nem proxy, entre a conferência e a mudança de estado (detecta `await` e `.then` indevidos; `process.nextTick`, `setImmediate` e temporizadores ficam para a S6). O TPG5 começa com o pool do protocolo sem conexão ociosa e provoca uma entrada quando o proxy observa a conexão TCP nova da sonda, retida e liberada antes de CA; exige evidência positiva da conclusão da sonda (detecta a captura tardia). Revisto na v3.6.20 (V3619-01 e V3619-02). A S6 proíbe, estaticamente, continuação assíncrona no bloco de saída. O TPG1 detecta só a ausência de conferência da geração.
    - **Entre workers:** a pausa e `G_p` são por processo, e a linha de `worker_commit_probe` é exclusiva do `worker_id` (único por processo). Não existe estado de pausa compartilhado nem disputa entre workers; o único lock envolvido é o da linha do próprio `worker_id`, fora da ordem de locks dos jobs.
  - **Sonda:** `BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout=<LT>; SET LOCAL statement_timeout=<ST>; SET LOCAL idle_in_transaction_session_timeout=<IT>; INSERT INTO worker_commit_probe (worker_id, probed_at, pause_generation) VALUES ($w, clock_timestamp(), $g) ON CONFLICT (worker_id) DO UPDATE SET probed_at = EXCLUDED.probed_at, pause_generation = EXCLUDED.pause_generation; COMMIT;` (`$g`, a geração capturada; v3.6.18, F1), com aquisição CA e `query_timeout` QT em cada consulta.
    - **Linha por instância:** o `worker_id` é único por processo, então duas instâncias nunca disputam a mesma linha. O `lock_timeout` limita a espera atrás de uma sonda órfã da mesma instância, que a regra do canal já evita.
    - **Espera da réplica:** o `INSERT` ou `UPDATE` grava WAL, e o `COMMIT` da sonda espera a réplica síncrona como os das unidades (dedução; a tabela não é `UNLOGGED`).
    - **Frequência:** a sonda roda a cada HB, com o intervalo dobrando até TTL, e só com o portão aberto.
    - **Intervalo global (v3.6.18, F2):** o intervalo da sonda é um único estado do processo, **independente do motivo** da entrada. Dentro de uma pausa, segue a regra acima. A saída da pausa **não** reinicia o intervalo: ele volta a HB só depois de o processo ficar **fora da pausa por TTL contínuo**, sem nova entrada. Uma entrada nesse período retoma o intervalo dobrado de onde ele estava. **Termos (v3.6.19, V3618-09):** *intervalo entre sondas* é o tempo entre o fim de uma sonda e o início da seguinte, dentro de uma pausa; *entrada* é qualquer evento de entrada (incrementa `G_p`); *saída válida* é a que cumpre as três condições, com a geração vigente; *permanência contínua fora da pausa* é o tempo desde a última saída válida sem nenhuma entrada; o intervalo volta a HB só quando essa permanência chega a TTL. Assim, entradas sucessivas por qualquer combinação de motivos espaçam as sondas em HB, 2·HB, 4·HB, até TTL. Num período T de oscilação contínua, há no máximo ⌈log₂(TTL/HB)⌉ + ⌈T/TTL⌉ saídas válidas (as primeiras enquanto o intervalo cresce, depois no máximo uma por TTL). Cada saída permite claims até a entrada seguinte, mas os claims são sequenciais por processo, e o primeiro `COMMIT` desconhecido ou falha de abertura dos grupos 2 ou 4 depois dela é nova entrada. Nenhum parâmetro novo; a matriz V1–V13 não muda. A regra da proposta anterior, que só não reiniciava o intervalo com o mesmo motivo, permitia um ciclo com período de cerca de HB alternando motivos.
  - **Falha da sonda:**
    - (a'), (c), `55P03`, `57014` ou CA estourado → resultado conhecido; a pausa continua, e a próxima sonda roda no intervalo seguinte;
    - resultado desconhecido → contenção (canal 5) e portão fechado até ela confirmar;
    - falha na fase de abertura da sonda → o grupo correspondente (§3.4); a pausa continua, e uma falha dos grupos 2 ou 4 é nova entrada, que incrementa a geração (v3.6.18).
  - **Justificativa:** com a réplica síncrona fora, todo `COMMIT` ficaria em espera. Sem a pausa, cada claim viraria uma devolução antes do início, e o contador levaria jobs a `dead` em massa em seis ciclos. Começar em pausa impede que cada reinício durante a indisponibilidade consuma uma devolução antes do início (V3611-04).
  - **Durante a pausa:** heartbeats, revogações, liberações e devoluções do trabalho já começado continuam, sujeitos à regra do canal. A varredura continua, e a recuperação também, mas só com o portão aberto. Falhas de abertura nessas unidades seguem os grupos da §3.4; a pausa não grava em `jobs`, nenhuma falha de abertura altera `attempts`, e nenhuma autoriza handler (v3.6.18, D-3).
  - **Resíduo aceito (v3.6.18, F6; P3):** numa oscilação persistente que inclua `COMMIT` desconhecido, o intervalo global limita as saídas válidas (no máximo ⌈log₂(TTL/HB)⌉ + ⌈T/TTL⌉ num período T; v3.6.19, V3618-09), e cada saída pode custar no máximo uma devolução antes do início de algum job. Isso fica dentro do limite de 5 devoluções por job, que existe para esse fim.
  - **Limpeza da tabela sentinela:** fica uma linha por instância em `worker_commit_probe`. A partir do PR 3, a manutenção apaga as linhas com `probed_at` mais antigo que 7 dias; até lá, o volume é desprezível (uma linha por início de processo).
- **`synchronous_commit` fixado por `SET LOCAL` (v3.6.11, V3610-07; forma corrigida na v3.6.12, V3611-08):** no boot, o worker lê `current_setting('synchronous_commit')` (que já reflete role, banco e servidor) e exige `on` ou `remote_apply` (fora disso: violação de configuração, saída 1); toda transação do protocolo envia `SET LOCAL synchronous_commit=<sc>`, para que uma alteração posterior de role ou banco não mude o nível usado. **`SET` não aceita parâmetro** (nem `$1` do protocolo estendido nem numa consulta simples, que não tem parâmetros; dedução da gramática do PostgreSQL): `<sc>` é **texto interpolado de uma lista fechada**, exatamente `on` ou `remote_apply`, o valor validado no boot e nunca texto externo, como os demais `SET LOCAL` dos blocos, que usam literais dos parâmetros já validados. Alternativa equivalente, se a implementação preferir parâmetro: `SELECT set_config('synchronous_commit', $1, true)`.
- **Ordens de eventos** na seção 11.25 (substituem as das 11.23 e 11.24). **Configuração exigida** no DEPLOYMENT. **Testes:** TY3 (i), (j-ci), (j), (k), (l) e (m).

- **Por que IT = HBQ no heartbeat, e não o parâmetro IT (V364-01):** a transação do batimento tem uma instrução; entre a resposta do `UPDATE` e o `COMMIT` só há o tempo do cliente. Com HBQ, o batimento inteiro segura a linha do job no servidor por no máximo 2 × HBQ (instrução + ociosidade), o que fica abaixo de 2 × HB por R-HBT e mantém o limite da §6.2 implicado pelas regras existentes, sem regra nova. Com o parâmetro IT (30 s) o limite dependeria de uma relação que nenhuma regra valida. **Limite:** com HBQ configurado muito baixo (R-HBT permite a partir de HBL + 1 ms), uma pausa do laço de eventos do worker entre a resposta do `UPDATE` e o envio do `COMMIT` pode encerrar a sessão (`25P03`); é falha de batimento (vivacidade), tratada como abaixo.
- **Rollback e reconexão (V364-03):** qualquer erro numa **instrução do corpo** de uma unidade termina a transação com `ROLLBACK` no cliente (`withTransaction`, PR 2). **Na fase de abertura**, a conexão é destruída sem `ROLLBACK` (v3.6.18, §3.4, "Fase de abertura"). Se o `ROLLBACK` falhar, se a conexão tiver sido encerrada ou se o resultado for desconhecido, a conexão é **descartada** (`release(true)` no pool; na conexão dedicada, `end()` e uma conexão nova para o batimento seguinte) e nunca volta a ser usada com uma transação abortada (que devolveria `25P02` a todas as instruções seguintes).
- **Erro assíncrono da conexão (V364-05):** o servidor pode encerrar a sessão enquanto o cliente está ocioso dentro da transação (`25P03`, por IT) ou por outro motivo (`57P01`, perda de rede). No `pg` 8.23.1, sem consulta ativa, isso chega como evento `'error'` do `Client` (`node_modules/pg/lib/client.js:416–433`), e o `pg-pool` 3.14.0 remove o seu listener enquanto o cliente está emprestado (`node_modules/pg-pool/index.js:344`). **Regra:** toda conexão usada numa unidade do protocolo, e a conexão dedicada do heartbeat, tem um listener `'error'` próprio enquanto está emprestada; o listener registra o SQLSTATE, marca a conexão como inutilizável e impede que o evento sem tratamento encerre o processo. A instrução seguinte falha com "Client has encountered a connection error and is not queryable", sem SQLSTATE (`client.js:767`); a unidade trata esse caso, o `25P03` recebido numa consulta ativa e a perda de conexão como **resultado desconhecido**: releitura (NV9, acima; v3.6.6, V365-05) e contagem no orçamento da unidade, conforme as tabelas acima. Por unidade (v3.6.6, V365-14): TX2 → TX-F com `error`, sem nova tentativa; TX3 → releitura da seção 3.3; TX-F → nova execução idempotente; revogações → releitura NV9 e nova execução no orçamento; liberação do claim → nova execução direta no orçamento, sem releitura (v3.6.7, V366-01); TX0 e TX1 → a execução única falha (TX0 segue para a TX1; TX1 segue a política de falha do job); métricas da run → nada gravado (nunca lançam, §3.3); heartbeat → falha de batimento; claim → regra do claim na seção 5; recuperação, liberação de órfãs e limpeza legada na manutenção e schedules → o passo é registrado e tenta no ciclo seguinte (seção 9). Se o evento chega com um `COMMIT` pendente, a unidade segue esse tratamento e a conexão entra na contenção, sem o passo (3) (tabela de caminhos acima; v3.6.12, V3611-02). A classificação é conservadora: um `25P03` observado de fato implica `ROLLBACK`, mas o cliente nem sempre distingue esse caso de uma conexão perdida.
- **Erro em conexão ociosa do pool (v3.6.6, V365-15):** fora de uma unidade, uma conexão ociosa no pool do worker que o servidor encerre (`57P01`, reinício, rede) faz o `pg-pool` 3.14.0 removê-la e emitir `'error'` no próprio `Pool` (`node_modules/pg-pool/index.js:56–62`); sem listener, o evento encerra o processo. **Regra (PR 2):** o processo do worker registra `pool.on('error')`, que só registra o evento (SQLSTATE, sem dados da conexão) e não faz nada mais: a conexão já foi descartada pelo `pg-pool`, e a próxima unidade obtém outra. **Onde (v3.6.7, V366-09):** o registro fica no ponto de entrada do worker (`apps/api/src/worker.ts`, ao iniciar), **não** em `apps/api/src/db/pool.ts`, que é compartilhado com a API: a API roda em outro processo (`server.ts`), com a sua própria instância do pool, e não executa `worker.ts`, de modo que nenhum comportamento muda na API. Hoje `db/pool.ts:9` não registra esse listener; o mesmo risco existe na API, que fica fora da S0.2 e não é alterada por esta especificação.
- **Limites finitos no cliente (v3.6.8, V367-02; decisão aprovada; sem variável nova, valores derivados):**
  - **Aquisição de conexão (CA = LT, 5 s):** toda obtenção de conexão do **pool do protocolo** pelo código do protocolo (v3.6.13) (claim, liberação do claim, revogações, recuperação, unidades de dados) tem prazo de LT, aplicado **pelo próprio código do protocolo** (prazo sobre `pool.connect()`), e, desde a v3.6.15 (V3614-07), também pela opção `connectionTimeoutMillis = CA` do pool do protocolo, que cobre a criação de conexão. O argumento anterior, de que essa opção "vale para o pool inteiro e mudaria o comportamento dos handlers", deixou de valer com o pool exclusivo, e o pool de `db/pool.ts` continua sem ela; uma conexão que chegue depois do prazo é devolvida ao pool sem uso. Estourado o prazo, nada foi enviado ao banco: o resultado é **conhecido** (não executou); o claim tenta no ciclo seguinte; a liberação do claim e as revogações contam uma execução no orçamento; a recuperação tenta no ciclo seguinte. A conexão dedicada do heartbeat continua com tempo de conexão HBQ (v3.6.5).
  - **Limite por consulta (QT = ST + LT, 35 s; recuperação: 10 s + 2 s = 12 s, das constantes):** toda consulta (inclusive `BEGIN`, `SET LOCAL` e `COMMIT`) do claim, da liberação do claim, das revogações, da sonda e da recuperação usa `query_timeout` **por consulta** (nos batimentos, QT_HB, abaixo; v3.6.12) (`node_modules/pg/lib/client.js:702`, `config.query_timeout`), nunca no `Pool` nem na conexão. QT > ST para que, com o servidor respondendo, o servidor cancele primeiro (`57014`, resultado conhecido); o limite do cliente só atua quando o servidor ou a rede não respondem. **Estourado:** o `pg` não cancela a consulta no servidor; a conexão é **destruída** (`release(true)`) e nunca reutilizada, e o resultado é **desconhecido**. No servidor, uma instrução comum termina em até ST e a sessão é encerrada ao perceber o socket fechado ou por IT; **o `COMMIT` é exceção** (ST não se aplica a ele, e a desconexão não interrompe a espera de replicação síncrona): por isso o estouro de QT num `COMMIT` abre a **contenção do `COMMIT` pendente** (acima; v3.6.11, V3610-01; v3.6.12, V3611-02).
  - **Tratamento do resultado desconhecido** (sem `ROLLBACK` na mesma conexão, V368-11): claim → se o `COMMIT` não chegou a ser enviado, não há nada a fazer (a transação não pode confirmar); se foi enviado, liberação do claim; liberação do claim → nova execução direta (V366-01); revogações → releitura NV9 (válida aqui: a versão visível ainda satisfaz o filtro de token, e o `SELECT … FOR UPDATE` filtrado espera a transação anterior); recuperação → ciclo seguinte; batimento → falha de batimento; sonda → pausa continua; em todos, se o `COMMIT` tinha sido enviado, contenção (v3.6.12).
  - **Pior caso no cliente por execução**, com o servidor sem responder até QT em cada ida: CA + n × QT, com n da contagem de idas acima (v3.6.11): claim 5 + 7 × 35 = **250 s**; liberação do claim, devolução antes do início e revogações 5 + 9 × 35 = **320 s** (355 s com a evidência); recuperação 5 + 10 × 12 = 125 s; sonda 5 + 8 × 35 = 285 s (v3.6.13, V3612-07); com CC, +35 s (+12 s na recuperação); com as instruções agrupadas, claim 110 s e liberação 145 s (180 s com a evidência); na prática a primeira ida que estoura encerra a execução e, se for o `COMMIT`, abre a contenção, que leva até B_c = CA + 2·W + 2·LT = 25 s depois de t_e (QT + B_c = 60 s desde o envio do `COMMIT`, hipótese; a v3.6.11 dizia "+ até 3 × W = 15 s", conta errada; v3.6.12, V3611-01). **Batimento:** HBQ (conexão) + 8 × QT_HB = 10 + 96 = 106 s no pior caso do cliente, mas o timer de SF destrói a conexão dedicada em h + SF. **Por orçamento:** a liberação imediata e as revogações têm 3 execuções e pausas de 1 s e 2 s, ou até 3 × 320 + 3 = 963 s no pior caso do cliente (1068 s com a evidência); a devolução por liberação graceful repetida tem o prazo da tabela da §3.4 (V3610-11). Esses valores supõem o servidor sem responder em cada ida; com ele respondendo, o tempo é dominado pelas esperas de lock (até LT por execução) e pelo `COMMIT` (até QT + B_c, hipótese).
  - **Batimentos no PR 2 (v3.6.9, V368-05; regulares desde a v3.6.12, V3611-02, decisão aprovada):** cada consulta de **todo** batimento, inicial e regular, usa `query_timeout` **QT_HB = HBQ + HBL** (12 s com os defaults; maior que HBQ, para que o servidor cancele primeiro; é o QT_SB das versões anteriores, que passa a valer também nos batimentos regulares). A conexão dedicada é aberta com prazo de HBQ (a aquisição do batimento), e o timer de SF destrói a conexão dedicada em h + SF mesmo com batimento em voo. Esse aborto por SF vale para **todo** batimento a partir do PR 2 (mudança adicional, justificada: sem ele, um batimento preso sem limite no cliente impediria o auto-fence de liberar a conexão). O estouro de QT_HB num `COMMIT` abre a contenção e conta como falha de batimento; com órfão do heartbeat não confirmado, o canal do heartbeat não envia novo `COMMIT` (cota de órfãos, acima). IT do batimento continua HBQ (tabela acima). A F-15 deixa de decidir o `query_timeout` do heartbeat, decidido aqui, e continua com o encerramento das conexões (§9).
  - **Conexões abandonadas (v3.6.9, V368-11):** uma aquisição desistida pelo prazo do código continua na fila do `pg-pool` e, quando atendida, é devolvida sem uso. Com `connectionTimeoutMillis` no pool do protocolo (v3.6.15), o próprio `pg-pool` retira da fila o pedido que estoura (`index.js:222`), e o prazo do código passa a ser redundante nesse caso (texto corrigido na v3.6.16, V3615-07); uma conexão nova em criação ocupa uma vaga do pool do protocolo (máximo 8 no PR 2 e 10 a partir do PR 3, v3.6.14) por no máximo **CA + LT** (criação mais consulta de inicialização; corrigido na v3.6.17, V3616-09), porque o pool do protocolo usa `connectionTimeoutMillis = CA` desde a v3.6.15 (V3614-07) e a consulta de inicialização tem `query_timeout` LT. Até a v3.6.14, a criação não tinha prazo (`pg-pool` 3.14.0, `index.js:250`) e podia ocupar a vaga até o sistema operacional desistir do TCP. A decisão sobre limitar a criação de conexões, antes registrada para o PR 2, foi tomada. Os valores são finitos e não dependem de TTL; a segurança continua vindo do lock e do CAS. Com o servidor respondendo, o tempo é dominado pelas esperas de lock (até LT por execução).
  - **Keepalive** de TCP pode ser ligado para detectar antes uma conexão morta, mas **não substitui** nenhum desses limites e não entra em nenhuma garantia.
  - **Heartbeat:** `query_timeout` QT_HB em todas as consultas, desde o PR 2 (v3.6.12, V3611-02; até a v3.6.11, decisão da F-15 para o PR 3).
- **Premissa operacional sobre failover (v3.6.8, V367-12):** a especificação supõe que **nenhum failover perde transações já confirmadas** para o cliente (por exemplo, promoção de réplica assíncrona com perda, ou `synchronous_commit` local com failover). Se isso ocorrer, um claim ou uma revogação confirmados podem desaparecer no novo primário: a posse que o worker acredita ter pode não existir, outro worker pode reivindicar o job, e a execução sem posse e a execução dupla deixam de estar excluídas. Fora do escopo da S0.2; registrado como premissa (DEPLOYMENT).
- **Por quê (decisão da v3.6.4):** um padrão de sessão no pool do worker atingiria os handlers fora do protocolo, cujas instruções (por exemplo, o `DELETE` do `jobs.cleanup` e as agregações do `market.aggregate`) não têm duração medida; parâmetros de sessão também não valem sob PgBouncer em modo transação; `SET LOCAL` vale com qualquer padrão do servidor (o CI usa `postgres:16`, sem timeout) e é o padrão que a TX1–TX3 já seguem. **Não há parâmetro novo nem regra de parâmetro nova** (R-*, C*; a matriz V1–V13 não muda); as regras novas da v3.6.5 à v3.6.10 são de desenho (listener, batimento único, claim confirmado, liberação do claim), não de parâmetro (V365-14). As unidades usam LT, ST, IT, HBL e HBQ, e R-LT (LT < ST) garante que uma espera por lock termina com `55P03` antes do `57014`. As constantes de 2 s e 10 s da recuperação não são configuráveis e não entram na tabela de parâmetros. CC (`client_connection_check_interval`, parâmetro do PR 2) segue o mesmo padrão por transação; as unidades em que ele é aplicado são definidas no PR 2 (V364-14). **Alternativas descartadas:** padrão de sessão no pool do worker; configuração no banco ou no role (depende do ambiente e atingiria todos os handlers); só `query_timeout` do cliente (não cancela a instrução no servidor nem libera locks); manter unidades só com LT (instruções sem limite no servidor e premissa do `57014` contável perdida); pool separado para o protocolo **como meio de aplicar timeouts** (dobra conexões e tem a mesma limitação sob PgBouncer). A v3.6.13 adota um pool exclusivo do protocolo por **outro motivo**: identificar as sessões do protocolo para a varredura (V3612-01). Os timeouts continuam por `SET LOCAL`, sem padrão de sessão.; claim e heartbeat em autocommit com parâmetros de sessão na conexão dedicada (contraria a regra de nenhum padrão de sessão e não vale sob PgBouncer).
- **Consequências:** (i) com ST valendo na TX-F e nas revogações, um `57014` nelas vem de ST ou de cancelamento, e a justificativa NA-12 (acima, na lista de erros) mantém a premissa; (ii) cada instrução da TX-F e da liberação tem teto de ST no servidor, **exceto o `COMMIT`**, que ST não limita (limite pela contenção, hipótese; v3.6.12, V3611-05); o prazo nominal do encerramento (seção 9) continua nominal, e o limite rígido continua sendo o timer; (iii) **as garantias temporais foram revistas por unidade na §6.2 (v3.6.5, V364-01):** C1, C2, C3 e R-SG continuam com o mesmo enunciado; C1 cobre as unidades com ST e IT, e o heartbeat, o claim e a recuperação têm limites próprios, implicados pelas regras existentes; o `jobs.cleanup` só apaga jobs `succeeded`/`dead`; (iv) claim e heartbeat passam a ter `BEGIN`/`COMMIT` explícitos: **idas ao banco (contagem precisada na v3.6.8, V367-10; recontada na v3.6.10 e na v3.6.11, com o `SET LOCAL synchronous_commit`):** o `BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE` da v3.6.18 é a mesma ida do `BEGIN`, e as contagens não mudam; conta-se cada ida sequencial aguardada pelo cliente, qualquer que seja o protocolo (o `pg` envia consultas sem parâmetros pelo protocolo simples e as parametrizadas pelo estendido; cada uma é uma ida). Por execução, com cada instrução enviada separadamente: **claim 7** (`BEGIN`, 4 `SET LOCAL`, `UPDATE`, `COMMIT`; antes da S0.2, 1), **heartbeat e batimento inicial 8** (`BEGIN`, 5 `SET LOCAL`, `UPDATE`, `COMMIT`), **liberação do claim e devolução antes do início 9** (`BEGIN`, 5 `SET LOCAL`, `SELECT`, `UPDATE`, `COMMIT`; **10** com a evidência; **8** com `ROLLBACK` imediato), **revogações 9**, **recuperação 10** (`BEGIN`, 5 `SET LOCAL`, (R-a), (R-b), `INSERT` da evidência quando houver, `COMMIT`), **sonda 8** (`BEGIN`, 5 `SET LOCAL`, `INSERT`, `COMMIT`; corrigido na v3.6.13, V3612-07); **+1 em cada unidade em que o PR 2 aplicar o `SET LOCAL` de CC**; a contenção de um órfão soma duas conexões (cancelamento e verificação) e até duas consultas (v3.6.12); cada conexão do protocolo, ao abrir, faz uma consulta de inicialização (identidade), fora da contagem por execução; a varredura é uma consulta por ciclo. Com `BEGIN` e os `SET LOCAL` numa única consulta simples: claim 3, heartbeat 3, liberação do claim, devolução e revogações 4 (5 com a evidência), recuperação 4 ou 5, sonda 3; custo não medido (V364-06; V365-02; V367-10; V368-11); (v) o lock do claim e o do heartbeat passam a ser mantidos até o `COMMIT`, não até o fim da instrução (§2.2.3; V364-02).
- **Fora da F-08:** o `query_timeout` do cliente no heartbeat, para rede caída (o `statement_timeout` do servidor não responde sem rede), deixado para a **F-15** pela v3.6.4 (V364-07), foi **decidido na v3.6.12** (QT_HB desde o PR 2, V3611-02); o auto-fence por SF continua limitando, pelo tempo, o período sem renovação confirmada.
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
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults; ST e IT desde a v3.6.4, F-08)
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
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- ST, IT (defaults; ST na v3.6.4, F-08; IT na v3.6.5, V364-01)
-- v3.6.8 (V367-01): um único carimbo de tempo para locked_at e claimed_at; locked_at = claimed_at marca "execução não iniciada"
UPDATE jobs j SET status='running', attempts=j.attempts+1, locked_by=$worker,
       locked_at=c.ts, claimed_at=c.ts,
       lease_token=gen_random_uuid(), lease_expires_at=c.ts+make_interval(secs=>$ttl)
  FROM (SELECT clock_timestamp() AS ts) c
 WHERE j.id=(SELECT id FROM jobs WHERE status='queued' AND run_at<=now() ORDER BY run_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
   AND j.status='queued'
RETURNING j.id, j.type, j.payload::text AS payload_text, j.attempts, j.max_attempts, j.lease_token, j.lease_expires_at;   -- v3.6.9 (V368-03): texto, sem JSON.parse pelo pg; interpretado só depois do batimento inicial
COMMIT;   -- o handler só começa depois deste COMMIT confirmado (v3.6.5, V364-15)

-- liberação do claim: só quando o COMMIT acima tem resultado desconhecido; conexão nova (v3.6.6, V365-01)
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults)
SELECT status, lease_token FROM jobs WHERE id=$1 FOR UPDATE;   -- SÓ pelo id: espera (até LT) a transação antiga do claim terminar; 55P03 => nova execução no orçamento
-- se status='running' AND lease_token=$2 (o claim confirmou): DEVOLUÇÃO ANTES DO INÍCIO (v3.6.9, V368-03); o mesmo UPDATE serve à
-- liberação graceful antes do batimento inicial confirmado; $max = 5 (constante), $motivo = causa, $base = 30
UPDATE jobs SET status=CASE WHEN prestart_returns+1 > $max THEN 'dead' ELSE 'queued' END,
       attempts=GREATEST(attempts-1,0),
       prestart_returns=prestart_returns+1, prestart_error=$motivo,
       finished_at=CASE WHEN prestart_returns+1 > $max THEN clock_timestamp() END,
       last_error=CASE WHEN prestart_returns+1 > $max THEN 'limite de devoluções antes do início atingido' ELSE last_error END,
       run_at=CASE WHEN prestart_returns=0 THEN clock_timestamp() ELSE clock_timestamp()+make_interval(secs=>LEAST($base*power(2,prestart_returns-1),21600)) END,
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=$1 AND lease_token=$2 AND status='running'
RETURNING id, status, prestart_returns;
-- v3.6.10 (V369-04): se o RETURNING veio com status='dead' (limite), EVIDÊNCIA DURÁVEL na MESMA transação;
-- v3.6.12 (V3611-11): valores lidos da própria linha, já atualizada, no SQL (claimed_at com microssegundos; nada passa por Date no cliente)
INSERT INTO job_prestart_evidence (job_id, job_type, dedup_key, reason, claim_token, claimed_at, attempts, max_attempts,
       prestart_returns, prestart_error, last_error, job_status_after)
SELECT id, type, dedup_key, 'prestart_limit', $2, claimed_at, attempts, max_attempts, prestart_returns, prestart_error, last_error, status
  FROM jobs WHERE id=$1 AND status='dead' AND lease_token IS NULL   -- v3.6.13 (V3612-11): defesa: só a linha já devolvida
ON CONFLICT (job_id, reason, claim_token) DO NOTHING;
-- caso contrário (o claim não confirmou, ou o job já é de outro): ROLLBACK imediato, sem UPDATE (v3.6.9, V368-08; regra do V367-03; posição corrigida na v3.6.10, V369-05)
COMMIT;

-- heartbeat (conexão dedicada; um batimento por vez); 0 linhas = posse perdida; o primeiro é o batimento inicial, antes do handler (v3.6.8)
-- v3.6.12 (V3611-02): toda consulta de todo batimento (inicial e regulares) com query_timeout QT_HB = HBQ + HBL
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='10s';   -- HBL, HBQ, HBQ (defaults; v3.6.4, F-08; IT = HBQ na v3.6.5, V364-01)
-- v3.6.11 (V3610-03): marca determinística. BATIMENTO INICIAL (antes do handler; também as retentativas dele):
UPDATE jobs SET locked_at=GREATEST(locked_at, claimed_at+interval '1 microsecond'), lease_expires_at=clock_timestamp()+make_interval(secs=>$ttl)
 WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING lease_expires_at;
-- BATIMENTO REGULAR (só depois de o handler começar): locked_at >= claimed_at + 2 µs, mesmo se o relógio do servidor recuar
UPDATE jobs SET locked_at=GREATEST(clock_timestamp(), claimed_at+interval '2 microseconds'), lease_expires_at=clock_timestamp()+make_interval(secs=>$ttl)
 WHERE id=$1 AND lease_token=$2 AND status='running' RETURNING lease_expires_at;
COMMIT;   -- a renovação só vale com este COMMIT confirmado sem aviso; erro => ROLLBACK; desconhecido => conexão destruída sem ROLLBACK (v3.6.10)

-- conclusão / falha / liberação graceful são REVOGAÇÕES: transação própria; o SELECT filtra pelo token ANTES de esperar o lock
-- liberação graceful ANTES do batimento inicial confirmado usa a DEVOLUÇÃO ANTES DO INÍCIO (bloco da liberação do claim, acima), não o terceiro UPDATE (v3.6.9)
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='30s'; SET LOCAL idle_in_transaction_session_timeout='30s';   -- LT, ST, IT (defaults; ST e IT desde a v3.6.4, F-08)
SELECT id FROM jobs WHERE id=$1 AND lease_token=$2 AND status='running' FOR UPDATE;   -- 0 linhas => posse perdida (seção 5.1)
-- um dos UPDATE abaixo; COMMIT (o SET LOCAL statement_timeout=0 da v3.6.9 foi revertido na v3.6.10, V369-01)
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
- **`COMMIT` do claim com resultado desconhecido (v3.6.6, V365-01; substitui a releitura sem lock da v3.6.5; revisto na v3.6.7, V366-01, V366-04, V366-05, V366-08 e V366-10):** o handler **não** executa. O worker abre uma conexão nova e faz a **liberação do claim** (bloco acima), uma transação própria com LT, ST e IT: o `SELECT … FOR UPDATE` **só pelo `id`** espera, até LT, que a transação antiga do claim termine. Isso é necessário porque, enquanto ela não termina, a versão visível da linha ainda é `queued`, e um `SELECT` filtrado pelo token devolveria 0 linhas **sem esperar**, levando o worker a concluir "não confirmou" antes da hora; era a falha da v3.6.5. **Premissa:** semântica documentada do READ COMMITTED (as condições do `WHERE` são avaliadas na versão visível no snapshot; uma linha que casa e está sendo atualizada por transação em andamento faz o `FOR UPDATE` esperar e, depois, reavaliar a versão nova); o EXP-M9 não cobre este cenário e nenhum experimento foi executado (V366-08); a verificação é o TY3 (e3) e (e4) no PR 2. Depois de obter o lock, a transação antiga terminou, e a linha lida é definitiva: `status='running'` com o token do claim → o claim confirmou, e o `UPDATE` com CAS faz a **devolução antes do início** (abaixo: `attempts − 1`, `prestart_returns + 1`, `prestart_error`, `last_error` preservado, backoff a partir da segunda devolução, `dead` com evidência durável no limite; corrigido na v3.6.10, V369-05), como o claim em voo do SIGTERM (seção 9, passo 1); qualquer outro estado → o claim não confirmou (ou o job já é de outro worker), e a transação termina com `ROLLBACK` imediato, sem escrita.
  - **Orçamento** (tabela da §3.4): 3 execuções, pausas de 1 s e 2 s; **no SIGTERM, uma única execução** (seção 9, passo 1; V366-05). `55P03` e `57014` contam. **Resultado desconhecido** de uma execução (por exemplo, a conexão da liberação cai durante a espera ou o `25P03` por IT) leva **direto a uma nova execução**, sem releitura sem lock (V366-01): uma leitura sem lock poderia ver `queued` com a transação antiga ainda pendente e repetir a falha da v3.6.5; o próprio `SELECT … WHERE id FOR UPDATE` é a releitura que decide, e o CAS torna a nova execução idempotente (se a anterior já tinha liberado, a linha está `queued` sem o token e nada é escrito).
  - **Esgotado:** nenhuma escrita a mais; o estado final é o da transação antiga: se ela fizer `ROLLBACK`, o job continua `queued`, sem tentativa consumida; se ela confirmar mais tarde, o job fica `running` sem execução iniciada (`locked_at = claimed_at`) e é devolvido pela liberação adiada ou, de forma durável, pela recuperação, **sem consumir tentativa** (`dead` só pelo limite de devoluções antes do início; v3.6.9) (v3.6.8, V367-01; até a v3.6.7, a recuperação consumia a tentativa e podia terminar `dead` sem execução).
  - **Orçamento × IT (V366-10; revisto na v3.6.8, V367-01 e V367-08; unidades: LT, ST e IT em milissegundos, divididos por 1000 nas somas em segundos):** a transação antiga só segura a linha enquanto não termina. Se o `COMMIT` chegou ao servidor, ela termina em milissegundos (salvo espera de replicação síncrona) e a liberação obtém o lock. Se não chegou, a sessão antiga fica ociosa em transação até o servidor perceber o socket fechado ou até IT, e então faz `ROLLBACK`. Com IT/1000 > 3 × LT/1000 + 3 (30 > 18), a liberação imediata pode se esgotar antes desse `ROLLBACK`, e o desfecho é o correto. **O caso que a v3.6.7 deixava em aberto** (o `COMMIT` chega ao servidor depois de esgotada a liberação imediata: atraso de rede, buffer de proxy ou espera de replicação síncrona, encerrada pela contenção do órfão, v3.6.11; v3.6.12) não é mais risco residual: o job fica `running` sem execução iniciada e é devolvido pela liberação adiada ou pela devolução durável, sem consumir tentativa (`dead` só pelo limite de devoluções antes do início; v3.6.9). Ordens de eventos na seção 11.23.
  - **Segurança:** a liberação nunca escreve sem que o CAS confirme o token e `status='running'`, e o worker nunca executa sem `COMMIT` confirmado.
  - **Custo da exceção ao filtro de token (lista completa na v3.6.7, V366-04):** o `SELECT … WHERE id FOR UPDATE` conflita com **qualquer** lock na linha e, por execução, espera até LT por: (a) a transação antiga do próprio claim (o caso pretendido); (b) se o claim não confirmou e outro worker já assumiu o job: a TX1, a TX2, a TX3, a TX-F e as métricas dele (`FOR KEY SHARE`), o heartbeat dele (`FOR NO KEY UPDATE`, até 2 × HBQ) e as revogações dele (`FOR UPDATE`); (c) o claim de outro worker ainda aberto sobre a mesma linha (`FOR UPDATE`, até ST + IT); (d) a recuperação com a linha travada (até 20 s, constantes da §5.2). Em todos, o desfecho é `55P03` e nova execução no orçamento, ou lock obtido e CAS com 0 linhas quando o job não é do claim; nunca escrita errada. **No sentido inverso (v3.6.8, V367-03):** depois de obter o lock, a liberação segura `FOR UPDATE` até terminar; por isso, quando a linha lida não é do claim (token diferente ou `queued`), a liberação faz **`ROLLBACK` imediatamente**, sem `UPDATE` (regra). Normalmente isso dura milissegundos; se o processo do worker parar entre a resposta do `SELECT` e o `ROLLBACK`, até IT (sessão encerrada por `25P03`) ou até o servidor perceber o socket fechado. Nesse intervalo, NOVO espera: a TX1 dele pode receber `55P03` (409 e política de falha, **tentativa de NOVO consumida**), a TX2, a TX3, a TX-F e as métricas dele consomem o orçamento da unidade, o heartbeat dele recebe `55P03` (falha para o auto-fence) e as revogações dele consomem o orçamento. A **execução órfã** anterior da própria liberação (cuja conexão caiu, TY3 (e6a)) continua na fila de lock do servidor até LT (ou até CC perceber o cliente, se o PR 2 aplicar CC nesta unidade) e, se obtiver o lock antes, termina em milissegundos, quando o servidor não consegue enviar a resposta; é mais um portador temporário do lock. **Não comprovado:** se um pedido `FOR UPDATE` em espera atrasa locks compatíveis pedidos depois dele (por exemplo, o `FOR KEY SHARE` do lote seguinte do outro dono) ou, ao contrário, é ultrapassado por eles e fica sem o lock até `55P03`; a v3.6.6 afirmava o primeiro sem evidência, e a frase foi retirada (V366-04). Em qualquer dos dois comportamentos o efeito é de vivacidade, limitado a LT por execução, e só neste caminho raro; a verificação experimental fica para antes do PR 2, em banco descartável e com autorização.
- **Início da execução e devolução durável (v3.6.8, V367-01; revisto na v3.6.9, V368-01 a V368-05, e na v3.6.10, V369-04 a V369-10; decisões aprovadas: não aceitar perda silenciosa; contador persistido; evidência durável em tabela própria):**
  - **Batimento inicial:** depois de o `COMMIT` do claim ser confirmado, e **antes** de o handler começar, o worker faz um batimento (o mesmo `UPDATE` do heartbeat, na conexão dedicada). O handler só começa depois de esse batimento devolver 1 linha **e** o seu `COMMIT` ser confirmado sem aviso (classificação (a) da §3.4; v3.6.10); 0 linhas → posse perdida, nada é executado. Erro ou resultado desconhecido → novas execuções, uma por vez, com pausa de HBL, até a confirmação ou até h + SF (h do claim), quando o timer destrói a conexão dedicada; cada consulta tem `query_timeout` QT_HB = HBQ + HBL (V368-05; chamado QT_HB desde a v3.6.12, que o estende aos batimentos regulares). Sem confirmação, o handler não começa e o worker faz a **devolução antes do início por liberação graceful** (abaixo). Entre o `COMMIT` do claim e a confirmação do batimento inicial, o worker **não faz nada que dependa do job**: o claim devolve `payload::text` (texto, que o `pg` não converte; o `jsonb` seria convertido por `JSON.parse` já na resposta, `pg-types/lib/textParsers.js:203`), e o texto só é interpretado depois da confirmação (V368-03).
  - **Marca persistida (determinística desde a v3.6.11, V3610-03):** o claim grava `locked_at = claimed_at` (o mesmo carimbo); o **batimento inicial** (e as suas retentativas) grava `locked_at = GREATEST(locked_at, claimed_at + 1 µs)`; todo **batimento regular** grava `locked_at = GREATEST(clock_timestamp(), claimed_at + 2 µs)`. Numa linha com lease S0.2 (`lease_expires_at` e `claimed_at` não nulos): **`locked_at = claimed_at`** → nenhum batimento confirmou, a execução não começou (NS); **`locked_at = claimed_at + 1 µs`** → só o batimento inicial confirmou (suspeito de O14); **`locked_at ≥ claimed_at + 2 µs`** → houve batimento regular, a execução começou. `timestamptz` tem resolução de 1 µs e a soma de `interval '1 microsecond'` é exata (inteiros de 64 bits desde o PostgreSQL 10), então a igualdade é confiável (dedução da semântica documentada). Linhas legadas (claim anterior à S0.2: `claimed_at` e lease nulos) não recebem classificação: nelas `ns` e `o14_suspect` dão NULL, que o cliente trata como falso (v3.6.12).
  - **Devolução antes do início (v3.6.9, V368-03; decisão aprovada: contador persistido, separado de `attempts`):** toda devolução de um job cuja execução não começou (liberação do claim confirmado, liberação graceful antes do batimento inicial confirmado, inclusive o claim em voo no SIGTERM, e o ramo NS da recuperação) usa o **mesmo** `UPDATE` (bloco da seção 5 e (R-b) da §5.2): `attempts − 1`, `prestart_returns + 1`, `prestart_error = <causa>`, `last_error` **preservado**, `run_at` imediato na primeira devolução e com backoff `LEAST(30 × 2^(prestart_returns−1), 21600)` s a partir da segunda (mudança adicional, justificada: sem backoff, uma falha ambiental persistente faria o job voltar à fila em laço). **Colunas planejadas** (migration **016** do PR 2, especificada abaixo; **não criada**): `jobs.prestart_returns integer NOT NULL DEFAULT 0` e `jobs.prestart_error text` (DATABASE_SCHEMA). `attempts` **não** conta falhas anteriores ao handler.
    - **Limite: 5 devoluções antes do início por job** (constante, não parâmetro; contagem por vida do job): as devoluções 1 a 5 devolvem o job à fila (`prestart_returns` de 1 a 5), e a **6ª** o leva a `dead` com `prestart_returns = 6`; o mecanismo **tolera cinco** falhas antes do início e encerra na sexta (precisado na v3.6.10, V369-06). **Justificativa:** cada devolução exige uma falha de infraestrutura numa janela estreita (claim de confirmação desconhecida, batimento inicial sem confirmação, processo perdido entre o claim e o início) ou um encerramento no meio dessa janela; seis ocorrências no mesmo job indicam falha persistente ligada ao job ou ao ambiente, não ruído. **Tempo até o `dead`:** o backoff gravado pelas devoluções 1 a 5 é 0, 30, 60, 120 e 240 s (210 s de backoff entre a 1ª e a 5ª devolução, 450 s até a 6ª); somam-se o ciclo de cada caminho: pela liberação, segundos; pela recuperação, ao menos TTL + G por ciclo (≈ 6 × 150 s + 450 s ≈ 22 min no total). Comparação com `max_attempts`: lá o job morre na 5ª execução falha; aqui, na 6ª devolução. **Reinício do contador:** só por ação administrativa, ao resolver a evidência como reexecução (PR 6; antes dele, SQL do DEPLOYMENT com autorização), que devolve o job a `queued` com `prestart_returns = 0` por CAS em `status='dead'`, ou reexecuta como job novo.
    - **Incremento atômico e idempotente:** o incremento está no mesmo `UPDATE` que devolve o job, com CAS em `lease_token` e `status='running'` e com a linha travada (`FOR UPDATE` da liberação ou (R-a) da recuperação); o mesmo `UPDATE` zera o token. Uma segunda devolução do mesmo claim (liberação imediata, adiada, graceful repetida ou recuperação) encontra o token nulo ou outro, afeta 0 linhas e **não incrementa de novo**. O valor é persistido: o reinício do worker não o altera nem o zera.
    - **Ao atingir o limite** (a devolução que levaria `prestart_returns` a 6): o job vai a `dead` com `finished_at`, `last_error='limite de devoluções antes do início atingido'` (o único caso em que esse caminho escreve `last_error`, porque o estado é terminal), `prestart_error` com a última causa e `attempts` sem consumo. Na **mesma transação**, a devolução insere a **evidência durável** (abaixo). É encaminhamento para **intervenção do administrador da plataforma**; não há devolução automática depois disso.
    - **Métrica e alerta:** cada devolução registra o log estruturado `job.prestart_return` (job, tipo, `prestart_returns`, causa) a partir do PR 2; o PR 6 acrescenta a contagem por tipo e por causa e o **alerta** quando um job atinge o limite ou quando as devoluções de um tipo passam de um patamar definido no PR 6 depois de medição.
  - **Devolução durável pela recuperação (§5.2):** um job `running` com lease vencido além do grace e sem execução iniciada recebe a devolução antes do início. A decisão depende só do estado gravado: vale com o worker morto, depois de SIGTERM ou SIGKILL, com a rede interrompida e quando o `COMMIT` antigo chega tarde, porque a recuperação só age depois de obter o `FOR UPDATE` da linha (R-a) e, portanto, depois de a transação antiga terminar (inclusive uma espera de replicação síncrona).
  - **Liberação adiada (atalho de latência, não garantia):** se a liberação imediata se esgotar e o worker continuar ativo, ele agenda **uma** execução da liberação do claim em t0 + IT/1000 + ST/1000 + LT/1000 (65 s com os defaults; t0 = fim do `UPDATE` do claim), só se esse instante for anterior a t0 + TTL (não é implicado pelas regras: C1 só garante IT/1000 + ST/1000 < TTL + G). **Não é durável:** perde-se se o processo morrer ou sair antes; no SIGTERM, uma pendente é executada uma vez no passo 1. **Vaga única (v3.6.14, V3613-05):** no máximo uma pendente por processo. Com a vaga ocupada, outro claim cuja liberação imediata se esgote não agenda uma segunda: fica para a recuperação (log `job.deferred_slot_busy`). Os claims não ficam suspensos à espera da liberação adiada. **Instante já passado (v3.6.10, V369-09):** se, ao esgotar a liberação imediata, t0 + IT/1000 + ST/1000 + LT/1000 já tiver passado (por exemplo, porque o `COMMIT` desconhecido levou até QT), a execução é feita imediatamente, se ainda for anterior a t0 + TTL; caso contrário, não é feita. Se a transação antiga estiver em espera de replicação síncrona, quem a encerra é a contenção (até t0 + QT + B_c = 60 s, antes dos 65 s da liberação adiada com os defaults; hipótese; v3.6.12, V3611-01), e a liberação adiada a encontra terminada ou recebe `55P03` e não escreve (vale a devolução durável).
  - **Devolução antes do início por liberação graceful, repetida (v3.6.9, V368-02; revista na v3.6.10, V369-09, na v3.6.11, V3610-11, e na v3.6.12, V3611-04 e V3611-05):** quando o batimento inicial não é confirmado, a liberação graceful (com filtro de token, que espera um batimento pendente, porque o heartbeat não muda o token) é repetida, com pausas de 1 s, 2 s e depois LT, **até uma resposta definitiva**: 1 linha (o job é devolvido antes do início, sem execução) ou 0 linhas (o token já não é o do claim: a recuperação agiu ou outro worker reivindicou). **Prazo:** o prazo máximo h_u + QT_HB/1000 + TTL + G + LT/1000 e o limite de 3 `ERROR` seguidos (sem contar `55P03`, `57014`, `40P01` nem resultado desconhecido) são os da tabela da §3.4 (v3.6.11, V3610-11); a frase "não há prazo além da vida do processo", que tinha ficado aqui da v3.6.10, foi retirada (v3.6.12, V3611-05). O CAS torna inócua qualquer execução tardia. No máximo uma tarefa por processo, numa única vaga, **sem suspender claims** (v3.6.13, V3612-09). Com a vaga ocupada, o job seguinte que precisaria dela não gera segunda tarefa: fica para a devolução durável da recuperação (log `job.graceful_slot_busy`). Se o batimento inicial dele não confirmou, a recuperação faz a devolução antes do início, sem consumir tentativa. Se confirmou sem o worker saber, cai no resíduo O14 (b), com evidência `o14_suspect`. O efeito de vivacidade fica restrito a esse job, que espera até a recuperação (≈ TTL + G depois do lease dele); o laço de claims não espera. Se o batimento tiver confirmado sem que o worker soubesse, a liberação o vê confirmado e devolve o job.
  - **Garantias (qualificadas na v3.6.9, V368-01 e V368-04):** (G1) o handler nunca executa sem `COMMIT` do claim e do batimento inicial confirmados sem aviso; (G2) **um claim sem batimento inicial confirmado no banco nunca consome tentativa**; termina `dead` apenas pelo limite explícito de devoluções antes do início; **por PR (v3.6.10, V369-04):** a partir do PR 2, esse `dead` grava **evidência durável** na mesma transação e o log `job.prestart_return`; a lista, o alerta e as ações administrativas existem a partir do PR 6; entre o PR 2 e o PR 6, a consulta é SQL somente leitura sobre a tabela de evidências (DEPLOYMENT); um claim com batimento inicial confirmado e sem execução é tratado conforme o resíduo O14 abaixo; (G3) o job é devolvido à fila em ≈ t0 + 65 s pela liberação adiada (worker ativo) ou pela recuperação: **a partir do PR 3** (manutenção em laço próprio), em até t0 + TTL + G + MI + MJ (120 + 30 + 30 + 5 = 185 s com os defaults) **[errata do PR 3, G7 (D-G7-2): o limite implementado é t0 + TTL + G + max(MI + MJ, D_max) + R, isto é, 155 + max(35, D_max) + R s com os defaults; D_max = duração máxima de um ciclo da manutenção (o intervalo conta entre inícios de ciclo, sem sobreposição; milissegundos em operação normal, mais de 1.100 s no pior caso pelos timeouts); R = tempo da unidade de recuperação até o `COMMIT` (milissegundos com o banco respondendo); os 185 s valem quando D_max ≤ MI + MJ e R ≈ 0, não como garantia absoluta]**, mais o tempo em que a transação antiga segurar a linha além de t0 + TTL + G (com espera de replicação síncrona, a contenção termina até t0 + QT + B_c = 60 s < TTL + G = 150 s com os defaults e, portanto, não atrasa a recuperação quando o cancelamento ou o término têm efeito; sem efeito, não há limite; hipótese; v3.6.12, V3611-01; o valor da v3.6.11, QT + 3 × W, estava subcontado); **no PR 2**, a recuperação roda no laço do worker, só entre jobs (§5.1, passo 4; `shared/jobs.ts`), e o prazo depende da duração do job em curso em cada réplica, sem limite fixo; (G4) G2 depende só do estado gravado no banco, da entrega dos avisos (§3.4, V369-02) e da premissa de failover (§3.4). **Não há garantia de devolução antes de TTL:** até lá o lease é válido e só o próprio worker pode agir.
  - **Resíduo O14 (reduzido na v3.6.9, V368-02, e na v3.6.10, V369-09; não eliminável por marca escrita antes da execução):** o batimento inicial confirma no banco e o worker não fica sabendo. Com a liberação graceful repetida até uma resposta definitiva, o job é devolvido sem consumir tentativa sempre que o worker conseguir uma execução da liberação antes de a recuperação agir. Ficam três casos:
    - (a) o processo morre nos milissegundos entre a confirmação do batimento inicial e o início do handler;
    - (b) o worker fica sem contato bem-sucedido com o banco até a recuperação agir (a partir do lease desse batimento + G, ≈ 150 s com os defaults) ou morre antes de conseguir a liberação;
    - (c) **vaga graceful ocupada (v3.6.14, V3613-06):** o worker tem contato com o banco, mas não tenta a devolução, porque a única tarefa graceful do processo está tomada por outro job (§3.4; V3612-09).

    **Frequência esperada do caso (c):** exige duas falhas de batimento inicial no mesmo processo dentro do prazo da tarefa (≈ 167 s), e, no segundo job, que o batimento inicial tenha confirmado sem resposta. É rara, e o log `job.graceful_slot_busy` permite medi-la.

    Nos três casos, o estado gravado (`locked_at > claimed_at`) é **idêntico** ao de um worker que começou a executar e caiu logo depois, e a recuperação o trata como execução iniciada (tentativa consumida, backoff; `dead` na última). **Evidência durável (v3.6.10, V369-04):** a recuperação classifica como **suspeito de O14** todo job S0.2 recuperado com `locked_at = claimed_at + 1 µs` (só o batimento inicial confirmou; marca determinística da v3.6.11, que elimina os falsos negativos da regra por tempo da v3.6.10, V3610-03) e grava a evidência na mesma transação, qualquer que seja o estado final (`queued` ou `dead`). **Falso positivo:** um job que começou a executar e caiu antes do primeiro batimento regular também é marcado; o registro é suspeita, não prova. **Falso negativo:** nenhum, se o batimento inicial e os regulares usarem as formas especificadas (mutação no TR8). Distinguir de forma durável "intenção" e "execução iniciada" exigiria uma escrita no **mesmo** commit do primeiro efeito do handler, o que não existe para handlers genéricos; a alternativa foi avaliada e **não** adotada.
  - **Evidência durável e detecção (v3.6.10, V369-04; decisão aprovada: tabela própria; responsável: administrador da plataforma):**
    - **Tabela `job_prestart_evidence`** (migration 016 do PR 2; **não criada**): `id bigserial` (chave), `job_id uuid NOT NULL` (sem FK, porque `jobs` é limpa), `job_type text NOT NULL`, `dedup_key text`, `reason text NOT NULL` (`'prestart_limit'` ou `'o14_suspect'`), `claim_token uuid NOT NULL` (o `lease_token` da reivindicação), `claimed_at timestamptz`, `attempts`, `max_attempts` e `prestart_returns integer NOT NULL`, `prestart_error text`, `last_error text`, `job_status_after text NOT NULL` (`'queued'` ou `'dead'`), `recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()`, `state text NOT NULL DEFAULT 'pending'` (`'pending'`, `'acknowledged'`, `'resolved_reexecuted'`, `'resolved_dismissed'`), `state_changed_at timestamptz`, `state_changed_by uuid` (administrador da plataforma), `resolution_note text`; `UNIQUE (job_id, reason, claim_token)`; índice `(state, recorded_at)`. **Sem `payload`** (minimização, LGPD): a correlação é por `job_id`, `claim_token`, `dedup_key`, `job_type` e `claimed_at`; em `market.ingest`, a run correspondente é encontrada por `job_id` e `job_lease_token = claim_token` (PR 4).
    - **Atomicidade:** a evidência é inserida na **mesma transação** que grava o estado: na devolução antes do início que leva a `dead` (bloco da seção 5) e no (R-b) da recuperação, para as linhas `prestart_limit` e `o14_suspect` (bloco da §5.2: classificação, token e `claimed_at` lidos no (R-a) com a linha travada; `attempts`, `prestart_returns`, `prestart_error`, `last_error` e estado final do `RETURNING` do (R-b), os mesmos valores que a liberação grava; v3.6.11, V3610-05). Se a transação não confirmar, nem o estado nem a evidência ficam; se confirmar, os dois ficam. `ON CONFLICT (job_id, reason, claim_token) DO NOTHING` torna a inserção idempotente; como ela só ocorre quando o `UPDATE` com CAS afetou a linha, a duplicação já é impedida pelo CAS, e a unicidade é defesa adicional. **Isolamento de falha (v3.6.11, V3610-05; SQL, backoff e falha sistêmica na v3.6.12, V3611-12):**
      - **Refazer por linha:** se a inserção da evidência falhar na recuperação (por exemplo, `CHECK` violado por defeito), a transação inteira é desfeita. O worker então refaz o ciclo **uma linha por transação** para os `id` daquele lote, com o mesmo bloco da §5.2 e o (R-a) acrescido de `AND id=$id` (a mesma instrução, com o mesmo `SKIP LOCKED`, o mesmo predicado de vencimento e `LIMIT 1`).
      - **Linha excluída:** a linha cuja inserção falha é **excluída da recuperação** (nunca é recuperada sem evidência), com o log `job.evidence_insert_failed` (`id`, SQLSTATE) e alerta (PR 6); as demais seguem.
      - **Backoff:** a linha excluída entra no conjunto `$skip` do processo, com backoff MI, 2 × MI, … até 1 h; o (R-a) do lote a pula até o prazo dela, então uma linha defeituosa não custa N + 1 transações em todo ciclo.
      - **Falha sistêmica:** se as 3 primeiras linhas refeitas falharem com o mesmo SQLSTATE, ou se o SQLSTATE indicar objeto ausente ou sem privilégio (`42P01`, `42703`, `42501`), a falha é tratada como **sistêmica**: nenhuma linha é excluída, o worker registra `job.evidence_insert_systemic` (alerta no PR 6), e a recuperação inteira fica suspensa com o mesmo backoff. Assim, uma tabela ausente não vira exclusão silenciosa de todas as linhas.
      - **Estado da linha:** a linha excluída, ou a recuperação suspensa, deixa os jobs `running` com lease vencido até a correção. É só vivacidade: a atomicidade não muda, e não há laço sem fim, porque o backoff limita as tentativas.
      - **Memória do processo:** o `$skip` vive só na memória do processo; depois de um reinício, a linha é tentada de novo.
    - **Estado de tratamento:** `pending` → `acknowledged` → `resolved_reexecuted` ou `resolved_dismissed` (ou direto de `pending` para um dos resolvidos), por ação administrativa com CAS no estado (PR 6), registrando `state_changed_at`, `state_changed_by` e `resolution_note`; os estados resolvidos são finais. `resolved_reexecuted` corresponde a uma das ações: reexecutar como job novo, ou, se o job ainda existir `dead`, devolvê-lo a `queued` com `prestart_returns = 0` por CAS em `status='dead'`.
    - **Retenção:** o `jobs.cleanup` **não** apaga linhas desta tabela; `pending` e `acknowledged` nunca são apagadas automaticamente; os resolvidos são apagados pelo `jobs.cleanup` **365 dias** depois de `state_changed_at` (PR 6). Reverter a migration 016 apaga a tabela: exportar antes (DEPLOYMENT).
    - **Detecção e alerta:** a partir do PR 2, a evidência e o log `job.prestart_return` existem, e o operador consulta a tabela por SQL somente leitura (DEPLOYMENT). A partir do PR 6, o `/admin/jobs/health` lista as evidências `pending` e `acknowledged`, o alerta dispara a cada evidência nova `prestart_limit` e quando as `o14_suspect` de um tipo passam de um patamar definido no PR 6, e as ações administrativas mudam o estado. Complementos do PR 6, **sem** garantia durável (consultas sobre estado vivo, que o `jobs.cleanup` apaga): (ii) jobs `dead` de `market.ingest` sem run da tentativa final; (iii) uploads `ready` sem job `queued` ou `running` da fonte (inclui a perda da AF11, pendente do PR 5), por `dedup_key LIKE 'market.ingest:' || code || ':%'` (as chaves de `market.ingest` têm o código da fonte; volume pequeno, sem índice novo; v3.6.10, V369-10). **Nenhuma recuperação automática** de job `dead`: a resolução é sempre administrativa. Testes TR7, TL7, TR8 (PR 2) e TC6, TC7 (PR 6).
- **Um batimento por vez:** o timer do heartbeat é encadeado (`setTimeout` agendado no fim do batimento anterior): o próximo batimento começa em max(início do anterior + HB, fim do anterior), e nunca há dois batimentos em voo na conexão dedicada (instruções de dois batimentos intercaladas fariam um `COMMIT` confirmar os dois). "Fim" inclui o `ROLLBACK` e o descarte da conexão em caso de erro.
- **Erro no batimento:** `55P03`, `57014` ou `ERROR` numa instrução do corpo → `ROLLBACK` (na fase de abertura, destruição sem `ROLLBACK` e os grupos da §3.4; v3.6.18); resultado desconhecido (aviso ou falta de resposta no `COMMIT`, `25P03`, perda de conexão, estouro de QT_HB, destruição pelo timer de SF) → a conexão dedicada é marcada suspeita e entregue à contenção (§3.4), **sem `ROLLBACK`** (corrigido na v3.6.10, V369-05; contenção na v3.6.12, V3611-02; 0 linhas no `UPDATE` não é erro: é posse perdida, seção 9; v3.6.6, V365-14); se o `ROLLBACK` falhar, a conexão dedicada também é descartada e o batimento seguinte abre outra, com tempo de conexão limitado a HBQ no cliente. O batimento conta como **falha** (renovação não confirmada), mesmo que o `COMMIT` desconhecido tenha confirmado (nesse caso o lease só foi estendido, com o mesmo token). Depois de o timer do heartbeat ser parado (conclusão, desistência, encerramento), não há reconexão.
- **Auto-fence por tempo:** SF conta o tempo desde o início do `UPDATE` da última renovação **confirmada pelo `COMMIT`** (h, abaixo), não o número de batimentos; um batimento atrasado, pulado ou falho só pode antecipar o auto-fence (vivacidade), nunca adiá-lo além de SF.
- **Instante h (precisado na v3.6.6, V365-10):** é o instante, **no relógio do worker**, em que o `UPDATE` do batimento é enviado (o `BEGIN` e os `SET LOCAL` vêm antes e não entram em h). O lease é gravado pelo **relógio do servidor** (`clock_timestamp()` durante esse `UPDATE`) + TTL, e o `UPDATE` dura no máximo HBQ; daí `h + TTL ≤ lease_expires_at ≤ h + HBQ + TTL` (seção 5.1), **desconsiderando** a diferença entre os dois relógios e a latência de rede (milissegundos com NTP), que estas cotas não modelam. O `COMMIT` só torna a renovação visível; se ele não acontecer, vale o lease anterior. O auto-fence usa só o relógio do worker (SF desde h), e a segurança não depende dessas cotas (token e CAS). **No claim**, h é o instante do envio do `UPDATE` do claim: o lease inicial é gravado nele, e o auto-fence conta SF a partir dele mesmo que o `COMMIT` chegue depois. O batimento inicial começa logo depois da confirmação do `COMMIT` do claim (v3.6.8), e a confirmação pode levar até ST (o `UPDATE`) mais o `COMMIT`; por isso a garantia desse batimento vem de **C3, R-SF e R-HBT** (seção 6.2; v3.6.7, V366-07; dependência de R-HBT explicitada na v3.6.8, V367-06), sob a hipótese de `COMMIT` de duração desprezível. **Com espera de replicação síncrona (unificado com a §6.2 na v3.6.12, V3611-01):** o `COMMIT` do claim pode durar até QT e ainda ser confirmado (resposta sem aviso antes de QT); então a cadeia por C3 **não vale** (h + ST/1000 + QT/1000 = 65 s > TTL + G − SF = 50 s com os defaults), e vale a cadeia pelo aborto por SF da §6.2: linha livre até h + SF + B_c = 125 s < TTL + G = 150 s com os defaults, **não implicada pelas regras** e sob a hipótese da contenção (com a réplica lenta, a recuperação pode pular a linha por mais ciclos; vivacidade).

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
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>; SET LOCAL lock_timeout='2s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='10s';   -- constantes fixas (IT na v3.6.5, V364-01)
-- (R-a) candidatos: nunca espera; linhas travadas por heartbeat, por transação de dados (KEY SHARE) ou por outra réplica são puladas
SELECT id, type, dedup_key, lease_token, claimed_at, attempts, max_attempts, prestart_returns, prestart_error, last_error,
       (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) AS ns,                     -- v3.6.8: não iniciada
       (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL
        AND locked_at = claimed_at + interval '1 microsecond') AS o14_suspect                                        -- v3.6.11 (V3610-03): marca do batimento inicial
  FROM jobs
 WHERE status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$grace)
   AND NOT (id = ANY(COALESCE($skip::uuid[], '{}'::uuid[])))   -- v3.6.12 (V3611-12): linhas em backoff por falha da evidência; COALESCE na v3.6.13 (V3612-11: $skip nulo excluiria todas); isolamento: a mesma instrução com AND id=$id
 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED;   -- valores lidos com a linha travada; ninguém os altera até o COMMIT
-- (R-b) linhas já travadas: nova instrução = snapshot novo e clock_timestamp() posterior ao lock; reconfirma e aplica
-- v3.6.8 (V367-01): NS = execução não iniciada = (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
-- v3.6.9 (V368-03): NS é DEVOLUÇÃO ANTES DO INÍCIO: contador próprio, limite $max = 5, prestart_error, last_error preservado, backoff a partir da 2ª
UPDATE jobs SET status=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                            THEN CASE WHEN prestart_returns+1 > $max THEN 'dead' ELSE 'queued' END
                            WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,
       attempts=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) THEN GREATEST(attempts-1,0) ELSE attempts END,
       prestart_returns=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at) THEN prestart_returns+1 ELSE prestart_returns END,
       prestart_error=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                           THEN 'claim sem início confirmado (lease vencido)' ELSE prestart_error END,
       finished_at=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                        THEN CASE WHEN prestart_returns+1 > $max THEN clock_timestamp() END
                        WHEN attempts>=max_attempts THEN clock_timestamp() END,
       run_at=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                   THEN CASE WHEN prestart_returns=0 THEN clock_timestamp() ELSE clock_timestamp()+make_interval(secs=>LEAST($base*power(2,prestart_returns-1),21600)) END
                   WHEN attempts<max_attempts THEN clock_timestamp()+make_interval(secs=>LEAST($base*power(2,attempts-1),21600)) ELSE run_at END,
       last_error=CASE WHEN (lease_expires_at IS NOT NULL AND claimed_at IS NOT NULL AND locked_at <= claimed_at)
                       THEN CASE WHEN prestart_returns+1 > $max THEN 'limite de devoluções antes do início atingido' ELSE last_error END
                       ELSE 'lease expirado (worker perdido)' END,
       lease_token=NULL, lease_expires_at=NULL, locked_at=NULL, locked_by=NULL
 WHERE id=ANY($ids) AND status='running'
   AND COALESCE(lease_expires_at, locked_at + make_interval(secs=>900)) < clock_timestamp() - make_interval(secs=>$grace)
RETURNING id, status, prestart_returns;   -- v3.6.12 (V3611-11): a evidência lê os valores da própria linha, abaixo
-- v3.6.10 (V369-04): EVIDÊNCIA DURÁVEL na MESMA transação, só para as linhas que o (R-b) alterou; classificação (ns, o14_suspect) e token do (R-a):
--   reason='prestart_limit' para ns com status final 'dead'; reason='o14_suspect' para o14_suspect (qualquer status final)
-- v3.6.12 (V3611-11): demais valores lidos da própria linha, já atualizada pelo (R-b), no SQL (claimed_at com microssegundos; o (R-b) não altera claimed_at)
INSERT INTO job_prestart_evidence (job_id, job_type, dedup_key, reason, claim_token, claimed_at, attempts, max_attempts,
       prestart_returns, prestart_error, last_error, job_status_after)
SELECT jb.id, jb.type, jb.dedup_key, e.r, e.tok, jb.claimed_at, jb.attempts, jb.max_attempts, jb.prestart_returns, jb.prestart_error, jb.last_error, jb.status
  FROM unnest($ev_ids::uuid[], $reasons::text[], $tokens::uuid[]) AS e(j, r, tok)
  JOIN jobs jb ON jb.id = e.j AND jb.lease_token IS NULL   -- v3.6.13 (V3612-11): defesa: só linhas que o (R-b) alterou
ON CONFLICT (job_id, reason, claim_token) DO NOTHING;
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
| Heartbeat | `2 × HBQ` (20 s) | linha `running` do próprio job; a renovação não confirmada não vale; a recuperação pula a linha nesse intervalo | **com renovação recente** (corrigido na v3.6.6, V365-04; hipóteses explicitadas na v3.6.7, V366-07). **Hipóteses:** o timer do heartbeat dispara no horário (laço de eventos livre; ver o limite do mecanismo na seção 9) e a duração do `COMMIT` e as latências de rede são desprezíveis (milissegundos, não modeladas). **Batimentos seguintes:** seja h a última renovação confirmada; o batimento dela termina até h + HBQ, e o seguinte começa em max(início do anterior + HB, fim do anterior) ≤ h + HB (R-HBT: HBQ < HB); nele, a conexão recriada leva até HBQ sem lock de linha, e o `UPDATE` e a ociosidade, até 2 × HBQ; a linha fica livre até h + HB + 3 × HBQ/1000 < h + 4 × HB ≤ h + TTL + HB ≤ h + TTL + G (R-HBT, R-HB, R-G). **Batimento inicial depois do claim (v3.6.8; retentativas na v3.6.9, V368-10):** a primeira tentativa começa logo depois da confirmação do claim, ≤ h + ST/1000 (`UPDATE` do claim até ST; `COMMIT` desprezível, hipótese que exclui espera de replicação síncrona); a linha fica livre até h + ST/1000 + 3 × HBQ/1000 ≤ h + TTL + G − SF + 3 × HBQ/1000 ≤ h + TTL + G − 2 × HB + 2 × HBQ/1000 < h + TTL + G (C3: ST/1000 ≤ TTL + G − SF; R-SF: SF ≥ 2 × HB + HBQ/1000; R-HBT: HBQ < HB, necessária para a desigualdade estrita final; V367-06). **Retentativas até h + SF:** com o aborto por SF (o timer destrói a conexão dedicada em h + SF), a última tentativa segura a linha até h + SF + HBQ/1000 (a instrução em curso termina em até HBQ no servidor e a sessão termina ao perceber o socket fechado) ≤ h + TTL − 10 + HBQ/1000 < h + TTL + G (R-SF: SF ≤ TTL − 10; R-HBT e R-G: HBQ/1000 < HB ≤ G); vale para toda combinação permitida, sob a hipótese de timer pontual. Valem para toda combinação permitida, sem regra nova, sob as hipóteses acima; **sem elas** (timer atrasado por trabalho síncrono, rede lenta), o batimento começa mais tarde e a recuperação pode pular a linha por mais ciclos: vivacidade, não segurança |
| Recuperação | 10 s + 10 s = 20 s (constantes) | linhas `running` já vencidas, que outras réplicas pulam; heartbeat ou revogação atrasados desses jobs esperam até HBL ou LT e falham (a posse já estava perdida) | 20 s < 35 s ≤ TTL + G (R-TTL e R-G); só atrasa a recuperação dessas linhas |

**Pior caso com auto-fence (vivacidade, como na ressalva da C1):** se o heartbeat já vinha falhando até perto de SF e o processo congela durante um batimento, a linha fica travada até SF + 3 × HBQ/1000 desde a última renovação confirmada, contando a conexão recriada nesse batimento (130 s ≤ TTL + G = 150 s com os defaults; corrigido na v3.6.8, de SF + 2 × HBQ = 120 s; não é regra validada, e combinações permitidas podem passar de TTL + G); para as unidades com ST e IT, o pior caso continua SF + ST + IT (160 s > 150 s). Em todos, a recuperação só pula a linha por mais ciclos; a segurança não depende desses tempos. **`COMMIT` em espera de replicação síncrona (v3.6.11; recontado na v3.6.12, V3611-01 e V3611-02):** nenhum timeout do servidor limita o `COMMIT`. O limite vem da contenção (§3.4), é **hipótese** até a homologação e só existe com o processo vivo ou com outro worker vivo fazendo a varredura. Valores com os defaults:
- **(i) C1 para o `COMMIT`:** depois da última instrução (até ST), o `COMMIT` dura até QT + B_c, e a linha fica travada até ST/1000 + QT/1000 + B_c = 30 + 35 + 25 = **90 s < TTL + G = 150 s**, com renovação recente.
  - **Não implicado pelas regras:** QT = ST + LT e B_c = 5 × LT/1000 não têm regra que os limite em relação a TTL + G.
  - **Correção:** a v3.6.11 dizia "50 s + IT = 80 s", conta errada.
- **(ii) C3 no batimento inicial:** a cadeia por C3 deixa de valer quando o `COMMIT` do claim é lento (h + ST/1000 + QT/1000 = 65 s > TTL + G − SF = 50 s). Vale a cadeia pelo aborto por SF:
  - toda tentativa começa antes de h + SF, e em h + SF o timer destrói a conexão dedicada;
  - um `UPDATE` em curso termina em até HBQ depois de começar;
  - um `COMMIT` pendente é contido até h + SF + B_c = **125 s < 150 s**.
  - **Não implicado pelas regras:** B_c < TTL + G − SF exigiria regra nova.
  - **Correção:** a v3.6.11 dizia "SF + 50 = 150 ≤ 150", desigualdade errada, que contradizia a §5.
- **(iii) Batimentos regulares:** o `COMMIT` dura até QT_HB + B_c = 37 s. A linha fica livre até h + HB + HBQ/1000 (conexão) + HBQ/1000 (`UPDATE`) + 37 = **87 s**, e o aborto por SF limita a h + SF + B_c = 125 s.
- **(iv) Auto-fence:** SF + B_c = 125 s ≤ 150 s, ao lado dos 130 s acima.
- **(v) Processo congelado ou morto:** não há contenção no próprio processo, e C1 **não vale** nesses casos para o `COMMIT`.
  - Com outro worker vivo, a varredura limita ao T_sw da §3.4, nas condições dela (≤ 120 s com a conexão aberta, 125 s com ela recriada, com os defaults e sem lacuna de amostragem; v3.6.17, V3616-04).
  - Com uma única réplica, não há limite enquanto o processo estiver congelado; morto, até o boot do substituto.
- **(vi) Cancelamento e término sem efeito:** falha segura (§3.4), e a linha fica travada até o fim da espera.

Em todos os casos, a recuperação só pula a linha por mais ciclos: é vivacidade, não segurança.

**C3 não muda para as demais instruções:** trata da última instrução de uma transação de dados depois do auto-fence; o batimento em voo nesse momento termina em ≈ HBQ com o processo ativo (`UPDATE` até HBQ e `COMMIT` logo depois; mais até HBQ de conexão, se ela foi recriada nesse batimento) e segura a linha por até 2 × HBQ no servidor se o processo parar antes do `COMMIT`; se confirmar, só renova o lease com o mesmo token (corrigido na v3.6.6, V365-03).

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
Duas regras, **mutuamente exclusivas** pelo `job_id`, na mesma transação. Onde roda e **como trava** (v3.5, NV13): na **manutenção**, `FOR UPDATE SKIP LOCKED` sobre todas as fontes (nunca espera; linhas travadas ficam para o ciclo seguinte); para feeds de arquivo, **dentro** da TX1, e para fontes não arquivo, na **TX0** que precede a TX1 (seção 3.1), sempre com filtro `source_id=$src` e `FOR UPDATE` **com espera**, limitada por `lock_timeout` 5 s **no caminho J** (no caminho D, em testes e scripts, sem `SET LOCAL`, a espera segue o padrão do servidor; v3.6.19, V3618-04) (sem `SKIP LOCKED`: a coleta precisa saber se a fonte tem run `running` antes de criar a sua; `55P03` → TX1: 409; TX0: segue para a TX1), como as limpezas atuais de `claimFeedRun` e `runSource` (esta hoje em autocommit). **Corpo reutilizado (v3.6.18; tipo corrigido na v3.6.19, V3618-04):** o conteúdo do bloco abaixo é um corpo compartilhado. No caminho J, ele roda em três contextos (TX0, TX1 e a unidade `orphan_release` da manutenção); no caminho D, em testes e scripts, roda dentro da TX0 ou da TX1 do `withTransaction` de `db/pool.ts`. Cada execução pertence a uma única transação, e o corpo nunca abre, confirma ou desfaz transação. Na implementação, ele fica no módulo de corpos e recebe um `TxHandle`: o `UnitTx` no caminho J, o `PoolClient` no caminho D (§3.4, "Corpos compartilhados e `TxHandle`"). A linha de abertura e o `COMMIT` do bloco valem só para a unidade de manutenção:
```sql
BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE; SET LOCAL client_min_messages='warning'; SET LOCAL synchronous_commit=<sc>;   -- abertura SÓ da unidade de manutenção (+ SET LOCAL ST, IT; tabela da §3.4; v3.6.5, V364-04). Na TX0, a abertura é a do bloco da seção 3.1; na TX1 dos feeds de arquivo, o corpo roda sem esta linha e sem o COMMIT (v3.6.18)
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
COMMIT;   -- só na manutenção; na TX0, o COMMIT da TX0; na TX1, nenhum (o da TX1)
```
- **Uma run S0.2 viva (caminho J), com qualquer idade, nunca é alcançada por (b)**; só por (a), quando o dono perde a posse.
- (b) preserva a regra atual (60 min, `stale`) e o seu posicionamento transacional em cada caminho (dentro da TX1 em feeds de arquivo, inclusive confirmada quando o upload não é elegível; antes e independentemente da TX1 nas fontes não arquivo), acrescentando o predicado `job_id IS NULL` e o `FOR UPDATE`.
- O upload permanece `ready` para a nova execução. Um job recuperado (~3 min) passa a encontrar a run já liberável, em vez de esgotar tentativas antes dos 60 min.

### 9. Manutenção, encerramento e réplicas
- **Manutenção (PR 3)** em laço próprio (`setTimeout` encadeado, sem sobreposição local; 30 s ± 5 s de jitter entre réplicas), independente do handler. Passos isolados por `try/catch` (recuperação, liberação de órfãs e limpeza legada, schedules); erro de banco é registrado no máximo uma vez por minuto e o laço continua. Schedules em uma instrução (`job_schedules … FOR UPDATE SKIP LOCKED` → `UPDATE last_enqueued_at` → `INSERT INTO jobs … ON CONFLICT DO NOTHING`), sem perder janela se o processo cair entre as etapas. Cada passo da manutenção que escreve roda em transação própria com os timeouts da tabela da §3.4 (v3.6.5, V364-04). A liberação de órfãs na manutenção depende do vínculo run→job (PR 4).
- **Heartbeat no caminho normal (PR 2; v3.4, N-J/B8):** um timer próprio renova o lease a cada HB enquanto o handler executa. Cada batimento é um CAS (token + `status='running'`): **1 linha** = renovado; **0 linhas** = posse perdida, o worker aborta `ctx.signal` e **nunca** conclui, falha nem renova o job a partir daí (nenhuma escrita de estado do job sem posse). Ao terminar o handler (com sucesso ou exceção), na ordem: (1) todas as transações de dados já estão fechadas; (2) **o timer é parado e o batimento em voo é aguardado**; se esse batimento voltou com 0 linhas, a posse foi perdida e não há escrita final; (3) a revogação final (conclusão ou falha, seção 5) é feita; o lease ainda está válido, porque a última renovação tem menos de HB. Como o batimento em voo é aguardado antes da escrita final, **nenhum batimento corre depois da conclusão**. Há no máximo um batimento em voo, e ele é uma transação própria na conexão dedicada; o erro leva a `ROLLBACK` ou à conexão recriada, e depois de o timer parar não há reconexão (seção 5; v3.6.5, V364-03). Em h + SF (auto-fence), o timer destrói a conexão dedicada mesmo com batimento em voo (v3.6.9, V368-05).
- **Janela entre o PR 2 e o PR 4 (v3.6.18, F5 e decisão D-5):** até o PR 4, o handler `market.ingest` não recebe nem verifica `ctx`. O tipo atual do handler recebe só `{ jobId, attempt }` (`shared/jobs.ts:6`), o handler chama `runSource` sem `ctx` (`market-radar/jobs.ts:13–17`), e `runSource` não tem ponto de verificação de aborto. O `ctx.signal` nasce no PR 2, mas só o código do PR 4 o verifica (bloco da TX2, TX-F com `lease_lost`).
  - **Depois do auto-fence ou da perda de posse:** o SF destrói só a conexão dedicada do heartbeat. O handler já iniciado **continua até o fim**. As consultas dele em andamento terminam normalmente, com os timeouts padrão do servidor, e as conexões de `db/pool.ts` que ele usa **sobrevivem**. Ele continua escrevendo pelo caminho D: lotes de anúncios, `missed_runs`, status da run, `fail`, `audit`, `enqueue` de `:retry`, status do upload e remoção das linhas brutas. **Há escrita depois da decisão de fencing.**
  - **O que já protege a partir do PR 2:** o estado do job, porque a conclusão e a falha são revogações com CAS de token (0 linhas, nenhuma escrita sem posse); a exclusão entre execuções, pelo lock da fonte na TX1 dos feeds de arquivo e pelo índice de run ativa (`23505` vira 409), mas **só enquanto a primeira run estiver `running`**; e a contenção do `COMMIT` do heartbeat.
  - **Riscos que continuam:** uma segunda execução recebe 409 e consome tentativa enquanto a primeira ainda roda, e pode levar o job a `dead` com os dados ingeridos; com a run viva há mais de 60 min, a limpeza `stale` (`ingestion.service.ts:69` e `:218`) permite uma segunda run em paralelo (o TO4 corrige no PR 4). Hoje, **com 2+ réplicas**, a recuperação por `VISIBILITY_TIMEOUT_SECONDS` (15 min desde o claim, mesmo com o worker vivo; `shared/jobs.ts:14, 29–35`) devolve à fila o **job** de toda execução com mais de 15 min, e outra réplica pode reivindicá-lo; com uma réplica, o laço serial não recupera o próprio job (AF6). A limpeza `stale` de 60 min existe nos dois ramos atuais: `ingestion.service.ts:69` (feeds de arquivo, dentro de `claimFeedRun`) e `:218` (fontes não arquivo). Precisado na v3.6.19 (V3618-14). A comparação com a exposição de hoje não foi demonstrada por teste.
  - **Só a partir do PR 4:** fence da run (`job_id` e token), parada pelo `ctx.signal`, TX-F com `lease_lost`, guarda F-03, unidades J e o fim da limpeza `stale` para o caminho J.
  - **Decisão D-5:** os PRs 2 e 3 podem ser integrados à `main`, mas o **worker com lease não é implantado em produção antes do PR 4**. Até lá, os PRs 2 e 3 rodam só em CI e em homologação (DEVELOPMENT_ROADMAP e DEPLOYMENT). Os testes TJW1 e TJW2 documentam o comportamento da janela.
- **SIGTERM (PR 3; o passo 5 depende do PR 4), ordem fixa:**
  1. para de reivindicar; um claim em voo é liberado sem executar (com `COMMIT` confirmado e o batimento inicial ainda não confirmado, pela devolução antes do início por liberação graceful, de uma execução, que incrementa o contador de devoluções; com `COMMIT` de resultado desconhecido, pela liberação do claim da seção 5, de uma execução no encerramento; uma liberação adiada pendente é executada uma vez agora, se houver tempo; v3.6.6; v3.6.8); se nada disso tiver efeito, a devolução durável da recuperação (seção 5.2) devolve o job sem consumir tentativa;
  2. aborta `ctx.signal`; o handler para na próxima fronteira de instrução;
  3. o heartbeat continua enquanto houver transação de dados ou espera pelo handler;
  4. espera até `SHUTDOWN_GRACE_SECONDS`;
  5. handler interrompido: **primeiro** a run é fechada pela **TX-F** com `error_code='shutdown'` (seção 3.5; R → J, CAS na run + (2)), com **uma única execução** (v3.5.1, P2-4: no encerramento a TX-F não usa o orçamento de novas tentativas da seção 3.4; `55P03` ou erro → desiste sem escrever; a run fica `running` e é liberada pela regra (a) da seção 8 depois que o job perde a posse); o upload permanece `ready` e as linhas brutas são preservadas; esse caminho **não** passa pelo `fail()` genérico;
  6. **depois**, o heartbeat é parado e o batimento em voo é aguardado, exatamente como no caminho normal;
  7. então o job é concluído (handler concluído) ou liberado com `attempts − 1` (handler interrompido), com **uma** tentativa (seção 5.1; `55P03` ou 0 linhas não geram novas tentativas no encerramento);

  **Unidade de dados em voo no fim de SG (errata do PR 4, H3, decisão D-H3-4):** antes do passo 7, o porto das unidades de dados do handler é **fechado** (nenhuma unidade nova começa) e a unidade em voo é **aguardada** (inclusive a releitura da TX3); só então o handler é classificado, **pelo estado da TX3** e nunca pelo sinal: TX3 confirmada → conclusão (regra A da seção 5.4, mesmo que o handler tenha lançado ou não tenha retornado em SG); não confirmada ou não iniciada → regra B; resultado desconhecido sem releitura possível → nenhuma escrita (regra C). A espera depois de SG usa a parcela que seria da TX-F (que não executa com a TX3 confirmada); a fórmula de T não muda, e o timer continua sendo o limite: se ele disparar, nada mais é escrito.

  **SIGTERM depois da TX3 confirmada (v3.5.3, F-03): lacuna de desenho até a v3.5.9, fechada na v3.6 pela decisão da seção 5.4** (handler concluído, conclusão do job, nunca liberação; a análise abaixo fica como registro). Vale a regra obrigatória da seção 5.1: depois que a TX3 confirmou, a ingestão correspondente não pode ser executada de novo como se não tivesse ocorrido. A ordem acima **não define** se um abort percebido depois do `COMMIT` da TX3 classifica o handler como "concluído" ou "interrompido". Se o tratar como interrompido: a TX-F `shutdown` afeta 0 linhas (o CAS exige `running`) e não escreve; a liberação devolve o job com `attempts − 1`; a nova tentativa, num feed de arquivo sem upload `ready`, termina como "nada a coletar" com o job `succeeded` (o que **não atesta** trabalho: a tentativa final não tem run, e a reconciliação, que só olha jobs `dead`, não vê o caso); numa fonte não arquivo, faz uma coleta nova (viola a regra); se a TX3 tinha sido `rate_limited`, o job de retry enfileirado por ela também coleta, e um conflito entre os dois consome tentativas. Se a liberação falhar ou o timer disparar, o lease vence e a recuperação produz o mesmo efeito (caso `queued`) ou `dead` com trabalho confirmado (RC-1, seção 5.3). **Contrato que a solução precisa cumprir (a solução em si não está escolhida):** (i) com a TX3 confirmada, o encerramento resolve o job sem nova ingestão; (ii) se o processo não conseguir resolver (timer, banco indisponível), a recuperação e a tentativa seguinte também não podem repetir a coleta confirmada; (iii) nada disso pode enfraquecer o fencing por token, a ordem de locks ou a proteção contra conclusão tardia; (iv) **uma nova coleta legítima deve continuar possível, sem ser confundida com a recuperação ou repetição da execução já confirmada** (escopo na seção 5.1; v3.5.4, A-02); (v) o critério de reconhecimento de "mesma execução já confirmada" precisa ser definido nessa decisão, inclusive a unidade de trabalho protegida contra repetição ("o mesmo job" das versões anteriores é formulação provisória, seção 5.1; v3.5.6, S7-01). **Parte já fixada (v3.5.8, S9-01):** em fonte não arquivo, uma coleta feita por tentativa posterior do mesmo job depois de uma TX3 confirmada é repetição; isso decorre da classificação "viola a regra" deste parágrafo (v3.5.3) e não depende da decisão. **Continua pendente:** o mecanismo de reconhecimento nos dois tipos de fonte e, em feed de arquivo, a fronteira entre repetição e processamento de um upload mais novo; (vi) **um upload legítimo mais novo, ainda não processado, não pode ficar sem processamento** por causa da regra (cenário na seção 5.1; v3.5.5, N-03); a decisão também precisa definir o comportamento do cenário misto da seção 5.1 (TX3 confirmada numa tentativa, upload mais novo falhando numa tentativa posterior, mais uma tentativa), hoje sem resposta (v3.5.6, S7-01). **Significado de "resolver o job" no item (i) (v3.5.7, S8-01):** levar o job, a partir do encerramento, a um estado em que **nem ele nem nenhuma tentativa posterior dele** execute de novo a unidade de trabalho já confirmada. Pode ser um estado terminal (`succeeded`, `dead`) ou não terminal (job liberado para nova tentativa), desde que a tentativa posterior também cumpra o item (ii). **Qual estado é escolhido, e o que a tentativa posterior pode fazer além de não repetir (requisito (vi)), é a decisão F-03:** esta especificação não escolhe `succeeded`, `dead`, `queued` nem outro estado (até a v3.5.9; **na v3.6, a decisão da seção 5.4 resolve o job como `succeeded` pela conclusão normal**, estado já prescrito na seção 5.3, item 2). Termos que não se confundem: *encerramento* (caminho do SIGTERM no processo), *liberação* (devolução do job pelo encerramento, `attempts − 1`, P2), *recuperação* ((R-a)/(R-b) depois do lease vencido), *tentativa* (novo claim, token novo), *execução de ingestão* (run) e *estado terminal* do job. A tentativa posterior à liberação está **dentro** do escopo dos itens (i) e (ii) e é coberta pelo TG6 (que cobre o encerramento cuja revogação tem efeito, por conclusão ou liberação; a liberação não é condição universal); a posterior à recuperação sem revogação efetiva do encerramento, pelo TG7; a revogação abandonada (desistência após 3 `55P03`), pelo TJ9-L (b)/(c), em feed de arquivo e, desde a v3.6, também na variante obrigatória de fonte não arquivo (TEST_STRATEGY; v3.5.8, S9-02/S9-05; v3.5.9, SF-01; v3.6, seção 5.4). A decisão é **critério de aceite do PR 3** (DEVELOPMENT_ROADMAP). Testes TG6 e TG7 (TEST_STRATEGY).
  8. espera as contenções em curso (até o timer) e fecha as conexões; sai com 0, ou com 1 se o conjunto de órfãos não confirmados não estiver vazio (§3.4; v3.6.12, V3611-04).
  **Prazo total de encerramento (requisito de implementação, PR 3, completado no PR 4; não existe hoje; v3.5.1, P2-4; precisado na v3.5.2, NA-2):**
  - **O que o timer limita:** o tempo entre o SIGTERM e a saída do processo. É iniciado no SIGTERM com o valor nominal **SG + LT + HBQ + LT** = 40 + 5 + 10 + 5 = **60 s** com os defaults (espera do handler, TX-F de uma execução, batimento em voo, liberação de uma execução); LT e HBQ são configurados em milissegundos e entram na conta em segundos. A parcela HBQ do batimento em voo é a do processo ativo; com a conexão recriada nesse batimento, ele pode levar até 2 × HBQ (seção 6.2; v3.6.6, V365-03). A soma é **nominal**: um passo pode demorar mais do que a sua parcela (a TX-F pode esperar lock em R e em J e está sujeita a ST), e por isso o limite vale pelo timer, não pela soma.
  - **O caminho do timer não aguarda nada além da entrega dos cancelamentos (v3.6.13):** ao disparar, ele **não** espera o batimento em voo, **não** espera `pool.end()` nem a operação em andamento; registra o evento e destrói as conexões. O encerramento por timer tem **duas fases** (v3.6.13, V3612-05; T = instante do timer):
    1. em T − CA, envia o CancelRequest de cada `COMMIT` pendente e espera a confirmação de entrega (callback de escrita e fechamento da conexão de cancelamento pelo servidor) até T;
    2. em T, registra as identidades em `worker.orphan_unresolved`, indicando se a entrega foi confirmada, e chama `process.exit(1)`.

  O limite total do timer não muda: a fase de cancelamento consome os últimos CA segundos do prazo. Na v3.6.12, `process.exit` logo depois do envio podia encerrar o processo antes de o pacote sair. A confirmação do término fica para a varredura do substituto ou de outro worker (§3.4). Batimento em voo: o resultado fica desconhecido; se confirmou, só renovou o lease, que vence normalmente (até h + HBQ + TTL). `pool.end()` aguardando: é abandonado; o servidor desfaz a transação aberta quando a conexão cai. TX-F ou liberação interrompidas: resultado desconhecido, e os dois desfechos são consistentes (CAS idempotente; a run fica para a regra (a) e o job para a recuperação).
  - **Limite do mecanismo:** um timer do Node só dispara quando o laço de eventos do worker está livre. Trabalho síncrono longo **no worker** (por exemplo, o laço de normalização de uma página em `runSource`, `adapter.normalize` + `normalizeCandidate`, `ingestion.service.ts:248`) atrasa o disparo do callback do timer e, antes disso, a própria execução do handler de SIGTERM que o inicia; o encerramento efetivo atrasa na mesma medida. O orquestrador conta o prazo a partir do envio do sinal, não do início do timer. O timer não garante execução pontual nesse caso. (O parse do CSV acontece na API, no envio do arquivo, não no worker.)
  - **Pendência F-15 (PR 3):** implementar e testar o encerramento real das conexões conforme o `pg-pool` instalado (3.14.0): `pool.end()` espera, sem limite, a devolução dos clientes emprestados, e a biblioteca não expõe API pública para destruí-los; hoje, quem fecha os sockets é o fim do processo. A conexão dedicada do heartbeat precisa do mesmo tratamento. O `query_timeout` do cliente no heartbeat, deixado para a F-15 pela v3.6.4 (V364-07), foi decidido na v3.6.12: QT_HB em todo batimento desde o PR 2 (V3611-02). O timer limita a espera; não garante encerramento imediato.
  - **Evidência:** o worker atual tem um timer de 20 s com `process.exit(1)` (`worker.ts:20`), mas o seu caminho normal faz `await w.stop()` e `await pool.end()` (`worker.ts:21–22`); isso **não** comprova o mecanismo especificado aqui. O teste específico é o TG5, **previsto para o PR 4** (com a TX-F), não implementado; o PR 3, que introduz o timer, não tem teste próprio dele (ressalva).
  - Sem esse timer, a v3.5 não tinha limite efetivo: com o orçamento de 4 execuções, a TX-F podia acrescentar cerca de 20–25 s.
  Prazo estourado ou banco indisponível: para o heartbeat, descarta as conexões e sai com 1; o servidor desfaz a transação aberta (seção 6); o heartbeat já parado deixa o lease vencer (até h + 130 s, seção 5.1), e a recuperação assume depois do grace pela sequência da seção 5.1 (tentativa consumida); a run que ficou `running` é liberada pela regra (a). O prazo do orquestrador entre SIGTERM e SIGKILL deve cobrir esse limite (DEPLOYMENT).
- **Boot do worker (PR 2; v3.6.12, V3611-03 e V3611-04; revisto na v3.6.13, V3612-01, V3612-02 e V3612-10):** na ordem:
  1. validação das regras do PR 2 e do `synchronous_commit`;
  2. sorteio do `<id>`, montagem da configuração do pool do protocolo (sem `connectionString`; §3.4) e conferência, **no servidor**, de que o `application_name` efetivo de uma conexão do pool de `db/pool.ts` não começa com `tfp1:` (a API faz a mesma conferência no boot dela; v3.6.18, F3);
  3. identidade das conexões (`processID = pg_backend_pid()`, `application_name` efetivo e `track_activities = on`), servidor fora de recuperação (`pg_is_in_recovery() = false`; isolamento e `transaction_read_only` padrão só como diagnóstico, v3.6.18), `current_user = session_user` e `idle_session_timeout` 0 ou ≥ 70000 ms, lido por `pg_settings` (v3.6.17; v3.6.18), paridade de `search_path` e `session_user` com o pool de `db/pool.ts` (a de `client_encoding` foi retirada na v3.6.15), e autoteste do predicado e da atividade visível, com orçamento de 19 s por tentativa (§3.4; v3.6.14, V3613-01 e V3613-04; v3.6.17; v3.6.18); qualquer falha → saída com código 1; colisão de `application_name` → novo sorteio e repetição dos passos 2 e 3, em no máximo 3 tentativas no total, e depois saída com código 1 (v3.6.18, V3617-05);
  4. início da tarefa de varredura e da **janela de boot** de QT: o portão fica fechado durante toda a janela e só abre depois dela, com uma varredura com sucesso que não encontre órfão;
  5. **início em pausa**;
  6. o primeiro claim só depois da saída da pausa, que exige uma sonda com a classificação (a) e com a geração vigente (v3.6.18, F1).

  Por isso um processo que reinicia durante a indisponibilidade da réplica, ou logo depois da morte de outro com órfão recente, não reivindica jobs, não consome devoluções antes do início e não escreve nada enquanto houver órfão. Custo: o primeiro claim de cada processo vem pelo menos QT (35 s) depois do boot.
- **Réplicas:** com 1 réplica, o desenho **pretende** as garantias completas; com 2+ réplicas, claims e recuperações disjuntas por `SKIP LOCKED`, uma run por fonte e zumbi bloqueado pelo teorema da seção 4. **Nada disso está implementado nem validado**: a recomendação operacional de UMA réplica continua até os PRs 2–6 estarem integrados e a homologação com 2+ réplicas ser executada com autorização (critérios em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker)).

### 10. Compatibilidade entre versões
| Código | Schema | Resultado |
|---|---|---|
| Atual (sem S0.2) | 013 | OK |
| Atual | 014 | OK: colunas ignoradas (situação após o PR #18) |
| S0.2 (PR 2+) | 013 | **quebra**: o claim grava colunas inexistentes. A 014 vem antes |
| Atual (rollback do código S0.2) com jobs S0.2 na fila (v3.6.9, V368-12) | 014 + 015 + 016 | OK, com perda das garantias da S0.2: as colunas `prestart_returns`/`prestart_error` são ignoradas; um job `running` reivindicado pela S0.2 sem início confirmado é recuperado pelo `recoverStale` atual (15 min por `locked_at`), **consumindo tentativa** e podendo terminar `dead`; G2 não vale através de um rollback do código |
| S0.2 (PR 2+) sem a migration 016 | 014 + 015 | **quebra**: a devolução antes do início grava colunas e a tabela de evidências inexistentes. A 016 vem antes do código, como a 015 |
| Atual ou S0.2 | 016 sem 015 | não ocorre em produção (as migrations sobem em ordem); só no banco de teste K14, montado com `DROP INDEX` (TEST_STRATEGY; v3.6.10, V369-03) |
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

**Migration 016 — devoluções antes do início e evidências (PR 2; especificada na v3.6.10, V369-03; NÃO criada):** número **016**, depois da 015, no mesmo PR 2. Up, numa transação: `SET LOCAL lock_timeout = '5s';` → `ALTER TABLE jobs ADD COLUMN prestart_returns integer NOT NULL DEFAULT 0, ADD COLUMN prestart_error text;` (PostgreSQL 11+: coluna com `DEFAULT` constante não reescreve a tabela; o `ACCESS EXCLUSIVE` é breve, mas fica na fila atrás de `FOR KEY SHARE` em andamento e bloqueia claims e heartbeats enquanto espera: daí o `lock_timeout`; `55P03` desfaz a migration inteira, nada é registrado em `schema_migrations`, e ela é repetida fora de pico) → `CREATE TABLE job_prestart_evidence (…)` (colunas, `CHECK` de `reason`, `job_status_after` e `state`, `UNIQUE (job_id, reason, claim_token)`) → `CREATE INDEX … ON job_prestart_evidence (state, recorded_at)` → **`CREATE TABLE worker_commit_probe (worker_id text PRIMARY KEY, probed_at timestamptz NOT NULL, pause_generation bigint NOT NULL)`** (tabela sentinela da sonda, uma linha por worker, sem dados pessoais; v3.6.11, V3610-02; `pause_generation`, a geração da pausa capturada pela sonda, acrescentada na v3.6.18, F1). **Sem backfill:** jobs existentes começam com `prestart_returns = 0`. Down: `SET LOCAL lock_timeout = '5s'; DROP TABLE worker_commit_probe; DROP TABLE job_prestart_evidence; ALTER TABLE jobs DROP COLUMN prestart_error, DROP COLUMN prestart_returns;`. **Ordem de rollback:** código primeiro (versão que não grava as colunas), **exportar** `job_prestart_evidence` e os valores de `prestart_returns`/`prestart_error`, depois o down da 016; um down seguido de up **zera os contadores** e apaga as evidências, por isso não é operação rotineira (DEPLOYMENT). **Testes:** TMIG16 (up/down/up, default, `NOT NULL`, `CHECK`, unicidade, `55P03` com rollback completo) e revisão do TMIG15 e do K14 no próprio PR 2 (N-06 antecipada para o PR 2; TEST_STRATEGY).

**Migration do índice `market_runs_job_idx` (PR 4; número definido na implementação, depois da 015; não criada; v3.5, NV1/NV2):** `SET LOCAL lock_timeout = '5s'; CREATE INDEX market_runs_job_idx ON market_ingestion_runs (job_id) WHERE job_id IS NOT NULL;`. Aditiva e não única (não muda os locks de R); compatível com o código anterior, que não lê `job_id`; o `CREATE INDEX` pega lock `SHARE` em `market_ingestion_runs` pelo tempo de construção, então é aplicada fora de pico; `55P03` → `ROLLBACK` completo e repetição. Down: `SET LOCAL lock_timeout = '5s'; DROP INDEX market_runs_job_idx;`. Ordem: o índice só é removido **depois** de revertido o código do PR 4. Enquanto o código do PR 4 estiver ativo, o índice deve permanecer: sem ele a guarda continua correta, mas cada execução do `jobs.cleanup` fica lenta.

**Migration da tabela `job_reconciliations` (PR 6; número definido na implementação; não criada; v3.5.1, P2-2):** aditiva (tabela nova, sem FK), compatível com o código anterior. Down = `DROP TABLE job_reconciliations`, que **apaga os registros**, inclusive os de jobs já excluídos pelo `jobs.cleanup`, para os quais o registro é a **única** evidência do estado final do job (as runs permanecem, mas sem esse estado). **Não executar** esse down sem, nesta ordem: (1) reverter o código do PR 6; (2) backup recente; (3) exportação completa da tabela (`\copy (SELECT * FROM job_reconciliations) TO …` pelo `psql`, somente leitura) guardada com o backup. **Não há procedimento de reimportação definido** (pendência do PR 6): a exportação preserva a evidência para consulta, mas não existe forma documentada de devolvê-la ao banco.

**Reversão do código do PR 4 (v3.5.1, P2-2):** o `jobs.cleanup` anterior (`shared/job-handlers.ts:10`) apaga **sem guarda** os jobs `dead` com mais de 14 dias, inclusive os que a guarda estava retendo; isso acontece na primeira execução diária depois da reversão. Antes de reverter, exportar o resultado da consulta da seção 5.3 (SQL somente leitura) e guardá-lo com o backup; sem essa exportação, não reverter. As runs continuam no banco, mas o estado final do job se perde.

**Ordem de deploy da S0.2 (PR 2):** backup → conferir `schema_migrations` → aplicar **014, 015 e 016** (um único processo; a 016 com `lock_timeout`, v3.6.11, V3610-04) → validar a definição do índice pela consulta a `pg_index` da seção 2.2.1 e a existência de `prestart_returns`, `prestart_error`, `job_prestart_evidence` e `worker_commit_probe` → drenar e parar o worker atual → subir o worker S0.2. **Rollback:** sempre o **código primeiro**. Reverter a 016 só depois do código e da **exportação** de `job_prestart_evidence` e dos contadores; reverter a 015 (`DROP INDEX`) só depois da 016, com motivo, e **nunca** com o worker S0.2 ativo.

**Ordem de reversão das migrations (v3.5.1, P2-3; reescrita na v3.5.4, A-01/A-03):**
- **Existentes no repositório:** 001–014; a mais recente é a 014. **Previstas, não criadas:** 015 e **016** (PR 2; v3.6.11, V3610-04), migration do índice (PR 4), migration da tabela de reconciliação (PR 6); os números das duas últimas são definidos na implementação.
- **Mecanismo real** (`db/migrate.ts`, função `rollback`): `migrate:down --steps=N` lê as N linhas de `schema_migrations` de **maior nome** (`ORDER BY name DESC`), confere **apenas** que todas têm `.down.sql` (001–004 não têm, e o pedido que as alcance é recusado inteiro antes de qualquer reversão) e então as desfaz uma a uma, **cada uma na sua própria transação**. **O pedido não é atômico:** se um down do meio falhar, os anteriores já ficaram confirmados e os seguintes continuam aplicados. N é sempre contado em `schema_migrations` no momento, nunca fixo.
- **Execução recomendada (v3.5.5, N-05): um passo por vez.** Rodar `migrate:down --steps=1`; conferir em `schema_migrations` qual migration foi desfeita e qual é agora a de maior nome; fazer as reversões de código e as exportações exigidas antes do passo seguinte ("Ordem segura"); só então repetir. Um único `--steps=N` que cubra vários passos pula essas reversões e exportações intercaladas e não deve ser usado com a S0.2. A tabela de destinos abaixo é só para saber quantos passos separam o estado atual do destino, sob a premissa que ela declara.
- **Terminologia:** "**estado após a NNN**" = a NNN continua aplicada e tudo o que veio depois dela foi desfeito; "**down da NNN**" = a NNN é desfeita (o banco volta ao estado após a migration anterior). A especificação não usa "chegar à NNN".
- **Onde o `migrate:down` roda: artefato de reversão × build da aplicação (v3.5.6, S7-03; conferido em `db/migrate.ts`, `server.ts`, `db/bootstrap-admin.ts` e `apps/api/package.json`).** Os scripts `migrate` e `migrate:down` executam `tsx src/db/migrate.ts`, e `migrate.ts` lê as migrations do diretório `migrations` **ao lado do próprio arquivo**. O down da NNN só funciona a partir de um **artefato de reversão, definido pelo conteúdo** (v3.5.7, S8-08): uma cópia do código-fonte do repositório (não o `dist/`: o `build` é `tsc`, que não copia arquivos `.sql`) num commit que contenha os `.down.sql` de **todas** as migrations que serão desfeitas, isto é, as que estão em `schema_migrations` acima do destino. **Não se presume** que o commit em execução sirva: o DEPLOYMENT permite aplicar migrations antes de publicar o código que as usa ("Ordem em ambiente existente"), e então o build em execução pode não ter os arquivos; também não serve qualquer commit anterior. Antes de cada passo, conferir: (a) qual é a migration de maior nome em `schema_migrations` e que o `.down.sql` dela existe no artefato; (b) que o arquivo de subida com o mesmo nome existe no artefato e corresponde ao que foi aplicado (`schema_migrations` guarda só o nome, então a correspondência do conteúdo é conferida pelo histórico do repositório); (c) que `tsx` e as demais dependências estão instaladas (`tsx` é `devDependency`); (d) acesso ao banco com as mesmas variáveis de ambiente da API (`migrate.ts` importa o `pool`, que valida o ambiente). **Um build anterior não serve como artefato de reversão:** o build anterior ao PR que trouxe a NNN não tem `NNN_*.down.sql`, e o `rollback` recusa o pedido ("não é reversível"). Origem dos arquivos existentes: 012 no PR #15, 013 no PR #16, 014 no PR #18; a 015 virá no PR 2, a do índice no PR 4 e a da tabela no PR 6. **O artefato de reversão nunca é iniciado como API nem como worker**, e nele não se rodam `migrate`, `seed` nem `bootstrap:admin` (os três chamam `migrate()`, que reaplicaria as migrations desfeitas). O **build da aplicação** em execução é o de cada etapa [código] da "Ordem segura", distinto do artefato de reversão.
- **Comandos que executam migrations × processos que só executam a aplicação (v3.5.6, S7-03; ampliado na v3.5.7, S8-07; código conferido):** executam `migrate()`: `npm run migrate` (inclusive quando é etapa do "Passo a passo" de deploy ou de qualquer etapa automática de pipeline), `seed` (`db/seed.ts`; recusa produção), `bootstrap:admin` (`db/bootstrap-admin.ts`; qualquer ambiente) e a **API fora de produção**, no boot (`server.ts`: com `NODE_ENV` diferente de `production`, `migrate()` roda antes de abrir a porta e aplica toda migration que o build conhece e que não está em `schema_migrations`). Só executam a aplicação: a API em produção, que não migra no boot, e o worker, que não chama `migrate()`.
- **Proibição (preservar o rollback):** durante e depois da sequência, **não rode** `npm run migrate`, `seed`, `bootstrap:admin` nem etapa automática de deploy que invoque `migrate()` a partir de um build ou artefato que contenha uma migration já desfeita (inclusive o artefato de reversão), e **não inicie nem reinicie** a API fora de produção a partir desse build: qualquer um deles reaplicaria o que foi desfeito. Também não inicie nem reinicie API ou worker com um build que dependa de schema já removido (regra geral de DEPLOYMENT, "Reverter").
- **Não é ordem de parar serviço:** uma API ou um worker em execução, cujo build é compatível com o schema resultante, **não precisa ser parado** por causa da reversão; o que se evita é o início ou reinício de um build que reaplique migrations ou dependa de schema incompatível. No passo 4 da "Ordem segura", fora de produção, o build anterior ao PR 2 (que contém os arquivos da 014, mas nenhum código que use as colunas dela) pode continuar em execução depois do down da 014, mas não pode ser reiniciado: o próximo início da API usa o build anterior ao PR 1 (#18). Nenhuma interrupção de serviço é recomendada sem essa necessidade técnica.
- **Limitação declarada (informação necessária antes de um rollback real):** esta documentação não define como os artefatos de homologação e de produção são montados nem onde rodam (o provedor não está escolhido): se contêm `src/db/migrations` e `tsx`, e quais migrations o build de cada etapa conhece (um build iniciado com `npm start` usa `dist/db/migrate.js`, que procura `dist/db/migrations`; o conteúdo desse diretório depende da montagem; por inferência do código, sem execução, se ele não existir, `migrate()` falha no boot da API fora de produção ao listar o diretório). Antes de um rollback nesses ambientes é preciso confirmar (a) onde o artefato de reversão roda, com acesso ao banco, e (b) quais migrations cada build da aplicação contém; sem essas informações, o procedimento não é executável com segurança naquele ambiente, e esta especificação não as presume.

**Destinos de rollback**, contados com a **016 aplicada e nada depois**, a configuração depois do PR 2 (v3.6.12, V3611-06; até a v3.6.11, a tabela contava só com a 015). Se a migration do índice do PR 4 e a da tabela do PR 6 também estiverem aplicadas, somar uma unidade a N para cada uma; os passos destrutivos dessas duas vêm antes (ver "Ordem segura"):
| Destino | `--steps` | Desfaz | `runs.job_id`, `runs.job_lease_token`, `jobs.claimed_at` | `runs.feed_upload_id` | Outras perdas |
|---|---|---|---|---|---|
| 0. Estado após a 015 | 1 | só a 016 (colunas `jobs.prestart_returns` e `prestart_error`; tabelas `job_prestart_evidence` e `worker_commit_probe`) | permanecem | permanece | **contadores de devoluções e evidências** (exportar antes; passo 3 da "Ordem segura") |
| 1. Estado após a 014 | 2 | 016 e 015 (índice `jobs_ownership_key_uq`) | **permanecem** | permanece | as da linha 0 |
| 2. Down da 014 (estado após a 013) | 3 | 016, 015 e 014 | **removidas** (com `jobs.lease_token`, `jobs.lease_expires_at` e o índice `jobs_lease_expiry_idx`) | permanece | as da linha 0 |
| 3. Down da 013 (estado após a 012) | 4 | 016, 015, 014 e 013 | removidas | **removida** (com `runs.source_as_of`) | as da linha 0; `market_feed_uploads.regressive` e `prior_reference`; `market_listings.source_as_of` e `first_source_as_of` (base da marca d'água S0.1) |
| 4. Down da 012 (estado após a 011) | 5 | 016, 015, 014, 013 e 012 | removidas | removida | as da linha 0; tabelas `market_run_metrics` e `market_freshness_snapshots` (telemetria S0) |

Nenhum desses downs apaga `market_feed_rows` nem `market_feed_uploads.run_id`. **Contagem conforme o estado atual:**
- hoje, só com a 014 aplicada, os destinos 2 a 4 exigem dois passos a menos, e os destinos 0 e 1 não se aplicam;
- com a 015 e sem a 016, todos os destinos exigem um passo a menos, e o destino 0 não se aplica.

Em qualquer caso, a execução recomendada continua sendo um `--steps=1` por vez.

**Exportações obrigatórias, por momento** (todas pelo `psql`, `\copy (…) TO '<arquivo>' WITH (FORMAT csv, HEADER)`, somente leitura, guardadas com o backup recente; **não há procedimento de reimportação** em nenhum caso: a exportação preserva a evidência para consulta, não para devolvê-la ao banco; e **nada impede tecnicamente** o operador de seguir sem ela, porque `migrate:down` não tem trava: a proteção é este procedimento):
- **Antes do down da tabela do PR 6** (primeiro passo destrutivo da ordem; a tabela só existe até aqui): `SELECT * FROM job_reconciliations`.
- **Antes de reverter o código do PR 4** (o `jobs.cleanup` anterior volta a apagar jobs `dead` antigos sem guarda): o resultado da consulta da seção 5.3.
- **Antes do down da 014** (destino 2 ou além): (E1) `SELECT r.id, r.source_id, r.job_id, r.job_lease_token, r.status, r.complete, r.error_code, r.started_at, r.finished_at, r.feed_upload_id, r.seen_count, r.created_count, r.updated_count, r.price_changes, r.rejected_count FROM market_ingestion_runs r WHERE r.job_id IS NOT NULL`; (E2) `SELECT id, type, payload, dedup_key, status, attempts, max_attempts, claimed_at, finished_at, last_error FROM jobs`. As duas só funcionam **antes** desse down (depois dele, `job_id` e `claimed_at` não existem). E2 contém **só os jobs que ainda existem** no momento da exportação. Podem já ter sido apagados pelo `jobs.cleanup` (retenção de 14 dias para `succeeded`/`dead`, `shared/job-handlers.ts:10`): enquanto o código do PR 4 esteve ativo, os jobs não retidos pela guarda; depois da reversão do PR 4 (passo 2), também os jobs `dead` com run confirmada, na execução diária seguinte. Para os apagados, a evidência que resta é: o retrato no registro `job_reconciliations`, se o PR 6 existiu e o job tinha run confirmada (exportação do passo 1); o resultado da consulta da seção 5.3, para os jobs `dead` com run confirmada que ainda existiam no passo 2; e o `job_id` gravado nas próprias runs (E1). **Não são recuperáveis por nenhuma exportação:** o estado final, `attempts`, `claimed_at` e `last_error` de jobs apagados que não estavam nesses dois conjuntos (por exemplo, jobs `succeeded` antigos ou de outros tipos).
- **Antes do down da 013** (destino 3 ou além): (E3) `SELECT id, source_id, status, started_at, finished_at, feed_upload_id, source_as_of FROM market_ingestion_runs WHERE feed_upload_id IS NOT NULL` (todas as runs com upload, de qualquer caminho, não só as do caminho J); (E4) `SELECT id, source_id, status, as_of, regressive, prior_reference, run_id, sha256, created_at, ingested_at FROM market_feed_uploads`; (E5) `SELECT id, source_id, source_as_of, first_source_as_of FROM market_listings`.
- **Antes do down da 012** (destino 4): as tabelas `market_run_metrics` e `market_freshness_snapshots`, se a telemetria precisar ser preservada.

**Ordem segura, inversa à de deploy (v3.5.4; código S0.1 e S0 incluídos na v3.5.5, N-04).** Três tipos de passo, nunca atômicos entre si: **[código]** voltar API e worker a um build anterior (o que reverte também o código de todos os PRs posteriores, inclusive os PRs 5 e 3, que não têm migration); **[exportação]** somente leitura; **[migration]** um `migrate:down --steps=1`.
1. [código] build anterior ao PR 6 → [exportação] `job_reconciliations` → [migration] tabela do PR 6;
2. [exportação] consulta da seção 5.3 → [código] build anterior ao PR 4 → [migration] índice do PR 4;
3. [código] build anterior ao PR 2 (código atual, sem S0.2) → **[exportação] `job_prestart_evidence` (todas as linhas) e `SELECT id, prestart_returns, prestart_error FROM jobs WHERE prestart_returns > 0`** → **[migration] 016** → [migration] 015 (v3.6.11, V3610-04: sem a exportação e o down da 016 antes, o `--steps=1` desfaria a 016 sem exportar);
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
A auditoria independente, de leitura, do commit `ebc3bbe` considerou a v3.6.5 **aprovada com ressalvas**: sem P0/P1, um P2 novo e catorze P3 (três correções incompletas da v3.6.5). A v3.6.6 corrige todos, só na documentação; fencing, token, CAS, `SKIP LOCKED`, ordem de locks, teorema da §4, decisão A1, guarda na TX1 e F-08 inalterados; sem parâmetro novo, regra de parâmetro nova ou mudança da matriz V1–V13. **Divergência registrada (V365-01):** a auditoria propôs a liberação com o `SELECT … FOR UPDATE` filtrado pelo token; esse filtro devolveria 0 linhas sem esperar a transação antiga do claim (a versão visível ainda é `queued`; semântica do READ COMMITTED; o EXP-M9 citado aqui não cobre esse cenário, como a v3.6.7 precisou, V366-08), e por isso a liberação do claim trava **só pelo `id`** e mantém o token no CAS do `UPDATE`.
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
A auditoria independente, de leitura, do commit `15c6151` considerou a v3.6.6 **aprovada com ressalvas**: sem P0/P1, dois P2 e oito P3, com V365-01, V365-09 e V365-12 parciais. A v3.6.7 corrige os dez, só na documentação; fencing, token, CAS, `SKIP LOCKED`, ordem de locks, teorema da §4 (só a redação dos itens 1 e 3 acompanha a exceção já existente), decisão A1, guarda na TX1, F-08 e a matriz V1–V13 inalterados; nenhum bloco SQL alterado; sem parâmetro novo nem regra de parâmetro nova. **A v3.6.7 não tinha sido auditada quando esta tabela foi escrita** (foi auditada depois: seção 11.21); a tabela registra o que a redação corrigiu, não a validação.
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

**Não verificado empiricamente (para a auditoria):** o comportamento do `SELECT … WHERE id FOR UPDATE` diante de uma atualização não confirmada (semântica documentada do READ COMMITTED; nenhum experimento); se um `FOR UPDATE` em espera atrasa ou é ultrapassado por locks compatíveis posteriores; a implementabilidade do *wrapper*/proxy dos ramos (e1)–(e6) do TY3; a classificação do `25P03` pelo `pg` 8.23.1 fora do que o código mostra (verificação: TY3 (c) e TY5, no PR 2 e no PR 4; dono atribuído na v3.6.8, V367-09). **Risco residual registrado:** `COMMIT` do claim que chega ao servidor depois de esgotado o orçamento da liberação (§5).

#### 11.21 Auditoria independente da v3.6.7 → v3.6.8
A auditoria independente, de leitura, do commit `ceee797` considerou a v3.6.7 **aprovada com ressalvas**: sem P0/P1, quatro P2 e oito P3, com V366-02, V366-04, V366-07 e V366-10 parciais. O usuário aprovou duas decisões de desenho: **V367-01**, não aceitar perda silenciosa, com a liberação adiada em t0 + IT + ST como direção e exigência de demonstrar durabilidade; **V367-02**, limites finitos no cliente derivados dos orçamentos, sem keepalive como substituto. A v3.6.8 é só documental. **Blocos SQL alterados:** o da seção 5 (claim com carimbo único; heartbeat com `GREATEST`) e o da §5.2 (classificação de execução não iniciada no (R-b)); fencing, token, CAS, `SKIP LOCKED` (o subselect do claim e o (R-a) são os mesmos), ordem de locks, A1, guarda na TX1, F-08, teorema da §4, matriz V1–V13 e pendências inalterados; sem parâmetro novo nem regra de parâmetro nova. **A v3.6.8 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.22; a tabela de ordens O1–O14 abaixo é substituída pela da seção 11.22).

**Demonstração pedida para V367-01 (durabilidade):** a liberação adiada **não é durável** (memória do processo; perdida em morte, SIGKILL ou saída no SIGTERM antes do instante; inócua com rede interrompida ou com lock ainda segurado por espera de replicação síncrona; e só cabe antes do TTL quando IT/1000 + ST/1000 + LT/1000 < TTL, o que as regras não implicam). Por isso ela ficou como atalho de latência, e a garantia durável passou a ser a **devolução pela recuperação**, decidida só pelo estado gravado (`locked_at = claimed_at` com lease S0.2), com o batimento inicial obrigatório antes do handler. Nenhum mecanismo devolve o job antes do TTL de forma garantida, porque até lá o lease é válido e só o próprio worker age.

**Ordens de eventos (t0 = fim do `UPDATE` do claim; t_r = início da liberação imediata, logo depois de o worker perceber o resultado desconhecido; liberação imediata E1–E3 ≈ 18 s a partir de t_r; adiada em t0 + 65 s; recuperação a partir de t0 + TTL + G):**
| # | Ordem | Desfecho na v3.6.8 | Teste |
|---|---|---|---|
| O1 | `COMMIT` confirma antes da liberação | E1 libera, `attempts − 1` | TY3 (e1) |
| O2 | sem `COMMIT`, socket fechado | `ROLLBACK`; nada a liberar | TY3 (e2) |
| O2b | `ROLLBACK` durante a espera da liberação | lock obtido, `queued`, sem escrita | TY3 (e2b) |
| O3 | `COMMIT` durante a espera de E1–E3 | reavaliação; liberação | TY3 (e4) |
| O4 | `COMMIT` durante uma pausa | a execução seguinte libera | dedução; coberto por (e4) com o repasse na pausa |
| O5 | sem `COMMIT`; IT dentro de E1–E3 | `ROLLBACK`; sem escrita | dedução (IT ≤ 18 s) |
| O6 | sem `COMMIT`; IT depois de E3 | desistência; `ROLLBACK` depois; correto | TY3 (e3) |
| O7 | `COMMIT` chega depois de E3 e antes de IT | `running` sem início; liberação adiada em t0 + 65 s ou devolução durável; **sem tentativa consumida, nunca `dead`** | TY3 (e3b); TR6 |
| O8 | `COMMIT` preso em espera de replicação síncrona | lock até o fim da espera (≤ ST se cancelada por `statement_timeout`: hipótese); depois, como O7; se a espera não terminar, a recuperação pula a linha (vivacidade) | TR6 (sem replicação); hipótese registrada |
| O9 | cliente sem perceber a falha | limitado por QT (V367-02); liberação tardia depois de devolução ou de novo claim: CAS com 0 linhas | TY3 (h); linha 6e |
| O10 | proxy ou NAT mantendo o socket | combinações de O6, O7 e O9 | TY3 (e3), (e3b), (h) |
| O11 | SIGTERM | uma execução da liberação e a adiada pendente uma vez; depois, devolução durável | TY4 |
| O12 | resultado desconhecido da própria liberação | nova execução direta | TY3 (e6a) |
| O13 | worker morre entre o `COMMIT` do claim e o batimento inicial | devolução durável, sem tentativa consumida | TR6 |
| O14 | batimento inicial confirma no banco e a resposta se perde; sem contato por SF | resíduo: tratado como execução iniciada (seção 5) | TL7 |

| Achado | Severidade | Correção na v3.6.8 | Onde |
|---|---|---|---|
| V367-01 COMMIT tardio; perda silenciosa | P2 | batimento inicial antes do handler; carimbo único no claim e `GREATEST` no heartbeat; devolução durável pela recuperação sem consumir tentativa e nunca `dead`; liberação adiada como atalho; ordens O1–O14; resíduo O14 registrado | §3.4; §5 (bloco SQL e texto); §5.2 (bloco SQL); §9; BUSINESS_RULES; TR6, TL7, TY3 (e3b); ROADMAP |
| V367-02 sem limite no cliente | P2 | CA = LT na aquisição (no código do protocolo, não no pool); QT = ST + LT por consulta (12 s na recuperação); tratamento do resultado desconhecido; pior caso por execução; keepalive não substitui | §3.4; DEPLOYMENT; TY3 (h) |
| V367-03 outro dono esperando a liberação | P3 | `ROLLBACK` imediato quando a linha não é do claim; efeitos sobre NOVO; execução órfã | §5; §2.1 (6e) |
| V367-04 mutante equivalente | P2 | mutação passa a remover a conferência no cliente e no CAS; CAS isolado por inspeção | TEST_STRATEGY |
| V367-05 (e5b) não determinístico | P2 | condição HBQ/1000 > 3 × LT/1000 + 3 na variante de batimento; o batimento pausado de B falha e isso é esperado | TEST_STRATEGY |
| V367-06 base da garantia do primeiro batimento | P3 | C3, R-SF e R-HBT; hipótese exclui espera de replicação síncrona | §5; §6.2; DEPLOYMENT |
| V367-07 tabela da §6.2 quebrada | P3 | linha em branco removida | §6.2 |
| V367-08 unidades misturadas | P3 | IT/1000 > 3 × LT/1000 + 3 e afins | §3.4; §5; TEST_STRATEGY |
| V367-09 exceção e referências | P3 | "Por que não há ciclo" (§2); regra 10 e vírgula na BUSINESS_RULES; cabeçalho do TY1–TY3; nota no §11.19; dono da verificação do `25P03` | SYSTEM_ARCHITECTURE; BUSINESS_RULES; TEST_STRATEGY |
| V367-10 idas ao banco | P3 | contagem por ida sequencial, protocolo simples ou estendido, inclusive liberação e batimento inicial | §3.4 |
| V367-11 lacunas de teste | P3 | ramo (e2b); TY3 (e1)–(e6) em PostgreSQL 14 e 16 e em K14 e K15; TY3 (f) em processo filho | TEST_STRATEGY; ROADMAP |
| V367-12 failover | P3 | premissa explícita | §3.4; DEPLOYMENT |
| Pior caso com auto-fence | P3 | SF + 3 × HBQ/1000 = 130 s | §6.2 |

**Limitações (para a auditoria):** nada foi executado (nenhum teste S0.2 existe; banco não autorizado). **Deduzido da semântica documentada do PostgreSQL:** espera e reavaliação do `FOR UPDATE` pelo `id`; avaliação das expressões do `UPDATE` sobre os valores antigos da linha (base do (R-b)); um único `clock_timestamp()` por subconsulta `FROM` no claim. **Hipóteses:** cancelamento da espera de replicação síncrona por `statement_timeout`; comportamento de fila de lock (§5); proxy, NAT e PgBouncer; implementabilidade do proxy de teste. **Resíduo:** O14 (seção 5). **Premissa:** nenhum failover com perda de transações confirmadas.

#### 11.22 Auditoria independente da v3.6.8 → v3.6.9
A auditoria independente, de leitura, do commit `3c8b5a1` considerou a v3.6.8 **reprovada, com escopo estreito**: sem P0, um P1 (G2 absoluta contradita pelo O14), seis P2 e cinco P3; desenho de segurança íntegro. O usuário aprovou duas decisões: **V368-03**, contador persistido de devoluções antes do início, separado de `attempts`, com coluna e migration planejadas para o PR 2; **V368-06**, `statement_timeout=0` antes do `COMMIT`, mantendo o limite do cliente. A v3.6.9 é só documental.

**Mudanças de desenho (identificadas):** (1) devolução antes do início com contador, limite 5, `prestart_error`, `last_error` preservado e backoff a partir da segunda (decisão aprovada; o backoff é acréscimo justificado); (2) colunas planejadas `jobs.prestart_returns` e `jobs.prestart_error` (migration do PR 2, não criada); (3) `SET LOCAL statement_timeout=0` antes do `COMMIT` em **todas** as transações do protocolo que escrevem (decisão aprovada para claim, heartbeat, revogações e TX3; extensão às demais, justificada pelo mesmo risco); (4) aviso no `COMMIT` tratado como resultado desconhecido; (5) liberação graceful antes do início repetida até h_b + HBQ/1000 + TTL + G; (6) claim devolve `payload::text`; (7) batimento inicial com QT_SB = HBQ + HBL e pausa HBL; aborto de todo batimento em voo por SF a partir do PR 2; (8) `ROLLBACK` imediato no ramo sem escrita da liberação do claim. **Blocos SQL alterados:** 2 (TX0, TX1), 3 (TX2), 4 (TX3), 5 (TX-F), 6 (seção 5), 7 (§5.2) e 11 (§8): em todos, `SET LOCAL statement_timeout=0` antes do `COMMIT`; no 6, também `payload::text`, a devolução antes do início e o `ROLLBACK` imediato; no 7, a devolução antes do início no ramo NS. Inalterados: 1, 8, 9 (registro de reconciliação do `jobs.cleanup`, fora do protocolo) e 10 (guarda F-03). Fencing, token, CAS, `SKIP LOCKED`, ordem de locks, A1, guarda na TX1, F-08, teorema da §4, matriz V1–V13 e pendências preservados. **A v3.6.9 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.23; o `SET LOCAL statement_timeout=0` e as ordens R1–R9 desta seção foram **revertidos ou substituídos** pela v3.6.10).

**Ordens de eventos do V368-06** (L = `COMMIT` gravado localmente; A = confirmação da réplica síncrona; S = resposta de sucesso ao cliente; Q = estouro de QT no cliente; D = desconexão; F = failover; C = cancelamento da espera; W = aviso no `COMMIT`):
| # | Ordem | Antes (ST no `COMMIT`) | v3.6.9 | Garantia |
|---|---|---|---|---|
| R1 | L, A, S | confirmado | confirmado | durável |
| R2 | L, ST estoura, C, S + W | cliente via sucesso; transação só local | ST não estoura (0); segue esperando A | evita confirmar o que pode ser perdido |
| R3 | L, (espera), Q, D | — | resultado desconhecido; conexão destruída sem `ROLLBACK`; no servidor, a espera é cancelada pela desconexão e a transação fica confirmada localmente | o worker não age como confirmado: claim → liberação do claim (não executa); heartbeat → falha; revogação → releitura NV9; TX3 → releitura §3.3; as releituras decidem pelo estado visível no momento |
| R4 | L, (espera), Q, D, A | — | desconhecido; depois durável | releitura vê a escrita; correto |
| R5 | L, (espera), Q, D, F antes de A | — | desconhecido; o novo primário não tem a escrita | releitura no novo primário vê o estado anterior e age sobre ele (claim: job `queued`, liberação sem escrita; revogação: nova execução; TX3: refeita no orçamento); correto **se** o failover só promover réplica que tinha tudo o que foi confirmado por S |
| R6 | L, A, Q antes de S | — | desconhecido; durável | releitura vê a escrita |
| R7 | cancelamento administrativo (`pg_cancel_backend`) durante a espera | S + W | S + W: **aviso → resultado desconhecido** (regra iii) | o worker não age como confirmado |
| R8 | F com perda de transações já respondidas com S sem W (replicação assíncrona, `synchronous_commit` local ou `off`, promoção de réplica atrasada) | perda | perda | **fora da garantia**: premissa de failover (§3.4; DEPLOYMENT) |
| R9 | sem réplica síncrona configurada | L, S | L, S | durável só na durabilidade local; failover com perda = R8 |

**Configuração exigida (DEPLOYMENT):** `synchronous_commit` `on` ou `remote_apply` para o role do worker, `synchronous_standby_names` com ao menos uma réplica síncrona e failover que só promova réplica síncrona confirmada; sem isso, vale só a durabilidade local (R9) e a premissa de failover. **Hipóteses (não verificadas):** que `statement_timeout` se aplica à espera de replicação no `COMMIT` e que a desconexão do cliente a cancela com a transação confirmada localmente; que todo cancelamento da espera chega ao cliente como aviso durante o `COMMIT`.

**Ordens O1–O14 na v3.6.9** (substituem a tabela da §11.21; t_r = início da liberação imediata):
| # | Ordem | Desfecho na v3.6.9 | Teste |
|---|---|---|---|
| O1 | `COMMIT` do claim confirma antes da liberação | E1 devolve antes do início (`attempts − 1`, `prestart_returns + 1`) | TY3 (e1) |
| O2 | sem `COMMIT`, socket fechado | `ROLLBACK` no servidor; liberação faz `ROLLBACK` imediato | TY3 (e2) |
| O2b | `ROLLBACK` durante a espera | lock obtido, `queued`, `ROLLBACK` imediato | TY3 (e2b) |
| O3 | `COMMIT` durante a espera de E1–E3 | reavaliação; devolução | TY3 (e4) |
| O4 | `COMMIT` durante uma pausa | a execução seguinte devolve | **TY3 (e4b)** (v3.6.9, V368-09) |
| O5 | sem `COMMIT`; IT dentro de E1–E3 | `ROLLBACK`; sem escrita | dedução (IT/1000 ≤ 18) |
| O6 | sem `COMMIT`; IT depois de E3 | desistência; `ROLLBACK` depois; correto | TY3 (e3) |
| O7 | `COMMIT` chega depois de E3 e antes de IT | `running` sem início; liberação adiada ou recuperação: devolução antes do início | TY3 (e3b); TR6 |
| O8 | `COMMIT` em espera de replicação síncrona | com ST = 0 no `COMMIT`, a espera não é cancelada por ST; a liberação recebe `55P03`; depois do fim da espera, O7; se não terminar, a recuperação pula a linha (vivacidade) | TY3 (j), homologação com réplica síncrona |
| O9 | cliente sem perceber a falha | limitado por QT; liberação tardia: CAS com 0 linhas | TY3 (h); 6e |
| O10 | proxy, NAT, PgBouncer | combinações de O6, O7, O9 (hipótese) | TY3 (e3), (e3b), (h) |
| O11 | SIGTERM | devolução de uma execução (claim confirmado sem batimento, ou liberação do claim), adiada pendente executada uma vez; depois, recuperação | **TY4 (b)–(d)** (v3.6.9, V368-09) |
| O12 | resultado desconhecido da própria liberação | nova execução direta | TY3 (e6a) |
| O13 | worker morre entre o claim e o batimento inicial | recuperação: devolução antes do início | TR6 |
| O14 | batimento inicial confirma; resposta perdida | liberação graceful repetida até h_b + HBQ/1000 + TTL + G devolve antes do início; resíduo (a)/(b) da seção 5: tratado como execução iniciada; detectado pela lista do PR 6 | TL7; TC6 |
| O15 | 6ª devolução antes do início do mesmo job | `dead`, `last_error` do limite, alerta, lista para intervenção | TR7 |

| Achado | Severidade | Correção na v3.6.9 | Onde |
|---|---|---|---|
| V368-01 G2 absoluta × O14 | P1 | G2 qualificada (sem batimento inicial confirmado no banco; `dead` só pelo limite); O14 como exceção; regra 3 e tabela de tentativas | §5; BUSINESS_RULES |
| V368-02 O14 redutível; sem detecção | P2 | liberação graceful repetida até h_b + HBQ/1000 + TTL + G; resíduo reduzido a (a)/(b); detecção no PR 6 com responsável; "antes de SF" corrigido | §5; §3.4; ROADMAP; TC6, TC7 |
| V368-03 devoluções sem limite; `payload` convertido antes; `last_error` | P2 | contador persistido (decisão), limite 5, idempotência, `dead` no limite, métrica e alerta; `payload::text`; `prestart_error` | §5; §5.2; DATABASE_SCHEMA; TR6, TR7 |
| V368-04 G3 no PR 2 | P2 | G3 por PR | §5 |
| V368-05 batimento inicial sem limite no PR 2 | P2 | QT_SB = HBQ + HBL; pausa HBL; aborto por SF | §3.4; §5; §9; TL7 |
| V368-06 ST no `COMMIT` com replicação síncrona | P2 | ST = 0 antes do `COMMIT` (decisão); aviso = desconhecido; sem `ROLLBACK` depois de desconhecido; ordens R1–R9; configuração exigida | §3.4; blocos SQL; DEPLOYMENT; TY3 (i), (j) |
| V368-07 mutação de dois `clock_timestamp()` | P3 | inspeção do SQL | TEST_STRATEGY |
| V368-08 `COMMIT` no ramo sem escrita | P3 | `ROLLBACK` imediato no bloco | §5 |
| V368-09 testes de O4 e O11 | P3 | TY3 (e4b); TY4 (b)–(d) | TEST_STRATEGY |
| V368-10 retentativas; unidades; t_r | P3 | cadeia com retentativas e aborto por SF; unidades; t_r definido | §6.2; §11.21 |
| V368-11 `ROLLBACK` depois de timeout; CC no pior caso; conexões abandonadas | P3 | regra (v) do `COMMIT` sem ST; pior caso com CC; conexões abandonadas | §3.4 |
| V368-12 editoriais | P3 | status da §11.20/§11.21 e do CHANGELOG; "pendências" no CHANGELOG; DATABASE_SCHEMA; §10; `last_error` preservado | vários |

**Limitações (para a auditoria):** nada foi executado (nenhum teste S0.2 existe; banco e migration não autorizados). Deduzido da semântica documentada: valores antigos nas expressões do `UPDATE` (base do contador e do (R-b)); `SET LOCAL` vale para o `COMMIT` da mesma transação; `jsonb` convertido pelo `pg-types` e `text` não. Hipóteses: efeito de `statement_timeout` e da desconexão na espera de replicação síncrona; todo cancelamento da espera produz aviso no `COMMIT`; criação de conexão limitada pelo TCP do sistema operacional; fila de lock; PgBouncer, proxy e NAT. Resíduo: O14 (a)/(b). Premissa: failover sem perda de transações confirmadas (R8).

#### 11.23 Auditoria independente da v3.6.9 → v3.6.10
A auditoria independente, de leitura, do commit `9410008` considerou a v3.6.9 **aprovada com ressalvas**: sem P0/P1, quatro P2 (V369-01 a V369-04) e seis P3 (V369-05 a V369-10); núcleo de segurança preservado. O usuário decidiu: **V369-01, opção A** (reverter o `statement_timeout=0` antes do `COMMIT`; ST finito continua no `COMMIT`; aviso, erro, desconexão ou falta de confirmação inequívoca não autorizam o handler; conexão descartada sem `ROLLBACK`); **V369-04, tabela própria de evidências duráveis** (inserção atômica; correlação, motivo, estado de tratamento e retenção definidos). A v3.6.10 é só documental; migration apenas especificada.

**Mudanças de desenho (identificadas):** (1) reversão do `SET LOCAL statement_timeout=0` em todos os blocos (decisão); (2) `SET LOCAL client_min_messages='warning'` em toda transação do protocolo e classificação da resposta ao `COMMIT` por severidade (V369-02); (3) **pausa de reivindicação** com sonda depois de `COMMIT` desconhecido (acréscimo justificado: impede `dead` em massa pelo contador com a réplica síncrona fora); (4) tabela `job_prestart_evidence` e inserção na mesma transação da devolução que leva a `dead` e da recuperação de suspeitos de O14 (decisão); (5) migration **016** especificada (colunas e tabela), com `lock_timeout`, down, ordem de rollback e revisão do K14/TMIG15 no PR 2 (N-06 antecipada); (6) liberação graceful antes do início repetida até resposta definitiva, sem prazo; (7) liberação adiada imediata quando o instante já passou. **Blocos SQL alterados em relação à v3.6.9:** 2, 3, 4, 5 e 11 (retirada do `SET` de ST a 0 e acréscimo do `client_min_messages`), 6 (idem, mais o `RETURNING` e a inserção da evidência na devolução, e o comentário do `ROLLBACK` na posição correta) e 7 (idem, mais a classificação no (R-a) e a inserção da evidência). Em relação à `main`, os blocos alterados continuam sendo 2, 3, 4, 5, 6, 7 e 11. Fencing, token, CAS, `SKIP LOCKED`, ordem de locks, A1, guarda na TX1, F-08, teorema da §4, matriz V1–V13 e pendências preservados (N-06 antecipada para o PR 2, sem remoção). **A v3.6.10 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.24; a afirmação de que ST limita o `COMMIT`, R2, R3, O8, O16 e a sonda sem WAL desta seção foram **corrigidos** pela v3.6.11).

**Ordens de eventos do `COMMIT` na v3.6.10** (L = gravado localmente; A = confirmação da réplica síncrona; S = sucesso ao cliente; W = aviso no `COMMIT`; Q = estouro de QT; D = desconexão; F = failover; P = pausa de reivindicação):
| # | Ordem | v3.6.10 | Garantia |
|---|---|---|---|
| R1 | L, A, S | confirmado | durável |
| R2 | L, ST no `COMMIT` estoura, espera cancelada, S + W | **desconhecido** (classificação (b)); conexão destruída sem `ROLLBACK`; P | o worker não age como confirmado; a transação está só local |
| R3 | L, (espera), Q, D | desconhecido; conexão destruída; no servidor, a desconexão **não** cancela a espera (dedução), que termina por ST com aviso a ninguém; a sessão termina ao não conseguir responder; P | processo órfão limitado a ST (V369-01) |
| R4 | L, (espera), Q, D, A | desconhecido; depois durável | releituras veem a escrita |
| R5 | L, (espera) cancelada por ST ou Q, F antes de A | desconhecido; o novo primário não tem a escrita | releituras no novo primário agem sobre o estado anterior; correto se o failover só promover réplica com tudo o que foi confirmado **sem aviso** |
| R6 | L, A, Q antes de S | desconhecido; durável | releitura vê a escrita |
| R7 | `pg_cancel_backend` durante a espera | S + W → desconhecido; P | entrega do W depende do `client_min_messages` do próprio `SET LOCAL` (V369-02) |
| R8 | `pg_terminate_backend` ou shutdown durante a espera | `FATAL`/`57P01` ou queda → desconhecido; P | — |
| R9 | `ERROR` no `COMMIT` (por exemplo, restrição adiada) | não confirmado (rollback conhecido) | a unidade segue o orçamento |
| R10 | failover com perda de transações respondidas com S **sem** W (replicação assíncrona, `synchronous_commit` `local`, `remote_write` ou `off`, promoção de réplica atrasada) | perda | **fora da garantia** (premissa; DEPLOYMENT) |
| R11 | sem réplica síncrona configurada (`synchronous_standby_names` vazio) | L, S | durável só pelo flush local com `synchronous_commit` `on`; failover com perda = R10 |

**Ordens O1–O16** (substituem as da §11.22; diferenças): O8 — o `COMMIT` em espera de replicação síncrona termina por ST com aviso → desconhecido → liberação do claim e pausa; depois, O7 (TY3 (j), homologação). O11 — TY4 (b) com o estado obtido de forma determinística (o *wrapper* retém o `BEGIN` do batimento inicial). O14 — liberação graceful repetida até resposta definitiva; resíduo (a)/(b) com **evidência durável `o14_suspect`** gravada pela recuperação (TL7, TR8). O15 — 6ª devolução: `dead` com **evidência `prestart_limit`** na mesma transação (TR7). **O16 (novo)** — réplica síncrona fora por tempo prolongado: todo `COMMIT` termina por ST com aviso; P suspende os claims; a sonda retoma quando confirmar sem aviso; o contador não é queimado (TY3 (k)).

| Achado | Severidade | Correção na v3.6.10 | Onde |
|---|---|---|---|
| V369-01 `COMMIT` sem limite no servidor | P2 | reversão do ST a 0 (decisão A); ST finito no `COMMIT`; R2/R3 corrigidas; pausa de reivindicação | §3.4; blocos SQL; §5; DEPLOYMENT; ROADMAP; TY3 (i), (k) |
| V369-02 aviso dependente de configuração | P2 | `SET LOCAL client_min_messages='warning'` em toda unidade; classificação por severidade; teste no CI com restrição adiada que emite `RAISE WARNING` (TY3 (j-ci)) | §3.4; blocos SQL; DEPLOYMENT; TEST_STRATEGY |
| V369-03 migration incompleta | P2 | migration 016 especificada (número, `lock_timeout`, down, ordem de rollback, exportação, contadores zerados no down/up); K14 por `DROP INDEX`; TMIG15 em banco próprio; TMIG16; N-06 antecipada; ajuste de `migrations.test.ts` sob autorização | §10; DEPLOYMENT; TEST_STRATEGY; ROADMAP; DATABASE_SCHEMA |
| V369-04 alerta e lista só no PR 6; evidência apagada | P2 | tabela `job_prestart_evidence` (decisão), inserção atômica, estados, retenção, G2 por PR | §5; §5.2; DATABASE_SCHEMA; DEPLOYMENT; TR7, TR8 |
| V369-05 textos contraditórios; tabela quebrada | P3 | liberação do claim, heartbeat, comentário do `ROLLBACK`, tabela da §3.4, linha do SIGTERM na BUSINESS_RULES | §3.4; §5; BUSINESS_RULES |
| V369-06 justificativa do limite | P3 | "tolera cinco, encerra na sexta"; tempos com o ciclo; comparação com `max_attempts`; reinício do contador | §5; DEPLOYMENT |
| V369-07 lacunas de testes | P3 | TR7 com o caso 4 → `queued`; TL7 com a primeira execução da graceful falhando; TL7/TR7 conferem a evidência (PR 2), não a lista do PR 6; TY5 com os `SET LOCAL` das unidades de dados; (e4b) e TY4 (b) determinísticos | TEST_STRATEGY |
| V369-08 configuração de replicação | P3 | R10/R11; `synchronous_commit` `on` ou `remote_apply`; promoção com quórum; verificação no boot | DEPLOYMENT; §11.23 |
| V369-09 cotas da liberação | P3 | liberação graceful até resposta definitiva; liberação adiada com instante passado | §3.4; §5 |
| V369-10 detecção | P3 | evidência `o14_suspect` para todos os tipos; associação upload–fonte por `dedup_key` | §5 |

**Limitações (para a auditoria):** nada foi executado (nenhum teste ou código S0.2 existe; banco e migrations não autorizados). Deduzido da semântica documentada do PostgreSQL, sem fonte local: o cancelamento por ST da espera de replicação síncrona responde sucesso com aviso; a desconexão não interrompe a espera; `client_min_messages` por `SET LOCAL` controla a entrega dos avisos da própria sessão; `ADD COLUMN` com `DEFAULT` constante não reescreve a tabela. **Hipóteses:** a sonda com `pg_current_xact_id()` espera a réplica síncrona; um `ERROR` no `COMMIT` sempre implica rollback; os patamares de alerta (definidos no PR 6); fila de locks; PgBouncer, proxy e NAT. **Resíduo:** O14 (a)/(b), agora com evidência durável. **Premissa:** failover sem perda de transações confirmadas sem aviso (R10).

#### 11.24 Auditoria independente da v3.6.10 → v3.6.11
A auditoria independente, de leitura, do commit `8e4118a` considerou a v3.6.10 **reprovada, com escopo estreito**: sem P0, um P1 (V3610-01: o `statement_timeout` não limita o `COMMIT`; a premissa da opção A estava errada), três P2 e sete P3; núcleo de segurança preservado. O usuário aprovou a **opção (1)** para o V3610-01: cancelar o processo órfão depois do estouro de QT, por conexão separada, sem enfraquecer G1. A v3.6.11 é só documental; migration apenas especificada.

**Mudanças de desenho (identificadas):** (1) **cancelamento do processo órfão** (CancelRequest com `processID` e `secretKey`; conferência por `pg_stat_activity` com pid e `backend_start`; `pg_terminate_backend` com o mesmo predicado; limites CA e W = LT; falha segura com suspensão de claims e saída depois de TTL + G) (decisão); (2) **sonda com escrita** na tabela sentinela `worker_commit_probe` (migration 016), com IT, QT e CA; (3) **marca determinística**: batimento inicial `claimed_at + 1 µs`, regulares `≥ claimed_at + 2 µs`, `o14_suspect` por igualdade; (4) ordem de deploy e de rollback com a 016 e exportação; (5) evidência da recuperação com os valores do `RETURNING`, e isolamento de linha cuja inserção falha; (6) classificação pela tag do comando; (7) `SET LOCAL synchronous_commit` com o valor validado no boot; (8) liberação graceful repetida com prazo máximo, no máximo 3 `ERROR` seguidos e execução fora do laço de claims. **Blocos SQL alterados em relação à v3.6.10:** 2, 3, 4, 5, 6, 7 e 11 (`SET LOCAL synchronous_commit` nos `BEGIN`); 6 também com as duas formas do batimento; 7 também com a classificação por igualdade e o `RETURNING` completo. Em relação à `main`, continuam alterados 2, 3, 4, 5, 6, 7 e 11. Fencing, token, CAS, `SKIP LOCKED`, ordem de locks, A1, guarda na TX1, F-08, teorema, matriz V1–V13, G1, G2, atomicidade e idempotência da evidência, ausência de `payload`, sobrevivência ao `jobs.cleanup` e limite do contador (cinco toleradas, a sexta leva a `dead`) preservados. **A v3.6.11 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.25, "aprovada com ressalvas"; o limite QT + 3 × W, as frases sobre C1 e C3 da §6.2, a cobertura só por estouro de QT, a conferência por `backend_start` sem `::text`, a cota "uma por conexão em uso" e as ordens R2–R4 desta seção foram **corrigidos** pela v3.6.12).

**Ordens de eventos do `COMMIT` na v3.6.11** (L = gravado localmente; A = confirmação da réplica síncrona; S = sucesso ao cliente; W = aviso; Q = estouro de QT; K = CancelRequest; V = verificação por `pg_stat_activity`; T = `pg_terminate_backend`; F = failover; P = pausa de reivindicação):
| # | Ordem | v3.6.11 | Garantia |
|---|---|---|---|
| R1 | L, A, S | confirmado (tag `COMMIT`, sem aviso) | durável |
| R2 | L, (espera), Q, K, S + W na conexão suspeita | **desconhecido**; conexão destruída sem `ROLLBACK`; P | órfão encerrado em QT + W (hipótese) |
| R3 | L, (espera), Q, K sem efeito em W, V vê ativo, T, V vê ausente | desconhecido; P | órfão encerrado em QT + 3 × W (hipótese) |
| R4 | L, (espera), Q, K/V/T falham ou não confirmam | desconhecido; órfão no conjunto não confirmado; claims suspensos; saída com código 1 depois de TTL + G | **falha segura**; sem acúmulo ilimitado |
| R5 | L, (espera), Q, K, A antes do efeito de K | desconhecido; durável | releituras veem a escrita |
| R6 | L, (espera) encerrada por K ou T, F antes de A | desconhecido; o novo primário não tem a escrita | releituras agem sobre o estado anterior; correto se o failover só promover réplica com tudo o que foi confirmado sem aviso |
| R7 | L, A, Q antes de S | desconhecido; K encontra o processo livre (ou já sem a consulta); V confirma | durável |
| R8 | `pg_cancel_backend` administrativo durante a espera | S + W → desconhecido; P | — |
| R9 | `pg_terminate_backend` ou shutdown durante a espera | `FATAL`/`57P01` ou queda → desconhecido; P | — |
| R10 | `ERROR` no `COMMIT`; ou tag `ROLLBACK` | não confirmado | a unidade segue o orçamento |
| R11 | failover com perda de transações respondidas com S **sem** W (replicação assíncrona; `synchronous_commit` `local`, `remote_write` ou `off`; promoção de réplica atrasada) | perda | **fora da garantia** (premissa; DEPLOYMENT) |
| R12 | sem réplica síncrona configurada | L, S | durável só pelo flush local com `synchronous_commit` `on` |

**Ordens O1–O17** (substituem as da §11.23; diferenças): **O8** — `COMMIT` do claim em espera de replicação síncrona: Q, cancelamento do órfão (R2–R4), desconhecido → liberação do claim e pausa; depois, O7 (TY3 (j), homologação; TY3 (l) no CI). **O16** — réplica síncrona fora por tempo prolongado: cada `COMMIT` estoura QT e o órfão é cancelado; P suspende os claims; a sonda (escrita na tabela sentinela) também fica em espera e é cancelada; a sonda só retoma os claims quando confirmar sem aviso (TY3 (k)). **O14** — classificação por igualdade (`claimed_at + 1 µs`), sem falso negativo (TR8). **O17 (novo)** — cancelamento sem confirmação (servidor inacessível para a conexão de verificação): falha segura R4 (TY3 (l)).

| Achado | Severidade | Correção na v3.6.11 | Onde |
|---|---|---|---|
| V3610-01 ST não limita o `COMMIT` | P1 | cancelamento do processo órfão (decisão): identidade por `processID`/`secretKey` e por pid/`backend_start`, CancelRequest, verificação, término, limites, falha segura, contadores intactos; C1, C3, G3, R2, R3, O8, O16 e TY3 (j) refeitos; QT + 3 × W declarado como hipótese | §3.4; §5; §6.2; §11.24; DEPLOYMENT; TY3 (j), (l) |
| V3610-02 sonda sem WAL | P2 | escrita na tabela sentinela `worker_commit_probe`, com IT, QT e CA; teste com gatilho na tabela sentinela | §3.4; migration 016; TY3 (k) |
| V3610-03 falsos negativos de `o14_suspect` | P2 | marca determinística +1 µs / ≥ +2 µs; igualdade | bloco SQL da §5 e (R-a); §5; TR8 |
| V3610-04 deploy e rollback sem a 016 | P2 | deploy com 014, 015 e 016; ordem segura com exportação, 016 e depois 015 | §10; DEPLOYMENT |
| V3610-05 valores divergentes; lote travado | P3 | `RETURNING` completo no (R-b); isolamento por linha | §5.2; §5 |
| V3610-06 tag do comando | P3 | (a) exige tag `COMMIT`; (a') tag `ROLLBACK` | §3.4; TY3 (j-ci) |
| V3610-07 `synchronous_commit`; visibilidade | P3 | `SET LOCAL synchronous_commit`; verificação no boot sem concluir ausência quando não há privilégio | §3.4; DEPLOYMENT |
| V3610-08 SQL de reinício | P3 | CAS em `prestart_returns > 5`; conflito de `dedup_key`; SQL das transições da evidência | DEPLOYMENT |
| V3610-09 textos de teste e migrations | P3 | K14, TMIG15 e o banco `tratofeito_s02_mig_test` na tabela de configurações; "ao atingi-lo" | TEST_STRATEGY; DEPLOYMENT |
| V3610-10 mutações | P3 | TR7 confere a ordem `INSERT` antes de `COMMIT` na mesma conexão; TY3 (j-ci) com `ALTER ROLE … IN DATABASE` | TEST_STRATEGY |
| V3610-11 liberação sem prazo | P3 | prazo máximo, 3 `ERROR` seguidos, tarefa fora do laço de claims | §3.4 |

**Demonstrado, deduzido e hipótese (v3.6.11):** **(a) demonstrado por código ou testes:** nada (não há código nem teste S0.2; nenhum teste foi executado nesta revisão). **(b) por análise estática:** G1, G2, fencing, atomicidade e idempotência da evidência, identidade por `processID`/`secretKey` no `pg` 8.23.1 (`client.js:369–370`, `connection.js:155`). **(c) deduzido da semântica ou do código do PostgreSQL, sem execução:** ST não se aplica ao `COMMIT`; a desconexão não interrompe a espera de replicação síncrona; o cancelamento responde sucesso com aviso; a sonda com escrita espera a réplica; a igualdade com `+ 1 µs` é exata. **(d) hipóteses que exigem homologação:** efeito do CancelRequest e do `pg_terminate_backend` sobre um processo em espera de replicação síncrona; limite QT + 3 × W; todo `ERROR` no `COMMIT` implica rollback; encaminhamento do cancelamento por PgBouncer e proxies. **Homologação obrigatória** (ROADMAP): cancelamento de `COMMIT` durante espera síncrona (CancelRequest, verificação e término); indisponibilidade e recuperação da réplica, com a pausa e a retomada pela sonda; comportamento do aviso e da resposta do PostgreSQL em cada caso; TY3 (j). **Premissa:** failover sem perda de transações confirmadas sem aviso (R11).

#### 11.25 Auditoria independente da v3.6.11 → v3.6.12
A auditoria independente, de leitura, do commit `b424a4b` considerou a v3.6.11 **aprovada com ressalvas**:
- **Achados:** sem P0 nem P1; quatro P2 (V3611-01 a V3611-04) e nove P3 (V3611-05 a V3611-13).
- **Núcleo de segurança e SQL:** preservados, sem regressão em relação à v3.6.10.
- **Decisão do usuário para o V3611-02:** opção 1, `query_timeout` finito no heartbeat regular já no PR 2, com cobertura de todos os caminhos em que um `COMMIT` pendente deixa de ser observável.
- **Natureza da v3.6.12:** só documental; migration 016 apenas especificada.

**Mudanças de desenho (identificadas):**
1. **QT_HB = HBQ + HBL em todo batimento** desde o PR 2 (decisão; antes, só no inicial, como QT_SB).
2. **Contenção do `COMMIT` pendente** em todos os caminhos: QT, QT_HB, limite da recuperação, timer de SF, evento `'error'`, encerramento normal e timer de encerramento (só pedido de cancelamento). Passos refeitos: conexões de cancelamento e verificação abertas em paralelo, socket suspeito mantido aberto durante W, verificação com término numa só consulta, e reverificação.
3. **Varredura de órfãos `SyncRep`** (detecção posterior por outro worker ou pelo boot do substituto), com `application_name` `tf-worker:<worker_id>` e término dos órfãos alheios mais velhos que A_t.
4. **Identidade:** `backend_start::text`, `processID = pg_backend_pid()` na abertura, autoteste do predicado no boot; PgBouncer tratado à parte (o worker exige conexão direta).
5. **Cota de órfãos por canal**, portão de trabalho novo, **boot em pausa**, saída da pausa em quatro condições, no máximo uma tarefa graceful por processo.
6. Sonda com `lock_timeout`, `worker_id` único por processo e logs de pausa longa.
7. `<sc>` interpolado de lista fechada no lugar de `$sc`.
8. Evidência com valores lidos no SQL (microssegundos).
9. Isolamento por linha com `$skip`, backoff e falha sistêmica.
10. Tabela de destinos de rollback com a 016.

**Blocos SQL:**
- **Alterados em relação à v3.6.11:** 2, 3, 4, 5, 6, 7 e 11.
- **Em todos esses blocos:** `<sc>` no lugar de `$sc`.
- **Bloco 6:** também o `RETURNING` reduzido e o `INSERT … SELECT` da evidência na devolução, e o comentário do QT_HB no heartbeat.
- **Bloco 7:** também `$skip` no (R-a), o `RETURNING` reduzido e o `INSERT … SELECT … JOIN jobs` da evidência.
- **Em relação à `main`:** continuam alterados 2, 3, 4, 5, 6, 7 e 11; os blocos 1, 8, 9 e 10 seguem inalterados.

**Preservados:** fencing, token, CAS, `SKIP LOCKED`, ordem de locks, A1, guarda na TX1, F-08, teorema, matriz V1–V13, G1, G2, atomicidade e idempotência da evidência, ausência de `payload`, sobrevivência ao `jobs.cleanup` e limite do contador (cinco devoluções toleradas; a sexta leva a `dead`).

**Pendências:**
- a F-15 perde só a parte do `query_timeout` do heartbeat, que foi decidida;
- as demais (F-02, N-06 antecipada, AF11, SE-03, N-03) ficam inalteradas.

**A v3.6.12 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.26, "aprovada com ressalvas"; o alcance da varredura sobre sessões de handlers, a falha da varredura sem tratamento, a fórmula de 115 s, a comparação por `backend_start::text`, a premissa do canal 4, a suspensão de claims pela tarefa graceful e as demais ressalvas desta seção foram **corrigidos** pela v3.6.13).

**Fórmulas da v3.6.12** (defaults entre parênteses; todas **hipótese** até a homologação, porque supõem efeito do CancelRequest e do `pg_terminate_backend` sobre `SyncRepWaitForLSN`):
- **QT_HB:** HBQ + HBL (12 s).
- **B_c:** CA + 2·W + 2·LT (25 s), com CA = W = LT.
- **Desde o envio do `COMMIT`:**
  - unidades com QT: QT + B_c (60 s);
  - batimentos e recuperação: 12 + B_c (37 s);
  - cancelamento com efeito em W: QT + CA + W (45 s).
- **A_t:** QT/1000 + B_c (60 s).
- **Varredura por outro worker, a partir do PR 3:** A_t + MI + MJ + CA + 2·LT + W (115 s).
- **C1 do `COMMIT`:** ST/1000 + QT/1000 + B_c (90 s < 150 s).
- **Batimento inicial com o `COMMIT` do claim lento:** h + SF + B_c (125 s < 150 s).
- **Batimento regular:** h + HB + 2·HBQ/1000 + QT_HB/1000 + B_c (87 s).
- **Cota:** 5 órfãos por processo no PR 2 e 6 a partir do PR 3.
- **Implicação pelas regras:** nenhuma dessas desigualdades é implicada pelas regras; valem com os defaults.

**Ordens de eventos do `COMMIT` na v3.6.12** (letras da §11.24; E = socket perdido ou destruído; X = morte ou congelamento do processo; Y = varredura):
| # | Ordem | v3.6.12 | Garantia |
|---|---|---|---|
| R1 | L, A, S | confirmado (tag `COMMIT`, sem aviso) | durável |
| R2 | L, (espera), Q, K, S + W na conexão suspeita dentro de W | **desconhecido**; contenção confirma; P | processo livre em QT + CA + W (45 s; hipótese) |
| R3 | L, (espera), Q, K sem efeito em W, V/T pede término, V vê ausente | desconhecido; P | confirmado em QT + B_c (60 s; hipótese) |
| R4 | L, (espera), Q, K/V/T falham ou não confirmam | desconhecido; canal bloqueado; portão fechado; saída com código 1 depois de TTL + G; o substituto começa em pausa e não escreve enquanto a varredura vir o órfão | **falha segura**; cota de 5 ou 6 por instância; reinícios não acumulam |
| R5 | L, (espera), Q, K, A antes do efeito de K | desconhecido; durável | releituras veem a escrita |
| R6 | L, (espera) encerrada por K ou T, F antes de A | desconhecido; o novo primário não tem a escrita | como na §11.24 |
| R7 | L, A, Q antes de S | desconhecido; a contenção encontra o processo livre ou ausente | durável |
| R8 | `pg_cancel_backend` administrativo durante a espera | S + W → desconhecido; P | — |
| R9 | `pg_terminate_backend` ou shutdown durante a espera | `FATAL`/`57P01` ou queda → desconhecido; contenção sem passo 3; P | — |
| R10 | `ERROR` no `COMMIT`, ou tag `ROLLBACK` | não confirmado | a unidade segue o orçamento |
| R11 | failover com perda de transações respondidas com S **sem** W | perda | **fora da garantia** (premissa) |
| R12 | sem réplica síncrona configurada | L, S | durável só pelo flush local |
| R13 (novo) | L, (espera), E (`'error'`, SF, rede) | desconhecido; contenção sem o passo 3, t_e = instante de E | confirmado em t_e + B_c (hipótese) |
| R14 (novo) | L, (espera), X | ninguém no processo; Y por outro worker depois de A_t, ou no boot do substituto | ≈ 115 s com outro worker (PR 3+); congelado com uma única réplica: sem limite até voltar |
| R15 (novo) | L, (espera), timer de encerramento | K enviado sem espera; log; saída 1; Y no substituto | como R14 |

**Ordens O1–O19** (substituem as das §11.23 e §11.24; diferenças):
- **O8** — `COMMIT` do claim em espera de replicação síncrona: Q, contenção (R2–R4), desconhecido → liberação do claim e pausa; a liberação adiada em t0 + 65 s encontra o processo contido em até 60 s (hipótese).
- **O14** — sem mudança.
- **O16** — réplica síncrona fora por tempo prolongado:
  - cada `COMMIT` estoura QT ou QT_HB, e o órfão é contido;
  - P suspende os claims, e a sonda (com `lock_timeout`) fica em espera e é contida;
  - **um reinício começa em pausa** e não consome devoluções antes do início (TY3 (k), (m5)).
- **O17** — cancelamento sem confirmação: R4.
- **O18 (novo)** — `COMMIT` de batimento regular em espera:
  - QT_HB e contenção; o batimento conta como falha;
  - o canal do heartbeat fica bloqueado até confirmar, e o auto-fence age por SF (TY3 (m1)).
- **O19 (novo)** — reinício com órfão da instância anterior:
  - boot em pausa, com o portão fechado e nenhuma escrita;
  - a varredura termina o órfão depois de A_t; depois, a sonda e a retomada (TY3 (m5)).

| Achado | Severidade | Correção na v3.6.12 | Onde |
|---|---|---|---|
| V3611-01 limite subcontado; C1/C3 errados e contraditórios | P2 | B_c = CA + 2·W + 2·LT com os passos refeitos; QT + B_c = 60 s; C1 do `COMMIT` 90 s; C3 do batimento inicial pela cadeia do SF (125 s); "não implicado pelas regras"; §5 e §6.2 unificadas; G3, R2, R3 refeitos | §3.4; §5; §6.2; §11.25; DEPLOYMENT |
| V3611-02 contenção só por QT | P2 | QT_HB em todo batimento desde o PR 2 (decisão); tabela de caminhos; contenção por SF, `'error'`, encerramento; varredura para morte e congelamento | §3.4; §5; §6.2; §9; TY3 (m1)–(m5) |
| V3611-03 ausência de linha como falsa confirmação | P2 | `backend_start::text`; `processID = pg_backend_pid()`; autoteste no boot; PgBouncer à parte (conexão direta exigida) | §3.4; §9; DEPLOYMENT; TY3 (m6), (m7) |
| V3611-04 falha segura não sobrevive a reinícios; cota errada | P2 | boot em pausa com sonda; varredura; portão; cota por canal (5/6); uma tarefa graceful por processo; encerramento com o conjunto | §3.4; §5; §9; TY3 (k), (m5), (m8); TL7 |
| V3611-05 textos contraditórios | P3 | §5 graceful com prazo; ROADMAP linhas do PR 2 e das verificações; §3.4 (ii); título do TY3 (i); CHANGELOG com a 016; `ERROR` exclui `55P03`, `57014`, `40P01` | §3.4; §5; ROADMAP; TEST_STRATEGY; CHANGELOG |
| V3611-06 destinos sem a 016 | P3 | destino 0 e contagem com a 016 | §10 |
| V3611-07 corrida de pid | P3 | "reduz a janela, não elimina"; risco residual | §3.4 |
| V3611-08 `SET LOCAL … $sc` | P3 | `<sc>` de lista fechada; alternativa `set_config` | blocos; §3.4 |
| V3611-09 sonda | P3 | linha na tabela de timeouts; `lock_timeout`; `worker_id` único; logs de pausa | §3.4; DATABASE_SCHEMA; TY1; TY3 (k) |
| V3611-10 ordem e observação | P3 | socket aberto durante W; listeners de `commandComplete`, `errorMessage`, `readyForQuery` e `'notice'` no `pg` 8.23.1 | §3.4; TY3 (l1) |
| V3611-11 microssegundos da evidência | P3 | `INSERT … SELECT` da própria linha | blocos 6 e 7; TR7 |
| V3611-12 isolamento sem SQL e sem backoff | P3 | (R-a) com `AND id=$id`; `$skip` com backoff; falha sistêmica | §5; bloco 7; TR8 |
| V3611-13 TY3 (l4) | P3 | descarta também o CancelRequest | TEST_STRATEGY |

**Demonstrado, deduzido e hipótese (v3.6.12):**
- **(a) Demonstrado por código ou testes:** nada. Não há código nem teste S0.2, e nenhum teste foi executado nesta revisão.
- **(b) Por análise estática:**
  - G1, G2, fencing e CAS;
  - atomicidade e idempotência da evidência;
  - a cota por canal (contagem dos canais);
  - observação da resposta tardia e identidade no `pg` 8.23.1 (`client.js:258–271`, `369–370`, `702–731`, `822–824`; `connection.js:155`);
  - perda de precisão de `Date` (`pg-types`).
- **(c) Deduzido da semântica ou do código do PostgreSQL, sem execução:**
  - ST não se aplica ao `COMMIT`;
  - o CancelRequest e o término interrompem `SyncRepWaitForLSN` (`QueryCancelPending`, `ProcDiePending`);
  - a identidade do CancelRequest é segura;
  - os `SELECT` da contenção e da varredura não esperam a réplica;
  - a sonda espera a réplica;
  - a igualdade com +1 µs é exata;
  - `SET` não aceita parâmetro;
  - a mesma role vê as colunas de `pg_stat_activity` das próprias sessões;
  - o nome do evento `IPC`/`SyncRep`.
- **(d) Hipóteses que exigem homologação:**
  - todos os limites de tempo da contenção e da varredura;
  - o comportamento em PostgreSQL 14 e 16 versão a versão;
  - todo `ERROR` no `COMMIT` implica rollback;
  - PgBouncer e proxies;
  - o término efetivo depois do `FATAL`.

**Homologação obrigatória (ROADMAP):**
- TY3 (j);
- cancelamento e término durante a espera síncrona;
- medição do limite efetivo dos órfãos (R2, R3, R13, R14 e varredura);
- PostgreSQL 14 e 16;
- comportamento de `statement_timeout` e da desconexão no `COMMIT`;
- indisponibilidade e retomada da réplica;
- respostas exatas do PostgreSQL em cada cenário (tag, `WARNING`, `ERROR`, `FATAL`);
- PgBouncer e proxies;
- reinicialização do worker com órfãos preexistentes;
- nome do evento de espera.

**Riscos residuais:**
- a corrida de pid do `pg_terminate_backend`;
- o processo congelado com uma única réplica;
- o cancelamento e o término sem efeito (falha segura, sem limite de tempo para a linha);
- a premissa de failover (R11).

#### 11.26 Auditoria independente da v3.6.12 → v3.6.13
A auditoria independente, de leitura, do commit `1669c24` considerou a v3.6.12 **aprovada com ressalvas**:
- **Achados:** sem P0 nem P1; dois P2 (V3612-01 e V3612-02) e nove P3 (V3612-03 a V3612-11).
- **Núcleo:** núcleo de segurança e blocos SQL preservados, sem regressão de segurança.
- **Regressões de vivacidade apontadas:** a varredura alcançava sessões de handlers, e a tarefa graceful suspendia claims por cerca de 167 s.
- **Decisão do usuário para o V3612-01:** opção 1, pool exclusivo do protocolo no worker, sem alterar `db/pool.ts`.
- **Decisão do usuário para o V3612-09:** **não** aceitar a regressão de 167 s.
- **Natureza da v3.6.13:** só documental; nenhuma migration nova; a 016 continua apenas especificada.

**Mudanças de desenho (identificadas):**
1. **Pool do protocolo** (decisão):
   - `application_name` `tfp1:<id>` com 31 bytes, aplicado na configuração sem `connectionString`;
   - validado por conexão e no boot;
   - o pool de `db/pool.ts` é conferido para não usar o prefixo;
   - `max` 4 no PR 2 e 5 a partir do PR 3;
   - custo documentado: no pior caso, 26 ou 29 sessões por processo.
2. **Varredura só do prefixo**, em tarefa própria desde o PR 2:
   - período constante de 35 s, com CA e `query_timeout` LT;
   - falha fecha o portão, e só uma varredura posterior com sucesso o reabre;
   - janela de boot de QT, em que qualquer espera `SyncRep` com o prefixo fecha o portão.
3. **Identidade:** `bs` em formato fixo UTC gerado pelo servidor e comparação por valor, `backend_start = $bs::timestamptz` (também `query_start`).
4. **Liberação adiada serial:** a saída da pausa exige que não haja liberação adiada pendente.
5. **Tarefa graceful:** uma só vaga, **sem** suspender claims; o job seguinte fica para a recuperação.
6. **Timer de encerramento em duas fases**, com entrega do CancelRequest confirmada até T.
7. **Socket já fechado:** a contenção vai ao passo 4 logo depois do 2, sem espera W.
8. **Defesas no SQL:** `COALESCE` em `$skip` e `lease_token IS NULL` na evidência.

**Blocos SQL:**
- **Alterados em relação à v3.6.12:** 6 (`lease_token IS NULL` no `INSERT … SELECT` da devolução) e 7 (`COALESCE` no `$skip` e `lease_token IS NULL` no `JOIN`).
- **Em relação à `main`:** continuam alterados 2, 3, 4, 5, 6, 7 e 11.

**Preservados:**
- fencing, token, CAS, `SKIP LOCKED` e ordem de locks;
- A1, guarda na TX1 e F-08;
- teorema, matriz V1–V13, G1 e G2;
- atomicidade e idempotência da evidência, ausência de `payload`, sobrevivência ao `jobs.cleanup`;
- limite do contador; classificação do `COMMIT` desconhecido; nenhum `ROLLBACK` na conexão suspeita; nenhum incremento por cancelamento.

**Pendências:** a F-15 não muda nesta versão; só três textos que ainda lhe atribuíam o `query_timeout` do heartbeat foram corrigidos.

**A v3.6.13 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.27, "aprovada com ressalvas"; a falsa ausência com `track_activities` desligado, o `max` do pool, a pausa de pelo menos 65 s depois de claim desconhecido, a varredura com vários órfãos e a janela de boot foram corrigidos pela v3.6.14).

**Fórmulas da v3.6.13** (defaults entre parênteses; todas **hipótese** até a homologação e nenhuma implicada pelas regras):
- **Contenção:**
  - B_c = CA + 2·W + 2·LT (25 s); com o socket já fechado, B_c − W (20 s);
  - unidades com QT: QT + B_c (60 s); batimentos e recuperação: 12 + B_c (37 s);
  - R2 = QT + CA + W (45 s).
- **Varredura:**
  - A_t = QT/1000 + B_c (60 s);
  - **T_sw = A_t + P_sw + CA + 3·LT + W = 120 s** (antes, 115 s);
  - janela de boot: QT (35 s).
- **Cadeias de tempo:**
  - C1 do `COMMIT`: ST/1000 + QT/1000 + B_c (90 s);
  - batimento inicial pelo SF: h + SF + B_c (125 s);
  - batimento regular: 87 s.
- **Sonda:** 8 idas ao banco; pior caso no cliente CA + 8 × QT (285 s).
- **Cota:** 5 órfãos por processo no PR 2, 6 a partir do PR 3.
- **Sessões por processo:** no pior caso, 26 no PR 2 e 29 a partir do PR 3; sem órfão, 16 ou 17.

**Ordens novas ou alteradas** (complementam as da §11.25):
- **R13** — socket perdido: contenção sem passo 3 e sem espera W, até t_e + B_c − W.
- **R14** — processo morto ou congelado: varredura de outro worker em até ≈ 120 s, desde o PR 2.
- **R15** — timer de encerramento: CancelRequest com entrega confirmada até T; varredura no substituto.
- **O19** — reinício rápido com órfão de menos de QT: janela de boot, portão fechado e nenhuma escrita (TY3 (m12)).
- **O20 (novo)** — varredura que falha: portão fechado; reabertura só depois de uma varredura com sucesso (TY3 (m11)).
- **O21 (novo)** — handler com `COMMIT` em `SyncRep`: não é alcançado pela varredura (TY3 (m9)).
- **O22 (novo)** — batimento inicial sem confirmação com a vaga graceful ocupada: recuperação, sem tarefa nova e sem suspender claims (TL7).

| Achado | Severidade | Correção na v3.6.13 | Onde |
|---|---|---|---|
| V3612-01 varredura alcança handlers | P2 | pool exclusivo do protocolo com prefixo `tfp1:`; handlers no pool de `db/pool.ts`, sem prefixo; varredura só do prefixo | §3.4; §9; DEPLOYMENT; TY3 (m9), (m10) |
| V3612-02 falha da varredura e boot | P2 | falha fecha o portão; reabertura só com varredura posterior com sucesso; janela de boot de QT sem limiar; CA e `query_timeout` LT; 120 s | §3.4; §6.2; §9; TY3 (m11), (m12) |
| V3612-03 canal 4 | P3 | liberação adiada serial: saída da pausa sem liberação adiada pendente | §3.4; TY3 (m13) |
| V3612-04 `backend_start::text` | P3 | `bs` em formato fixo UTC e `backend_start = $bs::timestamptz` | §3.4; TY3 (m7) |
| V3612-05 `process.exit` antes do envio | P3 | timer em duas fases, com entrega confirmada até T | §3.4; §9; TY3 (m4) |
| V3612-06 espera W com socket fechado | P3 | sem espera W; passo 4 logo depois do 2; tabela e (m2) alinhados | §3.4; TY3 (m2) |
| V3612-07 F-15 e idas da sonda | P3 | ROADMAP (F-15 e P8) e DEPLOYMENT (R-HBT) corrigidos; sonda 8 idas e 285 s | ROADMAP; DEPLOYMENT; §3.4 |
| V3612-08 testes | P3 | (m7) por formato fixo; injeção de `wait_event_type` e `wait_event`; (m8) por canal; linha da mutação graceful | TEST_STRATEGY |
| V3612-09 167 s sem claims | P3 | uma vaga graceful sem suspender claims; job seguinte pela recuperação; nenhuma pausa nova | §3.4; §5; TL7 |
| V3612-10 `application_name` | P3 | configuração sem `connectionString`; validação por conexão e no boot; 31 bytes; colisão | §3.4; DEPLOYMENT; TY3 (m10) |
| V3612-11 `$skip` nulo; `JOIN` | P3 | `COALESCE`; `lease_token IS NULL` | blocos 6 e 7; TR7; TR8 |

**Demonstrado, deduzido e hipótese (v3.6.13):**
- **(a) Demonstrado por execução:** nada. Não há código nem teste S0.2, e nenhum teste foi executado nesta revisão.
- **(b) Por análise estática:**
  - G1, G2, fencing e CAS;
  - atomicidade e idempotência da evidência;
  - contagem dos canais, do `max` do pool e das sessões;
  - `connection-parameters.js:59–60` e `119` (`connectionString` e `PGAPPNAME`);
  - `onConnect` assíncrono do `pg-pool` (`index.js:288`);
  - aritmética dos limites.
- **(c) Deduzido da semântica ou do código do PostgreSQL ou do `pg`:**
  - ST não limita o `COMMIT`; cancelamento e término interrompem `SyncRep`;
  - a entrada ISO com deslocamento é exata em qualquer `DateStyle`; `to_char(… 'US')` dá sempre seis casas;
  - as consultas da contenção e da varredura não esperam a réplica;
  - a visibilidade e a foto de `pg_stat_activity`;
  - `query_start` marca o início do processamento no servidor;
  - uma sonda confirmada libera os órfãos anteriores da mesma fila;
  - o servidor fecha a conexão de cancelamento depois de ler o pedido.
- **(d) Hipóteses:**
  - todos os limites de tempo;
  - o comportamento em PostgreSQL 14 e 16 versão a versão;
  - PgBouncer e proxies;
  - todo `ERROR` no `COMMIT` implica rollback;
  - o efeito real do término sobre `SyncRep`.

**Homologação obrigatória (ROADMAP):**
- TY3 (j);
- cancelamento e término durante a espera síncrona;
- limites efetivos dos órfãos;
- PostgreSQL 14 e 16;
- `statement_timeout` e desconexão;
- indisponibilidade e retomada da réplica;
- respostas reais do PostgreSQL em cada cenário;
- PgBouncer e proxies;
- reinício com órfãos preexistentes;
- nome do evento;
- **estabilidade da identificação do backend**;
- **término de sessões do protocolo sem atingir handlers**;
- **reinício rápido com órfão de menos de QT**;
- **comportamento do pool exclusivo e limites de conexões**;
- **retomada dos claims depois de falha da varredura**;
- **ausência de bloqueio de 167 s no laço de claims**.

**Riscos residuais:**
- a corrida residual de pid;
- o processo congelado com uma única réplica;
- cancelamento e término sem efeito;
- a premissa de failover;
- o job seguinte com a vaga graceful ocupada, que espera a recuperação e pode cair no resíduo O14 (b);
- o custo de conexões;
- o atraso de pelo menos QT antes do primeiro claim de cada processo.

#### 11.27 Auditoria independente da v3.6.13 → v3.6.14
A auditoria independente, de leitura, do commit `8f55c12` considerou a v3.6.13 **aprovada com ressalvas**:
- **Achados:** sem P0 nem P1; um P2 (V3613-01) e nove P3 (V3613-02 a V3613-09; o V3613-08 agrupa dois temas).
- **Correções anteriores:** V3612-01 a V3612-11 corrigidos, sem regressão de V3611-\* nem de V3610-\*.
- **Núcleo:** núcleo de segurança e blocos SQL preservados.
- **Regressão de vivacidade apontada:** a pausa de pelo menos 65 s depois de todo claim desconhecido.
- **Instrução do usuário:** seguir.
- **Decisão do autor para o V3613-05:** a mesma linha que o usuário adotou no V3612-09. A pausa de 65 s **não** é aceita, e a liberação adiada passa a ser vaga única com transbordo para a recuperação.
- **Natureza da v3.6.14:** só documental; nenhuma migration nova; a 016 continua apenas especificada.

**Mudanças de desenho (identificadas):**
1. **Visibilidade da atividade:**
   - `track_activities = on` exigido em toda conexão do protocolo, como condição (iv);
   - linha com `state` `disabled` ou nulo torna a varredura uma falha;
   - autoteste de atividade visível (`pg_sleep` observado por outra sessão).
2. **Pool do protocolo:**
   - `max` com 2 conexões por canal (8 no PR 2, 10 a partir do PR 3);
   - pior caso de 30 ou 34 sessões por processo;
   - `query_timeout` LT na consulta de inicialização.
3. **Configuração do pool:** todos os parâmetros da URL repassados, exceto o nome da aplicação; `options` e `PGOPTIONS` resolvidos como no pool de `db/pool.ts`; paridade de `search_path`, `client_encoding` e `current_user` conferida no boot.
4. **Unidades do handler** (TX0–TX3, TX-F e métricas): conexão injetada por `ctx`, com critério de aceite no PR 4.
5. **Liberação adiada:** vaga única com transbordo para a recuperação; a saída da pausa volta a 3 condições.
6. **O14:** caso (c), vaga graceful ocupada, com a frequência esperada.
7. **Varredura em lote:** término e reverificação numa só consulta, com D_sw independente de k.
8. **Janela de boot:** garantia delimitada aos órfãos com `query_start` anterior ao boot.

**Blocos SQL:**
- **Em relação à v3.6.13:** nenhum bloco cercado mudou; as consultas novas ou alteradas estão em prosa na §3.4 (inicialização, varredura, término em lote).
- **Em relação à `main`:** continuam alterados 2, 3, 4, 5, 6, 7 e 11.

**Preservados:**
- fencing, token, CAS, `SKIP LOCKED` e ordem de locks;
- A1, guarda na TX1 e F-08;
- teorema, matriz V1–V13, G1 e G2;
- evidência e limite do contador;
- classificação do `COMMIT` desconhecido, ausência de `ROLLBACK` na conexão suspeita e nenhum incremento por cancelamento;
- isolamento entre o pool do protocolo e o dos handlers.

**A v3.6.14 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.28, "aprovada com ressalvas", sem P2; o `state` nulo transitório, o autoteste pontual, o "todos os parâmetros" da URL, a criação de conexão sem prazo, a lacuna de amostragem e a referência do O25 foram corrigidos pela v3.6.15).

**Fórmulas da v3.6.14** (defaults; todas **hipótese** até a homologação e nenhuma implicada pelas regras; as da §11.26 valem, com estas alterações):
- **Varredura:**
  - D_sw ≤ CA + 3·LT + W (25 s), para qualquer k;
  - T_sw = A_t + P_sw + CA + 3·LT + W (120 s), também para qualquer k;
  - órfão de instância que morre durante ou depois da janela: invisível por até QT + P_sw (≈ 70 s) e terminado em até T_sw.
- **Pool do protocolo:** `max` 8 (PR 2) ou 10 (PR 3).
- **Sessões por processo:**
  - pior caso: 30 (PR 2) ou 34 (PR 3);
  - em uso sem órfão: 16 ou 17;
  - com conexões ociosas retidas: 20 ou 22.
- **Pausa depois de claim desconhecido:** até a primeira sonda (a) depois das demais condições. Não há mais o mínimo de 65 s.

**Ordens novas:**
- **O23** — `track_activities` desligado: a conexão é recusada; uma sessão alheia com `disabled` faz a varredura falhar e fecha o portão (TY3 (m14)).
- **O24** — k órfãos ao mesmo tempo: término e reverificação em lote (TY3 (m15)).
- **O25** — segundo claim desconhecido com a liberação adiada pendente: transbordo para a recuperação, sem suspender claims (TY3 (m13); referência corrigida na v3.6.15, V3614-06).

| Achado | Severidade | Correção na v3.6.14 | Onde |
|---|---|---|---|
| V3613-01 falsa ausência com `track_activities` desligado | P2 | condição (iv); `disabled`/nulo → falha; autoteste de atividade | §3.4; DEPLOYMENT; TY3 (m14) |
| V3613-02 `max` e consulta de inicialização sem prazo | P3 | 2 por canal (8/10); 30/34 sessões; `query_timeout` LT no `onConnect` | §3.4; DEPLOYMENT |
| V3613-03 injeção nas unidades do handler | P3 | `ctx.unit(fn)`; critério do PR 4 | §3.4; ROADMAP |
| V3613-04 decomposição da URL | P3 | todos os parâmetros, exceto o nome da aplicação; `options`/`PGOPTIONS`; paridade no boot | §3.4; DEPLOYMENT; TY3 (m17) |
| V3613-05 pausa de 65 s | P3 | vaga única com transbordo; condição retirada | §3.4; §5; TY3 (m16) |
| V3613-06 O14 (c) | P3 | caso (c) e frequência | §5 |
| V3613-07 varredura com k órfãos | P3 | término e reverificação em lote | §3.4; TY3 (m15) |
| V3613-08 textos e testes | P3 | condição (iii)/(iv) na falha; ROADMAP aponta a §11.27; homologação; rótulo do DATABASE_SCHEMA; detecção de mutações do TR7/TR8, (m7), (m4), (m11) e da injeção | §3.4; ROADMAP; DATABASE_SCHEMA; TEST_STRATEGY |
| V3613-09 janela de boot | P3 | "esperar QT e então exigir varredura com sucesso"; garantia delimitada | §3.4 |

**Demonstrado, deduzido e hipótese (v3.6.14):**
- **(a) Demonstrado por execução:** nada. Não há código nem teste S0.2, e nenhum teste foi executado nesta revisão.
- **(b) Por análise estática:**
  - G1, G2, fencing e CAS; evidência; matriz V1–V13;
  - contagens do pool e das sessões; aritmética de D_sw e T_sw;
  - `pg-pool` `onConnect` (`index.js:288–301`); `connection-parameters.js:59–60`, `83` e `119`.
- **(c) Deduzido da documentação ou do código do PostgreSQL:**
  - `state = 'disabled'` com `track_activities` desligado;
  - a função na lista de saída só é avaliada para as linhas da junção;
  - o fechamento depois do CancelRequest indica leitura, não efeito;
  - entrada ISO em qualquer `DateStyle`; cancelamento e término interrompem `SyncRepWaitForLSN`.
- **(d) Hipóteses:**
  - todos os limites de tempo;
  - o comportamento em PostgreSQL 14 e 16;
  - PgBouncer e proxies;
  - todo `ERROR` no `COMMIT` implica rollback.

**Homologação obrigatória (ROADMAP):** a lista da §11.26, mais:
- entrega e fechamento do CancelRequest em PostgreSQL 14 e 16;
- `track_activities` e o predicado real `IPC`/`SyncRep`;
- D_sw com vários órfãos;
- esgotamento do pool do protocolo.

**Riscos residuais:** os da §11.26, mais:
- o job que transborda da liberação adiada para a recuperação, que espera ≈ TTL + G;
- o O14 (c);
- o custo de conexões de 30 ou 34 sessões.

#### 11.28 Auditoria independente da v3.6.14 → v3.6.15
A auditoria independente, de leitura, do commit `badfa42` considerou a v3.6.14 **aprovada com ressalvas**:
- **Achados:** sem P0, P1 nem P2; oito P3 (V3614-01 a V3614-08).
- **Base para o PR 2:** nenhum achado a impede.
- **Correções anteriores:** V3613-01 a V3613-09 corrigidos (o 03, em parte), sem regressão de achados anteriores.
- **Integridade:** os 11 blocos SQL idênticos aos da v3.6.13; matriz V1–V13 idêntica à da `main`.
- **Escopo autorizado pelo usuário:** uma revisão documental curta, sem ampliar o PR 2. A v3.6.15 é só documental, não altera nenhum bloco SQL cercado e não cria migration.

**Mudanças (identificadas):**
1. **Varredura:**
   - até 3 amostras com 200 ms entre elas, num prazo comum de LT;
   - `state` nulo relido e falha só se persistir (inconclusivo = falha);
   - sessão `tfp1:` de outra role = violação de configuração;
   - `usename = current_user` retirado do filtro;
   - lacuna de amostragem do `wait_event` registrada, com a mitigação.
2. **Autoteste de atividade:** amostragem em laço a cada 50 ms, por até 1,5 s, durante um `pg_sleep(2)`.
3. **URL:** lista fechada de parâmetros; os timeouts da URL e de `options` são recusados; a paridade de `client_encoding` foi retirada.
4. **Criação de conexões:** `connectionTimeoutMillis = CA` no pool do protocolo e nos `Client` dedicados (HBQ no heartbeat); o pool de `db/pool.ts` fica inalterado; cada vaga fica presa por no máximo CA + LT.
5. **Requisito do PR 4:** as escritas em autocommit do caminho J também ficam isoladas.
6. **DEPLOYMENT:** `ALTER SYSTEM` e reload incluídos entre as operações proibidas.
7. **Testes:** (m14), (m16) e (m17) corrigidos; referência do O25 corrigida.

**Preservados:**
- fencing, token, CAS, `SKIP LOCKED` e ordem de locks;
- teorema, matriz V1–V13, G1 e G2;
- os 11 blocos SQL;
- evidência;
- pool exclusivo e isolamento dos handlers;
- limites de tempo (B_c, T_sw = 120 s, D_sw ≤ 25 s inalterados);
- todas as correções de V3610 a V3613.

**A v3.6.15 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.29, "aprovada com ressalvas"; o (m14) de `state` nulo por proxy, o autoteste acoplado a LT, a lista fechada da URL, as linhas do `ingestion.service.ts`, o "efeito máximo" e o T_sw da lacuna, as ambiguidades das amostras e o texto de conexões abandonadas foram corrigidos pela v3.6.16).

**Contas do pool (v3.6.15):**
- **`max`:** 8 (PR 2) ou 10 (PR 3); as conexões em criação contam no `max`.
- **Ocupação de uma vaga:** no máximo CA + LT por tentativa.
- **Sessões por processo no pior caso:** 30 ou 34, sem mudança.
- **Sessões sem órfão:** em uso, 16 ou 17; com ociosas retidas, 20 ou 22.

| Achado | Correção na v3.6.15 | Onde |
|---|---|---|
| V3614-01 `state` nulo e role | releitura em 3 amostras; inconclusivo = falha; outra role = violação | §3.4; TY3 (m14) |
| V3614-02 autoteste pontual | laço de 50 ms por até 1,5 s durante `pg_sleep(2)`; falha impede o portão | §3.4; TY3 (m14) |
| V3614-03 `track_activities` | `ALTER SYSTEM` e reload proibidos; distinção entre configuração permitida, efetiva e detecção de `disabled` | DEPLOYMENT |
| V3614-04 parâmetros da URL | lista fechada; timeouts recusados | §3.4; DEPLOYMENT; TY3 (m17) |
| V3614-05 autocommit no PR 4 | requisito e critério do PR 4 | §3.4; ROADMAP |
| V3614-06 testes | (m16) com quatro canais; O25 → (m13); proxy no pool para (m17); (m14) na role do worker | TEST_STRATEGY; §11.27 |
| V3614-07 criação de conexão | `connectionTimeoutMillis = CA`; comportamento no estouro; vaga por no máximo CA + LT | §3.4; TY3 (m16) |
| V3614-08 lacuna de amostragem | uma amostra nunca prova ausência; 3 amostras, varreduras seguintes e sonda; sem garantia absoluta | §3.4 |

**Demonstrado, deduzido e hipótese (v3.6.15):**
- **(a) Demonstrado por execução:** nada.
- **(b) Por análise estática:**
  - `pg-pool` 3.14.0: `index.js:250–262` (timer da criação) e `288–301` (`onConnect`);
  - `pg` 8.23.1: `client.js:116`, `167–171`, `543–570` e `702`;
  - lista fechada da URL;
  - contas do pool.
- **(c) Deduzido do PostgreSQL:**
  - `application_name` visível para qualquer role, e as demais colunas nulas sem privilégio;
  - `state` nulo antes do primeiro relatório;
  - zeragem momentânea do `wait_event` no laço de `SyncRepWaitForLSN`;
  - reload alterando `track_activities` em sessões abertas.
- **(d) Hipóteses:**
  - duração e frequência das janelas de `state` nulo e de `wait_event` zerado;
  - suficiência de 3 amostras com 200 ms;
  - todos os limites de tempo.

**Homologação (acrescentada no ROADMAP):**
- `state` nulo transitório;
- lacuna de amostragem do `wait_event`;
- reload de `track_activities` com sessões abertas;
- criação de conexão presa com o pool cheio;
- estouro da criação de conexão;
- isolamento entre o pool do protocolo e o pool dos handlers;
- validação dos parâmetros da URL;
- visibilidade de `application_name` de outra role em `pg_stat_activity` (item já presente no ROADMAP; incluído aqui na v3.6.16, V3615-07).

**Riscos residuais:** os da §11.27, mais:
- a lacuna de amostragem, que só atrasa a detecção;
- o fechamento do portão por um `state` nulo raro e persistente além de LT;
- a recusa de URLs que hoje levam timeouts (exige ajuste de configuração antes do PR 2).

#### 11.29 Auditoria independente da v3.6.15 → v3.6.16
A auditoria independente, de leitura, do commit `e5d1029` considerou a v3.6.15 **aprovada com ressalvas**:
- **Achados:** sem P0 nem P1; dois P2 (V3615-01 e V3615-02) e cinco P3 (V3615-03 a V3615-07).
- **Integridade:** os 11 blocos SQL idênticos aos da v3.6.14; matriz V1–V13 idêntica à da `main`; sem regressão de segurança.
- **Escopo autorizado pelo usuário:** só documental, a partir de `e5d1029`. A v3.6.16 não altera nenhum bloco SQL cercado e não cria migration.

**Mudanças (identificadas):**
1. **(m14):** `state` nulo produzido por **injeção controlada** na fonte de dados da varredura, nos casos transitório, persistente e de nulo só na terceira amostra; o fenômeno real fica para a homologação no PostgreSQL 14 e 16 (V3615-01).
2. **Autoteste:** `Client` isolados com limites próprios (C_at = 5 s, Q_at = 4 s, janela de 1,5 s, D_at = 2 s; total de 16 s), independentes de LT; R-LT inalterada, sem LT mínimo (V3615-02).
3. **URL:** a regra segue a estrutura real do `parse` 2.14.1, com o mesmo objeto repassado; `sslmode=require` e demais chaves de SSL aceitas; `client_encoding` com efeito real; timeouts e `replication` recusados; outras chaves recusadas com log nomeado (V3615-03).
4. **PR 4:** `audit` (`:201`), `enqueue` (`:259`) e `:220` no lugar de `:226`; critério estendido à auditoria (V3615-04).
5. **Lacuna de amostragem e T_sw:**
   - um órfão adicional **por canal sujeito ao portão**, por varredura que não vê o órfão, dentro da cota;
   - T_sw ≤ 120 s só com a conexão aberta e sem lacuna; 125 s com a conexão recriada; mais P_sw por varredura que não vê o órfão;
   - CA cobre só a criação; a consulta de inicialização tem LT próprio (V3615-05).
6. **Amostras:**
   - exatamente 3 completas;
   - P_am = LT, com intervalo de min(200 ms, LT/4) e `query_timeout` igual ao tempo restante;
   - nulo só na terceira amostra com uma releitura extra;
   - outras roles fora do lote de término, com `usename = current_user` no `WHERE` do lote (V3615-06).
7. **Textos:** conexões abandonadas atualizadas; proxy do (m14) distingue A e B pelo conteúdo; item de visibilidade de outra role incluído na homologação da §11.28 (V3615-07).

**Preservados:**
- fencing, token, CAS, `SKIP LOCKED` e ordem de locks;
- teorema, matriz V1–V13, G1 e G2;
- os 11 blocos SQL;
- atomicidade, idempotência e durabilidade da evidência;
- pool exclusivo e isolamento dos handlers;
- B_c e A_t.

**Limites da varredura, por condição:**
- D_sw: 20 s com a conexão aberta, 30 s com a conexão recriada;
- T_sw: ≤ 120 s com a conexão aberta, 125 s com a conexão recriada;
- mais P_sw por varredura que não vê o órfão.

**A v3.6.16 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: seção 11.30, "aprovada com ressalvas"; o ciclo de vida da conexão persistente da varredura e os oito P3 foram corrigidos pela v3.6.17).

| Achado | Severidade | Correção na v3.6.16 | Onde |
|---|---|---|---|
| V3615-01 `state` nulo não reproduzível por proxy | P2 | injeção na fonte de dados da varredura; fenômeno real na homologação | TEST_STRATEGY (m14); §3.4 |
| V3615-02 autoteste acoplado a LT | P2 | limites próprios C_at, Q_at e D_at, constantes; R-LT inalterada | §3.4; TEST_STRATEGY (m14) |
| V3615-03 lista da URL | P3 | estrutura real do `parse`; mesmo objeto; aceitas, descartadas e recusadas | §3.4; DEPLOYMENT; (m17) |
| V3615-04 linhas do `ingestion.service.ts` | P3 | `:201`, `:220`, `:259` | §3.4 |
| V3615-05 efeito máximo e T_sw | P3 | órfão adicional por canal; T_sw por condição; CA só na criação | §3.4 |
| V3615-06 amostras | P3 | 3 completas; tempo restante; nulo na terceira; outras roles fora do lote | §3.4; (m14), (m15) |
| V3615-07 coerência | P3 | conexões abandonadas; proxy por conteúdo; homologação da §11.28 | §3.4; TEST_STRATEGY; §11.28 |

**Demonstrado, deduzido e hipótese (v3.6.16):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado, e testes não executados não podem ser apresentados como aprovados.
- **(b) Por análise estática:**
  - `pg-connection-string` 2.14.1 (`index.js:40–158`);
  - `pg` 8.23.1 (`connection-parameters.js:104–114`, `client.js:97`, `558–566`, `702`);
  - `pg-pool` 3.14.0 (`index.js:222`, `250–262`);
  - `ingestion.service.ts` (`:196`, `:201`, `:218`, `:220`, `:257`, `:259`, `:293`).
- **(c) Deduzido do PostgreSQL:**
  - sessão invisível durante a autenticação no 14 e no 16;
  - `state` nulo pós-autenticação de microssegundos;
  - zeragem momentânea do `wait_event`;
  - `pg_sleep` que continua depois da desconexão;
  - `ERROR` do `pg_terminate_backend` sem privilégio.
- **(d) Hipóteses:** todos os limites de tempo; durações e frequências das janelas; suficiência de 3 amostras.

**Homologação acrescentada (ROADMAP):**
- medir o `state` nulo real, em microssegundos, no PostgreSQL 14 e 16;
- medir a frequência da lacuna de `SyncRep`;
- testar o autoteste com o LT mínimo permitido (100 ms);
- homologar URLs reais com SSL (`sslmode=require`, `verify-full`, `sslnegotiation=direct`).

**Risco acrescentado:** a rotação de credenciais com role nova fecha o portão de todos os workers.

#### 11.30 Auditoria independente da v3.6.16 → v3.6.17
A auditoria independente, de leitura, do commit `0033df5` considerou a v3.6.16 **aprovada com ressalvas**:
- **Achados:** sem P0 nem P1; um P2 (V3616-01) e oito P3 (V3616-02 a V3616-09).
- **Base para o PR 2:** adequada, condicionada à correção documental do V3616-01.
- **Integridade:** os 11 blocos SQL idênticos aos da v3.6.15; matriz V1–V13 idêntica à da `main`; sem regressão de segurança.
- **Escopo autorizado pelo usuário:** só documental, a partir de `0033df5`. A v3.6.17 não altera nenhum bloco SQL cercado e não cria migration.

**Mudanças (identificadas):**
1. **Ciclo de vida dos `Client` dedicados** (varredura, verificação da contenção, autoteste, cancelamento) (V3616-01):
   - listeners `'error'` e `'end'` desde a criação;
   - sequência de detecção, invalidação, destruição em qualquer estouro, efeito, recriação e retomada;
   - conferência de estado antes de cada varredura;
   - nova verificação a cada P_sw para identidades não confirmadas;
   - `idle_session_timeout` efetivo 0 ou ≥ 70 s.
2. **Autoteste** (V3616-02):
   - orçamento completo em seis fases, com C_q = 1 s e E_at = 1 s acrescentados: total de 18 s, sem LT;
   - `SET LOCAL statement_timeout = '3s'` na transação do `pg_sleep`, que neutraliza um padrão do servidor abaixo de 2 s.
3. **Amostras:** a releitura é uma 4ª consulta **parcial**; o intervalo é contado do fim de uma amostra; o encaixe com LT = 100 ms (cerca de 15 ms por consulta) é hipótese (V3616-03).
4. **T_sw** (V3616-04):
   - fórmula geral A_t + max(P_sw, D_sw) + D_sw;
   - condição D_sw ≤ P_sw, que exige LT ≤ 8,75 s com a conexão aberta e ≤ 5,83 s com ela recriada;
   - 115 s (≤ 120 s) e 125 s só sob todas as condições;
   - textos incondicionais corrigidos.
5. **Certificados:** lidos uma vez pelo `parse` no boot; divergência entre os pools depois de rotação; procedimento de rotação com reinício; alternativa documentada para o PR 2 (V3616-05).
6. **Roles:**
   - comparação com `usename` por `session_user`;
   - exigência `current_user = session_user`;
   - lote de término também em varredura classificada como falha;
   - boot com outra role não sai (fica em pausa, com o portão fechado);
   - `role` e `session_authorization` recusados em `options` (V3616-06).
7. **Isolamento (substituído na v3.6.18 pelo modo declarado em cada unidade e pela condição (v) revista, §3.4):** a condição (v) conferia `transaction_isolation = read committed` e `transaction_read_only = off` efetivos; configuração incompatível recusa a conexão e impede claims, sem alterar nada no banco; `default_transaction_*` e `idle_session_timeout` recusados em `options` (V3616-07).
8. **PR 4:** as escritas em autocommit viram **unidades** do protocolo; mover a escrita para o pool não basta (V3616-08).
9. **Coerência:**
   - conexões abandonadas com prazo de CA + LT;
   - A e B do autoteste como `Client` dedicados no roteamento do proxy;
   - referências cruzadas (V3616-09).

**Preservados:**
- fencing, token, CAS, `SKIP LOCKED` e ordem de locks;
- teorema, matriz V1–V13, G1 e G2;
- os 11 blocos SQL;
- atomicidade, idempotência e durabilidade da evidência;
- pool exclusivo, cotas, B_c e A_t.

**A v3.6.17 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois, de forma focada e só de leitura: "aprovada com ressalvas", sem P0, P1 ou P2, com cinco P3, V3617-01 a V3617-05, aceitos para o PR 2 e tratados na v3.6.18; seção 11.31).

| Achado | Severidade | Correção na v3.6.17 | Onde |
|---|---|---|---|
| V3616-01 conexão persistente sem ciclo de vida | P2 | ciclo de vida completo de todos os `Client` dedicados; `idle_session_timeout` | §3.4; TY3 (m18); DEPLOYMENT |
| V3616-02 orçamento do autoteste | P3 | seis fases, 18 s, sem LT; `SET LOCAL statement_timeout` | §3.4; TY3 (m14) |
| V3616-03 amostras | P3 | 4ª consulta parcial; intervalo definido; LT = 100 ms como hipótese | §3.4; ROADMAP |
| V3616-04 T_sw | P3 | fórmula geral, condições e textos | §3.4; §6.2; ROADMAP |
| V3616-05 certificados | P3 | leitura no boot; rotação com reinício | §3.4; DEPLOYMENT |
| V3616-06 roles | P3 | `session_user`; `current_user = session_user`; lote em falha; boot sem saída | §3.4; DEPLOYMENT; TY3 (m14), (m15) |
| V3616-07 isolamento | P3 | condição (v); recusas em `options` | §3.4; DEPLOYMENT; TY3 (m17) |
| V3616-08 PR 4 | P3 | unidades, não só pool | §3.4 |
| V3616-09 coerência | P3 | CA + LT; roteamento do autoteste | §3.4; TEST_STRATEGY |

**Demonstrado, deduzido e hipótese (v3.6.17):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado; os testes citados estão só especificados.
- **(b) Por análise estática:**
  - `pg` 8.23.1 (`client.js:416–433`, o `'error'` sem consulta ativa);
  - `pg-connection-string` (`index.js:88–100`, leitura dos arquivos);
  - `pg-pool` (`index.js:241`);
  - aritmética do orçamento e de T_sw.
- **(c) Deduzido do PostgreSQL:**
  - `usename` como usuário autenticado;
  - privilégios avaliados com o `current_user`;
  - `transaction_isolation` refletindo o padrão efetivo numa transação implícita;
  - `FATAL` 57P05 do `idle_session_timeout`;
  - `SET LOCAL statement_timeout` sobrepondo o padrão.
- **(d) Hipóteses:**
  - todos os limites de tempo;
  - o encaixe das amostras com LT mínimo;
  - a frequência da lacuna de amostragem.

**Homologação acrescentada (ROADMAP):**
- queda de conexão ociosa;
- varredura com LT = 100 ms;
- `statement_timeout` e `idle_session_timeout` padrão do servidor;
- rotação de certificados em disco;
- `usename` com `SET ROLE`;
- nível de isolamento efetivo com `options`, `ALTER ROLE` e `ALTER DATABASE`.

#### 11.31 Auditoria da v3.6.17 → v3.6.18

- **Base:** `main` em `6fe18f7` (v3.6.17, squash do PR #20). Escopo autorizado pelo usuário: só documental. A v3.6.18 não cria migration, não altera código e não executa teste.
- **Auditoria da v3.6.17:** focada, só de leitura, por agente independente: "aprovada com ressalvas", sem P0, P1 ou P2, com cinco P3 (V3617-01 a V3617-05) aceitos para o PR 2.
- **Decisões do usuário incorporadas:** A + C para o V3617-03; D-2 (recusa das opções de isolamento em `options`); D-3 (pausa por falha de abertura, com o mecanismo existente); D-4 (separação dos caminhos J e D); D-5 (worker com lease fora de produção até o PR 4); F1 a F6 da revisão final.

**A v3.6.18 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: reprovada, com um P2 e quinze P3; seção 11.32).

| Item | Severidade | Correção na v3.6.18 | Onde |
|---|---|---|---|
| V3617-01 `session_user` | P3 | (m14) sem saída no boot por outra role; mutação do lote com `session_user`; frase solta da §3.4 integrada; as demais menções já estavam alinhadas | §3.4; TEST_STRATEGY |
| V3617-02 evento e runbook da outra role | P3 | mantido como requisito do PR 2b (evento, correlação, frequência, runbook, alerta por log; canal externo no PR 6) | ROADMAP |
| V3617-03 modo de transação | P3 | `BEGIN ISOLATION LEVEL READ COMMITTED, READ WRITE` em toda unidade (A); proibição de reload (C); condição (v) só diagnóstica, exceto recuperação | §3.4; blocos; DEPLOYMENT; TY3 (m17), (m19) |
| V3617-04 `idle_session_timeout` | P3 | leitura por `pg_settings`, em ms | §3.4; TY3 (m17) |
| V3617-05 orçamento do autoteste | P3 | fase 7 (fechamento de B), 19 s por tentativa; colisão com no máximo 3 tentativas | §3.4; TY3 (m14) |
| Abertura sem classificação | — | fase de abertura; quatro grupos; listas comprovadas vazias | §3.4; TY3 (m19) |
| Envoltório não normativo | — | envoltório comum, `UnitTx`, inventário fechado; S1–S5, R1–R5, TCOV | §3.4; TEST_STRATEGY |
| V364-03 contra a abertura | — | `ROLLBACK` só para instrução do corpo; abertura destrói sem `ROLLBACK` | §5 |
| Bloco 11 em três contextos | — | comentário da abertura e do `COMMIT`; corpo reutilizado sem abertura própria | §8 |
| "Caminho D (API)" | — | caminho D só em testes e scripts; a API só enfileira | §2; §3.4 |
| `enqueue`/`audit` "pela conexão do protocolo" | — | viram unidades (coerente com a V3616-08) | §3.4 |
| TF3 sem executor | — | quem aguarda é sempre do caminho J | TEST_STRATEGY |
| F1 corrida entre sonda e pausa | P2 | geração `G_p`, uma sonda por vez, `pause_generation`, saída num bloco síncrono | §3.4 (pausa); migration 016 |
| F2 anti-ciclo dependente do motivo | P2 | intervalo global da sonda; volta a HB só depois de TTL contínuo fora da pausa | §3.4 (pausa) |
| F3 prefixo `tfp1:` fora do worker | P2 | conferência no servidor no boot da API e do worker; `config/env.ts`; nenhum `SET application_name` fora do módulo | §3.4; DEPLOYMENT; TID1–TID3 |
| F4 "compatibilidade" como executor D | P3 | runs antigas são dados; S5 sem exceção | §2; TEST_STRATEGY |
| F5 escrita depois do fencing na janela PR 2–PR 4 | P2 | janela documentada; D-5: sem produção antes do PR 4 | §5; ROADMAP; DEPLOYMENT |
| F6 resíduo de uma devolução por TTL | P3 | aceito e documentado | §3.4 (pausa) |

As severidades de F1 a F6 são as da revisão final anterior à edição; a classificação definitiva é da auditoria independente da v3.6.18.

**Demonstrado, deduzido e hipótese (v3.6.18):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado.
- **(b) Por análise estática do código:** os chamadores de `runSource` e `claimFeedRun` (só o handler em `src/`; testes e `scripts/bench-telemetry.ts` fora dele); a API só enfileira; `withTransaction` com `BEGIN` simples (`db/pool.ts:23–35`); `application_name` do `pg` 8.23.1 pela URL ou `PGAPPNAME` (`connection-parameters.js:119`); estado da transação guardado em `client.js:390` e exposto pelo método público `getTransactionStatus()` (`client.js:795–797`; precisado na v3.6.19, V3618-15); `pg-pool` cria conexões com `new this.Client` (`index.js:95, 241`).
- **(c) Fontes do PostgreSQL (precisadas na v3.6.19, V3618-15):** documentação 14 e 16, §27.4.1 "Hot Standby" (`BEGIN READ WRITE` produz erro; `transaction_read_only` sempre verdadeiro); commit "Fix issues with checks for unsupported transaction states in Hot Standby", message-id `E1T4xO3-0001of-A0@gemulon.postgresql.org` (pgsql-committers). O SQLSTATE não está confirmado.
- **(d) Deduzido:** sobreposição dos padrões pelo `BEGIN`; efeito do reload só nas transações seguintes; atribuição do aviso à abertura no `pg`.
- **(e) Hipóteses:** todos os limites de tempo; a comparação da janela PR 2–PR 4 com a exposição atual.

**Homologação acrescentada (ROADMAP):** SQLSTATE e severidade de `READ WRITE` num servidor em recuperação; comprovação dos candidatos dos grupos 1 e 2; aviso de `BEGIN` dentro de transação; `ErrorResponse` seguida do fim da conexão; campo `V` do `pg-protocol`; sobreposição dos padrões e reload; `pg_settings` e `pg_is_in_recovery()` em PostgreSQL 14 e 16; `application_name` efetivo com `PGAPPNAME`, URL e `PGOPTIONS`.

#### 11.32 Auditoria da v3.6.18 → v3.6.19

- **Base:** commit `cfc3991` (v3.6.18, branch local `docs/s02-v3618`), sobre `6fe18f7` (v3.6.17, `main`). Escopo autorizado pelo usuário: só documental. A v3.6.19 não cria migration, não altera código e não executa teste.
- **Auditoria da v3.6.18:** independente, só de leitura: **reprovada**, com um P2 (V3618-01) e quinze P3 (V3618-02 a V3618-16).

**A v3.6.19 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: "aprovada com ressalvas", sem P0, P1 ou P2, com doze P3; seção 11.33).

| Achado | Severidade | Correção na v3.6.19 | Onde |
|---|---|---|---|
| V3618-01 TPG1 não detecta as mutações da F1 | P2 | TPG1 limitado ao que detecta; **TPG4** (entrada por microtarefa entre a classificação (a) e a avaliação: detecta o `await`, mutação A); **TPG5** (entrada durante a aquisição retida da conexão da sonda: detecta a captura tardia, mutação B); **S6** estática; pontos de injeção só de teste; tabela de mutações corrigida | §3.4 (pausa); TEST_STRATEGY; ROADMAP |
| V3618-02 `attempts` só no claim | P3 | `attempts` só muda em instruções do corpo (claim, devolução antes do início, liberação graceful, recuperação) | §3.4 |
| V3618-03 inventário | P3 | uma linha por tipo (`unitKind`), com `tx3` absorvendo `partner-feed.service.ts:180, 183, 185` e o `enqueue` de `:259`, `ingest_blocked_audit`, `probe_cleanup`, verificação de replicação como atividade sem unidade, `registerSchedule` fora do protocolo; tabelas do *wrapper* completadas; S4 por identificadores | §3.4; TEST_STRATEGY |
| V3618-04 caminho D × `UnitTx` × S2 × LT | P3 | `TxHandle` para os corpos compartilhados, num módulo de corpos fora do protocolo; `UnitTx` no J, `PoolClient` no D; S2 nos módulos do protocolo; S3 estendida aos corpos; espera por LT só no J | §3.4; §8; TEST_STRATEGY |
| V3618-05 `ErrorResponse` × `ReadyForQuery` | P3 | espera por `ReadyForQuery` ou fim da conexão pelo resto do prazo da instrução; sem ele, grupo 3; ouvinte em `client.connection` declarado como interface interna; sem ouvinte, grupo 4; fim da fase definido | §3.4; TY3 (m19)(g) |
| V3618-06 avisos suprimidos | P3 | `getTransactionStatus() === 'I'` antes do `BEGIN`; independente de `client_min_messages` | §3.4; TY3 (m19)(k) |
| V3618-07 retentativa | P3 | "nenhuma retentativa imediata da abertura; o canal segue o orçamento e o ritmo dele" | §3.4 |
| V3618-08 contagem do grupo 3 | P3 | zeramento definido; mutações acrescentadas | §3.4; TY3 (m19)(l) |
| V3618-09 "uma saída por TTL" | P3 | termos definidos; limite ⌈log₂(TTL/HB)⌉ + ⌈T/TTL⌉; no máximo uma devolução por saída | §3.4 (pausa) |
| V3618-10 origens do `application_name` | P3 | sete origens (oito desde a v3.6.20, V3619-08); validação antecipada, valor efetivo e verificação autoritativa separados; antes do `migrate()` na API; CLIs incluídos | §3.4; DEPLOYMENT; TID1–TID4 |
| V3618-11 executabilidade de R1, R3 e TID3 | P3 | R1 com mecanismo concreto e limites; R3 numa suíte de componentes com a role exclusiva `tf_proto_hostile`, sem o boot completo; (m17) separado; autoteste isento por origem; TID3 só com *triggers* de registro | TEST_STRATEGY; DEPLOYMENT |
| V3618-12 TMIG16 | P3 | `pause_generation` `bigint NOT NULL` e remoção no down | TEST_STRATEGY |
| V3618-13 estado nas BUSINESS_RULES | P3 | parágrafo alinhado | BUSINESS_RULES |
| V3618-14 `VISIBILITY_TIMEOUT_SECONDS` | P3 | "com 2+ réplicas", reenfileira o job, AF6; limpeza `stale` em `:69` e `:218` | §5 (janela) |
| V3618-15 fontes | P3 | documentação do PostgreSQL 14 e 16 (§27.4.1 "Hot Standby"; §27.2.2 "Standby Server Operation"); message-id do commit; `getTransactionStatus()` no lugar de `_txStatus`; SQLSTATE continua sem comprovação | §3.4; §11.31; TEST_STRATEGY |
| V3618-16 frequência de `claim_pause` | P3 | `renewed = true` no máximo um por minuto por motivo; `G_p` sempre incrementado | §3.4 (pausa); DEPLOYMENT; TPA5 |

**Regra de comportamento nova identificada (impacto documentado):** a verificação do prefixo passa a valer também para os CLIs (`db/migrate.ts`, `db/seed.ts`, `db/bootstrap-admin.ts`) e a vir antes do `migrate()` na API (V3618-10); a conferência de `getTransactionStatus()` antes do `BEGIN` (V3618-06) e a espera pelo `ReadyForQuery` depois da `ErrorResponse` (V3618-05) passam a ser comportamento do envoltório; o limite de frequência de `worker.claim_pause` muda só o log. Nenhuma delas altera fencing, CAS, G1/G2, ordem de locks, evidência, F-08, V1–V13 ou o limite de 5 devoluções.

**Regras novas da v3.6.19 omitidas na lista acima (acrescentadas na v3.6.20, V3619-11):**

| Regra | Impacto | Teste | Documento |
|---|---|---|---|
| `client_min_messages` lido na consulta de inicialização só como diagnóstico; `worker.tx_default_unexpected` quando o nível suprime `WARNING` | só log; nenhuma recusa nova; a garantia contra transação vazada é o `getTransactionStatus()` | TY3 (m19)(n) (corrigido na v3.6.21, V3620-08: o (m19)(k) não verifica o evento) | §3.4 ("Fase de abertura"); DEPLOYMENT (logs) |
| `default_transaction_read_only = on` na role ou no banco do worker não é suportado | restrição operacional nova: o boot do worker sai com código 1, porque as escritas em `db/pool.ts` falham; as conexões do protocolo continuariam aceitas | TY3 (m17)(b) | §3.4 (condição (v)); DEPLOYMENT |
| sem o ouvinte de `'readyForQuery'` em `client.connection`, todo desfecho de `ErrorResponse` na abertura é do grupo 4 | classificação mais conservadora (aciona a pausa); nenhuma garantia enfraquecida | TY3 (m19)(o) (corrigido na v3.6.21, V3620-08: o (m19)(g) testa o grupo 3 com o ouvinte presente) | §3.4 ("Fim da fase de abertura") |

**Demonstrado, deduzido e hipótese (v3.6.19):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado.
- **(b) Por análise estática do código:** `ErrorResponse` rejeita a consulta antes do `ReadyForQuery` (`client.js:426–441`; `query.js:122–131`); evento `'readyForQuery'` na `Connection` (`client.js:261`); `getTransactionStatus()` (`client.js:795–797`); `fallback_application_name` só pela configuração (`connection-parameters.js:120`) e usado na partida (`client.js:551`); `options` com `PGOPTIONS` (`connection-parameters.js:83`); `registerSchedule` no boot (`worker.ts:11, 13, 15`); escritas de `partner-feed.service.ts:180, 183, 185`; `audit` de `market.ingest_blocked` em `ingestion.service.ts:201`; limpeza `stale` em `:69` e `:218`.
- **(c) Fontes do PostgreSQL:** documentação 14 e 16, §27.4.1 ("During hot standby, the parameter `transaction_read_only` is always true and may not be changed"; `BEGIN READ WRITE` entre as ações que produzem erro) e §27.2.2 (o servidor entra em modo standby só se `standby.signal` existir quando é iniciado; a promoção vai do standby para o modo normal); commit "Fix issues with checks for unsupported transaction states in Hot Standby", message-id `E1T4xO3-0001of-A0@gemulon.postgresql.org` (pgsql-committers). O SQLSTATE não aparece nessas fontes.
- **(d) Deduzido:** a ordem da microtarefa do TPG4 em relação à continuação de um `await` (semântica do laço de eventos do Node.js); a atribuição do aviso à abertura no `pg`.
- **(e) Hipóteses:** todos os limites de tempo; a comparação da janela PR 2–PR 4 com a exposição atual.

#### 11.33 Auditoria da v3.6.19 → v3.6.20

- **Base:** commit `25c95dd` (v3.6.19, branch local `docs/s02-v3618`). Escopo autorizado pelo usuário: só documental. A v3.6.20 não cria migration, não altera código e não executa teste.
- **Auditoria da v3.6.19:** independente, só de leitura: **aprovada com ressalvas**, sem P0, P1 ou P2, com doze P3, V3619-01 a V3619-12 (o resumo do relatório falava em onze; a tabela tem doze identificadores).

**A v3.6.20 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: "aprovada com ressalvas", sem P0, P1 ou P2, com nove P3; seção 11.34).

| Achado | Severidade | Correção na v3.6.20 | Onde |
|---|---|---|---|
| V3619-01 TPG4 com entrada por ida ao banco | P3 | gatilho síncrono por microtarefa, sem banco nem proxy; sequência e evidência definidas; `nextTick`, `setImmediate` e temporizador declarados como cobertos só pela S6; mutação separada | TEST_STRATEGY; §3.4 (pausa) |
| V3619-02 TPG5 sem pré-condições | P3 | pool sem conexão ociosa (`idleCount === 0`); âncora na conexão TCP nova vista pelo proxy; liberação antes de CA; evidência positiva obrigatória | TEST_STRATEGY; §3.4 (pausa) |
| V3619-03 frase sem o limite de frequência | P3 | incremento de `G_p` sempre; evento sujeito ao limite | §3.4 (pausa) |
| V3619-04 `prestart_return_claim` e filtro por PR | P3 | tipo retirado, tratado como desfecho de `claim_release`; S4 e R4 só com PR menor ou igual ao corrente | §3.4 (inventário); TEST_STRATEGY |
| V3619-05 abertura enfileirada | P3 | cada instrução só depois do `ReadyForQuery` da anterior, sem enfileirar no `Client` (`client.js:388–395`); (m19)(m); mutação | §3.4 ("Fase de abertura"); TEST_STRATEGY |
| V3619-06 estados desatualizados | P3 | SA (listas comprovadas) e DEPLOYMENT (reconciliação) corrigidos; estado v3.6.20 em todos os documentos | §3.4; DEPLOYMENT; demais |
| V3619-07 grupos 1 e 2 sem forma de teste | P3 | lista só de teste, com códigos fictícios de classe não usada pelo PostgreSQL; listas de produção vazias | §3.4; TEST_STRATEGY |
| V3619-08 origem `pg.defaults` e contagem do TID2 | P3 | origem 8; S3 proíbe a atribuição; TID2 com quatro casos | §3.4; DEPLOYMENT; TEST_STRATEGY |
| V3619-09 isenção do autoteste não avaliável | P3 | R1 registra a pilha de cada consulta; isenção pela pilha do `BEGIN`; mutação | TEST_STRATEGY; §3.4 (inventário) |
| V3619-10 referências | P3 | §1, tabela de caminhos; `client.js:426–441` | §3.4; §11.32 |
| V3619-11 regras omitidas na 11.32 | P3 | três regras com impacto, teste e documento; log de `client_min_messages` no DEPLOYMENT | §11.32; DEPLOYMENT |
| V3619-12 role do `db/pool.ts` no R3 do PR 4 | P3 | `db/pool.ts` da suíte hostil na mesma role `tf_proto_hostile`; escrita fora de unidade falha (detecção esperada); role de execução do worker inalterada | TEST_STRATEGY; ROADMAP |

**Regras de comportamento novas:** só uma regra de comportamento, com impacto identificado (o ponto de injeção da lista de teste, omitido aqui, está registrado na seção 11.34, V3620-05): na sequência imediata, cada instrução da abertura espera o `ReadyForQuery` da anterior (V3619-05). Ela restringe a implementação, não muda nenhuma garantia e não altera fencing, CAS, G1/G2, ordem de locks, evidência, F-08, V1–V13, o limite de 5 devoluções ou a decisão D-5. As demais correções são de testes, de texto e de rastreabilidade.

**Demonstrado, deduzido e hipótese (v3.6.20):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado.
- **(b) Por análise estática do código:** `_handleReadyForQuery` chama `_pulseQueryQueue` (`client.js:388–395`); `pool.idleCount` (`pg-pool/index.js:505`); `defaults.js:55, 57` e `connection-parameters.js:9–23`; o ramo de devolução dentro da liberação do claim (bloco da §5).
- **(c) Deduzido:** a ordem FIFO das microtarefas do Node.js em relação à continuação de um `await` (TPG4).
- **(d) Hipóteses:** todos os limites de tempo; a comparação da janela PR 2–PR 4 com a exposição atual.

#### 11.34 Auditoria da v3.6.20 → v3.6.21

- **Base:** commit `7212978` (v3.6.20, branch local `docs/s02-v3618`). Escopo autorizado pelo usuário: só documental. A v3.6.21 não cria migration, não altera código e não executa teste.
- **Auditoria da v3.6.20:** independente, só de leitura: **aprovada com ressalvas**, sem P0, P1 ou P2, com nove P3 (V3620-01 a V3620-09); V3619-01 e V3619-11 estavam parcialmente resolvidos e são completados por V3620-01 e V3620-08.

**A v3.6.21 não tinha sido auditada quando esta seção foi escrita** (foi auditada depois: **reprovada**, com um P2, V3621-01, e cinco P3; seção 11.35).

| Achado | Severidade | Correção na v3.6.21 | Onde |
|---|---|---|---|
| V3620-01 TPG4 com critério só negativo; S6 sem nomes | P3 | sequência positiva exigida (`claim_resume(g)` → `claim_pause(renewed = false, g + 1)`, sem `renewed = true`); leitura depois de uma macrotarefa; mostra por que a mutação A não produz a sequência; S6 nomeia `await`, `.then`, `.catch`, `.finally`, `process.nextTick`, `queueMicrotask`, `setImmediate`, `setTimeout`, `setInterval` e funções `async`; TPG4 só para `await`/`.then` | TEST_STRATEGY |
| V3620-02 pré-condições do TPG5 | P3 | esvaziamento por `pool.connect()` + `release(true)` até `idleCount === 0`; `totalCount < max`; `waitingCount === 0` e nenhuma outra tarefa no pool; âncora no proxy com `totalCount` + 1; pré-condição não confirmada = inconclusivo, nunca aprovado | TEST_STRATEGY |
| V3620-03 `pg.defaults.options` e `?options=` | P3 | S3 proíbe `pg.defaults.options`; `?options=` em TID1 e TID2 (seis ambientes; cinco vistos pelo `env.ts`) | §3.4; TEST_STRATEGY |
| V3620-04 modo `pipeline` | P3 | proibido no pool do protocolo e nos `Client` dedicados; motivo (`client.js:101, 617–619`); S7 e R1; `db/pool.ts` fora, com justificativa | §3.4 ("Fase de abertura"); TEST_STRATEGY |
| V3620-05 lista de teste alcançável em produção | P3 | listas de produção como constantes vazias congeladas; fábrica só em módulo de suporte a testes (S8), com erro fora de `NODE_ENV=test`; tamanhos no `worker.boot` (TSQ1) | §3.4 ("Lista de teste"); TEST_STRATEGY |
| V3620-06 isenção do autoteste pela pilha | P3 | marca explícita de papel no `Client` (`Symbol.for('tf.protocol.role')`); pilha só diagnóstico; sem marca, sem isenção | §3.4 (inventário); TEST_STRATEGY |
| V3620-07 referências dos desfechos de `claim_release` | P3 | TY3 (e1), (e2), (e2b) e TR7, com o desfecho de cada um | TEST_STRATEGY |
| V3620-08 regras da 11.32 sem teste | P3 | (m19)(n) para o diagnóstico de `client_min_messages`; (m19)(o) para "sem ouvinte → grupo 4"; tabela da 11.32 corrigida | TEST_STRATEGY; §11.32 |
| V3620-09 fixtures e `vehicle_catalog` no R3 | P3 | fixtures por conexão administrativa `tf_test_admin` (`tf_test_fixture`), fechada antes do estímulo, com marco e asserção só depois dele; *triggers* gravam `session_user` e `current_user` e incluem `vehicle_catalog`; o *wrapper* do PR 4 também | TEST_STRATEGY; §3.4 |

**Regras de comportamento de produção novas ou registradas (impacto):**

| Regra | Comportamento | Impacto | Teste | Documento |
|---|---|---|---|---|
| `pipeline` proibido nas conexões do protocolo | o pool do protocolo e os `Client` dedicados são criados sem `pipeline` | restringe a implementação; nenhuma garantia muda | S7; R1 | §3.4 |
| listas de SQLSTATE de produção constantes e congeladas; injeção só por módulo de teste | nenhuma configuração de produção altera a classificação | fecha um caminho que reclassificaria grupo 4 (com pausa) como grupo 1 (sem pausa) | S8; TSQ1 | §3.4 |
| tamanho das listas no `worker.boot` | campo novo no log | só log | TSQ1 | §3.4; DEPLOYMENT (logs) |
| marca de papel `autotest` nos `Client` A e B | propriedade não enumerável, só metadado | nenhum efeito de comportamento | R1; (m19)(i) | §3.4 |

Nenhuma delas altera fencing, CAS, G1/G2, ordem de locks, evidência, F-08, V1–V13, o limite de 5 devoluções ou a decisão D-5.

**Divergência anterior observada (corrigida na v3.6.22, V3621-01; seção 11.35):** o TY3 (e1) esperava `last_error = 'claim não confirmado; liberado sem executar'` na devolução, mas o `UPDATE` da devolução no bloco da §5 só altera `last_error` quando o job vai a `dead`, e grava a causa em `prestart_error`. A v3.6.21 a registrou como fora do escopo, o que a auditoria rejeitou com razão: a correção era só de texto. Foi corrigido o teste, e não a regra.

**Demonstrado, deduzido e hipótese (v3.6.21):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado.
- **(b) Por análise estática do código:** `pipeline` (`client.js:101, 617–619`); `idleCount`, `totalCount`, `waitingCount` (`pg-pool/index.js:501–515`); `defaults.options` (`defaults.js:59`) e `val('options', config)` (`connection-parameters.js:83`); `vehicle_catalog` na TX2 (`ingestion.service.ts:123`).
- **(c) Deduzido:** a ordem FIFO das microtarefas em relação à continuação de `await`/`.then`, e o efeito de `setImmediate` como volta de macrotarefa (semântica documentada do Node.js).
- **(d) Hipóteses:** todos os limites de tempo; a comparação da janela PR 2–PR 4 com a exposição atual.

#### 11.35 Auditoria da v3.6.21 → v3.6.22

- **Base:** commit `8e66347` (v3.6.21, branch local `docs/s02-v3618`). Escopo autorizado pelo usuário: só documental. A v3.6.22 não cria migration, não altera código e não executa teste.
- **Auditoria da v3.6.21:** independente, só de leitura: **reprovada**, com um P2 (V3621-01) e cinco P3 (V3621-02 a V3621-06). **Nota de contagem:** o texto do relatório da auditoria anunciava "seis achados novos de P3" (a cópia condensada guardada fora do repositório repete a mesma contagem, "Seis P3 novos."; parêntese corrigido na errata do PR 2a, V3622-06), e o relatório de entrega da v3.6.21 também falava em seis; a tabela da auditoria lista seis identificadores, dos quais um é P2 e cinco são P3. Não há sétimo achado; nada foi acrescentado.

**A v3.6.22 não foi auditada.**

| Achado | Severidade | Correção na v3.6.22 | Onde |
|---|---|---|---|
| V3621-01 TY3 (e1) esperava `last_error` sobrescrito, contra o `UPDATE` da §5 | P2 | o teste passa a conferir `attempts` igual ao anterior ao claim, `prestart_returns + 1`, `prestart_error` com a causa, `last_error` preservado, `run_at` imediato na primeira devolução e campos de posse nulos; TR6 com referência cruzada; R4 e linha 2 da tabela de mutações com o TY3 (e1); nota da 11.34 corrigida. A regra normativa (bloco da §5) não mudou | TEST_STRATEGY; §11.34 |
| V3621-02 TPG4: limite de frequência e início da espera | P3 | detecção só pela ausência do par `claim_resume(g)` → `claim_pause(renewed = false, g + 1)`; o relógio controlado avança além de 1 minuto antes do estímulo; a espera começa no sinal `triggerDone`, resolvido pelo gatilho; mutante que registra `claim_resume` antes do `await` também falha; ausência de `renewed = true` nunca aprova | TEST_STRATEGY |
| V3621-03 R3: provisionamento de `tf_test_admin` | P3 | criação idempotente no `global-setup` com a credencial administrativa da CI, `NOLOGIN`, `SET ROLE`; funções dos *triggers* `SECURITY INVOKER`; `GRANT INSERT` e `USAGE` da sequência; ordem por `seq bigserial` | TEST_STRATEGY |
| V3621-04 S8 sem a entrada interna; frase antiga | P3 | o construtor interno que aceita listas fica num módulo que só o módulo de suporte a testes importa (S8); TSQ1 confere identidade das constantes; frase "configuração de teste do envoltório" retirada | §3.4 ("Lista de teste"); TEST_STRATEGY |
| V3621-05 (m19)(n) e (o) | P3 | (n) numa role exclusiva `tf_proto_diag`, com `RESET` no `finally` conferido por `pg_db_role_setting`; (o) com o gancho `onRfqListenerInstall` nomeado e registrado abaixo | TEST_STRATEGY |
| V3621-06 referências, cabeçalhos, ROADMAP e captura | P3 | `pg.defaults.options` na origem (4) e na S3; cinco casos do `env.ts`; "S1–S8"; cabeçalhos com S7, S8 e TSQ1; (m19)(i) pela marca de papel; ROADMAP com a marca de papel e o tamanho das listas no `worker.boot`; captura de `G_p` no mesmo bloco síncrono que chama `pool.connect()`, verificada pela S6, com linha de mutação nova | §3.4; TEST_STRATEGY; ROADMAP |

**Regras de comportamento de produção novas ou registradas (impacto):**

| Regra | Comportamento | Impacto | Teste | Documento |
|---|---|---|---|---|
| construtor do envoltório que aceita listas só em módulo interno importado pelo suporte a testes | o worker só alcança a construção com as constantes congeladas | fecha a mesma rota da V3620-05 por outro import | S8; TSQ1 | §3.4 |
| gancho `onRfqListenerInstall` no envoltório | inerte por padrão; só o suporte a testes o configura | nenhum efeito de comportamento em produção | (m19)(o); S8 | §3.4; TEST_STRATEGY |
| leitura de `G_p` e `pool.connect()` no mesmo bloco síncrono | precisa a regra de captura existente | restringe a implementação; nenhuma garantia muda | S6; TPG5 | §3.4 |

Nenhuma delas altera fencing, CAS, G1/G2, ordem de locks, evidência, F-08, V1–V13, o limite de 5 devoluções ou a decisão D-5. As roles `tf_test_admin` e `tf_proto_diag` existem só no banco de teste.

**Demonstrado, deduzido e hipótese (v3.6.22):**
- **(a) Demonstrado por execução:** nada. Nenhum teste foi executado.
- **(b) Por análise estática:** o `UPDATE` da devolução no bloco da §5 (texto da própria especificação); o serviço Postgres da CI com o usuário `tratofeito` e o banco `tratofeito_test` (`.github/workflows/ci.yml`).
- **(c) Deduzido:** `SECURITY INVOKER` como padrão do PostgreSQL, declarado explicitamente por clareza; `ALTER ROLE … IN DATABASE … RESET` remove a linha de `pg_db_role_setting`.
- **(d) Hipóteses:** todos os limites de tempo; a comparação da janela PR 2–PR 4 com a exposição atual.

#### 11.36 Errata da v3.6.22 no PR 2a

- **Base:** v3.6.22 (`af5ef45`), aprovada com ressalvas (seis P3) e congelada por decisão do responsável; a análise de prontidão acrescentou o N1 (fake timers do Vitest 2.1.9 falsificam `setImmediate`). As correções abaixo são errata no próprio PR 2a; **nenhuma regra normativa de produção muda**, e os blocos SQL não mudam.

| Achado | Correção | Onde | Evidência no PR 2a |
|---|---|---|---|
| V3622-01 roles e credenciais | `tf_proto_hostile` e `tf_proto_diag` com `LOGIN` e senha aleatória por execução (`provide`/`inject`); `tf_proto_diag` sem nenhuma configuração; `RESET ALL` de resíduo; recusa de role privilegiada homônima; "cluster de teste" | TEST_STRATEGY (R3, (m19)(n)); `tests/support/s02-provision.ts` | `tests/s02-infra.test.ts` (atributos, NOLOGIN do admin, `pg_db_role_setting`, `session_user = current_user`, (m19)(n) com `RESET` e contagem 0) |
| V3622-02 privilégios do schema | `USAGE` no schema, tabelas e sequências depois do `migrate()`, a cada execução; registro só com `INSERT` | TEST_STRATEGY (R3); `s02-provision.ts` | `has_schema_privilege`, `has_table_privilege`, `has_sequence_privilege`, `has_function_privilege`; escrita hostil real registrada |
| V3622-03 gancho do (o) | `onRfqListenerInstall` definido na §3.4 ("Lista de teste"), só pelo construtor interno; S8 ampliada; o "dois pontos" da pausa esclarecido | §3.4; TEST_STRATEGY ((o), S8) | código no PR 2b (envoltório); só texto no 2a |
| V3622-04 TY3 (e1) | `last_error` semeado não nulo; `locked_by` nulo; `run_at` entre dois limites, sem exigência além do `UPDATE`; TR6 pela (R-b) com a mesma semântica | TEST_STRATEGY (TY3 (e1), TR6) | teste no PR 2c |
| V3622-05 e N1 relógio | relógio injetado (`Clock` com `TimeSource` e `Scheduler` separados; `ManualClock`); sem fake timers globais; avanço antes do estado inicial; nada entre gatilho e leitura | TEST_STRATEGY (TPG, TPG4); `src/shared/clock.ts`; `tests/support/manual-clock.ts` | `tests/s02-infra.test.ts` (sem disparo no avanço; globais intactos; macrotarefa real; sequência do TPG4 em 200 repetições) |
| V3622-06 editorial | parêntese da 11.35; variante `pg.defaults.options` na SA:510 | §3.4; §11.35 | texto |

**Regras de comportamento de produção:** nenhuma nova. `src/shared/clock.ts` só declara a interface e o `systemClock`, que delega a `Date.now`, `setTimeout` e `clearTimeout`; no PR 2a nenhum código de produção o usa. Nenhuma alteração em fencing, CAS, G1/G2, ordem de locks, V1–V13, F-08, evidência, `COMMIT` desconhecido, limite de 5 devoluções ou D-5.

**Desvio registrado:** `tf_proto_diag` também recebe `INSERT` no registro (a especificação listava só `tf_proto_hostile` e `tf_test_admin`), porque a escrita do (m19)(n) dispara o *trigger* com a role da sessão.

**Correções da auditoria do PR 2a (commit `670be9e`; um P2 e doze P3; correções autorizadas pelo responsável):**

| Achado | Severidade | Correção | Evidência |
|---|---|---|---|
| PR2A-01 estado da transação lido antes do `ReadyForQuery` no caminho de erro | P2 | o registro do R1 lê o `status` da própria mensagem `ReadyForQuery` (ouvinte anteposto e posposto em `client.connection`): consulta que termina durante o processamento do `ReadyForQuery` recebe o estado dele; erro do servidor (`pg.DatabaseError`) aguarda o próximo; sem `ReadyForQuery` (conexão encerrada, erro local, *pipeline*, *submittable*), estado `null` e consulta não resolvida | `tests/s02-infra.test.ts`: regressão da ordem do pg 8.23.1; erro em transação (callback, promessa, protocolo estendido, `config.callback`); proxy que separa `E` e `Z`; sucesso; `SAVEPOINT`; conexão terminada; mutação "ler `getTransactionStatus()` no callback" detectada |
| PR2A-02 `config.callback` e *submittable* | P3 | `config.callback` tratado; *submittable* marcado como não resolvido | mesmos testes |
| PR2A-03 pilha da primeira operação, não da criação | P3 | registrado como desvio: o R1 guarda a pilha da primeira operação vista (`connect` ou `query`), só diagnóstica; o módulo de origem sai dela | texto |
| PR2A-04 teste de NOLOGIN pelo motivo errado | P3 | senha temporária só no caso, como verificador SCRAM; exige `28000` e "not permitted to log in" | `s02-infra.test.ts`; mutação "admin com LOGIN" detectada |
| PR2A-05 roles globais e execuções simultâneas | P3 | trava consultiva por cluster no banco de manutenção; criação de role tolerante à corrida; conferências de configuração filtradas pelo banco corrente | teste da segunda trava; corrida de `CREATE ROLE` (10 repetições); duas execuções simultâneas em bancos diferentes (a segunda falhou na hora com a mensagem) |
| PR2A-06 senha em texto e credenciais ativas depois da suíte | P3 | verificador SCRAM calculado no cliente; teardown com `NOLOGIN PASSWORD NULL` (também na falha do setup) | log do servidor com `log_statement = all`: só `PASSWORD 'SCRAM-SHA-256$…'` e `PASSWORD NULL`, nenhuma senha em texto; roles com `rolcanlogin = false` depois da suíte |
| PR2A-07 role homônima com pertenças | P3 | recusada | teste com role membro de `tf_test_admin` |
| PR2A-09 linhas forjáveis no registro | P3 | `INSERT` só nas colunas gravadas pelo *trigger* | `has_column_privilege`; `INSERT` forjado recusado com `42501` |
| PR2A-10 testes fracos do relógio | P3 | `vi.isFakeTimers() === false` e `setImmediate === realSetImmediate`; teste das 200 repetições descrito como teste de suporte | `s02-infra.test.ts` |
| PR2A-11 `ManualClock` | P3 | atraso normalizado como no `setTimeout` do Node; limite de disparos sem erro de um | `s02-infra.test.ts` |

**Correção da segunda auditoria do PR 2a (commit `db3dea3`; um P2 e seis P3):**

| Achado | Severidade | Correção | Evidência |
|---|---|---|---|
| PR2A2-01 regra do R1 reprovava conexão terminal válida | P2 | regra de resolução por `Client` (`evaluateR1`): consulta resolvida, **terminal** (a última do `Client`, emitida com a conexão viva, cuja conexão terminou antes do `ReadyForQuery`; não reprova e não conta como sucesso, estado `null`) ou reprovada (pendente; *pipeline*/*submittable*; estado desconhecido com a conexão viva; emitida depois do fim; conexão terminada sem ser a última; consulta posterior a uma não resolvida); o fim da conexão é marcado por ouvintes antepostos de `'end'` e `'error'` em `client.connection` | `tests/s02-infra.test.ts`, "regra terminal do R1": conexão destruída; fechada pelo servidor (57P01) e por fechamento de socket; consulta posterior (conexão terminada e conexão viva); erro seguido de encerramento; sucesso; regressão da regra antiga; consulta depois do fim ordenado. Mutações detectadas: terminal reprova, sem reprovação da posterior, terminal sem ser a última, consulta depois do fim ignorada, terminal como resolvida, fim sem motivo. Mutação equivalente no pg 8.23.1: ouvinte de fim posposto (o `Client` falha as consultas em `process.nextTick`, `client.js:133-151`); o anteposto fica como defesa |
| PR2A2-07 contagem do CHANGELOG | P3 | "20 casos" → 33 (contagem conferida no `db3dea3`) | `CHANGELOG.md` |

**Correção da terceira auditoria do PR 2a (commit `9d619e7`; dois P2 e três P3) e dos P3 autorizados da segunda:**

| Achado | Severidade | Correção | Evidência |
|---|---|---|---|
| PR2A3-01 estouro de QT reprovava envoltório correto | P2 | o estouro do prazo de leitura do pg (`Error('Query read timeout')`, `client.js:702-711`, com `query_timeout` configurado) com a conexão viva fica acompanhado (`noneReason = 'timeout'`); se a conexão terminar depois, sem consulta posterior, a consulta é terminal (estado `null`); com a conexão viva ou com consulta posterior, reprova | regressões: pino do erro do pg 8.23.1; estouro + destruição (terminal); estouro sem destruição (reprova); estouro + consulta posterior (reprova); mutações detectadas: estouro como erro local, estouro aceito com a conexão viva, fim que não revisita o estouro |
| PR2A3-02 consulta depois de `stream.destroy()` aprovada como terminal | P2 | consulta emitida com o stream já destruído (`connection.stream.destroyed`, API do Node, verdadeira antes do `'close'`), com fim ou erro já observados, ou com o `Client` encerrando ou não consultável (`_ending`, `_queryable`, só leitura) é `after-end`, nunca terminal | regressões: consulta antes da destruição (terminal); depois do `destroy()` e antes do `'close'` (reprova); depois do encerramento (reprova); posterior a uma não resolvida (reprova); mutação "só o `'close'` indica destruição" detectada |
| PR2A2-02 callback chamado duas vezes | P3 | o primeiro desfecho prevalece, um erro nunca vira sucesso, e a consulta reprova (`multiple-callbacks`) | regressão com erro de conversão no Bind (o pg 8.23.1 chama o callback com erro e depois com sucesso, `query.js:229-243`); mutações detectadas |
| PR2A2-03 teste SCRAM fraco | P3 | o teste captura todas as consultas de `provisionRoles` (texto e parâmetros) e afirma, só com booleanos, que a senha não aparece; dois verificadores SCRAM e um `PASSWORD NULL` | mutação "senha em texto no `provisionRoles`" detectada, sem a senha na mensagem de falha |
| PR2A2-04 limpeza alterava role de terceiros | P3 | `owned`: só as roles criadas ou validadas por `ensureRole` nesta execução são desativadas, no teardown e na falha do setup | teste com role de terceiros recusada (pertença): atributos, configurações, pertenças e senha intactos; mutações detectadas |
| PR2A2-05 alcance da trava | P3 | alcance documentado (só com o mesmo `TF_TEST_LOCK_DATABASE`; não é exclusão global); `releaseClusterLock` falha explicitamente se a conexão da trava caiu ou se a trava não estava mais detida | teste de liberação e de perda; execução real da suíte com a conexão da trava terminada no meio: saída 1 com "a conexão da trava por cluster caiu durante a suíte", credenciais já desativadas |

**Correção da quarta auditoria do PR 2a (commit `478cda3`; zero P0, P1 e P2; três P3, autorizados):**

| Achado | Severidade | Correção | Evidência |
|---|---|---|---|
| PR2A4-01 prazo de leitura com `??` | P3 | o registro calcula o prazo como o pg 8.23.1 (`config.query_timeout \|\| connectionParameters.query_timeout`, `client.js:702`): `query_timeout` falso na consulta cede ao prazo da conexão. A configuração com prazo na conexão continua proibida no protocolo (§3.4) | regressões com `query_timeout: 0` na consulta e 150 ms na conexão: terminal com a conexão destruída; reprova com ela viva; mutação "`??`" detectada |
| PR2A4-02 comentários de `pg-recorder.ts` | P3 | cabeçalho, `noneReason`, `unknown-state`, `terminal` e `evaluateR1` descrevem a regra atual (estouro de prazo, `after-end` ampliado, callback duplo); sem mudança funcional | revisão do diff |
| PR2A4-03 erro da trava escondia o da desativação | P3 | `runCleanup`: as duas etapas sempre rodam; qualquer falha gera `AggregateError` com um erro por etapa e mensagem que nomeia cada uma (a desativação com as roles que podem ter ficado com LOGIN); na falha do setup, o erro original é preservado junto com os da limpeza | teste com as duas falhas simultâneas (desativação para um endereço inalcançável e trava perdida): as duas etapas rodaram e as duas falhas aparecem; só a desativação falhando: a trava é liberada; suíte real com a trava perdida: saída 1 com "limpeza incompleta (1 de 2 etapas falharam)"; mutações detectadas: parar na primeira falha, só o último erro, perder o erro original, etapa sem nome |

**Pendências não bloqueantes (adiadas por decisão do responsável):** PR2A2-06 (forma de promessa do envoltório: pilha, `query(null)`, `values` e `callback` ambos funções; só diagnóstico), PR2A3-03 (caminho de erro local só com teste sintético), PR2A3-04 (rótulo de diagnóstico do FATAL com o `Client` ocioso; reprova do mesmo jeito), PR2A3-05 (comentário e nome `unresolved()` → `violations()`).

**Não corrigidos por decisão (sem risco para a infraestrutura atual):** PR2A-08 (tolerância às tabelas da 016: revisar quando a 016 existir, no PR 2b/2c), PR2A-12 (frase editorial da 11.35), PR2A-13 (conferência de `SELECT`/`UPDATE` nas sequências).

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
