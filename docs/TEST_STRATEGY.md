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
Plano aprovado (especificação v3.4); **nenhum destes testes existe ainda** (exceto os de schema da migration 014, integrados no PR #18). Desenho em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker--especificação-s02-v34-aprovada-não-implementada). Os testes S0.2 planejados têm prefixo de **duas letras** (TL, TR, TB, TT, TP, TW, TJ, TF, TD, TA, TO, TQ, TK, TU, TV, TG, TH, TMT) ou nome próprio (TMIG15, TREG); o sufixo **-L** indica a variante contra o lote real (PR 4). Testes S0.1 **existentes** são citados como `S0.1-T<n>`. AF, E/EXP, P, R-* e C1–C3 são achados, experimentos, decisões e regras de parâmetros; V1–V13 são linhas da matriz de parâmetros.

### Princípios
- **PostgreSQL real** em todos os testes de concorrência, lease e fencing; teste unitário isolado não substitui cenário no banco.
- **Sessões independentes** seguram locks; a espera é **comprovada** em `pg_stat_activity` (`wait_event_type = 'Lock'`), como no S0.1. `sleep` nunca é mecanismo de sincronização.
- **Funções reais de produção.** Para pausar uma transação de produção no meio (lote, finalização), o teste instala um gatilho só de teste que executa `pg_advisory_xact_lock(k)` sobre a tabela escrita, com o advisory lock segurado pela sessão do teste; a transação de produção para ali **já segurando os seus locks**, o teste exercita o concorrente e depois solta o advisory lock. Nenhum gancho de teste no código de produção.
- **Tempo:** prazos são envelhecidos por SQL (`UPDATE jobs SET lease_expires_at = clock_timestamp() - interval …`) e TTL/heartbeat são injetáveis. Onde for preciso separar `now()` de `clock_timestamp()` dentro de uma mesma transação (mutação de `now()` na instrução (3)), usa-se `pg_sleep` curto **dentro** da transação do teste, para envelhecer o relógio, não para sincronizar sessões.
- **Falha transitória do banco:** *wrapper* do `Queryable` que falha N vezes e `pg_terminate_backend` na conexão do heartbeat.
- **Migration 015 nos testes existentes:** a cadeia de `tests/migrations.test.ts` e **os testes da 013 (linha 79) e da 014**, que hoje desfazem "a migration mais recente" para chegar à sua, precisarão de mais um `--down` quando a 015 existir. Por regra de governança, esse ajuste de testes existentes será **submetido à confirmação** no PR 2 (não é feito nesta etapa).
- **Evidência prévia (experimentos SQL em bancos descartáveis, fora do repositório; não são testes da aplicação):** E1–E9 (20/20), EXP2 (32/32) e EXP3 (4/4) em PostgreSQL 16.15 **e** 14.25; EXP-R3 (2/2) nos dois; EXP-B2 (5 variantes do índice) **só no 14.25**; EXP-MIG14 (arquivos SQL 001–014 aplicados, revertidos e reaplicados via `psql` no 14.25, sem o `migrate` da aplicação); EXP-M9 (8/8) e EXP-NQ (6/6) **só no 16.15**. Comprovam o comportamento do PostgreSQL; os testes abaixo são a evidência **versionada** do código. **A compatibilidade da aplicação com o PostgreSQL 14 (o `migrate` e a suíte) só fica comprovada quando o CI do PR 2 rodar.**

### Duas configurações de banco isoladas (M4)
As duas camadas de proteção da revogação (o `FOR UPDATE` explícito e o índice 015) se mascaram: com o índice presente, remover o `FOR UPDATE` explícito não muda o comportamento observado. Por isso os testes de revogação rodam em duas configurações, **cada uma com o seu banco e o seu processo**:

| Configuração | Banco (nome exclusivo) | Schema | Como é criado | Quem usa |
|---|---|---|---|---|
| **K15** (alvo) | `tratofeito_test` (o atual) | todas as migrations, inclusive 015 | `global-setup` atual: o banco **já precisa existir**; o setup faz `DROP SCHEMA public CASCADE; CREATE SCHEMA public;` e roda o `migrate` (`tests/global-setup.ts:12–19`) | suíte principal, inclusive TJ* com a 015 |
| **K14** (sem a 015) | `tratofeito_s02_k14_test` (novo, nome distinto) | 001–014 | setup **próprio** da configuração (a criar no PR 2): `DROP DATABASE IF EXISTS` + `CREATE DATABASE` desse nome, `migrate` e depois `migrate:down --steps=1` (desfaz só a 015) | só os testes TJ* da configuração "sem a 015" e o TMIG15 |

- **Processo separado:** o `pool` de produção lê `env.DATABASE_URL` ao ser importado (`db/pool.ts:9`), então a configuração K14 roda num **projeto/comando de teste próprio** (por exemplo `npm run test:k14`, com o seu `DATABASE_URL`), executado **depois** da suíte principal, nunca no mesmo processo.
- **Seleção de arquivos (`include`/`exclude`):** a configuração atual do Vitest usa `include: ['tests/**/*.test.ts']` (`vitest.config.ts:11`), que pegaria também os testes da K14 e os rodaria contra o banco K15. O PR 2 precisa colocar os testes K14 num diretório próprio (por exemplo `tests/k14/`), **excluí-lo** da configuração principal e criar uma configuração K14 que inclua **só** esse diretório. **Hoje esse isolamento não existe**; ele é requisito do PR 2, não fato atual.
- **Sem compartilhamento nem destruição cruzada:** `tratofeito_rollback_test` continua de uso exclusivo de `migrations.test.ts`; `tratofeito_s02_k14_test` é criado e apagado só pelo setup K14; nenhum teste altera o schema de um banco que outro processo usa. **Não se usa `DROP INDEX`/`CREATE INDEX` dentro de `tratofeito_test`**: uma falha no meio deixaria o banco compartilhado na configuração errada.
- **CI:** cada perna da matriz (PostgreSQL 14 e 16) tem o seu próprio serviço de banco; dentro de cada perna, suíte principal e K14 rodam em sequência (`fileParallelism=false` já vale para a suíte principal).
- **TMIG15 (teste da 015 em ambiente isolado):** roda no banco K14 antes dos TJ* dessa configuração (sobe 015 → confere → desce → confere) e **termina com o banco em 014**, sem tocar em `tratofeito_test`.

### Matriz de PostgreSQL (desde o PR 2)
O job `verify` do CI passa a rodar com `strategy.matrix` em **PostgreSQL 14 e 16**; os checks passam a se chamar `verify (14)` e `verify (16)`. `responsive` continua em 16 e depende de ambos. **Critério de aceite de cada PR: os três checks verdes.** Uma varredura estática não encontrou recursos exclusivos do 15+ no SQL, e os experimentos descartáveis rodaram no 14.25, mas a compatibilidade da aplicação com o 14 só fica provada quando o CI rodar.

### Catálogo por PR
| PR | IDs | Cenários |
|---|---|---|
| 2 | TMIG15 | migration 015: em `pg_index`, `indisunique`, `indnkeyatts = 3`, `indnatts = 3` (sem `INCLUDE`), colunas `id`, `status`, `lease_token` nessa ordem, `indpred IS NULL`, `indexprs IS NULL`, `indisvalid`, nenhuma constraint associada, e (só em PostgreSQL 15+) `indnullsnotdistinct = false`; up/down/up; registros anteriores preservados; nunca rejeita linhas (vários `lease_token` nulos); `55P03` com `lock_timeout` → rollback completo, nada registrado em `schema_migrations` |
| 2 | TL1–TL5 | claim gera token novo e lease; heartbeat renova só com token válido; heartbeat após recuperação = 0 linhas; conclusão, falha e liberação tardias = 0 linhas com a linha inalterada; recuperação em duas instruções |
| 2 | TR1–TR3, TR5 | grace respeitado; job legado sem lease (caso de `tests/jobs.test.ts:68`) recuperado pela regra de 15 min mais o grace G; TR3: heartbeat que confirma depois do início de (R-a) não é recuperado (**limite**: a janela só é reproduzível com a forma da instrução atrasada por `pg_sleep`, como no EXP-R3, não contra a instrução de produção sem gancho; a garantia de produção depende do PostgreSQL); 3 réplicas recuperando produzem conjuntos disjuntos. (TR4 foi absorvido por TJ2) |
| 2 | TB1–TB3 | backoff na recuperação (P1); dead-letter preservado; `attempts` preservado |
| 2 | TT1–TT2 | heartbeat com falha transitória retoma; auto-fence dispara antes do prazo do banco e aborta `ctx.signal` |
| 2 | TP1–TP4 | TP1: defaults válidos e cada regra **vigente no PR 2** nos limites; TP2: cada linha V1–V13 de DEPLOYMENT.md com o **conjunto exato** de violações da coluna "PR 2"; TP3: boot com combinação inválida sai com código 1 sem reivindicar job (processo filho); TP4 (P8): `statement_timeout`, `lock_timeout` e `idle_in_transaction_session_timeout` aplicados às sessões do worker e **não** às da API |
| 2 | TW1 | `withTransaction`: `ROLLBACK` falho descarta a conexão e preserva o erro original |
| 2 | TJ1–TJ9 | revogação da posse × sessão de teste que executa as instruções (1)–(3) do fence e fica aberta (o código do lote só existe no PR 4), nas configurações K15 e K14 (tabela TJ abaixo) |
| 3 | TP2-PR3 | linhas V1–V13 com o conjunto da coluna "PR 3" (entra R-SG, R-MI, R-MJ, R-HP) |
| 3 | TMT1–TMT3 | manutenção continua com job longo em execução; schedules atômicos (queda entre etapas não perde janela; 3 réplicas enfileiram uma vez); erro num passo não interrompe os demais |
| 3 | TG1–TG4 | TG1 SIGTERM: para de reivindicar, aborta, libera com `attempts − 1` em **uma** tentativa; TG2 banco indisponível no encerramento → saída 1 e outra réplica recupera; TG3 claim em voo durante a drenagem é liberado; TG4 (caminho normal e SIGTERM, **sem** o passo da run): o timer do heartbeat é parado e o batimento em voo é aguardado **antes** da escrita final do job; batimento em voo que volta com 0 linhas impede a escrita final (posse perdida); nenhum batimento corre depois da conclusão |
| 3 | TH1 | health `/live` e `/ready` nos estados normal, drenando e banco indisponível |
| 4 | TP2-PR4 | linhas V1–V13 com o conjunto da coluna "PR 4+" (entra R-BT, C2) |
| 4 | TF1–TF5, TF7 | fence da run com funções reais (tabela TF abaixo) |
| 4 | TJ1-L, TJ2-L, TJ3-L, TJ4-L, TJ5-L, TJ6a-L, TJ6b-L, TJ8-L, TJ9-L | os cenários TJ correspondentes contra o lote real pausado pelo gatilho de teste (TJ9-L: ver tabela TJ) |
| 4 | TG4-L | SIGTERM com lote real: a run é fechada pela TX-F (`shutdown`) **antes** de o heartbeat ser parado e de o job ser liberado (depende do vínculo run→job do PR 4) |
| 4 | TD1–TD2 | TD1: deadlock entre fontes (`assignGroup`) com retry: dados, contadores **e** telemetria (`RunProbe`) exatos, sem contagem dupla; TD2: nenhum deadlock nos pares da matriz de concorrência |
| 4 | TA1–TA5 | TA1 TX3 atômica com falha injetada no meio; TA2 zumbi não finaliza run (marca d'água inalterada); TA3 zumbi não marca nem apaga upload; TA4 métricas sem posse não são gravadas; TA5 retry por limite da fonte só com CAS da run |
| 4 | TO1–TO6 | TO1 órfã do caminho J liberada por perda de posse sem esperar 60 min; TO2 run do caminho D mantém 60 min e `stale`; TO3 TX1 com `lock_timeout` → 409 e retry; **TO4 run do caminho J viva com mais de 60 min não é marcada `stale`** (idade envelhecida por SQL em `started_at`); **TO5 upload não elegível na TX1: nenhuma run criada; a limpeza legada/liberação feita na mesma TX1 é **confirmada** (semântica atual); `claimFeedRun` devolve `null` (como S0.1-T31)**; **TO6 caminho D: `runSource`/`claimFeedRun` sem job criam run com `job_id`/token nulos, protegida pelo fence D; o handler `market.ingest` sempre usa o caminho J; o código nunca cria combinação inconsistente de `job_id`/token**; **TO7 classificação dos desfechos (SYSTEM_ARCHITECTURE §3.5): para cada desfecho, estado de run, upload e linhas brutas; `all_rejected`, `empty_response`, `page_limit`, `rate_limited` → upload `failed`; exceção, abort, `shutdown`, `lease_lost` → upload `ready` com linhas preservadas; abort e `shutdown` não passam pelo `fail()` genérico**; **TO8 fontes não arquivo: a limpeza (L) é confirmada mesmo quando a TX1 seguinte falha** |
| 4 | TQ1–TQ4 | TQ1 prazo total estourado → rollback e locks liberados; TQ2 `idle_in_transaction` encerra a sessão e libera locks; TQ3 `statement_timeout` → rollback; TQ4 `55P03` em cada ponto da tabela §3.4 (instruções (1) e (2) do lote, escritas em L, TX3): rollback, no máximo 3 novas tentativas somando `40P01`, esgotadas → TX-F; nenhum timeout libera posse nem altera job de outro dono |
| 4 | TK1 | teorema de posse: após recuperação e novo claim, nenhuma escrita do worker antigo é confirmada (lote, finalização, upload, métricas, job) |
| 5 | TU1–TU2 | `dedupKey` por upload; nenhum upload `ready` fica sem job |
| 6 | TV1 | logs estruturados e `/admin/jobs/health` nos caminhos feliz e de fencing |
| 2–6 | TREG | em **todos** os PRs 2 a 6: suíte S0/S0.1 completa sem regressão e fixture dourada idêntica |

### TJ1–TJ9: revogação da posse do job com lote aberto
Cenários A–H da auditoria complementar. Comportamento do PostgreSQL já comprovado em EXP2 (14.25 e 16.15); estes testes comprovarão o **código** nas configurações K15 (com a 015) e K14 (sem a 015).

| # | Cenário | K15 (com a 015) | K14 (sem a 015) | PR |
|---|---|---|---|---|
| TJ1 (cen. A) | Lote aberto + heartbeat | não espera e renova (1 linha) | idem | 2 (TJ1-L no 4) |
| TJ2 (cen. B) | Lote aberto + recuperação (`SKIP LOCKED`) | pula a linha; recupera depois do commit do lote | idem | 2 (TJ2-L no 4) |
| TJ3 (cen. C) | Lote aberto + conclusão do próprio dono (cenário só possível por defeito) | espera (comprovado em `pg_stat_activity`); confirma só depois do commit; uma transação de dados posterior devolve 0 em (2). **Cenário combinado (EXP-NQ, PG 16.15, 6/6, não extrapolado ao 14 nem à aplicação):** dois heartbeats confirmados durante o lote aberto; depois, a revogação explícita recebe `55P03`; a recuperação pula a linha enquanto o lote está aberto; após o fim do lote e o lease vencido além do grace, a recuperação seleciona o job | **idem, só pelo `FOR UPDATE` explícito** | 2 (TJ3-L no 4) |
| TJ4 (cen. C′) | Lote aberto + falha do job | idem, com `attempts`/backoff corretos | idem | 2 (TJ4-L no 4) |
| TJ5 (cen. D) | Lote aberto + liberação graceful | idem, com `attempts − 1` | idem | 2 (TJ5-L no 4) |
| TJ6a (cen. E) | Lote aberto + `UPDATE jobs SET status=…` manual, sem `FOR UPDATE` | **espera** o lote | caracterização: **não espera** (revoga com o lote aberto) | 2 (TJ6a-L no 4) |
| TJ6b (cen. E′) | Lote aberto + `UPDATE jobs SET lease_token=…` manual | **espera** o lote | caracterização: **não espera** | 2 (TJ6b-L no 4) |
| TJ6c | `UPDATE` que regrava o mesmo valor de `status`/`lease_token` | não espera (não é alteração de chave) | idem | 2 |
| TJ7 (cen. F) | Lote aberto + novo claim | job `running` não é candidato; nada é reivindicado | idem | 2 |
| TJ8 (cen. G/H) | **Zumbi**: conclusão, falha e liberação de um worker cujo token já foi trocado (o job é do NOVO dono, que tem um lote aberto) | **0 linhas imediatamente**, sem esperar o lote do NOVO e **sem nenhuma nova tentativa**; job do NOVO inalterado | idem | 2 (TJ8-L no 4, incluindo revogação antes do lote, em que o fence (2) espera e devolve 0) |
| TJ9 | Desistência após 3 `55P03`: conclusão do próprio dono com uma transação de teste presa segurando `FOR KEY SHARE` | (1) cada tentativa: `55P03`, `ROLLBACK`, job **inalterado**; (2) **exatamente 3 tentativas** e nenhuma quarta; (3) `job.revoke_timeout` e heartbeat parado; (4) com o lease envelhecido por SQL e a transação presa ainda aberta, a recuperação **pula** o job; (5) depois que a transação presa termina, a recuperação o seleciona; (6a) com `attempts < max_attempts`: job `queued`, `run_at` com backoff, token `NULL`, `attempts` inalterado pela recuperação; (6b) com `attempts = max_attempts`: job `dead`, `finished_at` preenchido, `last_error='lease expirado (worker perdido)'` | idem | 2 (TJ9-L no 4: o mesmo depois de a **TX3 real ter confirmado** o trabalho: run `succeeded` e upload `ingested`; no caso `queued`, a reexecução termina em "nada a coletar" sem dado duplicado; no caso `dead`, o job fica `dead` com run `succeeded` e a consulta de reconciliação o encontra) |

### TF1–TF7 (PR 4): fence da run com funções reais
| # | Cenário | Esperado |
|---|---|---|
| TF1 | Lote real pausado (gatilho de teste) segurando o fence; finalização real tenta o CAS | finalização **aguarda** (comprovado em `pg_stat_activity`); após o COMMIT do lote, conclui e vê o efeito |
| TF2 | Como TF1, com ROLLBACK do lote | finalização conclui; nenhum efeito do lote |
| TF3 | Liberação de órfã (`FOR UPDATE`) e limpeza legada de run do caminho D (`FOR UPDATE`) contra o lote | ambas aguardam; `SKIP LOCKED` pula; `lock_timeout` → `55P03` |
| TF4 | Liberação primeiro, lote depois | lote aguarda, o fence retorna 0 linhas, `LeaseLostError`, nada gravado |
| TF5 | Lease vencido enquanto o lote esperava lock | lote rejeitado pela instrução (3); com `now()` no lugar de `clock_timestamp()` em (3) e `pg_sleep` na transação, o teste falha (mutação) |
| TF7 | Regressão: o lote nunca executa `UPDATE` na própria run | verificado por instrumentação das instruções da transação |

(A antiga F6, heartbeat durante o lote, é TJ1/TJ1-L; a antiga F8, recuperação durante o lote, é TJ2/TJ2-L.)

### Testes de mutação (cada um deve ser detectado)
| PR | Mutação | Detectada por |
|---|---|---|
| 2 | remover `lease_token` do CAS de conclusão/falha | TL4 |
| 2 | remover o filtro de token do `SELECT … FOR UPDATE` das revogações | TJ8 (o zumbi passaria a esperar o lote de B) |
| 2 | laço de retry sem limite após `55P03` | TJ9 |
| 2 | trocar `clock_timestamp()` por `now()` na recuperação | **inspeção do SQL** (critério de aceite do PR 2): não detectável por comportamento, porque (R-a) nunca espera e (R-a)/(R-b) duram milissegundos |
| 2 | recuperação em uma instrução, sem `FOR UPDATE SKIP LOCKED` | TJ2 |
| 2 | remover o backoff da recuperação | TB1 |
| 2 | remover o `SELECT … FOR UPDATE` da conclusão, da falha ou da liberação | TJ3, TJ4, TJ5 **na configuração K14** |
| 2 | remover a migration 015 (ou o índice) | TJ6a, TJ6b em K15; TMIG15 |
| 2 | tornar o índice parcial, com `INCLUDE`, com expressão ou com `NULLS NOT DISTINCT` | TMIG15 (e TJ6a/TJ6b para parcial e `INCLUDE`, que comprovadamente anulam a proteção) |
| 2 | heartbeat que altere `status` ou `lease_token` | TJ1 |
| 2 | aceitar combinação inválida de parâmetros | TP1–TP3 |
| 3 | manutenção de volta ao laço do handler | TMT1 |
| 3 | parar o heartbeat depois da escrita final do job, ou escrever o estado final sem aguardar o batimento em voo | TG4 |
| 4 | parar o heartbeat antes do fechamento da run no SIGTERM | TG4-L |
| 4 | `FOR SHARE` → `FOR KEY SHARE` na run | TF1, TF3 |
| 4 | unir as instruções (1)–(3) do fence | TF5 |
| 4 | `now()` no lugar de `clock_timestamp()` na instrução (3) | TF5 |
| 4 | remover a instrução (2) (`FOR KEY SHARE` no job) | TJ2-L, TK1 |
| 2 | retry de revogação além de 3 tentativas, ou escrita de estado do job após a desistência | TJ9 |
| 4 | remover `AND status='running'` do CAS da run | TA2 |
| 4 | remover `job_id IS NULL` da limpeza legada | TO4 |
| 4 | inserir a run antes de conferir o upload, ou fazer ROLLBACK (desfazendo a limpeza) no upload não elegível | TO5 |
| 4 | marcar o upload `failed` em exceção, abort, `shutdown` ou `lease_lost`; abort passando pelo `fail()` genérico | TO7 |
| 4 | mover a limpeza das fontes não arquivo para dentro da TX1 | TO8 |
| 4 | inverter R → U na TX3 | TD2 |
| 4 | remover a checagem do prazo total da transação | TQ1 |
| 5 | voltar o `dedupKey` único por fonte | TU2 |

### Critérios para revisar a recomendação de uma réplica
1. Todos os testes acima verdes nos três checks (PostgreSQL 14 e 16), com as mutações detectadas.
2. PRs 2 a 6 integrados.
3. Homologação com 2+ réplicas **executada com autorização**: duração real das coletas registrada, morte de worker durante coleta recuperada sem dado duplicado nem perdido, SIGTERM durante coleta liberado com a tentativa devolvida, ausência de `40P01` não tratado nos logs.
4. Evidências registradas no repositório. Até lá, **uma réplica**.

## Próximos passos recomendados
1. Pipeline de CI: `typecheck` → `npm test` → `build` → smoke com banco efêmero.
2. Playwright Test no repositório cobrindo os critérios de aceite (cadastro → contato → lead → venda).
3. `npm audit` já falha o CI para severidade alta; hoje 0 vulnerabilidades em produção.
