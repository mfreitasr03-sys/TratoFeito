# Estratégia de Testes

## O que existe hoje

| Camada | Ferramenta | Cobertura real | Comando |
|---|---|---|---|
| API — integração (HTTP + PostgreSQL real) | Vitest + Supertest | 20 testes em 2 arquivos | `npm test` |
| Autorização / isolamento | idem | uma loja não lê nem altera dados de outra; papéis vendedor/gerente/proprietário; admin da plataforma ≠ admin de loja | `tests/auth-and-isolation.test.ts` |
| Fluxos de negócio | idem | marketplace só lista publicados; favoritos + mudança de preço; comparação; feed explicável; contato → lead → pipeline → venda sem duplicar; chat com IA que só sugere; LGPD (exportar/excluir); planos, moderação e auditoria | `tests/business-flow.test.ts` |
| Tipos | TypeScript | api e web sem erros | `npm run typecheck` |
| Responsividade | Playwright (script) | 25 telas × 7 larguras (375, 390, 414, 768, 1280, 1440, 1920): falha se a página tiver scroll horizontal | `node scripts/responsive-smoke.cjs` |

Os testes de API usam o banco `TEST_DATABASE_URL`, **recriado a cada execução**; nunca apontem para dados reais.

## Verificação manual já realizada (não automatizada)
Pipeline: arrastar lead entre colunas → recarregar → posição persistida; mover para "Perdido" exige motivo; Conversas do lojista: analisar com IA → sugestão preenche o campo sem enviar; campo de mensagem visível em 1280×720, 1440×900 e 1920×1080.

## Lacunas (honestas)
- Sem testes E2E automatizados nem unitários no front.
- Sem testes de carga/performance, sem teste de segurança dinâmico (ZAP etc.).
- O smoke de responsividade mede overflow horizontal; **não** valida contraste, foco por teclado nem leitores de tela.
- Não testado em aparelhos físicos nem em Safari/Firefox (apenas Chromium).
- CI (`.github/workflows/ci.yml`) roda typecheck, testes e build; o smoke de responsividade ainda é manual (precisa de navegador e stack rodando).

## Próximos passos recomendados
1. Pipeline de CI: `typecheck` → `npm test` → `build` → smoke com banco efêmero.
2. Playwright Test no repositório cobrindo os critérios de aceite (cadastro → contato → lead → venda).
3. `npm audit` no CI com política de falha para severidade alta (hoje: zod e react-router pendentes — ver ROADMAP).
