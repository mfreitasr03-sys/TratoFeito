# Estratégia de Testes

## O que existe hoje

| Camada | Ferramenta | Cobertura real | Comando |
|---|---|---|---|
| API — integração (HTTP + PostgreSQL real) | Vitest + Supertest | 110 testes em 14 arquivos | `npm test` |
| Autorização / isolamento | idem | uma loja não lê nem altera dados de outra; papéis vendedor/gerente/proprietário; admin da plataforma ≠ admin de loja | `tests/auth-and-isolation.test.ts` |
| Fluxos de negócio | idem | marketplace só lista publicados; favoritos + mudança de preço; comparação; feed explicável; contato → lead → pipeline → venda sem duplicar; chat com IA que só sugere; LGPD (exportar/excluir); planos, moderação e auditoria | `tests/business-flow.test.ts` |
| Tipos | TypeScript | api e web sem erros | `npm run typecheck` |
| Responsividade | Playwright (script) | 36 telas × 7 larguras (375, 390, 414, 768, 1280, 1440, 1920): falha se a página tiver scroll horizontal | `node scripts/responsive-smoke.cjs` |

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

## Próximos passos recomendados
1. Pipeline de CI: `typecheck` → `npm test` → `build` → smoke com banco efêmero.
2. Playwright Test no repositório cobrindo os critérios de aceite (cadastro → contato → lead → venda).
3. `npm audit` já falha o CI para severidade alta; hoje 0 vulnerabilidades em produção.
