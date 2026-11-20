# Estratégia de Testes

## O que existe hoje

| Camada | Ferramenta | Cobertura real | Comando |
|---|---|---|---|
| API — integração (HTTP + PostgreSQL real) | Vitest + Supertest | 217 testes em 20 arquivos (`main` em `8875c8d`) | `npm test` |
| Autorização / isolamento | idem | uma loja não lê nem altera dados de outra; papéis vendedor/gerente/proprietário; admin da plataforma ≠ admin de loja | `tests/auth-and-isolation.test.ts` |
| Fluxos de negócio | idem | marketplace só lista publicados; favoritos + mudança de preço; comparação; feed explicável; contato → lead → pipeline → venda sem duplicar; chat com IA que só sugere; LGPD (exportar/excluir); planos, moderação e auditoria | `tests/business-flow.test.ts` |
| Tipos | TypeScript | api e web sem erros | `npm run typecheck` |
| Responsividade | Playwright (script) | 37 telas × 7 larguras (375, 390, 414, 768, 1280, 1440, 1920): falha se a página tiver scroll horizontal | `node scripts/responsive-smoke.cjs` |

Os testes de API usam o banco `TEST_DATABASE_URL`, **recriado a cada execução**; nunca apontem para dados reais.

Stripe (`tests/stripe-billing.test.ts`): gateway **simulado** (herda `StripeGateway`) com assinaturas de webhook reais; cobre assinatura inválida/adulterada, idempotência, evento fora de ordem, cancelamento final, faturas, falha→em atraso→recuperação, vínculo de Price validado, permissões. **Não** chama o Stripe de verdade.

Radar de Mercado (`tests/market-radar.test.ts`, anúncios **sintéticos** só nos testes): quantis/Tukey/confiabilidade (puros) e **SQL = referência em JS**; elegibilidade de fontes e dedup; amostra insuficiente sem preço; regra de fonte única; filtro por UF; comparativo e posição; variação só com histórico e fonte ainda autorizada; retrato idempotente; interesse com k-anonimato; resposta sem dado de loja; parâmetros admin e auditoria.

Análises (`tests/market-analysis.test.ts`, dados sintéticos): retrato completo sem dado de loja; recorte por UF/ano; 422 sem amostra e sem uso de crédito; reabrir grátis e imutável; idempotência (cabeçalho e corpo); evolução/variação só com retratos reais; modo cobrado (402, débito, exportação cobrada uma vez, nova baixa grátis, ação desativada = 403); CSV sem injeção de fórmula; isolamento entre lojas; histograma. O teste de migrations percorre a cadeia de rollback completa (uma linha por migration).

Créditos (`tests/credits.test.ts`): modo ilimitado registra sem cobrar; relatório de consumo; permissões e validação do admin, auditoria; loja sem rota para se creditar; modo cobrado (402, débito, idempotência, corrida com 5 usos simultâneos, estorno único, `withCredits`, custo 0, ação desabilitada); volta ao ilimitado só por configuração; ajuste manual (motivo, idempotência, nunca negativo); isolamento entre lojas; concessão por período (plano, padrão, renovação, reexecução, cancelada/atraso/zero).

Oportunidades e alertas (`tests/market-opportunities.test.ts`, dados sintéticos só nos testes): abaixo da faixa com margem e cautela, sem dado de loja; amostra insuficiente, fonte interna e fonte sem `display` nunca aparecem; quedas relevantes dentro da janela; RBAC e duplicidade das regras; isolamento entre lojas; avaliação idempotente, notificação, regra pausada; variação só com histórico real; interesse com k-anonimato; relação interesse/oferta.

## Verificação manual já realizada (não automatizada)
Pipeline: arrastar lead entre colunas → recarregar → posição persistida; mover para "Perdido" exige motivo; Conversas do lojista: analisar com IA → sugestão preenche o campo sem enviar; campo de mensagem visível em 1280×720, 1440×900 e 1920×1080.

## Lacunas (honestas)
- Checkout/Portal nunca foram exercitados contra o Stripe real (sem chaves no ambiente de desenvolvimento): validar em modo teste antes de produção.
- Sem testes E2E automatizados nem unitários no front.
- Sem testes de carga/performance, sem teste de segurança dinâmico (ZAP etc.).
- O smoke de responsividade mede overflow horizontal; **não** valida contraste, foco por teclado nem leitores de tela.
- Não testado em aparelhos físicos nem em Safari/Firefox (apenas Chromium).
- CI (`.github/workflows/ci.yml`) roda typecheck, testes, build, audit e o smoke de responsividade (job `responsive`, com Playwright e banco efêmero).

## S0.2: confiabilidade do worker
Plano aprovado; **nenhum destes testes existe ainda** (exceto os de schema da migration 014, integrados no PR #18). Desenho em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v32-aprovada-não-implementada).

### Princípios
- **PostgreSQL real** em todos os testes de concorrência, lease e fencing; teste unitário isolado não substitui cenário no banco.
- **Sessões independentes** seguram locks; a espera é **comprovada** em `pg_stat_activity` (`wait_event_type = 'Lock'`), como no S0.1. `sleep` nunca é mecanismo de sincronização.
- **Funções reais de produção.** Para pausar uma transação de produção no meio (lote, finalização), o teste instala um gatilho só de teste que executa `pg_advisory_xact_lock(k)` sobre a tabela escrita, com o advisory lock segurado pela sessão do teste; a transação de produção para ali **já segurando os seus locks**, o teste exercita o concorrente e depois solta o advisory lock. Nenhum gancho de teste no código de produção.
- **Tempo:** prazos são envelhecidos por SQL (`UPDATE jobs SET lease_expires_at = clock_timestamp() - interval …`) e TTL/heartbeat são injetáveis; nada espera minutos reais.
- **Falha transitória do banco:** *wrapper* do `Queryable` que falha N vezes e `pg_terminate_backend` na conexão do heartbeat.
- **Migration 015 nos testes:** a cadeia de `tests/migrations.test.ts` e o teste da 014 (que hoje desfaz "a mais recente") precisarão ser ajustados, como no PR #18; por regra de governança, essa alteração de teste existente será **submetida à confirmação** no PR 2.
- **Evidência prévia:** os experimentos descartáveis E1–E9 (20/20) e o experimento 2 de revogação da posse do job (32/32), ambos em PostgreSQL 16.15 e fora do repositório, comprovaram o comportamento de lock do PostgreSQL; os testes abaixo são a evidência **versionada** do código.

### Matriz de PostgreSQL (desde o PR 2)
O job `verify` do CI passa a rodar com `strategy.matrix` em **PostgreSQL 14 e 16**; os checks passam a se chamar `verify (14)` e `verify (16)`. `responsive` continua em 16 e depende de ambos. **Critério de aceite de cada PR: os três checks verdes.** Uma varredura estática do SQL não encontrou recursos exclusivos do 15+, mas a compatibilidade com o 14 só fica provada quando o CI rodar.

### Catálogo por PR
| PR | IDs | Cenários |
|---|---|---|
| 2 | L1–L5 | claim gera token novo e lease; heartbeat renova só com token válido; heartbeat após recuperação = 0 linhas; conclusão, falha e liberação tardias = 0 linhas com a linha inalterada; recuperação em duas instruções com `clock_timestamp()` após esperar lock |
| 2 | R1–R5 | grace respeitado; job legado sem lease (caso de `tests/jobs.test.ts:68`) recuperado pela regra de 15 min; heartbeat confirmado antes do lock da recuperação **não** é recuperado (cadeia de versões); recuperação pula linha com `FOR KEY SHARE`; 3 réplicas recuperando produzem conjuntos disjuntos |
| 2 | B1–B3 | backoff na recuperação (P1); dead-letter preservado; `attempts` preservado |
| 2 | T1–T2 | heartbeat com falha transitória retoma; auto-fence dispara antes do prazo do banco e aborta `ctx.signal` |
| 2 | P1–P3 | validação de parâmetros: defaults válidos; cada regra individual e cruzada nos limites; cada linha da matriz de DEPLOYMENT.md; boot com combinação inválida sai com código 1 sem reivindicar job (processo filho) |
| 2 | W1 | `withTransaction`: `ROLLBACK` falho descarta a conexão e preserva o erro original |
| 2 | M015 | migration 015: definição do índice (único, sem `WHERE`, sem expressão, não adiável, colunas `(id, status, lease_token)`); up/down/up; registros anteriores preservados; nunca rejeita linhas (vários `lease_token` nulos) |
| 2 | J1–J7, J9 | revogação da posse × sessão de teste que segura `FOR KEY SHARE` em `jobs` (equivalente ao lote, cujo código só existe no PR 4) — tabela J abaixo |
| 4 | J3′–J6′, J8 | os mesmos cenários contra o lote real pausado pelo gatilho de teste |
| 3 | M1–M3 | manutenção continua com job longo em execução; schedules atômicos (queda entre etapas não perde janela; 3 réplicas enfileiram uma vez); erro num passo não interrompe os demais |
| 3 | G1–G3 | SIGTERM: para de reivindicar, aborta, mantém heartbeat até a última escrita, libera com `attempts − 1`; banco indisponível no encerramento → saída 1 e outra réplica recupera; claim em voo durante a drenagem é liberado |
| 3 | H1 | health `/live` e `/ready` nos estados normal, drenando e banco indisponível |
| 4 | F1–F8 | fence da run (tabela abaixo) |
| 4 | D1–D2 | deadlock entre fontes (`assignGroup`) com retry: dados e contadores exatos; nenhum deadlock nos pares da matriz de concorrência |
| 4 | X1–X5 | TX3 atômica com falha injetada no meio; zumbi não finaliza run (marca d'água inalterada); zumbi não marca nem apaga upload; métricas sem posse não são gravadas; retry por limite da fonte só com CAS da run |
| 4 | O1–O3 | órfã liberada por perda de posse sem esperar 60 min; run legada (`job_id` nulo) mantém 60 min e `stale`; TX1 com `lock_timeout` → 409 e retry |
| 4 | Q1–Q3 | prazo total estourado → rollback e locks liberados; `idle_in_transaction` encerra a sessão e libera locks; `statement_timeout` → rollback |
| 4 | K1 | teorema de posse: após recuperação e novo claim, nenhuma escrita do worker antigo é confirmada (lote, finalização, upload, métricas, job) |
| 5 | U1–U2 | `dedupKey` por upload; nenhum upload `ready` fica sem job |
| 6 | V1 | logs estruturados e `/admin/jobs/health` nos caminhos feliz e de fencing |
| todos | REG | suíte S0/S0.1 completa sem regressão e fixture dourada idêntica |

### J1–J9: revogação da posse do job com lote aberto
Cenários A–H da auditoria complementar. O comportamento do PostgreSQL já foi comprovado no experimento 2 (descartável, PostgreSQL 16.15); estes testes comprovarão o **código** e, pela matriz do CI, o comportamento no **PostgreSQL 14, ainda não comprovado**. No PR 2, o "lote" é uma sessão de teste que executa exatamente as instruções (1)–(3) do fence e fica aberta; no PR 4, as variantes ′ usam o lote real.

**Duas configurações de banco**, porque as duas camadas de proteção se mascaram uma à outra:
- **Com a 015** (banco de teste normal, migrations até a última): prova a configuração-alvo.
- **Sem a 015** (banco descartável `tratofeito_rollback_test` revertido para a 014): prova o `SELECT … FOR UPDATE` explícito **sozinho** e caracteriza o comportamento sem o índice. Sem isso, a mutação "remover o `FOR UPDATE` explícito" não seria detectada, porque o índice faria a operação esperar do mesmo jeito.

| # | Cenário | Com a 015 | Sem a 015 | PR |
|---|---|---|---|---|
| J1 (A) | Lote aberto + heartbeat | não espera e renova (1 linha) | idem | 2 |
| J2 (B) | Lote aberto + recuperação (`SKIP LOCKED`) | pula a linha; recupera depois do commit do lote | idem | 2 |
| J3 (C) | Lote aberto + conclusão (código) | espera (comprovado em `pg_stat_activity`); confirma só depois do commit; o próximo fence (2) do antigo devolve 0 | **idem, só pelo `FOR UPDATE` explícito** | 2 (J3′ no 4) |
| J4 (C′) | Lote aberto + falha do job (código) | idem, com `attempts`/backoff corretos | idem | 2 (J4′ no 4) |
| J5 (D) | Lote aberto + liberação graceful (código) | idem, com `attempts − 1` | idem | 2 (J5′ no 4) |
| J6a (E) | Lote aberto + `UPDATE jobs SET status=…` manual, sem `FOR UPDATE` | **espera** o lote | caracterização: **não espera** (revoga com o lote aberto) | 2 (J6′ no 4) |
| J6b (E′) | Lote aberto + `UPDATE jobs SET lease_token=…` manual | **espera** o lote | caracterização: **não espera** | 2 |
| J6c | `UPDATE` que regrava o mesmo valor de `status`/`lease_token` | não espera (não é alteração de chave) | idem | 2 |
| J7 (F) | Lote aberto + novo claim | job `running` não é candidato; nada é reivindicado | idem | 2 |
| J8 (G/H) | Revogação antes do lote (o lote espera em (2) e devolve 0) e lote antes da revogação (a revogação espera; nenhum efeito do lote confirmado depois dela) | conforme a matriz 2.2 | idem | 4 |
| J9 | Timeout e rollback: conclusão/liberação com `lock_timeout` contra lote aberto | `55P03`; a transação de revogação faz rollback e o job fica **inalterado**; depois do commit do lote, a nova tentativa conclui | idem | 2 |

### F1–F8 (PR 4): fence da run com funções reais
| # | Cenário | Esperado |
|---|---|---|
| F1 | Lote real pausado (gatilho de teste) segurando o fence; finalização real tenta o CAS | finalização **aguarda** (comprovado em `pg_stat_activity`); após o COMMIT do lote, conclui e vê o efeito |
| F2 | Como F1, com ROLLBACK do lote | finalização conclui; nenhum efeito do lote |
| F3 | Liberação de órfã (`FOR UPDATE`) e limpeza legada (`UPDATE` comum) contra o lote | ambas aguardam; `SKIP LOCKED` pula; `lock_timeout` → `55P03` |
| F4 | Liberação primeiro, lote depois | lote aguarda, o fence retorna 0 linhas, `LeaseLostError`, nada gravado |
| F5 | Lease vencido enquanto o lote esperava lock | lote rejeitado pela instrução (3) |
| F6 | Heartbeat durante o lote | não bloqueia |
| F7 | Regressão: o lote nunca executa `UPDATE` na própria run | verificado por instrumentação das instruções da transação |
| F8 | Recuperação durante o lote | pula a linha do job enquanto o lote está aberto; recupera depois |

### Testes de mutação (cada um deve ser detectado)
| PR | Mutação | Detectada por |
|---|---|---|
| 2 | remover `lease_token` do CAS de conclusão/falha | L4 |
| 2 | trocar `clock_timestamp()` por `now()` na recuperação | L5 |
| 2 | recuperação em uma instrução, sem `FOR UPDATE SKIP LOCKED` | R4, L5 |
| 2 | remover o backoff da recuperação | B1 |
| 2 | remover o `SELECT … FOR UPDATE` da conclusão, da falha ou da liberação | J3, J4, J5 **na configuração sem a 015** |
| 2 | remover a migration 015 (ou o índice) | J6a, J6b na configuração com a 015; M015 |
| 2 | tornar o índice parcial, com expressão ou `DEFERRABLE` | J6a, J6b, M015 |
| 2 | heartbeat que altere `status` ou `lease_token` | J1 |
| 2 | aceitar combinação inválida de parâmetros | P1–P3 |
| 3 | manutenção de volta ao laço do handler | M1 |
| 3 | parar o heartbeat antes da liberação graceful | G1 |
| 4 | `FOR SHARE` → `FOR KEY SHARE` na run | F1, F3 |
| 4 | unir as instruções (1)–(3) do fence | F5 |
| 4 | remover a instrução (2) (`FOR KEY SHARE` no job) | F8, K1 |
| 4 | remover `AND status='running'` do CAS da run | X2 |
| 4 | inverter R → U na TX3 | D2 |
| 4 | remover a checagem do prazo total da transação | Q1 |
| 5 | voltar o `dedupKey` único por fonte | U2 |

### Critérios para revisar a recomendação de uma réplica
1. Todos os testes acima verdes nos três checks (PostgreSQL 14 e 16), com as mutações detectadas.
2. PRs 2 a 6 integrados.
3. Homologação com 2+ réplicas **executada com autorização**: duração real das coletas registrada, morte de worker durante coleta recuperada sem dado duplicado nem perdido, SIGTERM durante coleta liberado com a tentativa devolvida, ausência de `40P01` não tratado nos logs.
4. Evidências registradas no repositório. Até lá, **uma réplica**.

## Próximos passos recomendados
1. Pipeline de CI: `typecheck` → `npm test` → `build` → smoke com banco efêmero.
2. Playwright Test no repositório cobrindo os critérios de aceite (cadastro → contato → lead → venda).
3. `npm audit` já falha o CI para severidade alta; hoje 0 vulnerabilidades em produção.
