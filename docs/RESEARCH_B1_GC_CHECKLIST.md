# Checklist de prontidão G-C — B1 `/research/*` (F-5 Fase 5)

> **Estado:** evidência para Marlon decidir a exposição em homologação. Este documento **não concede G-C**, não autoriza A-HOM, produção nem B1-START. A migration 019 não foi aplicada em homologação/produção e nenhuma rota B1 está exposta ao lojista.

## Critérios G-C.1–G-C.11

| Critério | Estado | Evidência / o que falta |
|---|---|---|
| G-C.1 — fundação RLS mergeada | ✅ Cumprido | PR #47 na `main`; migration 019, `poolApp`/`withTenant`, suíte negativa |
| G-C.2 — código B1 só via `withTenant` | ✅ Cumprido | Módulo `research` só importa `withTenant`/`Queryable`; guarda estática `f5-guards.test.ts` reprova pool legado, import dinâmico/re-export/`require`, SQL B1 fora do módulo e variantes de desligar RLS |
| G-C.3 — `authenticate` + `requireStore` | ✅ Cumprido | Todas as rotas (incl. prefixo desconhecido → 404 atrás das guardas); papéis D2; inventário B0-D2 cobre `/research` |
| G-C.4 — testes HTTP cross-store | ✅ Cumprido | Suítes das Fases 2/3/4 + prontidão: leitura/escrita cross-store, pai errado, ID malformado, papel antes da existência, sem 200 indevido |
| G-C.5 — inventário B0-D2 estendido | ✅ Cumprido | `/research` na classe B2B; mutação sem guarda reprova no CI (`inventory`). Interface D8 fatias 0–5 em `/lojista/projetos` e `/lojista/projetos/:projectId`, atrás de `RequireEnv env="seller"`, com menu oculto até o G-C.11 (I5): lista com filtro, criar, detalhe, editar, status, arquivar e excluir somente vazio; alvos com formulário dos 16 filtros, catálogo marca/modelo, duplicidade 409 e excluir somente owner; agentes de pesquisa com catálogo somente catálogo, ferramentas selecionáveis, limites declarados sem aplicação automática, pausar/retomar e arquivar somente owner; pedidos manuais com construtor de plano por seletor, idempotência no cliente, 422 com motivo, snapshot, confirmar/retirar e anotações note/reference append-only com aviso anti-PII |
| G-C.6 — item 2 / `X-Store-Id` (nº 10) | ✅ Cumprido | Fonte única de prefixos B2B no cliente web, incluindo `research`, com fronteira de segmento |
| G-C.7 — padrão 403/404 (nº 15) | ✅ Cumprido | [ACCESS_ERROR_POLICY.md](ACCESS_ERROR_POLICY.md), incluindo a ordem fina formalizada na Fase 5 (sintaxe/tamanho JSON e 503 antes da existência, sem vazar) |
| G-C.8 — taxonomia de auditoria (nº 16) | ✅ Cumprido | [AUDIT_TAXONOMY.md](AUDIT_TAXONOMY.md): 57 ações + 17 eventos B1, todos emitidos no código, com teste anti-drift |
| G-C.9 — decisão §3.7 | ✅ Cumprido | Opção (a): cadastro/configuração e registro manual, sem agentes operacionais |
| G-C.10 — diferimento item 3 + C1/C2 (nº 38) | ✅ Cumprido em código | Diferimento aprovado; **C1 (CSP na SPA no build) e C2 (reuso de refresh revoga a família e audita)** executados, com a parte separável do item 5 (nº 39: reload não-destrutivo + tolerância multi-aba). O núcleo HttpOnly+CSRF continua diferido: demonstração com dados reais e produção bloqueadas até a migração |
| G-C.11 — autorização de exposição | ⛔ Não concedida | Decisão expressa posterior de Marlon, depois dos itens pendentes abaixo |

## Prontidão operacional da Fase 5

- **Rate limit** das rotas `research` por loja+usuário, depois de `authenticate`+`requireStore`, respondendo 429 `rate_limited`, em baldes separados (decisão P1, Marlon 13/12/2026): leitura 300/15 min, escrita 60/15 min (prefixo desconhecido no balde de escrita; 10.000 em teste), configuráveis por `RESEARCH_RATE_LIMIT_WINDOW_MS`/`RESEARCH_RATE_LIMIT_READ_MAX`/`RESEARCH_RATE_LIMIT_WRITE_MAX`, com 429 provado em rota real nos dois baldes. Contador em memória por réplica; store compartilhado só com multi-réplica (condição D-19).
- **Tetos de criação** com mecanismo pronto (contagem sob trava + 409 `limit_exceeded`, testado sob concorrência): `RESEARCH_MAX_PROJECTS_PER_STORE`, `RESEARCH_MAX_AGENTS_PER_PROJECT`, `RESEARCH_MAX_REQUESTS_PER_AGENT`, `RESEARCH_MAX_ANNOTATIONS_PER_REQUEST`. Sem a variável, não há teto. **Valores decididos (P2, Marlon 13/12/2026): 50/20/1.000/200** — configurar e verificar no runbook A-HOM/G-C antes da exposição. Alvos já têm teto aprovado de 100 por projeto.
- **503 final** com mensagem por causa: credencial ausente/inválida, schema/permissões indisponíveis (migration/grants) e banco indisponível (transitórios). Erro de domínio e código desconhecido não viram 503.
- **Cache de identidade** `trf_app` com TTL (`APP_IDENTITY_CACHE_TTL_MS`, padrão 60 s), single-flight e guarda de geração: membership/bypass concedido após o boot é detectado na reverificação.
- **Concorrência testada:** arquivar × anotar, snapshot × escrita de alvo e teto de projetos sob criações simultâneas, além das corridas de idempotência da Fase 4.

## O que ainda falta para expor (fora desta fase)

1. **A-HOM** — aplicar a migration 019 em homologação: exige provedor/ambiente definidos (**D-19**, decisão de Marlon), `NODE_ENV=production` sem auto-migrate (L-10), autoridade do executor, snapshot de ACLs/memberships, senhas/`pg_hba`, `search_path`/pgcrypto e impacto em cluster compartilhado.
2. ~~C1/C2 (nº 38) e parte separável do item 5 (nº 39)~~ — executados em código (G-C.10); resta o núcleo HttpOnly+CSRF diferido (nº 11), que bloqueia demonstração com dados reais e produção.
3. ~~**Interface do lojista** (D8: API primeiro)~~ — fatias 0–5 em código: rotas guardadas, cliente tipado, mapa de erros/papéis/paginação, lista com filtro, criar/detalhe/editar/status/arquivar/excluir vazio de projetos, alvos (16 filtros, catálogo, duplicidade 409, excluir owner), agentes/catálogo somente catálogo (ferramentas, limites declarados, pausar/retomar, arquivar owner), pedidos/anotações (construtor de plano, idempotência, 422 com motivo, snapshot, confirmar/retirar, anotações append-only anti-PII) e prontidão da fatia 5 (textos/honestidade revisados contra a frase aprovada, acessibilidade, responsivo e follow-ups de interface das auditorias das fatias 0–4), com menu oculto até o G-C.11 e sem linguagem de autonomia/execução. **Interface pronta não é exposição**: faltam D-19, A-HOM e o G-C.11 abaixo.
4. **Retenção/expurgo de anotações** (D7) — decidido (P3, Marlon 13/12/2026): dono Marlon, vida do projeto + 24 meses após arquivamento, revisão anual, expurgo só por processo excepcional aprovado/auditado; nenhum expurgo foi implementado e o mecanismo detalhado é devido antes do primeiro vencimento.
5. ~~**Valores finais** de rate limit e tetos de criação~~ — decididos (P1/P2, Marlon 13/12/2026; ver acima); resta configurar/verificar os tetos e demais valores de runbook (incl. C5: `ACCESS_TOKEN_TTL_MINUTES=15`) no ambiente de homologação.
6. **G-C.11** — autorização expressa de exposição, por último nesta trilha. Produção (G-C-PROD/A-PROD), nº 12 (bloqueado por L-3) e B1-START continuam portões próprios, B1-START por último.

## Evidência da interface para a decisão G-C.11 (fatia 5)

- **Fluxo completo em código:** projeto → alvo → agente → pedido → anotação, nos três papéis (D2), com menu oculto (I5) e rota direta atrás de autenticação/papel mostrando 503 honesto antes do A-HOM.
- **Honestidade:** textos revisados contra a frase aprovada — cadastro/configuração e registro manual de intenção; catálogo com selo "Somente catálogo — sem execução nesta etapa"; nenhum verbo de execução/monitoramento/resultado nem número inventado.
- **Acessibilidade/responsivo:** alvos de toque ≥ 44 px, foco visível, selos de status com texto, `aria-pressed` nos filtros, `aria-invalid` nos campos e larguras do design system cobertas pelos jobs `responsive`/`e2e`/`web-tests` do CI.
- **Limitação declarada:** o e2e usa API `/research` simulada na rede do navegador (job sem `DATABASE_URL_APP`); a prova contra a API real com migrations aplicadas é devida na trilha A-HOM/G-C.11, não nesta fatia.
- Esta evidência **não concede** G-C.11 nem autoriza exposição, demonstração, produção ou B1-START.

## Relação com A-HOM

A Fase 5 não aplica migration em ambiente compartilhado e não depende de A-HOM para existir em código/CI. A ordem segura continua: prontidão em código (incl. C1/C2 e parte separável) → ambiente + A-HOM em trilha própria → decisão G-C de Marlon para homologação.
