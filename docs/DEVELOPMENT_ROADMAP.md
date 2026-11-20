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
- 🟡 **S0.2 confiabilidade do worker** (lease, heartbeat, fencing). Especificação **v3.4** aprovada em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v34-aprovada-não-implementada) (rastreabilidade da auditoria na seção 11); testes em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). Cada PR depende de autorização expressa; nenhum é integrado sem os três checks verdes (`verify (14)`, `verify (16)`, `responsive`).

**Dependências:** PR 1 → **PR 2 → PR 3 → PR 4** → PR 5 → PR 6 → PR 7. O PR 3 depende do PR 2 (lease e revogação com `FOR UPDATE` para a liberação graceful). O PR 4 depende do PR 2 (token, `ctx`, migration 015) e do PR 3 (laço de manutenção, onde a liberação de órfãs passa a rodar). Parâmetros e regras só são validados a partir do PR que os implementa: `SHUTDOWN_GRACE` (R-SG) e manutenção no PR 3; `BATCH_TX_MAX` (R-BT, C2) no PR 4.

| PR | Escopo | Critérios objetivos de aceite | Estado |
|---|---|---|---|
| 1 | Migration 014 (colunas de lease e vínculo run→job) | up/down/up; registros anteriores preservados; índice parcial; suíte completa | ✅ #18 |
| 2 | **Migration 015** `jobs_ownership_key_uq (id, status, lease_token)` (P11, finalidade de locking) e `jobs.ts`: token por claim, heartbeat em conexão dedicada, conclusão/falha/liberação com `SELECT … WHERE id AND lease_token AND status='running' FOR UPDATE` e retry limitado, recuperação em duas instruções com `clock_timestamp()` e `SKIP LOCKED`, backoff na recuperação (P1), `ctx.signal`, auto-fence; validação no boot das regras do PR 2 (P5); timeouts de sessão do worker (P8); `withTransaction` seguro; configuração de teste K14; **matriz de CI PostgreSQL 14/16** | ver "Critérios de aceite do PR 2" abaixo | 🔜 |
| 3 | Manutenção em laço próprio, schedules atômicos, SIGTERM graceful em ordem fixa com devolução da tentativa (P2), health do worker opt-in (P6) e seu contrato em API_DOCUMENTATION.md; regras R-SG, R-MI, R-MJ, R-HP | TMT1–TMT3, TG1–TG4, TH1, TP2-PR3 verdes; mutações do PR 3 detectadas; **TREG** | 🔜 |
| 4 | Caminhos J e D; fence da run (`FOR SHARE` + `FOR KEY SHARE` no job + prazo); TX1 reordenada (upload conferido antes do INSERT; upload não elegível devolve `null` e o COMMIT confirma só a limpeza); vínculo run→job; CAS da run; TX3 atômica (P3); liberação de órfãs por posse com `lease_lost` e limpeza legada só para `job_id IS NULL` (P7); retry de `40P01` e `55P03` (P4); prazo total da transação; classificação dos desfechos (§3.5) e TX-F; métricas com posse; regras R-BT e C2 | TF1–TF5, TF7, TJ1-L, TJ2-L, TJ3-L, TJ4-L, TJ5-L, TJ6a-L, TJ6b-L, TJ8-L, TJ9-L, TG4-L, TD1–TD2, TA1–TA5, TO1–TO8, TQ1–TQ4, TK1, TP2-PR4 verdes; mutações do PR 4 detectadas; semântica temporal S0.1 sem diff; **TREG** | 🔜 |
| 5 | `dedupKey` por upload | TU1–TU2 verdes; **TREG** | 🔜 |
| 6 | Observabilidade (logs estruturados, `/admin/jobs/health`, `JOB_SLOW_SECONDS` sem default) | TV1 verde; **TREG** | 🔜 |
| 7 | Documentação final e homologação com 2+ réplicas | critérios de [TEST_STRATEGY.md](TEST_STRATEGY.md#critérios-para-revisar-a-recomendação-de-uma-réplica) cumpridos com autorização | 🔜 |

**Critérios de aceite do PR 2** (todos obrigatórios; nada é considerado comprovado antes de executado):
1. CI verde em `verify (14)`, `verify (16)` e `responsive`; a compatibilidade da aplicação com PostgreSQL 14 só é afirmada depois disso.
2. **TMIG15** em ambiente isolado (banco K14): inspeção de `pg_index` com três colunas-chave, sem `INCLUDE`, sem predicado e sem expressão; up/down/up; registros preservados; nunca rejeita linhas; `55P03` no `lock_timeout` da migration → rollback completo.
3. Fila: TL1–TL5, TR1–TR3, TR5, TB1–TB3, TT1–TT2, TW1.
4. Revogação × `FOR KEY SHARE` (TJ1–TJ9) nas configurações K15 e K14: heartbeat não bloqueado; alteração de `status` e de `lease_token` bloqueadas durante o lote com a 015; comportamento sem o índice demonstrado (caracterização); recuperação com `SKIP LOCKED`; conclusão e liberação com `FOR UPDATE` explícito esperando o lote mesmo sem a 015; **revogação de zumbi com 0 linhas, sem esperar e sem retry**; **TJ9: `55P03` com rollback e job inalterado em cada tentativa, exatamente 3 tentativas, desistência com heartbeat parado, recuperação que pula o job enquanto o lock existe e o seleciona depois, estado final `queued` (com backoff) ou `dead` conforme `attempts`**. A consequência sobre trabalho já confirmado (TX3) é do PR 4 (TJ9-L).
5. Parâmetros: TP1–TP3 com a **matriz completa** (V1–V13, conjunto exato de violações da coluna "PR 2"), boot com configuração inválida; **TP4 (P8)**.
6. Mutações do PR 2 detectadas, inclusive remover a migration 015, remover o `FOR UPDATE` explícito, remover o filtro de token e o retry ilimitado.
7. Nenhuma decisão de lease usa `now()` (inspeção do SQL, que cobre a mutação de `now()` na recuperação); **TREG**.
8. **Ajuste planejado dos testes existentes** de `tests/migrations.test.ts` (cadeia, teste da 013 e teste da 014) submetido à confirmação antes de ser feito.

**Itens pedidos na auditoria que só são testáveis depois do PR 2** (dependência explícita, não omissão):
| Item | Por que não no PR 2 | Onde |
|---|---|---|
| Run S0.2 viva com mais de 60 min não marcada `stale` | o vínculo run→job e a nova limpeza são do PR 4 | TO4 (PR 4) |
| Upload substituído sem criação de run | a TX1 reordenada é do PR 4 | TO5 (PR 4) |
| Execução sem job associado (caminho D) | os caminhos J/D são do PR 4; no PR 2, as chamadas diretas existentes ficam cobertas por TREG | TO6 (PR 4) |
| Mutação de `now()` na instrução (3) | a instrução (3) pertence ao lote (PR 4) | TF5 (PR 4) |
| Revogação abandonada depois de TX3 confirmada (reexecução ou `dead`) | a TX3 é do PR 4 | TJ9-L (PR 4) |
| Classificação de desfechos e TX-F | o fence e a TX-F são do PR 4 | TO7, TG4-L (PR 4) |
| Matriz de parâmetros com R-SG / R-BT / C2 | os parâmetros só são lidos nos PRs 3 e 4 | TP2-PR3, TP2-PR4 |

**Decisões fechadas (S0.2):**
| # | Decisão | Compatibilidade / risco residual |
|---|---|---|
| P1 | Recuperação aplica o mesmo backoff da falha, calculado a partir da linha | 1º retry até 30 s mais lento |
| P2 | Encerramento graceful devolve a tentativa (`attempts − 1`), sem backoff, em uma tentativa | se a liberação falhar, a tentativa é consumida pela recuperação |
| P3 | Run, upload, linhas brutas e ausências na mesma transação; `ingested_at` só em `ingested` (como hoje). **v3.4:** desfechos de negócio (`all_rejected`, `empty_response`, `page_limit`, `rate_limited`) marcam o upload `failed`; exceção, abort, `shutdown` e `lease_lost` mantêm `ready` com linhas preservadas (SYSTEM_ARCHITECTURE §3.5) | TX3 mais longa (até 50 mil linhas a apagar): medir em homologação; conclusão de negócio ≠ conclusão do job (§5.1) |
| P4 | Retry de TX2/TX3 em `40P01` e em `55P03` (instruções (1) e (2) do lote, escritas em L, TX3; limite **compartilhado** de 3 com jitter; esgotado → TX-F; tabela em SYSTEM_ARCHITECTURE §3.4), restaurando contadores **e** o estado de `RunProbe`; ordenar ids em `assignGroup` é complemento. **v3.3:** `40001` retirado porque não ocorre em READ COMMITTED (antes estava listado por engano) | incidência real do deadlock entre fontes desconhecida |
| P5 | Parâmetros configuráveis com defaults iniciais e validação no boot, cada regra a partir do PR que a implementa (matriz em DEPLOYMENT.md) | defaults não medidos em produção |
| P6 | Health HTTP opt-in (`WORKER_HEALTH_PORT`) | formato a confirmar quando houver provedor |
| P7 | `lease_lost` para o caminho J; `stale` só para o caminho D (`job_id IS NULL`); `shutdown` no encerramento | relatórios que listem códigos precisam conhecê-los |
| P8 | `idle_in_transaction_session_timeout` (e demais timeouts) só nas sessões do worker | — |
| P9 | Handlers idempotentes sem fence de recurso; handler novo não idempotente exige fence | depende de revisão em cada handler novo |
| P10 | PostgreSQL ≥ 14 mantido; sem `transaction_timeout` (17+) como requisito | comportamento de locks e migrations 001–014 reproduzidos em PG 14.25 descartável; a aplicação no 14 só comprovada quando o CI do PR 2 rodar |
| P11 | **Aprovada.** Toda revogação da posse do job (alteração de `status` ou `lease_token`) pega `FOR UPDATE` em duas camadas: `SELECT … FOR UPDATE` explícito e filtrado pelo token (obrigatório) e migration 015 `jobs_ownership_key_uq (id, status, lease_token)`, **somente para locking**, sem `INCLUDE`, predicado, expressão ou `NULLS NOT DISTINCT`. Entra no PR 2. **v3.3:** a justificativa "não adiável" foi corrigida (uma constraint `DEFERRABLE` também protegeria; o índice simples é escolha de projeto) | heartbeat não afetado; rollback da 015 só depois do código e nunca com o worker S0.2 ativo; a migration 015 ainda não existe |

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
