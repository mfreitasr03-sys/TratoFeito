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
- 🟡 **S0.2 confiabilidade do worker** (lease, heartbeat, fencing). Especificação **v3.5** em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v35-não-implementada): desenho de segurança aprovado com ressalvas não bloqueantes na auditoria independente da v3.4; as versões v3.5, v3.5.1 e v3.5.2 tratam as ressalvas das auditorias seguintes, e a v3.5.3 e a v3.5.4 tratam as da quarta e da quinta auditorias; a v3.5.5 trata a sexta, a v3.5.6, a sétima, e a v3.5.7, a oitava; a nona auditoria a considerou aprovada com ressalvas não bloqueantes, a v3.5.8 trata essas ressalvas, a auditoria final direcionada a considerou aprovada com ressalvas não bloqueantes, e a v3.5.9, que trata essas últimas, **aguarda conferência direcionada** (rastreabilidade na seção 11). Testes em [TEST_STRATEGY.md](TEST_STRATEGY.md#s02-confiabilidade-do-worker). Cada PR depende de autorização expressa; nenhum é integrado sem os três checks verdes (`verify (14)`, `verify (16)`, `responsive`). **Esse critério é documental:** a `main` não tem proteção de branch nem checks obrigatórios configurados, então o GitHub não o impõe; pela API, a consulta de proteção devolve 403 ("Upgrade to GitHub Pro or make this repository public"): o recurso não está disponível no plano atual deste repositório privado, e habilitá-lo é decisão do responsável. Hoje o CI roda só em PostgreSQL 16.

**Dependências:** PR 1 → **PR 2 → PR 3 → PR 4** → PR 5 → PR 6 → PR 7. O PR 3 depende do PR 2 (lease e revogação com `FOR UPDATE` para a liberação graceful). O PR 4 depende do PR 2 (token, `ctx`, migration 015) e do PR 3 (laço de manutenção, onde a liberação de órfãs passa a rodar). O PR 6 depende do PR 4 (vínculo run→job, índice `market_runs_job_idx` e guarda de retenção, base da reconciliação); o PR 4 não depende do PR 6. Parâmetros e regras só são validados a partir do PR que os implementa: `SHUTDOWN_GRACE` (R-SG) e manutenção no PR 3; `BATCH_TX_MAX` (R-BT, C2) no PR 4.

| PR | Escopo | Critérios objetivos de aceite | Estado |
|---|---|---|---|
| 1 | Migration 014 (colunas de lease e vínculo run→job) | up/down/up; registros anteriores preservados; índice parcial; suíte completa | ✅ #18 |
| 2 | **Migration 015** `jobs_ownership_key_uq (id, status, lease_token)` (P11, finalidade de locking) e `jobs.ts`: token por claim, heartbeat em conexão dedicada, conclusão/falha/liberação com `SELECT … WHERE id AND lease_token AND status='running' FOR UPDATE` e retry limitado, recuperação em duas instruções com `clock_timestamp()` e `SKIP LOCKED`, backoff na recuperação (P1), `ctx.signal`, auto-fence; validação no boot das regras do PR 2 (P5); timeouts de sessão do worker (P8); `withTransaction` seguro; releitura em resultado desconhecido nas revogações; configuração de teste K14 (com guard por nome exato, sujeito a autorização por alterar `global-setup.ts`); **matriz de CI PostgreSQL 14/16** | ver "Critérios de aceite do PR 2" abaixo | 🔜 |
| 3 | Manutenção em laço próprio, schedules atômicos, SIGTERM graceful em ordem fixa com devolução da tentativa (P2) e timer de prazo total de encerramento (completado no PR 4 com a TX-F), health do worker opt-in (P6) e seu contrato em API_DOCUMENTATION.md; regras R-SG, R-MI, R-MJ, R-HP | TMT1–TMT3, TG1–TG4, TH1, TP2-PR3 verdes; mutações do PR 3 detectadas; **TREG**; **decisão de desenho F-03 registrada e especificada antes da implementação** (P13; contrato (i)–(vi) da SYSTEM_ARCHITECTURE §9), incluindo o mecanismo de reconhecimento da unidade de trabalho protegida contra repetição ("o mesmo job" é formulação provisória; em fonte não arquivo a regra já está fixada, SYSTEM_ARCHITECTURE §9), o comportamento nos quatro cenários e no cenário misto da SYSTEM_ARCHITECTURE §5.1 e os requisitos: *uma nova coleta legítima deve continuar possível, sem ser confundida com a recuperação ou repetição da execução já confirmada* (iv); e *um upload legítimo mais novo, ainda não processado, não pode ficar sem processamento por causa da regra* (vi; N-03). A perda desse upload que já existe hoje, sem a regra, é a AF11, cuja correção está **prevista** no PR 5 da S0.2 (não iniciado) | 🔜 |
| 4 | Caminhos J e D; fence da run (`FOR SHARE` + `FOR KEY SHARE` no job + prazo); TX1 com fences do caminho J, **mantendo** a conferência do upload antes do INSERT que o código já faz (`claimFeedRun`, linhas 71 → 78; upload não elegível devolve `null` e o COMMIT confirma só a limpeza); TX0 para fontes não arquivo; vínculo run→job; CAS da run; TX3 atômica (P3) com releitura em resultado desconhecido; conjunto fechado de códigos por transação; liberação de órfãs por posse com `lease_lost` e limpeza legada só para `job_id IS NULL` (P7); política de novas tentativas por unidade, inclusive TX-F (P4); prazo total da transação; classificação dos desfechos (§3.5) e TX-F; métricas com posse; **migration do índice `market_runs_job_idx` (número definido na implementação) e guarda de retenção no `jobs.cleanup` (P12)**; código `timeout` na TX-F; TX-F de uma execução no SIGTERM e prazo total de encerramento (timer que não aguarda batimento em voo nem `pool.end()`; TG5); transação e mensagem do servidor no `error_message` da TX-F (só sinal auxiliar; a classificação estruturada é a pendência F-02, sem formato definido); regras R-BT e C2 | TF1–TF5, TF7, TJ1-L, TJ2-L, TJ3-L, TJ4-L, TJ5-L, TJ6a-L, TJ6b-L, TJ8-L, TJ9-L (evidência persistida e não reprocessamento em (a), (b) e (c); o estado do job em (a), condicionado à política de recuperação, o resultado da tentativa seguinte em (b) e o desfecho RC-2 pelo fluxo real em (c) dependem da decisão F-03), TG4-L, TG5, TG6–TG7 (V1, não duplicação, inclusive a tentativa posterior à liberação em fonte não arquivo, com critério do contrato; V2, resolução do job, escrita depois da decisão F-03), TD1–TD2, TA1–TA5, TO1–TO10, TQ1–TQ5, TC1, TK1, TP2-PR4 verdes; mutações do PR 4 detectadas; semântica temporal S0.1 sem diff; **TREG**; ajustes de testes existentes (`market-feed-temporal.test.ts:294`, `migrations.test.ts`) só com autorização; setup K14 e TMIG15 revistos (N-06) | 🔜 |
| 5 | `dedupKey` por upload | TU1–TU2 verdes; **TREG**; ajuste de `market-feed-temporal.test.ts:285` só com autorização | 🔜 |
| 6 | Observabilidade (logs estruturados, `/admin/jobs/health`, `JOB_SLOW_SECONDS` sem default); **reconciliação** (P12): consulta da SYSTEM_ARCHITECTURE §5.3 no `/admin/jobs/health`, tabela `job_reconciliations` (migration própria), registro no `jobs.cleanup` antes do `DELETE`, ação administrativa de mudança de estado do registro (contrato em API_DOCUMENTATION.md), procedimento operacional em DEPLOYMENT | TV1, TC2–TC5 verdes; **TREG**; ajuste de `migrations.test.ts` pela migration nova só com autorização; procedimento de exportação antes do down da tabela documentado | 🔜 |
| 7 | Documentação final e homologação com 2+ réplicas | critérios de [TEST_STRATEGY.md](TEST_STRATEGY.md#critérios-para-revisar-a-recomendação-de-uma-réplica) cumpridos com autorização | 🔜 |

**Critérios de aceite do PR 2** (todos obrigatórios; nada é considerado comprovado antes de executado):
1. CI verde em `verify (14)`, `verify (16)` e `responsive`; a compatibilidade da aplicação com PostgreSQL 14 só é afirmada depois disso.
2. **TMIG15** em ambiente isolado (banco K14): inspeção de `pg_index` com três colunas-chave, sem `INCLUDE`, sem predicado e sem expressão; up/down/up; registros preservados; nunca rejeita linhas; `55P03` no `lock_timeout` da migration → rollback completo.
3. Fila: TL1–TL5, TR1–TR3, TR5, TB1–TB3, TT1–TT2, TW1.
4. Revogação × `FOR KEY SHARE` (TJ1–TJ9) nas configurações K15 e K14: heartbeat não bloqueado; alteração de `status` e de `lease_token` bloqueadas durante o lote com a 015; comportamento sem o índice demonstrado (caracterização); recuperação com `SKIP LOCKED`; conclusão e liberação com `FOR UPDATE` explícito esperando o lote mesmo sem a 015; **revogação de zumbi com 0 linhas, sem esperar e sem retry**; **TJ9: `55P03` com rollback e job inalterado em cada tentativa, exatamente 3 tentativas, desistência com heartbeat parado, recuperação que pula o job enquanto o lock existe e o seleciona depois, estado final `queued` (com backoff) ou `dead` conforme `attempts`**. A consequência sobre trabalho já confirmado (TX3) é do PR 4 (TJ9-L).
5. Parâmetros: TP1–TP3 com a **matriz completa** (V1–V13, conjunto exato de violações da coluna "PR 2"), boot com configuração inválida; **TP4 (P8)**.
6. Mutações do PR 2 detectadas, inclusive remover a migration 015, remover o `FOR UPDATE` explícito, remover o filtro de token e o retry ilimitado.
7. Nenhuma decisão de lease usa `now()` (inspeção do SQL, que cobre a mutação de `now()` na recuperação); **TL6** (resultado desconhecido nas revogações); **TREG**.
8. **Testes e infraestrutura de teste existentes:** `tests/migrations.test.ts` (cadeia, teste da 013 e teste da 014), `tests/global-setup.ts` e `vitest.config.ts` só mudam depois de autorização explícita, com o teste atual, o comportamento esperado e a justificativa apresentados (regra em TEST_STRATEGY, "Testes existentes"); é proibido alterar ou remover um teste para a suíte passar.

**Pendências de desenho e especificação antes dos PRs de implementação (abertas na v3.5.3 e na v3.5.5; na v3.5.6, nenhuma resolvida):**
- **F-08, antes do PR 2:** definir onde `statement_timeout` vale na TX-F e nas revogações (SYSTEM_ARCHITECTURE §3.4).
- **F-03, antes dos PRs 3 e 4:** decidir e especificar o comportamento de SIGTERM e de recuperação depois da TX3 confirmada, conforme a regra P13 (§5.1, §9), incluindo a unidade de trabalho protegida, o estado em que o job é resolvido (significado de "resolver o job" na §9), os cenários e o cenário misto da §5.1; testes TG6–TG7 e o resultado esperado de TJ9-L (b)/(c).
- **N-03, requisito (vi) da decisão F-03, antes do PR 3** (SYSTEM_ARCHITECTURE §5.1, §9 (vi); precisado na v3.5.6, S7-02). **Comportamento atual** (AF11, independente da F-03; correção **prevista** no PR 5 da S0.2, não iniciado): com um job `:upload` ativo da fonte, o job de um upload mais novo é descartado pela deduplicação. O upload mais novo só fica sem processamento quando o job ativo, antes de ele chegar, já fechou a run do upload anterior (com sucesso ou com falha) ou já o escolheu sem reivindicá-lo, e depois termina sem processá-lo (concluído normalmente, ou `dead` na última tentativa depois de fechar a run do anterior como falha; v3.5.7, S8-06); se o job ainda não escolheu o upload, processa o mais novo, e com run `running` o envio recebe 409. **Risco:** se o job ativo não termina e volta a `queued`, a tentativa seguinte é hoje o único caminho automático para o upload mais novo, e uma leitura literal de "o mesmo job não repete" o bloquearia. **Decisão futura:** distinguir a recuperação da execução confirmada do processamento desse upload, pelo mecanismo que vier a ser definido na decisão F-03; nada aqui afirma que ele será processado, por outro job ou pela tentativa seguinte.
- **N-06, no PR 4:** revisar o setup do banco de testes K14, cujo `migrate:down --steps=1` deixa de desfazer a 015 quando houver a migration do índice, e o **TMIG15**, que tem o mesmo problema no seu "desce" (v3.5.6, S7-06) (TEST_STRATEGY; ajuste de infraestrutura de teste existente sob autorização; nada alterado agora).
- **F-15, no PR 3:** implementar e testar o encerramento real das conexões conforme o `pg-pool` instalado, sem confundir o limite do timer com encerramento imediato (§9).
- **F-02, antes do PR 4:** formato legível por máquina para classificar `timeout` (transação, etapa, SQLSTATE, tempo decorrido), sem depender de texto livre, idioma do servidor ou mensagem truncada; sem mudança de schema nesta especificação (§3.4).

**Itens pedidos na auditoria que só são testáveis depois do PR 2** (dependência explícita, não omissão):
| Item | Por que não no PR 2 | Onde |
|---|---|---|
| Run S0.2 viva com mais de 60 min não marcada `stale` | o vínculo run→job e a nova limpeza são do PR 4 | TO4 (PR 4) |
| Upload substituído sem criação de run | a TX1 com os fences do caminho J é do PR 4 (a conferência do upload antes do INSERT já existe no código) | TO5 (PR 4) |
| Execução sem job associado (caminho D) | os caminhos J/D são do PR 4; no PR 2, as chamadas diretas existentes ficam cobertas por TREG | TO6 (PR 4) |
| Mutação de `now()` na instrução (3) | a instrução (3) pertence ao lote (PR 4) | TF5 (PR 4) |
| Revogação abandonada depois de TX3 confirmada (`dead`, ou `queued` sem repetir a ingestão confirmada), com estados persistidos e guarda de retenção | a TX3 e o vínculo run→job são do PR 4; o resultado do caso `queued` e o desfecho RC-2 pelo fluxo real **dependem da decisão F-03** | TJ9-L (evidência persistida e invariantes já; estados finais dos subcasos só depois da decisão F-03), TC1 (PR 4) |
| Consulta, registro e procedimento de reconciliação | dependem do vínculo e da guarda do PR 4 e entram com a observabilidade | TC2–TC5, TV1 (PR 6) |
| Classificação de desfechos e TX-F | o fence e a TX-F são do PR 4 | TO7, TG4-L (PR 4) |
| Matriz de parâmetros com R-SG / R-BT / C2 | os parâmetros só são lidos nos PRs 3 e 4 | TP2-PR3, TP2-PR4 |

**Decisões fechadas (S0.2):**
| # | Decisão | Compatibilidade / risco residual |
|---|---|---|
| P1 | Recuperação aplica o mesmo backoff da falha, calculado a partir da linha | 1º retry até 30 s mais lento |
| P2 | Encerramento graceful devolve a tentativa (`attempts − 1`), sem backoff, em uma tentativa | se a liberação falhar, a tentativa é consumida pela recuperação |
| P3 | Run, upload, linhas brutas e ausências na mesma transação; `ingested_at` só em `ingested` (como hoje). **v3.4:** desfechos de negócio (`all_rejected`, `empty_response`, `page_limit`, `rate_limited`) marcam o upload `failed`; exceção, abort, `shutdown` e `lease_lost` mantêm `ready` com linhas preservadas (SYSTEM_ARCHITECTURE §3.5) | TX3 mais longa (até 50 mil linhas a apagar): medir em homologação; conclusão de negócio ≠ conclusão do job (§5.1) |
| P4 | Novas tentativas **por unidade** (cada TX2, a TX3, a TX-F e cada revogação; SYSTEM_ARCHITECTURE §3.4): TX2, TX3 e TX-F com 1 + até 3 novas execuções, somando `40P01` e `55P03` em todos os pontos de espera da unidade (instruções (1) e (2), escritas em L = `market_listings`, U, F); revogações com 3 execuções no total; contador nunca reinicia dentro da unidade e começa em zero na seguinte; TX-F com orçamento próprio; esgotado na TX2/TX3 → TX-F; esgotado na TX-F → desiste sem escrever (run liberada depois pela regra (a)); restaura contadores **e** o estado de `RunProbe`; ordenar ids em `assignGroup` é complemento. **v3.3:** `40001` retirado (não ocorre em READ COMMITTED). **v3.5:** escopo do contador e regra da TX-F fixados (NV5) | incidência real do deadlock entre fontes desconhecida; desistência prematura possível diante de lote legítimo de outra fonte (vivacidade; medir em homologação, defaults inalterados) |
| P5 | Parâmetros configuráveis com defaults iniciais e validação no boot, cada regra a partir do PR que a implementa (matriz em DEPLOYMENT.md) | defaults não medidos em produção |
| P6 | Health HTTP opt-in (`WORKER_HEALTH_PORT`) | formato a confirmar quando houver provedor |
| P7 | `lease_lost` para o caminho J; `stale` só para o caminho D (`job_id IS NULL`); `shutdown` no encerramento; **v3.5.1:** `timeout` para `57014`/`TxDeadlineExceeded` na TX2/TX3 (gravado pela TX-F; planejado para o PR 4, não existe hoje) | relatórios que listem códigos precisam conhecê-los; `timeout` é sinal operacional, não diagnóstico causal (SYSTEM_ARCHITECTURE §3.4) |
| P8 | `idle_in_transaction_session_timeout` (e demais timeouts) só nas sessões do worker | — |
| P9 | Handlers idempotentes sem fence de recurso; handler novo não idempotente exige fence | depende de revisão em cada handler novo |
| P10 | PostgreSQL ≥ 14 mantido; sem `transaction_timeout` (17+) como requisito | comportamento de locks e migrations 001–014 reproduzidos em PG 14.25 descartável; a aplicação no 14 só comprovada quando o CI do PR 2 rodar |
| P11 | **Aprovada.** Toda revogação da posse do job (alteração de `status` ou `lease_token`) pega `FOR UPDATE` em duas camadas: `SELECT … FOR UPDATE` explícito e filtrado pelo token (obrigatório) e migration 015 `jobs_ownership_key_uq (id, status, lease_token)`, **somente para locking**, sem `INCLUDE`, predicado, expressão ou `NULLS NOT DISTINCT`. Entra no PR 2. **v3.3:** a justificativa "não adiável" foi corrigida (uma constraint `DEFERRABLE` também protegeria; o índice simples é escolha de projeto) | heartbeat não afetado; rollback da 015 só depois do código e nunca com o worker S0.2 ativo; a migration 015 ainda não existe |

**Proposta e regra com solução pendente (S0.2; não são decisões fechadas, v3.5.6, S7-05):**
| # | Estado e conteúdo | Compatibilidade / risco residual |
|---|---|---|
| P13 | **v3.5.3, regra obrigatória com solução pendente (F-03; escopo na v3.5.4; formulação revista na v3.5.6):** depois que a TX3 confirmou, **a execução confirmada** não é executada de novo ("o mesmo job, depois da tentativa confirmada", usado até a v3.5.5, é formulação provisória e insuficiente; **já definido:** em fonte não arquivo, a coleta por tentativa posterior do mesmo job depois da TX3 é repetição; **pendente:** o mecanismo de reconhecimento nos dois tipos de fonte e, em feed de arquivo, a fronteira com o upload mais novo; **nunca bloqueado:** coleta por job novo e processamento de upload mais novo; v3.5.9, SF-03), nem pelo encerramento nem pela recuperação; coletas agendadas, `:manual`, `:upload`, `:retry`, reexecuções pedidas pelo operador como execução nova e coletas posteriores da fonte continuam legítimas e não podem ser confundidas com a repetição. **Critério de aceite do PR 3.** A solução técnica (por exemplo, como o encerramento e a tentativa seguinte reconhecem a TX3 confirmada) **deve ser decidida antes dos PRs 3 e 4** | sem decisão, a reexecução de fonte não arquivo duplica a coleta; **só** se essa coleta for completa, de cobertura `full` e sem `all_rejected`/`empty_response`, soma uma ausência a todos os anúncios ausentes nela (SYSTEM_ARCHITECTURE §5.1); requisito N-03 (vi): não deixar sem processamento, por causa da regra, um upload legítimo mais novo; a perda que já existe sem a regra é a AF11 (correção prevista no PR 5 da S0.2) |
| P12 | **v3.5, proposta (aguarda revisão independente).** Reconciliação centrada na run: trabalho confirmado = estado do conjunto fechado da TX3; tentativa identificada por `job_lease_token` e `claimed_at`; guarda de retenção no `jobs.cleanup` (PR 4) e registro persistente `job_reconciliations` (PR 6); a reconciliação nunca altera jobs, runs nem uploads; reexecução só por job novo pela ação existente | `jobs` retém casos não registrados entre o PR 4 e o PR 6; sem detecção no produto nesse intervalo; classificação informativa (relógio do servidor) |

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
