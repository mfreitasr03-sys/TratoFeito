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
