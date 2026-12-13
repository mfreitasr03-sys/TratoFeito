# Política de erros de acesso — 403 vs 404

Este documento fixa o padrão de resposta para autenticação, loja, papel e existência de recurso. Ele descreve o comportamento existente das rotas B2B e o contrato das rotas `/research/*`; projetos/alvos/agentes/catálogo/pedidos/anotações das Fases 2/3/4 e a prontidão da Fase 5 seguem sem exposição em homologação/produção.

## Ordem de decisão

1. **401 `unauthorized`** — sem Bearer válido, token expirado/revogado ou usuário inativo/excluído. A existência do recurso não é avaliada.
2. **403 `forbidden`** — autenticado, mas a loja não foi informada, o `X-Store-Id` não é UUID válido, o usuário não é membro ativo da loja, a loja está inativa ou o papel é insuficiente para a operação.
3. **404 `not_found`** — loja e papel válidos, mas o recurso não existe **naquela loja** ou não pertence à cadeia pai informada. Recurso de outra loja responde igual a recurso inexistente.
4. **429 `rate_limited`** — limite HTTP da rota excedido (nas rotas B1, por loja+usuário, depois das guardas acima).
5. Só depois dessas guardas vêm validação de corpo/estado: 400, 409 ou 422 conforme o contrato da rota.

Ordem fina formalizada na Fase 5 do F-5 (rotas B1): erro de sintaxe JSON (400) e corpo acima do limite (413) ocorrem depois de 401/403, mas antes da verificação de existência; a resposta não depende do recurso e não revela existência em outra loja. Indisponibilidade B1 (503: credencial, schema/permissões ou banco) precede a validação de corpo. Nos demais casos, 404 de existência/cadeia pai precede validação de corpo/estado, com as exceções registradas no contrato B1 §4 (anotação: 409 de estado antes de 404 de referência; repetir transição com corpo inválido: 400).

O papel é verificado antes da existência do recurso. Assim, um `seller` tentando arquivar projeto de outra loja recebe 403 pela operação, sem aprender se o projeto existe. Um `owner` da loja A pedindo projeto da loja B recebe 404.

## Matriz

| Situação | Resposta |
|---|---:|
| Sem token ou token inválido | 401 |
| Sem `X-Store-Id` em rota de loja | 403 |
| `X-Store-Id` malformado | 403 |
| Usuário não membro da loja informada | 403 |
| Membro inativo ou loja inativa | 403 |
| Papel abaixo do mínimo da operação | 403 |
| Recurso inexistente na loja válida | 404 |
| Recurso existente em outra loja | 404 |
| Filho existente, mas sob outro pai da mesma loja | 404 |
| ID de recurso malformado na URL | 404 |
| Corpo inválido depois das guardas | 400 |
| Estado/duplicidade incompatível depois das guardas | 409 |
| Rejeição de negócio persistida de pedido B1 | 422 |
| Rate limit da rota excedido | 429 |
| JSON malformado / corpo acima do limite (depois de 401/403, antes de existência) | 400 / 413 |
| Indisponibilidade B1 (credencial/schema/banco) | 503 |

## Regras de implementação

- Rotas B2B usam `authenticate` antes de `requireStore(papelMinimo)`.
- `storeId` vem de `req.store.id`, nunca do corpo, query ou parâmetro de recurso.
- Consultas de recurso filtram por `store_id` e pela cadeia pai; nas tabelas B1, RLS via `withTenant` é a barreira do banco e os filtros explícitos são defesa em profundidade.
- Mensagens de 404 não distinguem “não existe”, “é de outra loja” e “pai errado”, nem ecoam dados do recurso.
- Não transformar 404 de outra loja em 403 para “ajudar” o cliente: isso vazaria existência entre lojas.
- Testes HTTP de isolamento devem cobrir leitura e escrita cross-store sem nenhum 200, além de papel insuficiente e pai errado.
