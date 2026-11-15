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
Planos configuráveis, assinatura, limites, painel admin, moderação, denúncias, auditoria ✅. **Pagamentos reais (gateway) 🔜** — hoje a confirmação de pagamento é manual pelo admin.

## Fase 6 — QA e produção 🟡
- ✅ Testes de API (integração + autorização + isolamento entre lojas): 20 testes.
- ✅ Smoke de responsividade (17+8 telas × 7 breakpoints) — `scripts/responsive-smoke.cjs`.
- 🔜 Testes E2E automatizados do front (hoje a verificação de fluxo no navegador é manual/scriptada fora do repositório).
- 🔜 Testes unitários do front, testes de carga, CI.
- 🟡 Segurança: ver [SECURITY.md](SECURITY.md) e dívidas abaixo.

## Dívidas técnicas conhecidas
| Item | Risco | Ação sugerida |
|---|---|---|
| `zod` 3.x (advisory GHSA-mrhx-c7xc-m3w5, alto) | DoS por coleções muito grandes; mitigado pelo limite de 1 MB de JSON | Migrar para zod 4 (mudança de API) |
| `react-router` ≤ 7.17 (moderado) | Vulnerabilidade no roteador do cliente | Atualizar para 7.18+ |
| Tokens em `localStorage` | Exposição em caso de XSS | Cookies `HttpOnly` + CSRF (decisão pendente) |
| Sem recuperação de senha / verificação de e-mail | Conta não recuperável | Fluxo por e-mail transacional |
| Armazenamento local de imagens | Não escala horizontalmente | Driver S3 + CDN |
| Hub SSE e tickets em memória | Uma única instância da API | Redis pub/sub |
| Sem camada de repositórios | SQL dentro dos services | Extrair se o domínio crescer |
| Smoke de responsividade fora do CI | Overflow pode voltar sem aviso | Adicionar job com Playwright e banco efêmero |

## Critérios de aceite do produto
| Critério | Situação |
|---|---|
| Comprador cria conta, encontra, favorita, compara, solicita contato | ✅ testado (`business-flow`) |
| Lojista cria empresa/loja, cadastra veículos, aparecem no marketplace | ✅ testado |
| Comprador inicia conversa; lojista recebe o lead | ✅ testado |
| Lojista gerencia o lead no pipeline e acompanha resultados | ✅ API testada; ✅ Kanban verificado no navegador (mover → recarregar → persistido) |
| Dados persistidos; permissões funcionando; B2C e B2B integrados | ✅ |
| Funciona em dispositivos móveis | ✅ sem overflow horizontal de 375 a 1920 px; ⚠️ não testado em aparelhos reais |
