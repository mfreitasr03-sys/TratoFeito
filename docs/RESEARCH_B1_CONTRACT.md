# Contrato B1 — projetos de pesquisa (`/research/*`)

> **Estado:** contrato fechado na Fase 0 do F-5. As Fases 2/3/4 implementam projetos, alvos, agentes, catálogo, pedidos manuais e anotações; a Fase 5 fecha a prontidão G-C (rate limit, tetos configuráveis, 503 final, ordem fina de erros e concorrência — ver [RESEARCH_B1_GC_CHECKLIST.md](RESEARCH_B1_GC_CHECKLIST.md)). Implementação em código não autoriza exposição, homologação ou produção: a migration 019 não foi aplicada nesses ambientes e os portões A-HOM/G-C continuam pendentes.

## 1. Escopo e princípios

O B1 entrega **cadastro e configuração de projetos e agentes, não agentes operacionais**. Um pedido é um registro manual de intenção, com plano declarado; não executa agente nem ferramenta, não cria job, não agenda recorrência, não faz retry e não consome crédito nem registra custo de execução.

Todas as rotas ficam sob `/api/research/*`, atrás de `authenticate` e `requireStore`, e acessam as cinco tabelas B1 somente por `withTenant(storeId, userId, ...)`. Leitura, escrita e auditoria da mesma operação ocorrem na mesma transação. `storeId`, `createdBy`, `requestedBy` e o ator da auditoria são derivados da autenticação/contexto; valores equivalentes no corpo são rejeitados como campos desconhecidos.

Não há leitura administrativa das cinco tabelas no B1. Não há Muse, conversa, RAG, LLM, fonte externa nova nem execução operacional neste contrato.

## 2. Papéis

| Operação | Papel mínimo |
|---|---|
| Ler projetos, alvos, agentes, pedidos, anotações e catálogo | `seller` |
| Criar/editar projetos, alvos e agentes; pausar/retomar agente; criar/registrar/retirar pedido; anotar | `manager` |
| Arquivar projeto ou agente; excluir projeto vazio; excluir alvo | `owner` |

`owner` também pode fazer o que `manager` e `seller` podem; `manager` também pode ler. A política completa de 403/404 está em [ACCESS_ERROR_POLICY.md](ACCESS_ERROR_POLICY.md).

## 3. Rotas

Caminhos abaixo são relativos a `/api`.

| Método | Caminho | Papel | Sucesso | Evento de auditoria |
|---|---|---:|---:|---|
| GET | `/research/agent-tools` | seller | 200 | — |
| GET | `/research/projects` | seller | 200 | — |
| POST | `/research/projects` | manager | 201 | `project.created` |
| GET | `/research/projects/:projectId` | seller | 200 | — |
| PATCH | `/research/projects/:projectId` | manager | 200 | `project.updated` |
| POST | `/research/projects/:projectId/archive` | owner | 200 | `project.archived` |
| DELETE | `/research/projects/:projectId` | owner | 204 | `project.deleted` |
| GET | `/research/projects/:projectId/targets` | seller | 200 | — |
| POST | `/research/projects/:projectId/targets` | manager | 201 | `project.target_created` |
| GET | `/research/projects/:projectId/targets/:targetId` | seller | 200 | — |
| PATCH | `/research/projects/:projectId/targets/:targetId` | manager | 200 | `project.target_updated` |
| DELETE | `/research/projects/:projectId/targets/:targetId` | owner | 204 | `project.target_deleted` |
| GET | `/research/projects/:projectId/agents` | seller | 200 | — |
| POST | `/research/projects/:projectId/agents` | manager | 201 | `agent.created` |
| GET | `/research/projects/:projectId/agents/:agentId` | seller | 200 | — |
| PATCH | `/research/projects/:projectId/agents/:agentId` | manager | 200 | `agent.updated` |
| POST | `/research/projects/:projectId/agents/:agentId/pause` | manager | 200 | `agent.paused` |
| POST | `/research/projects/:projectId/agents/:agentId/resume` | manager | 200 | `agent.resumed` |
| POST | `/research/projects/:projectId/agents/:agentId/archive` | owner | 200 | `agent.archived` |
| GET | `/research/projects/:projectId/agents/:agentId/requests` | seller | 200 | — |
| POST | `/research/projects/:projectId/agents/:agentId/requests` | manager | 201, 200 ou 422 | `agent.request_created` ou `agent.request_rejected` |
| GET | `/research/projects/:projectId/agents/:agentId/requests/:requestId` | seller | 200 | — |
| POST | `/research/projects/:projectId/agents/:agentId/requests/:requestId/record` | manager | 200 | `agent.request_recorded` |
| POST | `/research/projects/:projectId/agents/:agentId/requests/:requestId/withdraw` | manager | 200 | `agent.request_withdrawn` |
| GET | `/research/projects/:projectId/agents/:agentId/requests/:requestId/annotations` | seller | 200 | — |
| POST | `/research/projects/:projectId/agents/:agentId/requests/:requestId/annotations` | manager | 201 | `agent.annotation_recorded` |
| GET | `/research/projects/:projectId/agents/:agentId/requests/:requestId/annotations/:annotationId` | seller | 200 | — |

Não existem `DELETE` de agente, pedido ou anotação, nem `PATCH` de pedido ou anotação. Anotações são append-only; correção é uma nova anotação.

## 4. Convenções HTTP

- JSON em camelCase; timestamps ISO 8601 UTC; IDs UUID.
- Schemas de entrada são fechados: campo desconhecido retorna 400 `validation_error`.
- Listas usam `page` (padrão 1, máximo 1.000.000) e `pageSize` (padrão 20, máximo 100) e respondem `{ total, page, pageSize, items }`.
- Ordenação das listas: `createdAt DESC, id DESC`. Anotações seguem a mesma ordem determinística.
- Filtros permitidos: projetos `status`; alvos `enabled`; agentes `status`; pedidos `status`; anotações `kind`. Filtro inválido retorna 400.
- Erros seguem `{ error: { code, message, details? } }`, exceto a rejeição de negócio persistida da seção 8, que também inclui `request`.
- Códigos: 400 validação/formato; 401 sem autenticação válida; 403 loja/papel; 404 recurso ausente, de outra loja ou fora da cadeia pai; 409 duplicidade, conflito de idempotência, transição/estado incompatível ou teto de criação atingido (`limit_exceeded`); 413 corpo acima de 64 KiB; 422 rejeição de negócio persistida; 429 limite da API (`rate_limited`); 500 erro interno; 503 indisponibilidade B1 (credencial ausente/inválida, schema/permissões ou banco indisponível) nas rotas que acessam tabelas; o catálogo estático não depende da credencial.
- Ordem fina formalizada (Fase 5): 401 → 403 (loja/papel) → 429 (rate limit) vêm antes de tudo. Erro de sintaxe JSON (400) e corpo acima de 64 KiB (413) ocorrem depois das guardas, mas antes da verificação de existência do recurso; a resposta não depende do recurso e não revela se ele existe em outra loja. Credencial/schema/banco indisponível responde 503 antes da validação de corpo. Nos demais casos, existência/cadeia pai (404) precede validação de corpo/estado; exceção registrada: em anotação, conflito de estado (409) precede referência fora da cadeia (404), e repetir transição com corpo inválido responde 400, não 200 idempotente.
- Repetir uma transição já alcançada em `record`, `withdraw`, `pause`, `resume` ou `archive` retorna 200 sem novo evento, quando o estado atual é exatamente o destino. Transição incompatível retorna 409.
- Detalhe/criação/edição/arquivamento respondem `{ project }`, `{ target }`, `{ agent }`, `{ request }` ou `{ annotation }`, conforme o recurso. `PATCH` sem mudança efetiva após canonicalização retorna 200 com o estado atual, sem novo evento e sem alterar `updatedAt`.

## 5. Projetos

Criação:

```json
{ "name": "SUVs seminovos", "description": "Acompanhar oferta regional" }
```

- `name`: obrigatório, 1–120 caracteres após trim.
- `description`: opcional/anulável, até 2.000 caracteres após trim; string vazia vira `null`.
- Status inicial é sempre `draft`; o cliente não envia status na criação.
- `PATCH` aceita `name`, `description` e `status` (`draft`, `active` ou `paused`). Pelo menos um campo é obrigatório. `archived` só pelo endpoint de arquivamento.
- Transições de projeto: `draft ↔ active`, `active → paused`, `paused → active`, qualquer não arquivado → `archived`. Não há retorno de `archived`.
- Projeto arquivado é terminal e imutável: bloqueia edição, escrita de alvo/agente, novos pedidos e anotações. Pedidos `requested`/`recorded` são retirados na mesma transação do arquivamento, um evento `agent.request_withdrawn` por pedido, antes de `project.archived`.
- Exclusão só para projeto vazio, sem alvos, agentes, pedidos ou anotações. Com dependentes, 409. Projeto arquivado e vazio também pode ser excluído pelo `owner`: arquivamento bloqueia edição e novas escritas dependentes, não a exclusão do registro vazio. A exclusão e `project.deleted` ocorrem na mesma transação.

Resposta de projeto: `id`, `storeId`, `name`, `description`, `status`, `createdBy`, `createdAt`, `updatedAt`.

## 6. Alvos

Um projeto tem no máximo **100 alvos**. Toda escrita de alvo trava primeiro a linha do projeto, na ordem global projeto → alvo → agente → pedido → anotação. Projeto arquivado bloqueia criar, editar ou excluir alvo com 409.

Campos de criação/edição:

| Campo | Regra |
|---|---|
| `name` | obrigatório na criação; 1–120 após trim; fora da identidade |
| `category` | obrigatório; `car` ou `motorcycle` |
| `brandKey`, `modelKey` | obrigatórios; 1–120; canonicalizados com trim + lowercase |
| `brand`, `model` | somente resposta; derivados pelo servidor de `brandKey`/`modelKey` canônicos, não aceitos no corpo e fora da identidade |
| `versionKey` | opcional/anulável; até 120; vazio vira `null`; trim + lowercase |
| `modelYearMin`, `modelYearMax` | inteiros opcionais/anuláveis, 1900–2100; mínimo ≤ máximo |
| `priceMinCents`, `priceMaxCents` | inteiros opcionais/anuláveis, 0–9.007.199.254.740.991; mínimo ≤ máximo |
| `mileageMin`, `mileageMax` | inteiros opcionais/anuláveis, 0–10.000.000; mínimo ≤ máximo |
| `fuel` | `gasoline`, `ethanol`, `flex`, `diesel`, `electric`, `hybrid` ou `null` |
| `transmission` | `manual`, `automatic`, `cvt`, `automated` ou `null` (mesmo enum do CHECK da 019) |
| `state` | UF brasileira válida em maiúsculas ou `null` |
| `city` | opcional/anulável; até 120; trim + lowercase, **acentos preservados** |
| `sellerType` | `dealer`, `private`, `unknown` ou `null` (mesmo enum do CHECK da 019; sem vocabulário paralelo `store`) |
| `features` | até 50 itens; cada item, após trim + lowercase, casa `^[a-z0-9][a-z0-9_-]{0,79}$`; deduplicado e ordenado |
| `enabled` | booleano; padrão `true`; fora da identidade |
| `extra` | objeto opaco; padrão `{}`; fora da identidade |

A identidade lógica são as 16 colunas de filtro canonicalizadas, escopadas pelo projeto. `name`, `enabled`, `extra`, `brand` e `model` ficam fora. Duplicidade lógica em criação ou edição retorna 409, inclusive quando só caixa/espaços diferem. A canonicalização da API deve produzir exatamente os valores aceitos pelos CHECKs da migration 019; em especial, `city` não remove acentos — `são paulo` e `sao paulo` são identidades diferentes neste contrato.

`extra` é limitado na API a 8 KiB serializado em UTF-8, 64 chaves de objeto no total (contagem recursiva) e profundidade máxima 2, contando o objeto raiz como profundidade 1 e cada objeto/array aninhado como um nível. Não pode conter credencial, PII ou dado operacional que deva ser coluna; promoção para coluna segue decisão de produto/engenharia, não uso silencioso do JSON.

Resposta de alvo: `id`, `storeId`, `projectId`, `name`, os 16 filtros em camelCase, `brand`, `model`, `enabled`, `extra`, `createdBy`, `createdAt`, `updatedAt`. O `fingerprint` interno não é exposto.

## 7. Agentes e catálogo

O único tipo no B1 é `research`, definido pelo servidor. A migration 019 não tem coluna `enabled` em `project_agents`; o contrato usa somente `status` e não inventa esse campo.

Criação:

```json
{
  "objective": "Registrar intenção de acompanhar indicadores do segmento",
  "tools": ["radar.indicator"],
  "limits": { "requestsPerDay": 20, "planStepsPerRequest": 5, "annotationsPerRequest": 20 }
}
```

- `objective`: obrigatório, 1–2.000 caracteres após trim. `tools` e `limits` são opcionais na criação, com padrões `[]` e `{}`.
- Status inicial `draft`. `resume` leva `draft` ou `paused` a `active`; `pause` leva `active` a `paused`; `archive` é terminal.
- Agente não muda de projeto. `PATCH` aceita somente `objective`, `tools` e `limits`, com pelo menos um campo; agente arquivado é imutável.
- Projeto arquivado bloqueia criar/editar/pausar/retomar agente. Arquivar agente já arquivado é repetição idempotente, sem novo evento. Arquivar agente ainda não arquivado de projeto arquivado conclui o arquivamento do agente e emite `agent.archived` (e retirada de qualquer pedido aberto restante), preservando a regra de auditoria da seção 10; pedidos já retirados no arquivamento do projeto não geram eventos novos.
- Arquivar agente retira pedidos abertos na mesma transação, com um evento por pedido, antes de `agent.archived`. Bloqueia novos pedidos e anotações; histórico permanece legível.

Catálogo `AGENT_TOOLS`, todas `catalog_only`, sem executor ou cobrança no B1:

- `radar.indicator`
- `radar.compare`
- `radar.deep_analysis`
- `inventory.read`
- `leads.read`
- `leads.classify`
- `chat.assist_read`
- `credits.read`

`GET /research/agent-tools` responde `{ items: [{ name, mode: "catalog_only" }] }` nessa ordem. `tools` do agente aceita subconjunto sem duplicados; `[]` é válido. Ferramenta fora do catálogo, duplicada ou com caixa diferente retorna 400. A ordem enviada é preservada.

`limits` é registro/medição, sem enforcement de execução. Schema fechado, serializado até 4 KiB:

| Chave | Tipo | Faixa |
|---|---|---:|
| `requestsPerDay` | inteiro | 0–10.000 |
| `planStepsPerRequest` | inteiro | 1–10 |
| `annotationsPerRequest` | inteiro | 0–1.000 |

Chaves ausentes significam “não declarado”, não zero. Ultrapassar um valor declarado não rejeita pedido/anotação no B1; limites contra abuso HTTP são limites da API, nomeados separadamente.

Resposta de agente: `id`, `storeId`, `projectId`, `type`, `status`, `objective`, `tools`, `limits`, `createdBy`, `createdAt`, `updatedAt`.

## 8. Pedidos manuais

Criação:

```json
{
  "idempotencyKey": "pedido-2026-12-12-001",
  "plan": [
    { "seq": 1, "tool": "radar.indicator", "inputRef": "project:00000000-0000-4000-8000-000000000000" }
  ]
}
```

- `idempotencyKey`: obrigatória, 8–120 caracteres, padrão `^[A-Za-z0-9][A-Za-z0-9._:-]*$`, única por loja.
- `plan`: 1–10 passos; `seq` exatamente `1..N`; cada passo tem somente `seq`, `tool`, `inputRef`.
- `tool` precisa existir no catálogo; fora do catálogo é erro de formato/validação 400 e **não cria pedido**.
- `inputRef` é `project:<uuid>` ou `target:<uuid>`. Formato inválido é 400 e não cria pedido. Referência de projeto precisa ser o próprio projeto; alvo precisa pertencer ao projeto.
- `trigger` é sempre `manual`, definido pelo servidor e não aceito no corpo.
- O pedido nasce `requested`, exceto rejeição de negócio persistida. Não nasce `recorded` nem `withdrawn` pela API.
- Na criação, o serviço trava o projeto, lê todos os alvos em uma única leitura na mesma transação e grava `targetSnapshot` imutável com os 16 filtros, `targetId`, `name` e `enabled` de cada alvo. Alvos desabilitados entram no snapshot com `enabled: false`.
- `plan` e `targetSnapshot` são imutáveis. Editar alvo depois não altera pedidos existentes.

### Idempotência e replay

A comparação de replay usa projeto, agente e plano canonicalizado associados à chave na loja.

- Mesma chave + mesmo conteúdo: retorna o pedido existente com 200, sem novo pedido e sem novo evento — inclusive se ele estiver `recorded`, `withdrawn` ou `rejected`.
- Mesma chave + conteúdo diferente: 409 `idempotency_conflict`, sem criar pedido.
- Corrida com a mesma chave resolve pela unicidade no banco; o perdedor relê e aplica as duas regras acima.

### Rejeição de negócio

Somente rejeição de negócio persiste pedido `rejected` e evento `agent.request_rejected` com ator sistema. A resposta é 422:

```json
{
  "error": { "code": "request_rejected", "message": "Pedido rejeitado", "details": { "reasonCode": "agent_not_active" } },
  "request": { "id": "...", "status": "rejected" }
}
```

Motivos fechados:

- `project_not_active` — projeto em `draft` ou `paused`;
- `project_archived`;
- `agent_not_active` — agente em `draft` ou `paused`;
- `agent_archived`;
- `tool_not_enabled` — ferramenta do catálogo fora de `tools` do agente;
- `reference_not_available` — `inputRef` bem formado, mas não é o projeto atual nem alvo dele; a resposta não revela se o ID existe em outra loja/projeto.

Erro de formato/validação, autenticação, loja/papel, pai inexistente/de outra loja e conflito de idempotência não criam pedido rejeitado. O motivo da rejeição fica na resposta imediata e no evento de auditoria; a migration 019 não tem coluna de motivo, portanto `GET` do pedido rejeitado expõe o status, sem prometer `reasonCode`.

### Transições

- `record`: `requested → recorded`. Já `recorded` retorna 200 sem evento. `withdrawn`/`rejected` retornam 409.
- `withdraw`: `requested|recorded → withdrawn`. Já `withdrawn` retorna 200 sem evento. `rejected` retorna 409.
- Não há expiração automática no B1.
- Arquivamento de projeto/agente retira pedidos abertos; não altera `withdrawn`/`rejected`.

Resposta de pedido: `id`, `storeId`, `projectId`, `agentId`, `status`, `trigger`, `plan` com `inputRef`, `targetSnapshot`, `idempotencyKey`, `requestedBy`, `createdAt`, `updatedAt`.

## 9. Anotações

Anotação só pode ser criada em pedido `requested` ou `recorded`, com projeto e agente não arquivados. Pedido `withdrawn`/`rejected` retorna 409 e não cria anotação. `source` é sempre `manual`, definido pelo servidor.

Nota:

```json
{ "kind": "note", "text": "Contexto registrado manualmente para revisão." }
```

Referência:

```json
{ "kind": "reference", "referenceType": "target", "referenceId": "00000000-0000-4000-8000-000000000000", "label": "Alvo principal" }
```

- `note.text`: 1–2.000 caracteres após trim.
- `reference.referenceType`: `project`, `target`, `agent` ou `request`; a referência precisa ser, respectivamente, o projeto atual, alvo do projeto, agente atual ou pedido atual. Referência fora da cadeia retorna 404 sem revelar existência em outra loja.
- `reference.label`: opcional, até 120 caracteres após trim; vazio vira ausente.
- Payload armazenado é fechado por `kind`: nota guarda só `text`; referência guarda só `referenceType`, `referenceId` e `label` quando presente. Serializado até 4 KiB.
- É proibido copiar PII no payload. A validação rejeita padrões evidentes de e-mail, CPF e telefone brasileiro em `text`/`label`; isso é uma barreira adicional, não prova de ausência de PII. Referências são por ID, sem copiar nome, contato ou conteúdo do objeto referenciado.
- Sem expurgo automático no B1. Antes de exposição com dados reais, dono e momento do processo futuro de retenção/expurgo precisam estar definidos; append-only não autoriza depósito permanente de dado inadequado.

Resposta de anotação: `id`, `storeId`, `projectId`, `agentId`, `requestId`, `kind`, `source`, `payload`, `createdBy`, `createdAt`.

## 10. Auditoria e atribuição

Eventos B1 e dados permitidos estão em [AUDIT_TAXONOMY.md](AUDIT_TAXONOMY.md). Regras mínimas:

- mudança de estado e evento na mesma transação `withTenant`;
- `storeId` do contexto; ator do usuário autenticado, exceto `agent.request_rejected`, cujo ator é sistema (`actorId: null`) e cujo `data` registra `requestedBy` e `reasonCode`;
- `data` só com IDs, status anterior/novo, contagens, nomes de campos alterados, nomes de ferramentas e códigos fechados;
- nunca objetivo, descrição, texto/label de anotação, `extra`, `limits`, snapshot, credencial ou PII copiada;
- falha ao gravar auditoria desfaz a operação inteira.

## 11. Limites da API

Além dos tetos de campo acima: corpo JSON das rotas B1 até 64 KiB; projeto até 100 alvos; plano até 10 passos; listas até 100 itens por página. Esses são limites da API, não enforcement dos `limits` declarados no agente.

- **Rate limit:** todas as rotas `/research/*` têm limite por loja+usuário autenticados, depois de `authenticate`+`requireStore`, respondendo 429 `rate_limited`, em baldes separados de leitura e escrita (decisão P1, Marlon 13/12/2026): leitura (GET, incluindo o catálogo) 300/15 min e escrita (POST/PATCH/DELETE e prefixo desconhecido) 60/15 min; 10.000 em teste. Configurável por `RESEARCH_RATE_LIMIT_WINDOW_MS`/`RESEARCH_RATE_LIMIT_READ_MAX`/`RESEARCH_RATE_LIMIT_WRITE_MAX` (variável vazia conta como ausente). O contador é em memória, por réplica: com N réplicas o limite efetivo é N × o configurado; store compartilhado só vira requisito com mais de uma réplica (condição D-19).
- **Tetos de criação:** mecanismo pronto e testado sob concorrência (contagem sob a trava do pai ou advisory lock por loja; exceder responde 409 `limit_exceeded` sem criar linha nem evento; replay idempotente não é barrado). Valores por ambiente: `RESEARCH_MAX_PROJECTS_PER_STORE`, `RESEARCH_MAX_AGENTS_PER_PROJECT`, `RESEARCH_MAX_REQUESTS_PER_AGENT`, `RESEARCH_MAX_ANNOTATIONS_PER_REQUEST`. Sem a variável, não há teto: os valores decididos (P2, Marlon 13/12/2026) são 50 projetos/loja, 20 agentes/projeto, 1.000 pedidos/agente e 200 anotações/pedido, e devem estar configurados e verificados no runbook A-HOM/G-C antes da exposição (decidir não é estar aplicado).
