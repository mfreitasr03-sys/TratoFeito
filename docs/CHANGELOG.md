# Changelog

Formato: [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/).

## [Não lançado]
### Documentação (S0.2: especificação v3.2 de confiabilidade do worker — aprovada, não implementada)
- `SYSTEM_ARCHITECTURE.md`: estado atual da fila corrigido (handlers registrados, limite de uma réplica) e especificação S0.2: modelo de duas posses (job × run), ordem global de locks S < R < J < U < F < L, protocolo das transações de dados (fence do lote em três instruções: `FOR SHARE` na run, `FOR KEY SHARE` no job, prazo com `clock_timestamp()`), teorema de ausência de efeitos após a perda de posse, SQL de claim/heartbeat/conclusão/recuperação, comportamento quando o vencimento deixa de valer durante a concorrência, limites de duração das transações (`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout` e prazo total aplicado pelo worker), inventário de gravações protegidas, liberação de órfãs, encerramento graceful e compatibilidade entre versões.
- Correções em relação à versão anterior da especificação: `FOR KEY SHARE` na run deixava a finalização e a limpeza com `UPDATE` comum passarem com o lote aberto (substituído por `FOR SHARE`); uma checagem de prazo na mesma instrução que espera lock aprova lease vencido (dividida em instruções); a recuperação com `FOR UPDATE SKIP LOCKED` pula linhas com `FOR KEY SHARE` (usado agora para fixar a posse do job durante o lote). Comprovado em experimento descartável (PostgreSQL 16.15), não versionado.
- `DEPLOYMENT.md`: parâmetros planejados do worker com regras individuais e cruzadas, matriz de validação e comportamento no boot; `SHUTDOWN_GRACE` proposto em 40 s; ordem da migration 014; critério para revisar a recomendação de uma réplica.
- `BUSINESS_RULES.md`: regras de posse, política de tentativas e backoff (P1, P2), códigos `lease_lost`/`stale`/`shutdown` (P7) e regra de idempotência (P9).
- `TEST_STRATEGY.md`: princípios dos testes de concorrência, matriz PostgreSQL 14/16 a partir do PR 2, catálogo por PR, F1–F8, testes de mutação e critérios de homologação. `DEVELOPMENT_ROADMAP.md`: PRs 2 a 7 com critérios de aceite e decisões P1–P10. `DATABASE_SCHEMA.md`: migration 014.
- Auditoria complementar (revogação da posse do job): `FOR KEY SHARE` no job só protege o lote contra operações que pegam `FOR UPDATE`. Conclusão, falha, liberação graceful, mudança só de `status`/`lease_token` e recuperação sem `SELECT … FOR UPDATE` usam `FOR NO KEY UPDATE` e revogavam a posse com o lote aberto (experimento descartável 2, 32/32). Correção: toda revogação pega `FOR UPDATE` (explícito no código, obrigatório) e, se aprovada (P11), a migration 015 `jobs_ownership_key_uq (id, status, lease_token)` torna isso estrutural. Matriz por operação (seção 2.2), teorema revisto, testes J1–J8, mutações e regra operacional contra alterar manualmente jobs `running`. A ordem global de locks e os parâmetros não mudam.
- v3.2 (P11 aprovada): migration 015 `jobs_ownership_key_uq (id, status, lease_token)` incluída no escopo do PR 2, com finalidade **somente de locking** (torna `status` e `lease_token` colunas-chave para que toda alteração delas pegue `FOR UPDATE`; nunca rejeita linhas); `SELECT … FOR UPDATE` explícito mantido obrigatório; interação do índice com heartbeat, claim, recuperação, conclusão e liberação; regravar o mesmo valor não conta como alteração de chave (experimento descartável 3); ordem de deploy e rollback da 015; compatibilidade revista; testes M015 e J1–J9 nas configurações com e sem a 015; critérios de aceite do PR 2. A migration 015 **não** foi criada.
- Nenhum código, migration ou teste alterado.

### Adicionado (S0.2 / PR 1: migration 014, PR #18)
- Migration 014 (reversível, só schema, sem backfill, sem default, sem FK nova): `jobs.lease_token`, `jobs.lease_expires_at`, `jobs.claimed_at`, índice parcial `jobs_lease_expiry_idx` (`status='running'`), `market_ingestion_runs.job_id` e `job_lease_token`. Nenhum código lê ou grava as colunas ainda.
- Testes: cadeia de migrations e novo teste da 014 (up/down/up, registros anteriores preservados, índice parcial, ausência de FK, legados com campos nulos); lista exata de colunas de `market_ingestion_runs` no teste do S0 atualizada (217 testes).

### Adicionado (Radar de Mercado, S0.1: referência temporal dos feeds CSV)
- Migration 013 (reversível, só colunas, sem backfill/índice): `source_as_of` e `feed_upload_id` em `market_ingestion_runs`; `source_as_of` e `first_source_as_of` em `market_listings`; `regressive` e `prior_reference` em `market_feed_uploads`. `last_seen_at`/`first_seen_at` mantêm a semântica de recebimento; nenhuma regra (elegibilidade, `confidenceOf`, indicadores, oportunidades, alertas, telemetria S0) lê os campos novos. `as_of` continua opcional e nunca é inferido.
- Vínculo inequívoco upload → execução: a execução é criada e o upload reivindicado na MESMA transação (`claimFeedRun`); o `as_of` vem só do upload; retries criam nova execução para o mesmo upload; upload substituído antes da reivindicação não gera execução.
- Upload e reivindicação serializados por `SELECT … FOR NO KEY UPDATE` na fonte; upload com coleta `running` recebe **409** sem efeito colateral (decisão D2). Referência anterior à marca d'água de sucesso (`MAX(source_as_of)` de execuções `succeeded`) é aceita, marcada `regressive` e auditada; F do anúncio é monotônico (`GREATEST`) e a primeira referência é imutável (`COALESCE`).
- `PartnerFeedAdapter`, `MarketSourceAdapter`, `CandidateListing`, `Page`, `confidenceOf`, indicadores e telemetria S0 sem alteração; a fixture dourada segue byte a byte idêntica. A asserção de colunas de `market_ingestion_runs` no teste do S0 passou a aceitar exatamente as duas colunas novas.
- Testes: 32 novos (25 temporais/vínculo/409/falhas e 7 de concorrência real em PostgreSQL, com lock mantido por sessão independente e espera comprovada em `pg_stat_activity`) e 1 de migration (colunas, FK circular, `SET NULL`).
- Documentado: diferença entre referência observada no anúncio e marca d'água de execução bem-sucedida, impacto de execução órfã, lacuna de agendamento/`dedupKey` e janela de finalização do upload (não corrigidas).

### Adicionado (Radar de Mercado, S0: telemetria de frescor e qualidade da coleta)
- Camada EXCLUSIVAMENTE observacional, para o administrador da plataforma. Não altera elegibilidade, confiança, indicadores, oportunidades, alertas, análises, Radar do Estoque, `last_seen_at` nem a semântica de `as_of`; sem janela de expiração, sem exclusão automática, sem adaptador externo e sem interface visual.
- Migration 012 (reversível, só `CREATE TABLE`): `market_run_metrics` (uma linha por execução) e `market_freshness_snapshots` (uma por fonte e por dia).
- Coletor isolado em `runSource`/`processBatch`: mede o intervalo desde o avistamento anterior ANTES de atualizar `last_seen_at`, em 16 faixas log2 em horas; conta reencontrados uma vez por execução (protegido contra `external_id` repetido), reaparecimentos após `not_seen`, anúncios novos, base anterior e páginas; classifica a cobertura em `full`, `sample`, `incomplete` ou `unknown`, separada do sucesso técnico. Memória O(1); a gravação é feita ao final, fora da transação da coleta, com dupla proteção: a telemetria nunca derruba a coleta. `runSource` ganhou a opção `telemetry: false` (usada para provar equivalência).
- Job diário `market.freshness_snapshot` (inclui fontes desabilitadas; UPSERT idempotente; `syncMarketSchedules` não o toca).
- `GET /admin/market/telemetry` (somente leitura, só administrador da plataforma; `listSources` inalterado).
- Retrato e endpoint agregam por fonte antes de juntar (medido na mesma base: ~1030 ms → ~290 ms em 80 mil anúncios; ~3,5 s → ~0,8–1,0 s em 240–280 mil).
- Testes: 44 novos (181 no total, 18 arquivos), incluindo equivalência com telemetria ligada x desligada e regressão dourada (referência gerada no commit anterior ao S0). `apps/api/scripts/bench-telemetry.ts`: medição reproduzível, só contra banco de teste; incluído no typecheck.
- Documentado: semântica dos tempos (observação x recebimento x referência), definição de cada métrica, limitações estatísticas e a limitação conhecida de que, nos feeds de arquivo, `last_seen_at` recebe a hora da ingestão e não o `as_of` (correção futura, fora do S0).

### Adicionado (Radar de Mercado, PR A: suporte a fontes de amostragem)
- Propriedade opcional `coverage: 'full' | 'sample'` no contrato do adaptador (padrão `full`; nenhuma fonte atual muda de comportamento).
- `runSource`: fonte `sample` nunca incrementa ausências nem altera disponibilidade por "não encontrado"; a coleta concluída registra `complete = false`. Falhas, 429, teto de páginas, resposta vazia e toda rejeitada continuam sem gerar ausência em qualquer cobertura.
- Documentadas as definições de coleta completa, amostragem, ausência confirmada e anúncio desatualizado (este último ainda não implementado). Sem migration, sem adaptador externo, sem alteração em indicadores, Radar de Estoque ou governança.
- 14 testes novos (134 no total), incluindo regressão das fontes `full`; 3 de comprovação na revisão (137).
- Revisão pré-merge: rótulo da tela de fontes passa a indicar "Concluída — amostra (não representa o mercado completo)" para coleta concluída com `complete = false`; documentada a leitura correta de `status`/`complete`, a decisão de tratar resposta vazia como falha nesta fase e que "observado" em fonte de amostra não garante atualização nem disponibilidade.

### Adicionado (Radar de Mercado, PR 6: feeds de parceiros)
- Camada GENÉRICA para qualquer parceiro que envie um arquivo de estoque (CSV): cada parceiro é uma fonte `partner_feed` com mapeamento de colunas próprio (campo canônico → coluna do arquivo), separador (detecção automática), unidade do preço e valores padrão. Nenhum parceiro tem tratamento especial no código; Localiza, Movida ou qualquer outro entram só por cadastro.
- Migration 011 (reversível): `market_feed_configs`, `market_feed_uploads`, `market_feed_rows`.
- Admin (`/admin/mercado`): cadastrar parceiro (nasce sem termos e desabilitado), aprovar contrato e usos permitidos, mapear colunas, validar arquivo sem gravar e enviar. Rotas `POST /admin/market/sources`, `GET|PUT /admin/market/sources/:id/feed`, `POST /admin/market/sources/:id/feed/uploads`.
- Regras: nada é gravado antes da aprovação dos termos; cada arquivo é um retrato completo e processado UMA vez (reprocessar renovaria o "visto em"); arquivo mais novo substitui o pendente anterior; arquivo com data antiga é recusado; colunas não mapeadas nunca são guardadas; linhas brutas são apagadas após a coleta; leitura de UTF-8 ou Windows-1252.
- 10 testes novos (120 no total); smoke com 37 telas.

### Adicionado (Radar de Mercado, PR 8: radar do estoque)
- `GET /radar/stock` (gratuito, escopo da loja): compara cada veículo publicado/reservado da loja com a faixa P25–P75 do mercado (mesmo modelo e ano-modelo; se faltar amostra, modelo inteiro; sem amostra suficiente, sem comparação). Os anúncios da própria loja são excluídos da base. Mostra contagens de interesse nos próprios veículos, dica neutra (revisão sugerida para anúncio antigo acima da faixa) e "modelos com interesse que você não tem" (agregado, com k-anonimato). Nenhum preço é alterado automaticamente.
- Nova configuração `stockStaleDays` (30, valor provisório, editável em `/admin/market/settings`). Aba "Meu estoque" no Radar; smoke com 36 telas; 6 testes novos.

### Adicionado (Radar de Mercado, PR 5: análise aprofundada e exportação)
- Migration 010 (reversível): `market_analyses`. API `/radar/analyses` (criar, listar, abrir) e exportação CSV; primeiro consumo real de créditos (`radar.deep_analysis`, `radar.export`), sem cobrar quando falta amostra. Aba "Análises" no Radar; smoke com 35 telas. Filtro de elegibilidade do Radar extraído para uma função única.
### Adicionado (Créditos, PR 3: política configurável)
- Migration 009 (reversível): `credit_settings`, `credit_actions`, `credit_plan_grants`, `credit_wallets`, `credit_ledger`. Serviço `consume`/`withCredits`/`refund`/`addCredits`; concessão por período de assinatura (job `credits.monthly_grant`); API `/credits` e `/admin/credits/*`; telas "Créditos" (loja, em Mais) e "Créditos" (admin). **Modo inicial: ilimitado** (só registra o uso, sem cobrar nem bloquear); preços, concessões e modo são configuração. Smoke responsivo com 34 telas.
### Adicionado (Radar de Mercado, PR 4: oportunidades e alertas)
- Migration 008 (reversível): `market_alert_rules`, `market_alerts`. API `/radar/opportunities`, `/radar/alert-rules`, `/radar/alerts`; job `market.alerts` (6 h); novos parâmetros admin (`opportunityBelowBandPct`, `opportunityLimit`, `alertDemandChangePct`, `maxAlertRulesPerStore`). Abas "Oportunidades" e "Alertas" no Radar (`?tab=` abre direto). Smoke responsivo com 32 telas. Créditos (PR 3) adiados.
### Adicionado (Radar de Mercado, PR 2: indicadores e telas)
- Migration 007 (reversível): `market_settings`, `market_aggregates`, índice em `interest_events`. API `/radar/*` (visão geral, catálogo, comparativo, regiões) e `/admin/market/settings|aggregate`; job diário de retrato. Telas `/lojista/radar` (em "Mais") com fonte, período, região e confiabilidade em todo indicador. Smoke de responsividade passa a cobrir 30 telas.
### Adicionado (Radar de Mercado, PR 1: camada de dados)
- Migration 006 (reversível): fontes com trava de termos, catálogo/apelidos, coletas, anúncios observados e histórico append-only. Pipeline de coleta com normalização, deduplicação provável, proteção contra remoção falsa, fonte interna, rotas admin `/admin/market/*` e agendamento no worker. Sem telas nem rotas para lojistas.
### Adicionado (fundação do Radar de Mercado, PR 0)
- Migrations reversíveis (`*.down.sql`, `migrate:down`, tudo ou nada), fila de jobs em PostgreSQL e processo `worker` (migration 005). Nenhuma funcionalidade visível; a API não mudou.
### Adicionado (armazenamento S3)
- `STORAGE_DRIVER=s3` (S3/R2/MinIO + CDN) ao lado do driver local; validação de variáveis no boot; sem migration. Local continua padrão.
### Adicionado (confirmação de e-mail)
- Link de confirmação no cadastro, reenvio, aviso no perfil e `REQUIRE_VERIFIED_EMAIL` opcional (migration 004, aditiva). Login e sessões inalterados.
### Adicionado
- Pagamentos com Stripe: Checkout (assinatura), Customer Portal e webhooks (migration 003). Planos ganham `stripePriceId` validado contra o Stripe. Cancelamento de renovação propaga ao Stripe. Telas de Assinatura e Admin > Planos atualizadas.
### Alterado
- Com Stripe ativo, plano pago só entra pelo checkout; confirmação manual vale apenas para pagamentos `manual`.

## [0.1.0] — 2026-11-15

### Adicionado
- Recuperação de senha por e-mail (`/esqueci-senha`, `/redefinir-senha`): token de uso único, 60 min, só o hash no banco, sem vazar contas, sessões encerradas ao redefinir. Driver SMTP real (`nodemailer`) e `MAIL_DRIVER=log|memory|smtp`; produção exige SMTP.
- Smoke de responsividade cobre também as telas públicas (29 telas).
- Pipeline Kanban do lojista (`/lojista/pipeline`): 7 etapas, arrastar e soltar com atualização otimista e reversão em erro, seletor "Mover para…" para telas de toque, confirmação de venda e motivo obrigatório de perda, filtros por busca e responsável.
- Central de conversas do lojista (`/lojista/conversas`): filtros por status/não lidas, atribuição, assumir atendimento, encerrar/reabrir, tempo real e assistente de IA que apenas sugere (resumo, intenção, objeções, próximos passos, respostas) — nada é enviado sem clique do vendedor.
- Repositório git e CI (typecheck, testes, build, audit e smoke de responsividade).
- Documentação: ROADMAP, TEST_STRATEGY, DEPLOYMENT, CHANGELOG, README, CONTRIBUTING.
- `scripts/responsive-smoke.cjs`: detecta scroll horizontal indevido em 25 telas × 7 larguras.

### Segurança
- `nodemailer` 10.6 (versões ≤ 10.1.3 têm vulnerabilidade alta).
- `zod` 3 → 4 e `react-router-dom` 6 → 7.18: `npm audit` passou de 3 vulnerabilidades (1 alta) para 0. CI agora falha em severidade alta.

### Corrigido
- Pipeline estourava a largura da página em desktop (grid `1fr` crescia até o conteúdo mínimo do Kanban) — agora `minmax(0, 1fr)` e o Kanban rola internamente.
- Leads em 375–414 px tinha scroll horizontal (coluna implícita do grid) — coluna definida como `minmax(0, 1fr)`.
- Campo de mensagem do chat ficava abaixo da dobra no desktop — altura do chat agora desconta o cabeçalho da página.
- `App.tsx` referenciava telas inexistentes (Pipeline e Chats do lojista), quebrando o typecheck do front.

### Base existente (preservada da auditoria)
API Express + PostgreSQL (migrations, JWT com refresh rotativo, RBAC, isolamento por loja, auditoria, LGPD), marketplace do comprador, estoque, leads, equipe, indicadores, relatórios, planos/assinaturas e painel admin. 20 testes de API passando.

### Conhecido / pendente
Ver [docs/DEVELOPMENT_ROADMAP.md](DEVELOPMENT_ROADMAP.md#dívidas-técnicas-conhecidas).
