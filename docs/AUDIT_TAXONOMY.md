# Taxonomia de auditoria

Catálogo canônico das ações gravadas em `audit_events`: **56 ações existentes** no código atual e **17 eventos B1** do contrato `/research/*`. Eventos de projetos/alvos/agentes já são emitidos pelas Fases 2/3; eventos de pedidos/anotações aguardam a Fase 4.

## Campos e regras gerais

Cada evento tem `actorId` (usuário ou `null` para sistema), `storeId` quando há loja, `action`, `entityType`, `entityId`, `data` e `createdAt`. A ação é um literal deste catálogo; criar ação nova exige atualizar este documento no mesmo PR.

`data` deve ser mínimo e estruturado: IDs, status anterior/novo, contagens, códigos fechados, nomes de campos alterados e valores operacionais necessários para reconstruir a decisão. Não gravar senha, token, segredo, credencial, corpo bruto de requisição, texto livre desnecessário nem PII copiada. Quando uma ação existente já grava um identificador operacional, ele permanece; texto de anotação B1, objetivo, descrição, `extra`, `limits` e snapshot nunca entram em `data`.

Nas operações B1, evento e mudança de estado são gravados na mesma transação `withTenant`. Falha de auditoria desfaz a operação.

## Ações existentes (56)

### Administração e plataforma

Ator: administrador da plataforma ou sistema, conforme a operação. Entidade: objeto administrativo afetado.

- `admin.bootstrap`
- `admin.plan_create`
- `admin.plan_update`
- `admin.vehicle_moderated`
- `admin.user_active`
- `admin.user_blocked`
- `admin.store_active`
- `admin.store_suspended`
- `admin.report_resolved`
- `admin.report_dismissed`

### Conta e sessão

Ator: o próprio usuário; em falha de login, `actorId` pode ser `null`. Entidade: usuário quando conhecido.

- `user.register`
- `user.login`
- `user.login_failed`
- `user.email_verified`
- `user.password_changed`
- `user.password_reset_requested`
- `user.password_reset`
- `user.delete_account`

### Loja, equipe, assinatura e cobrança

Ator: usuário autenticado da loja ou sistema de cobrança. Entidade: loja, membro, assinatura, pagamento ou checkout afetado.

- `store.create`
- `store.update`
- `team.invite`
- `team.accept_invite`
- `team.update_member`
- `subscription.subscribe`
- `subscription.cancel_requested`
- `subscription.stripe_sync`
- `billing.checkout_started`
- `billing.portal_opened`
- `payment.marked_paid`

### Inventário, leads e conversas

Ator: usuário da loja. Entidade: veículo, lead ou conversa afetado. `data` registra status/etapa/responsável por ID, sem copiar contato do comprador.

- `vehicle.status`
- `vehicle.price_change`
- `vehicle.delete`
- `lead.stage`
- `lead.assign`
- `lead.buyer_contact`
- `conversation.assign`

### Créditos

Ator: usuário autorizado ou sistema de concessão. Entidade: carteira, política, ação ou plano de créditos afetado. Valores são quantidades de crédito e códigos de ação, nunca dado de pagamento.

- `credits.adjusted`
- `credits.grants_run`
- `credits.action_updated`
- `credits.plan_grant_updated`
- `credits.policy_updated`

### Mercado e Radar

Ator: usuário da loja ou sistema de ingestão. Entidade: fonte, configuração, regra, análise ou execução afetada. Parâmetros de segmento são códigos/chaves de mercado, sem PII.

- `market.source_created`
- `market.source_updated`
- `market.feed_config_saved`
- `market.feed_uploaded`
- `market.ingest_blocked`
- `market.run_requested`
- `market.aggregate_requested`
- `market.settings_updated`
- `market.alert_rule_created`
- `market.alert_rule_updated`
- `market.alert_rule_deleted`
- `market.analysis_created`
- `market.analysis_exported`

### Jobs

Ator: sistema/operador autorizado. Entidade: job ou reconciliação afetada.

- `jobs.prestart_evidence_updated`
- `jobs.reconciliation_updated`

## Eventos B1 (17)

Ator: usuário autenticado da loja, exceto `agent.request_rejected`, de ator sistema (`actorId: null`). `storeId` sempre vem do contexto `requireStore`. Entidade é o objeto nomeado na ação.

| Evento | Entidade | `data` permitido |
|---|---|---|
| `project.created` | projeto | `status` |
| `project.updated` | projeto | `changedFields`, `fromStatus`/`toStatus` quando muda |
| `project.archived` | projeto | `fromStatus`, `withdrawnRequestCount` |
| `project.deleted` | projeto | `fromStatus` |
| `project.target_created` | alvo | `projectId`, `enabled` |
| `project.target_updated` | alvo | `projectId`, `changedFields` |
| `project.target_deleted` | alvo | `projectId` |
| `agent.created` | agente | `projectId`, `type`, `status`, `toolCount` |
| `agent.updated` | agente | `projectId`, `changedFields`, `toolCount` quando muda |
| `agent.paused` | agente | `projectId`, `fromStatus`, `toStatus` |
| `agent.resumed` | agente | `projectId`, `fromStatus`, `toStatus` |
| `agent.archived` | agente | `projectId`, `fromStatus`, `withdrawnRequestCount` |
| `agent.request_created` | pedido | `projectId`, `agentId`, `stepCount`, `tools`, `targetCount` |
| `agent.request_recorded` | pedido | `projectId`, `agentId`, `fromStatus`, `toStatus` |
| `agent.request_withdrawn` | pedido | `projectId`, `agentId`, `fromStatus`, `toStatus`, `reasonCode` (`manual`, `project_archived` ou `agent_archived`) |
| `agent.request_rejected` | pedido | `projectId`, `agentId`, `requestedBy`, `reasonCode`, `stepCount`, `tools`, `targetCount` |
| `agent.annotation_recorded` | anotação | `projectId`, `agentId`, `requestId`, `kind`, `referenceType` quando houver |

Replay idempotente e repetição de transição já alcançada não emitem novo evento.
