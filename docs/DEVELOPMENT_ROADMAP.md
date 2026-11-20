# Roadmap de Desenvolvimento

Legenda: ✅ validado · 🟡 parcial · 🔜 não iniciado. "Validado" significa que existe teste automatizado ou verificação reproduzível descrita em [TEST_STRATEGY.md](TEST_STRATEGY.md).

## Fase 0 — Auditoria e planejamento ✅
Documentação em `docs/`, arquitetura definida em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md). Decisão registrada: SQL parametrizado nos *services* (sem camada de repositórios) — ver dívidas técnicas.

## Fase 1 — Fundação ✅
Monorepo, PostgreSQL com migrations versionadas (`apps/api/src/db/migrations`), autenticação com refresh rotativo, RBAC (comprador / vendedor / gerente / proprietário / admin da plataforma), empresas, lojas, navegação por ambiente sem novo login.

## Fase 2 — Marketplace B2C ✅
Feed personalizado, swipe, busca com filtros combináveis, detalhe, favoritos com alerta de preço/disponibilidade, comparação (2–4), perfil, histórico, solicitação de contato → lead.

## Fase 3 — Plataforma B2B ✅
Dashboard, estoque, cadastro com fotos, leads, **pipeline Kanban** (arrastar e soltar + seletor para telas de toque, motivo de perda, confirmação de venda), equipe, indicadores, relatórios com CSV.

## Fase 4 — Comunicação e inteligência ✅ / 🟡
- ✅ Chat comprador↔loja em tempo real (SSE), não lidas, atribuição, encerrar/reabrir.
- ✅ **Central de conversas do lojista** com assistente de IA que **só sugere** (`autoSend: false`; a sugestão preenche o campo e exige clique em Enviar).
- ✅ Seguidores de loja com privacidade, matches.
- 🟡 IA: provedor `rules` (heurísticas locais). Provedor LLM externo 🔜 — implementar `AiProvider`.

## Fase 5 — Monetização e administração 🟡
Planos configuráveis, assinatura, limites, painel admin, moderação, denúncias, auditoria ✅. **Pagamentos com Stripe 🟡** (Checkout, Portal, webhooks idempotentes; testado com gateway simulado e assinaturas reais de webhook — **não** testado contra a API real do Stripe). Sem as chaves, mantém-se a confirmação manual. NF-e/recibo fiscal fora do escopo.

## Radar de Mercado 🟡 (em andamento)
Plano em PRs: ✅ PR 0 fundação (jobs, migrations reversíveis) · ✅ PR 1 camada de dados (fontes com trava de termos, catálogo, coleta interna, histórico) · ✅ PR 2 indicadores e telas (Visão geral, Comparativo, Regiões) · ✅ PR 3 créditos (infraestrutura e política configurável; modo ilimitado para validação, sem preços definidos) · ✅ PR 4 oportunidades e alertas · ✅ PR 5 análise aprofundada e exportação CSV · ✅ PR A suporte a fontes de amostragem (cobertura full/sample) · ✅ PR 6 feeds de parceiros (camada genérica: qualquer parceiro, upload de CSV no admin) · 🔜 PR 7 GeckoAPI (só após aval jurídico) · ✅ PR 8 radar de estoque (cruza o estoque do lojista com os indicadores). Fonte única hoje: anúncios do próprio Trato Feito (amostra pequena até haver mais fontes autorizadas).

## Radar de Mercado — confiabilidade operacional 🟡
- ✅ **S0** telemetria de frescor e qualidade da coleta (PR #15).
- ✅ **S0.1** referência temporal dos feeds CSV (PR #16).
- ✅ Documentação operacional do worker (PR #17).
- 🟡 **S0.2 confiabilidade do worker** (lease, heartbeat, fencing). Especificação v3.2 aprovada em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v32-aprovada-não-implementada); testes em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). Cada PR depende de autorização expressa; nenhum é integrado sem os três checks verdes (`verify (14)`, `verify (16)`, `responsive`).

| PR | Escopo | Critérios objetivos de aceite | Estado |
|---|---|---|---|
| 1 | Migration 014 (colunas de lease e vínculo run→job) | up/down/up; registros anteriores preservados; índice parcial; suíte completa | ✅ #18 |
| 2 | **Migration 015** `jobs_ownership_key_uq (id, status, lease_token)` (P11, finalidade de locking) e `jobs.ts`: token por claim, heartbeat em conexão dedicada, CAS de conclusão/falha/liberação **com `SELECT … FOR UPDATE` obrigatório**, recuperação em duas instruções com `clock_timestamp()` e `SKIP LOCKED`, backoff na recuperação (P1), `ctx.signal`, auto-fence; configuração validada no boot (P5); timeouts de sessão do worker (P8); `withTransaction` seguro; **matriz de CI PostgreSQL 14/16** | ver "Critérios de aceite do PR 2" abaixo | 🔜 |
| 3 | Manutenção em laço próprio, schedules atômicos, SIGTERM graceful com devolução da tentativa (P2), health do worker opt-in (P6) e seu contrato em API_DOCUMENTATION.md | M1–M3, G1–G3, H1 verdes; mutações do PR 3 detectadas | 🔜 |
| 4 | Fence da run (`FOR SHARE` + `FOR KEY SHARE` no job + prazo), vínculo run→job, CAS da run, TX3 atômica (P3), liberação de órfãs por posse com `lease_lost` (P7), retry de `40P01`/`40001` (P4), prazo total da transação, métricas com posse | F1–F8, J3′–J6′, J8, D1–D2, X1–X5, O1–O3, Q1–Q3, K1 verdes; mutações do PR 4 detectadas; semântica temporal S0.1 e fixture dourada sem diff | 🔜 |
| 5 | `dedupKey` por upload | U1–U2 verdes | 🔜 |
| 6 | Observabilidade (logs estruturados, `/admin/jobs/health`, `JOB_SLOW_SECONDS` sem default) | V1 verde | 🔜 |
| 7 | Documentação final e homologação com 2+ réplicas | critérios de [TEST_STRATEGY.md](TEST_STRATEGY.md#critérios-para-revisar-a-recomendação-de-uma-réplica) cumpridos com autorização | 🔜 |

**Critérios de aceite do PR 2** (todos obrigatórios; nada é considerado comprovado antes de executado):
1. CI verde em `verify (14)`, `verify (16)` e `responsive`; a compatibilidade com PostgreSQL 14 só é afirmada depois disso.
2. Migration 015: M015 (definição do índice, up/down/up, registros preservados, nunca rejeita linhas).
3. Fila: L1–L5, R1–R5, B1–B3, T1–T2, W1.
4. Revogação × `FOR KEY SHARE` (J1–J7, J9), nas duas configurações (com e sem a 015): heartbeat não bloqueado; alteração de `status` e de `lease_token` bloqueadas durante o lote com a 015; comportamento sem o índice demonstrado (caracterização); recuperação com `SKIP LOCKED`; conclusão e liberação com `FOR UPDATE` explícito esperando o lote mesmo sem a 015; timeout e rollback (`55P03`, job inalterado, nova tentativa conclui).
5. Parâmetros: P1–P3, incluindo boot com configuração inválida.
6. Mutações do PR 2 detectadas, inclusive remover a migration 015 e remover o `FOR UPDATE` explícito.
7. Nenhuma decisão de lease usa `now()` (inspeção); suíte anterior sem regressão; fixture dourada idêntica.
8. Ajuste de testes existentes (`tests/migrations.test.ts`: cadeia e teste da 014) submetido à confirmação antes de ser feito.

**Decisões fechadas (S0.2):**
| # | Decisão | Compatibilidade / risco residual |
|---|---|---|
| P1 | Recuperação aplica o mesmo backoff da falha, calculado a partir da linha | 1º retry até 30 s mais lento |
| P2 | Encerramento graceful devolve a tentativa (`attempts − 1`), sem backoff | se a liberação falhar, a tentativa é consumida pela recuperação |
| P3 | Run, upload, linhas brutas e ausências na mesma transação | TX3 mais longa (até 50 mil linhas a apagar): medir em homologação |
| P4 | Retry de TX2/TX3 em `40P01`/`40001` (até 3, com jitter, contadores restaurados); ordenar ids em `assignGroup` é complemento | incidência real do deadlock entre fontes desconhecida |
| P5 | Parâmetros configuráveis com defaults iniciais e validação no boot (matriz em DEPLOYMENT.md) | defaults não medidos em produção |
| P6 | Health HTTP opt-in (`WORKER_HEALTH_PORT`) | formato a confirmar quando houver provedor |
| P7 | `lease_lost` novo; `stale` só para runs sem job; `shutdown` no encerramento | relatórios que listem códigos precisam conhecê-los |
| P8 | `idle_in_transaction_session_timeout` só nas sessões do worker | — |
| P9 | Handlers idempotentes sem fence de recurso; handler novo não idempotente exige fence | depende de revisão em cada handler novo |
| P10 | PostgreSQL ≥ 14 mantido; sem `transaction_timeout` (17+) como requisito | 14 só comprovado quando o CI do PR 2 rodar |
| P11 | **Aprovada.** Toda revogação da posse do job (alteração de `status` ou `lease_token`) pega `FOR UPDATE` em duas camadas: `SELECT … FOR UPDATE` explícito no código (obrigatório) e migration 015 `jobs_ownership_key_uq (id, status, lease_token)`, cuja finalidade é **somente de locking** (torna as colunas chave; nunca rejeita linhas). Entra no PR 2 | o heartbeat não é afetado; rollback da 015 só depois do código e nunca com o worker S0.2 ativo; comportamento no PostgreSQL 14 não comprovado até o CI do PR 2 |

## Fase 6 — QA e produção 🟡
- ✅ Testes de API (integração + autorização + isolamento entre lojas): 25 testes.
- ✅ Smoke de responsividade (30 telas × 7 breakpoints, também no CI) — `scripts/responsive-smoke.cjs`.
- 🔜 Testes E2E automatizados do front (hoje a verificação de fluxo no navegador é manual/scriptada fora do repositório).
- 🔜 Testes unitários do front, testes de carga, CI.
- 🟡 Segurança: ver [SECURITY.md](SECURITY.md) e dívidas abaixo.

## Dívidas técnicas conhecidas
| Item | Risco | Ação sugerida |
|---|---|---|
| Tokens em `localStorage` | Exposição em caso de XSS | Cookies `HttpOnly` + CSRF (decisão pendente) |
| Verificação de e-mail só informativa por padrão | Contas com e-mail de terceiros seguem usáveis | Ativar `REQUIRE_VERIFIED_EMAIL=true` em produção após avisar usuários existentes |
| Imagens: driver S3 existe mas não foi validado contra bucket real; arquivos antigos não migram sozinhos | Falha de configuração só aparece em homologação | Testar em homologação e migrar o acervo local (ver DEPLOYMENT) |
| Hub SSE e tickets em memória | Uma única instância da API | Redis pub/sub |
| Sem camada de repositórios | SQL dentro dos services | Extrair se o domínio crescer |

## Critérios de aceite do produto
| Critério | Situação |
|---|---|
| Comprador cria conta, encontra, favorita, compara, solicita contato | ✅ testado (`business-flow`) |
| Lojista cria empresa/loja, cadastra veículos, aparecem no marketplace | ✅ testado |
| Comprador inicia conversa; lojista recebe o lead | ✅ testado |
| Lojista gerencia o lead no pipeline e acompanha resultados | ✅ API testada; ✅ Kanban verificado no navegador (mover → recarregar → persistido) |
| Dados persistidos; permissões funcionando; B2C e B2B integrados | ✅ |
| Funciona em dispositivos móveis | ✅ sem overflow horizontal de 375 a 1920 px; |
