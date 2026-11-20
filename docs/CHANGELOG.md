# Changelog

Formato: [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/).

## [Não lançado]
### Documentação (S0.2: especificação v3.4 de confiabilidade do worker — aprovada, não implementada)
- **Estado atual:** a especificação S0.2 v3.4 está em `SYSTEM_ARCHITECTURE.md` (modelo de posse com caminhos J e D, ordem global de locks, matriz de concorrência, revogação com `FOR UPDATE` filtrado pelo token, índice `jobs_ownership_key_uq` só para locking, TX1/TX2/TX3, teorema de posse, recuperação, limites de duração, liberação de órfãs, SIGTERM, compatibilidade e rastreabilidade da auditoria na seção 11). `DEPLOYMENT.md`: parâmetros por PR, regras R-* e C1–C3, matriz V1–V13 com todas as violações, leitura de valores, migration 015 com `lock_timeout` e rollback. `BUSINESS_RULES.md`: regras de posse, caminhos, tentativas e códigos de erro. `TEST_STRATEGY.md`: configurações de banco isoladas K15/K14, matriz PostgreSQL 14/16, catálogo de testes por PR (prefixos de duas letras, variantes -L), mutações. `DEVELOPMENT_ROADMAP.md`: dependências PR 2 → PR 3 → PR 4, critérios de aceite e decisões P1–P11. `DATABASE_SCHEMA.md`: migrations 014 e 015.
- **v3.4 (auditoria de aceite da v3.3, parecer "não aprovado" por N-A, N-B e N-C):** N1 reclassificado como **premissa falsa**: em `claimFeedRun` a limpeza legada roda dentro da transação e só a de `runSource` roda fora; a correção da v3.3 (`UploadNotClaimableError` com ROLLBACK) foi revertida e o upload não elegível volta a devolver `null` com COMMIT que confirma só a limpeza, sem run criada (N-A); sequência completa após 3 `55P03` na revogação, com o lease vencendo e a recuperação assumindo depois do lock, e a consequência `queued`/`dead` quando a TX3 já confirmou o trabalho, mais a consulta de reconciliação (N-B); classificação dos desfechos do CSV alinhada ao código atual, com TX-F para `lease_lost`/`shutdown`/abort sem tocar upload nem linhas (N-C); C1 condicionada (N-D); `55P03` tratado em todos os pontos do lote, L e TX3 (N-E); TG4/TG4-L, TJ9/TJ9-L e variantes TJ1-L, TJ2-L, TJ6a-L, TJ6b-L, TO7, TO8 (N-F, N-G, N-B); IDs de testes S0.1 existentes como `S0.1-T<n>` (N-H); demais N-I a N-Q e resíduos B7, B8, B12, B15 na tabela 11.1. Novas evidências descartáveis, **só em PostgreSQL 16.15**: EXP-M9 (8/8, revogação filtrada pelo token) e EXP-NQ (6/6, heartbeats durante o lote, `55P03` na revogação, recuperação depois do lock). Divergência registrada: os serviços citados ficam em `apps/api/src/modules/market-radar/`, não em `apps/api/src/services/`.
- **v3.3 (auditoria independente da v3.2, parecer "aprovado com ressalvas"):** limpeza legada de 60 min restrita a runs sem job (M1); TX1 confere o upload antes de inserir a run e desiste por exceção com ROLLBACK, nunca por `return null` (M2); caminhos J (com job, token obrigatório) e D (sem job) explícitos (M3); bancos e processos de teste isolados K15/K14 (M4); validação de parâmetros por PR (M5); matriz com todas as violações (M6); testes da 013 e da 014 no ajuste a confirmar (M7); parágrafos do Radar já implementado devolvidos à posição original, fora da seção S0.2 (M8); `SELECT … FOR UPDATE` das revogações filtrado pelo token, com resultados definidos e no máximo 3 tentativas (M9); definição exata do índice, proibição de `INCLUDE`/parcial/expressão/`NULLS NOT DISTINCT` e correção sobre `DEFERRABLE` (B2); prazo do lease só em TX1/TX2 (B4); semântica de `now()`/`clock_timestamp()` e limite de 60 s para máquina perdida (B6); `lock_timeout` na 015 (B10); demais achados B1, B3, B5, B7–B9, B11–B17, I1, I3, N1 e N2 na tabela de rastreabilidade. I2 (falso positivo) e I4 (não confirmado) sem alteração. Novas evidências descartáveis: experimentos de lock reproduzidos em PostgreSQL 14.25, R3 (14 e 16), formas do índice (14) e migrations 001–014 via `psql` no 14.
- **Histórico:** v3.1 trocou `FOR KEY SHARE` por `FOR SHARE` na run e separou a validação de prazo em instrução própria; a revisão seguinte exigiu `FOR UPDATE` em toda revogação; a v3.2 aprovou a P11 (migration 015 no PR 2). Os IDs de teste e de achado foram renomeados na v3.3 (prefixos T*, AF*, E/EXP); as menções antigas (F1–F8, J1–J9, P1–P3 de teste) não são mais usadas.
- Nenhum código, migration ou teste alterado; a migration 015 **não** foi criada.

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
