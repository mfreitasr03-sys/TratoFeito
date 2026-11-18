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
Fila no próprio PostgreSQL (`jobs`, `job_schedules`; migration 005), sem tecnologia nova. O processo **`worker`** (`npm run worker -w @tratofeito/api`, `dev:worker` em desenvolvimento) é separado da API e consome a fila com `FOR UPDATE SKIP LOCKED`, então pode haver mais de um. Recursos: `dedupKey` (um job ativo por chave), tentativas com *backoff* exponencial, estado `dead` ao esgotar tentativas, recuperação de jobs órfãos (timeout de visibilidade de 15 min) e agendamentos recorrentes. Módulos registram handlers em `src/worker.ts`; o único handler atual é `jobs.cleanup` (remove jobs concluídos com mais de 14 dias). Os jobs são **pelo menos uma vez**: handlers precisam ser idempotentes.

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
