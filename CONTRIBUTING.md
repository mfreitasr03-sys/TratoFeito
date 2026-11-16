# Contribuindo

## Princípios (do prompt master)
1. **Nada simulado**: dados fictícios só em dev e identificados como DEMO. Todo botão faz uma operação real ou está explicitamente indisponível.
2. **Sem segredos** no frontend nem no repositório. Chaves de IA/terceiros só no backend.
3. **Isolamento entre lojas é inegociável**: toda consulta de CRM/estoque filtra por `store_id` vindo do contexto autenticado (`requireStore`), nunca do corpo da requisição.
4. **Uma fase só é "concluída" com validação** (teste automatizado ou verificação reproduzível documentada).
5. Mudou arquitetura, regra de negócio, API ou schema? Atualize o documento correspondente em `docs/` e o `docs/CHANGELOG.md` no mesmo trabalho.

## Fluxo
```bash
npm run typecheck && npm test && npm run build
```
Os três precisam passar. Para mudanças de interface, rode também `node scripts/responsive-smoke.cjs` (nenhuma tela pode ter scroll horizontal de 375 a 1920 px).

## Convenções
- **API**: um módulo por pasta em `apps/api/src/modules/<nome>/` com `*.routes.ts` (HTTP + validação Zod) e `*.service.ts` (regras + SQL parametrizado). Erros via `HttpError`; nunca concatene SQL.
- **Banco**: migrations numeradas e imutáveis em `apps/api/src/db/migrations` — corrija com uma nova migration. A partir da 005 toda migration tem um `NNN_nome.down.sql`; `npm run migrate:down -w @tratofeito/api` (opção `-- --steps=N`) desfaz as últimas, tudo ou nada. As 001–004 não têm reversão e o comando recusa. Exclusão respeita integridade histórica (preferir status/arquivamento).
- **Web**: telas por ambiente em `apps/web/src/pages/{buyer,seller,admin}`, componentes compartilhados em `components/`. Reaproveite `ui.tsx` e as classes de `styles/`; em grids use `minmax(0, 1fr)` (evita estourar a largura).
- **IA**: somente via interface `AiProvider`. A IA **sugere**; envio externo sempre exige ação explícita do usuário. Nunca inventar dados de veículo.
- **Idioma**: interface e documentação em português do Brasil; identificadores de código em inglês.
