# Documentação da API

Base: `http://localhost:4000/api` (em dev o front usa o proxy do Vite em `/api`). JSON em UTF-8. Valores monetários em **centavos**. Datas em ISO 8601 (UTC).

## Convenções

**Autenticação:** `Authorization: Bearer <accessToken>`.
**Contexto de loja:** rotas B2B exigem `X-Store-Id: <uuid da loja>`; o servidor valida que o usuário é membro ativo (e a loja está `active`).
**Papéis de loja** (hierarquia): `seller` < `manager` < `owner`.

Legenda da coluna *Acesso*:
`público` · `opcional` (usa o usuário se logado) · `login` · `loja:seller|manager|owner` (login + `X-Store-Id` + papel mínimo) · `admin` (administrador da plataforma).

**Erros** (formato único):
```json
{ "error": { "code": "validation_error", "message": "Dados inválidos", "details": { "campo": ["mensagem"] } } }
```
Códigos: `bad_request` 400 · `validation_error` 400 · `unauthorized` 401 · `plan_limit` 402 · `forbidden` 403 · `not_found` 404 · `conflict` 409 · `request_rejected` 422 (só B1, ainda não exposto) · `rate_limited` 429 · `internal` 500. A distinção 403/404 segue [ACCESS_ERROR_POLICY.md](ACCESS_ERROR_POLICY.md): loja/papel inválidos = 403; recurso de outra loja ou fora da cadeia pai = 404.

**Paginação:** `page` (≥1) e `pageSize`. Respostas: `{ total, page, pageSize, items }` quando indicado.

## Saúde

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| GET | `/health` | público | `{status, env, pools:{pool, poolApp}}`; `poolApp` é `fallback` sem `DATABASE_URL_APP`, `ok` só com identidade efetiva `trf_app` e `error` (503) se configurada errada/inacessível |

### Health do worker (S0.2 PR 3, G6)

Servidor HTTP próprio do processo do worker (`src/worker/health.ts`), separado da API. Fica **desligado** quando `WORKER_HEALTH_PORT` está vazio (padrão). Com a variável definida (inteiro de 1 a 65535, regra R-HP), o servidor escuta em `0.0.0.0:<porta>`. Ele abre depois da validação dos parâmetros e antes do boot do protocolo, ou seja, antes de qualquer claim. Se a porta não puder ser aberta, o worker registra `worker.health_error` (`phase: "listen"`, `port`, `code`, por exemplo `EADDRINUSE`) e sai com código 1, sem boot e sem claim. Não há autenticação: a porta deve ficar restrita à rede do orquestrador.

| Método | Rota | Resposta |
|---|---|---|
| GET, HEAD | `/live` | 200 `{"status":"ok"}` enquanto o processo estiver vivo, inclusive durante o encerramento gracioso |
| GET, HEAD | `/ready` | 200 `{"status":"ok"}` quando pronto; 503 `{"status":"unavailable","reason":"<motivo>"}` em qualquer outra condição |
| qualquer outro | qualquer outra rota | 404 `{"status":"not_found"}` |

Respostas em `application/json; charset=utf-8`, com `cache-control: no-store`. A query string é ignorada. Os corpos não trazem dados do banco, identidade do worker nem parâmetros.

**`/ready` responde 200 somente quando valem as três condições:**
1. o encerramento não começou;
2. o portão de trabalho novo está aberto (SYSTEM_ARCHITECTURE §3.4);
3. a última unidade do protocolo que tocou o banco terminou com sucesso.

Para a condição do banco, o health **não abre conexão nem faz consulta** (G6-A(i)). Ele lê o desfecho da última unidade executada pelo envoltório (`dbStatus()`):
- `committed` e `rolled_back` (o `ROLLBACK` pedido pelo corpo, com resposta conhecida do servidor) contam como sucesso;
- qualquer outro desfecho (falha de aquisição, de abertura, do corpo ou do `COMMIT`, e `COMMIT` desconhecido) conta como banco indisponível;
- uma unidade recusada por canal bloqueado não tocou o banco e não muda o estado.

O estado inicial é desconhecido (503). Depois de uma falha, a próxima unidade com sucesso restabelece a prontidão. Durante a pausa da evidência, `/ready` continua 200 se as três condições valerem (G6-D).

**Motivos fixos do 503**, na ordem em que são avaliados:

| `reason` | Condição |
|---|---|
| `starting` | o boot do protocolo ainda não terminou (servidor aberto, `bootWorker` em curso) |
| `shutting_down` | o encerramento começou (SIGTERM/SIGINT ou L16); vale até a saída do processo |
| `gate_closed` | portão de trabalho novo fechado: janela de boot, órfão no conjunto, ou última varredura com falha, com órfão `SyncRep` ou ainda não feita depois da janela |
| `db_unknown` | nenhuma unidade tocou o banco desde o boot |
| `db_unavailable` | a última unidade que tocou o banco falhou (erro, timeout ou resultado desconhecido) |

**Tempo até o primeiro 200:** o portão só abre com uma varredura **iniciada depois** da janela de boot. A primeira varredura começa no boot, dentro da janela, e a seguinte vem um período de varredura depois (`SWEEP_PERIOD_MS` = 35 s). Por isso `/ready` responde 503 `gate_closed` por cerca de 35 s depois do boot; no teste de processo foram 37 s. A sonda de prontidão do orquestrador deve tolerar esse intervalo.

**Encerramento:** o servidor não segura o processo (`unref`) e é fechado na saída. A porta fica livre depois da saída, tanto na saída graciosa (código 0) quanto na saída pelo timer de prazo total (G5, código 1). Do sinal até a saída, `/live` responde 200 e `/ready` responde 503 `shutting_down`.

Eventos: `worker.health_listening` (`host`, `port`) ao abrir; `worker.health_error` com `phase: "listen"` (saída 1) ou `phase: "serve"` (erro do servidor já aberto, só registrado).

## Autenticação (`/auth`) — limite: 30 req/15 min por IP em register/login/refresh

| Método | Rota | Acesso | Corpo → Resposta |
|---|---|---|---|
| POST | `/auth/register` | público | `{name, email, password(≥8), phone?, city?, state?(UF), acceptTerms:true}` → 201 `{user, accessToken, refreshToken}` |
| POST | `/auth/login` | público | `{email, password}` → `{user, accessToken, refreshToken}` |
| POST | `/auth/refresh` | público | `{refreshToken}` → novo par (o token usado é **revogado**) |
| POST | `/auth/logout` | público | `{refreshToken}` → 204 |
| POST | `/auth/forgot-password` | público | `{email}` → **202** com a mesma mensagem exista ou não a conta (não revela contas). Envia link de 60 min, uso único. Limite: 8 req/15 min por IP |
| POST | `/auth/reset-password` | público | `{token, password}` → 204; **400** se o link for inválido, expirado ou já usado. Revoga todas as sessões |
| POST | `/auth/verify-email` | público | `{token}` → 204; **400** se inválido, expirado, já usado ou se o e-mail da conta mudou desde a emissão |
| POST | `/auth/resend-verification` | login | 202 `{result: sent\|already_verified}`; **429** se pedido há menos de 60 s |
| POST | `/auth/change-password` | login | `{currentPassword, newPassword}` → 204 (revoga todas as sessões) |

## Conta e comprador (`/me`, `/stream`) — todos `login`

| Método | Rota | Descrição |
|---|---|---|
| GET | `/me` | `{user, buyerProfile, environments:{buyer,seller,admin}, stores:[{id,name,slug,role,status}]}` |
| PATCH | `/me` | `{name?, phone?, city?, state?, preferredCategories?, preferredBrands?, priceMinCents?, priceMaxCents?}` |
| GET | `/me/summary` | `{unreadNotifications, unreadMessages, favorites}` |
| POST | `/me/avatar` | multipart `avatar` (JPG/PNG/WebP, ≤4 MB) |
| GET | `/me/export` | Exportação LGPD (perfil, favoritos, histórico, seguindo, conversas, leads) |
| DELETE | `/me` | Anonimiza a conta. 400 se for proprietário de loja. → 204 |
| GET | `/me/notifications` | Últimas 60 |
| POST | `/me/notifications/read` | `{ids?:uuid[]}` (vazio = todas) → 204 |
| GET | `/me/favorites` | Lista com indicação de mudança de preço/disponibilidade |
| PUT / DELETE | `/me/favorites/:vehicleId` | Favoritar / remover → 204 |
| POST | `/me/swipes` | `{vehicleId, action:"like"\|"pass"}` → 204 |
| GET | `/me/history?type=` | Histórico de interesses (`view`, `favorite`, `search`, `share`, `contact`, `chat`, `swipe_*`) |
| GET | `/me/following` | Lojas seguidas |
| PUT | `/me/following/:storeId` | `{shareProfile?:boolean}` (padrão `false`) → 204 |
| DELETE | `/me/following/:storeId` | → 204 |
| POST | `/stream/ticket` | → `{ticket}` (uso único, 30 s) |
| GET | `/stream?ticket=` | SSE (`text/event-stream`): eventos `message`, `read`, `conversation` |

## Marketplace (`/market`) — `opcional` salvo indicação

| Método | Rota | Descrição |
|---|---|---|
| GET | `/market/vehicles` | Busca. Query: `q, category, brand, model, yearMin, yearMax, priceMin, priceMax (centavos), mileageMax, fuel, transmission, city, state, storeId, features (csv, todas exigidas), sort (recent\|price_asc\|price_desc\|year_desc\|mileage_asc), page, pageSize(≤50)` |
| GET | `/market/facets` | Marcas, modelos, faixas etc. disponíveis |
| GET | `/market/feed?mode=feed\|swipe&limit&category` | Feed. Logado: personalizado com `reasons[]`; anônimo: mais recentes. `swipe` exclui já avaliados/favoritados. Nunca inclui anúncios da própria loja do usuário |
| GET | `/market/vehicles/:id` | Detalhe (registra visualização) |
| GET | `/market/vehicles/:id/similar` | Similares por categoria, preço (±25%), marca/modelo |
| GET | `/market/compare?ids=a,b,c` | 2–4 veículos (400 fora disso) |
| POST | `/market/vehicles/:id/share` | Registra compartilhamento → 204 |
| POST | `/market/vehicles/:id/contact` | **login.** `{message?, source?, phone?}` → 201 `{leadId, leadCreated, conversationId}` |
| GET | `/market/stores?q=` | Lojas ativas |
| GET | `/market/stores/:slug` | Perfil público da loja |
| POST | `/market/reports` | **login.** `{vehicleId, reason: fraud\|wrong_info\|inappropriate\|sold\|other, details?}` → 201 |

Só aparecem veículos `published`/`reserved` de lojas `active`.

## Chat — comprador (`/chat`, `login`)

| Método | Rota | Descrição |
|---|---|---|
| GET | `/chat/conversations` | Lista com `unread` |
| GET | `/chat/conversations/:id` | Conversa + mensagens (marca como lidas as da loja) |
| POST | `/chat/conversations/:id/messages` | `{body (≤2000)}` → 201 `{message}` |

## Lojas e equipe (`/stores`, `/invitations`)

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| POST | `/stores` | login | `{companyName, cnpj?, storeName, description?, phone?, whatsapp?, address?, city?, state?}` → 201 `{company, store}`; o usuário vira `owner` |
| POST | `/invitations/accept` | login | `{token}` → `{store}` |
| GET | `/stores/current` | loja:seller | Dados da loja + papel |
| PATCH | `/stores/current` | loja:manager | Atualiza descrição, contatos, endereço |
| GET | `/stores/current/team` | loja:seller | Membros e convites |
| POST | `/stores/current/team/invitations` | loja:manager | `{email, role: manager\|seller}` (gerente só convida vendedor) → 201 `{invitationId, token, expiresAt}`; respeita limite do plano |
| PATCH | `/stores/current/team/:memberId` | loja:owner | `{role?, status?}` |
| GET | `/stores/current/followers` | loja:manager | Seguidores (anônimos se não compartilharam o perfil) |

## Estoque (`/inventory`) — `loja:seller` salvo indicação

| Método | Rota | Descrição |
|---|---|---|
| GET | `/inventory/vehicles?status&q&page&pageSize` | `{total,page,pageSize,items}` |
| POST | `/inventory/vehicles` | Cria (respeita limite do plano). Corpo: `category, brand, model, version?, manufactureYear, modelYear, mileage, fuel, transmission, engine?, color?, priceCents, description?, features[], city?, state?` → 201 `{vehicle}` |
| GET | `/inventory/vehicles/:id` | Com fotos |
| PATCH | `/inventory/vehicles/:id` | Campos parciais; mudança de preço gera evento, auditoria e notifica quem favoritou |
| POST | `/inventory/vehicles/:id/status` | `{status}` conforme transições válidas; publicar exige ≥1 foto |
| DELETE | `/inventory/vehicles/:id` | **loja:manager.** Só rascunho sem leads → 204 |
| GET | `/inventory/vehicles/:id/events` | Histórico de alterações |
| POST | `/inventory/vehicles/:id/photos` | multipart `photos` (até 20 arquivos, ≤8 MB, JPG/PNG/WebP validados por conteúdo) |
| PUT | `/inventory/vehicles/:id/photos/order` | `{photoIds:uuid[]}` |
| POST | `/inventory/vehicles/:id/photos/:photoId/primary` | Define foto principal |
| DELETE | `/inventory/vehicles/:id/photos/:photoId` | Remove foto |

## CRM (`/crm`) — `loja:seller` salvo indicação. Vendedor vê só leads/conversas próprios ou sem responsável.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/crm/leads` | Filtros: `stage, source, assignedTo (uuid\|none), vehicleId, q, from, to` |
| POST | `/crm/leads` | Cadastro manual `{name, phone?, email?, vehicleId?}` |
| GET | `/crm/pipeline` | `{columns:[{stage, leads[]}]}` na ordem do funil |
| GET | `/crm/leads/:id` | `{lead, conversationId, activities[]}` |
| POST | `/crm/leads/:id/stage` | `{stage, lostReason? (obrigatório em lost), markVehicleSold?}` |
| POST | `/crm/leads/:id/assign` | `{userId\|null}` (vendedor só para si) |
| POST | `/crm/leads/:id/activities` | `{type: note\|call\|followup, content, scheduledFor? (obrigatório em followup)}` |
| GET | `/crm/leads/:id/ai/classification` | Sugestão `{classification:{temperature,score,reasons}, provider}` |
| GET | `/crm/conversations` | Lista de conversas da loja |
| GET | `/crm/conversations/:id` | Conversa + mensagens |
| POST | `/crm/conversations/:id/messages` | `{body}` → 201 |
| POST | `/crm/conversations/:id/assign` | `{userId\|null}` |
| POST | `/crm/conversations/:id/status` | `{status: open\|closed}` |
| GET | `/crm/conversations/:id/ai` | `{analysis, suggestions[], provider, autoSend:false}` |
| GET | `/crm/dashboard?from&to` | KPIs (padrão: últimos 30 dias) |
| GET | `/crm/indicators?from&to` | Indicadores de desempenho |
| GET | `/crm/reports` | Filtros: `from,to,sellerId,vehicleId,source,stage,outcome(won\|lost\|open)` |
| GET | `/crm/reports/export.csv` | Mesmo filtro, `text/csv` (células com fórmula são neutralizadas) |
| GET | `/crm/matches` | **loja:manager.** Compradores compatíveis com o estoque |

`GET /me` e as respostas de login/cadastro incluem `user.emailVerified`. Com `REQUIRE_VERIFIED_EMAIL=true`, `POST /stores` e `POST /market/vehicles/:id/contact` respondem **403** a e-mail não confirmado.

## Radar de Mercado (`/radar`) — `loja:seller`; gratuito (nenhum crédito é cobrado por visualização)
Enviar `X-Store-Id`. Só indicadores **agregados**: nenhuma resposta traz loja, vendedor ou comprador. Todo indicador segue o mesmo contrato: `sample {n, observed, excludedOutliers, minRequired}`, `price {medianCents,p25Cents,p75Cents,minCents,maxCents}` (**`null` com amostra insuficiente**), `sources[]`, `period {from,to}`, `region`, `confidence {level: high|medium|low|insufficient, score, reasons[]}` e `message` quando insuficiente. `n` = amostra usada no cálculo; `observed` = anúncios observados (inclui valores extremos excluídos).
| Método | Rota | Descrição |
|---|---|---|
| GET | `/radar/overview?category=&state=&limit=` | Totais e destaques por modelo (volume, faixa, `variation`, `demand`); `insufficientData` quando nenhum modelo atinge a amostra mínima |
| GET | `/radar/catalog?category=` | Marcas/modelos com anúncios observados (alimenta os seletores) |
| GET | `/radar/compare?category=&brandKey=&modelKey=` + `modelYear, versionKey, fuel, transmission, state, mileageMin, mileageMax, price` | Faixa do recorte, quebra por ano-modelo e, com `price` (centavos), a posição do preço informado (`below_band`/`within_band`/`above_band`); 404 se o modelo não existe no catálogo; `position` é `null` sem faixa |
| GET | `/radar/regions?category=&brandKey=&modelKey=` | Indicador nacional e por UF |

`variation`: `{available, pct, fromCents, toCents, windowDays, relevant, baselineDate}` ou `{available:false, reason}`. `demand`: `{available, users, strongUsers, previousUsers, changePct, usersPerListing, label}` ou `{available:false, reason}` (contagens só com ≥ `privacyMinUsers` usuários distintos).

Admin (somente `admin` da plataforma): `GET/PATCH /admin/market/settings` (parâmetros, validados e auditados) · `POST /admin/market/aggregate` (202; força o retrato diário).

### Oportunidades e alertas (PR 4) — gratuitos
| Método | Rota | Papel | Descrição |
|---|---|---|---|
| GET | `/radar/opportunities?category=&state=&limit=` | seller | `belowBand[]` (anúncios de fontes externas com uso `display` autorizado, preço ao menos `opportunityBelowBandPct` abaixo do P25 do mesmo modelo+ano-modelo, com posição, % abaixo da mediana, `caution` para preço muito abaixo do padrão, fonte, amostra e confiabilidade), `priceDrops[]` (quedas relevantes na janela), `byRegion[]`, `note`. `insufficientData` + `message` quando nenhum segmento tem amostra. **Nunca** devolve loja, vendedor, id externo ou contato |
| GET | `/radar/alert-rules` | seller | Regras da loja |
| POST | `/radar/alert-rules` | manager | `{type: price_variation\|interest_up\|new_opportunities\|supply_demand, category, brandKey, modelKey, state?, thresholdPct?}`; 404 modelo fora do catálogo; 409 duplicada ou limite por loja |
| PATCH / DELETE | `/radar/alert-rules/:id` | manager | `{enabled?, thresholdPct?}` / remove (e seus alertas). Outra loja = 404 |
| GET | `/radar/alerts?unread=&limit=` | seller | `{unread, items[]}` com título, texto, `payload` (indicador que motivou) |
| POST | `/radar/alerts/:id/read` · `/radar/alerts/read-all` | seller | Marca como lido (204) |

Admin: `PATCH /admin/market/settings` aceita também `opportunityBelowBandPct`, `opportunityLimit`, `alertDemandChangePct`, `maxAlertRulesPerStore`.

### Feeds de parceiros (PR 6) — administrador da plataforma
- `POST /admin/market/sources` `{code, name}` cadastra um parceiro (`partner_feed`), sem termos aprovados e desabilitado.
- `GET /admin/market/sources/:id/feed` devolve mapeamento atual, últimos envios e a descrição dos campos. `PUT` salva `{delimiter, mapping, defaults, priceUnit}`. Obrigatórios no mapeamento: `externalId`, `brand`, `model`, `mileage`, `price`, anos (`manufactureYear`+`modelYear` ou `years` como "fab/modelo") e categoria (coluna ou padrão).
- `POST /admin/market/sources/:id/feed/uploads?filename=&asOf=AAAA-MM-DD&dryRun=true|false` com o CSV como corpo bruto (até 10 MB, 50.000 linhas). `dryRun` valida sem gravar (amostra e linhas rejeitadas com motivo; funciona antes da aprovação dos termos). Envio real exige termos aprovados e habilitação; responde 202 e enfileira a coleta. Erros: colunas mapeadas ausentes (400), nenhuma linha válida (400), arquivo antigo/futuro (400), mesmo arquivo já pendente (409).
  - **S0.1:** a resposta traz `regressive` e `priorReference` (marca d'água de sucesso da fonte, `AAAA-MM-DD`, ou `null`); referência anterior à marca d'água é aceita e marcada regressiva (também no evento de auditoria `market.feed_uploaded`). Sem `asOf`: `regressive: false`, `priorReference: null`. A listagem de uploads (`GET …/feed`) inclui os mesmos campos. **`409`** ("Há uma coleta em andamento para esta fonte. Aguarde a conclusão e envie o arquivo novamente.") quando existe execução `running` na fonte: nada é gravado; `dryRun=true` não é bloqueado. Os demais códigos não mudaram.
- `POST /admin/market/sources/:id/run` em parceiro de arquivo só aceita se houver arquivo pendente.

### Telemetria de frescor e coleta (S0) — administrador da plataforma
`GET /admin/market/telemetry?sourceId=&days=30&runs=30` (somente leitura; usuário B2B recebe 403, sem login 401; `days` 1–365, `runs` 1–100, `sourceId` uuid; parâmetro inválido = 400). **Não é indicador de mercado**: nenhum cálculo do Radar lê estes dados e a resposta traz uma `note` com as ressalvas (idade = tempo desde a última observação pelo sistema; não encontrado ≠ vendido).
- `bucketScheme`: escala log2 em horas (`version`, `labels`, `lowerEdgesHours`).
- `sources[]`: `coverage` declarada pelo adaptador instalado (ou "não determinada"), `listings` (`stored`, `observed`, sem data, data futura), `shareOfObserved` (sobre todos os observados, sem filtro de elegibilidade), `freshness` (`within/outside` e percentuais de `freshnessDays`), `age` (faixas e P25/P50/P75/P90/P95/máx em horas, ou `available:false` com `reason`), `runs` (totais por status, última bem-sucedida/parcial/com falha, falhas por `error_code`) e `sufficiency` (mínimos lógicos, sem limiar numérico).
- `snapshots[]`: retratos diários por fonte. `runs[]`: execuções com `metrics` (cobertura registrada, `matched`, reaparecimentos, intervalos por faixa, páginas) ou `metrics:null` com `metricsUnavailableReason`.
- Não altera o contrato de `GET /admin/market/sources`. Sem dados pessoais de compradores, vendedores ou lojistas.

### Radar do estoque (PR 8) — gratuito
`GET /radar/stock?category=&status=published|reserved` (papel `seller`, loja via `X-Store-Id`). Devolve `summary` (total, abaixo/dentro/acima da faixa, sem amostra, valor em estoque, revisões sugeridas), `items[]` (veículo, `market` com posição, variação vs. mediana, faixa P25–P75, amostra, confiabilidade, fontes e base de comparação, ou `null` sem amostra suficiente; `interest` dos próprios veículos; `hint`), `gaps[]` (modelos com interesse agregado k-anônimo que a loja não tem), `settings` e `notes`. Nunca expõe vendedores, leads ou compradores.

### Análises aprofundadas e exportação (PR 5) — usam créditos conforme a política vigente
| Método | Rota | Descrição |
|---|---|---|
| POST | `/radar/analyses` | `{category, brandKey, modelKey, state?, modelYear?, idempotencyKey?}` (ou cabeçalho `Idempotency-Key`, 8–120 caracteres). Consome `radar.deep_analysis` **só se houver amostra suficiente**; sem amostra: **422 `insufficient_data`** e nenhum crédito usado. 201 com `{id, title, region, result, credits{mode,charged,wouldCost,balance,replayed}}`; repetir a mesma chave devolve 200 `replayed` sem nova cobrança. Sem saldo (modo cobrado): 402 `insufficient_credits`; ação desativada: 403 |
| GET | `/radar/analyses` · `/radar/analyses/:id` | Lista (sem `result`) e abre uma análise salva. **Grátis**; o retrato não muda. Outra loja = 404 |
| GET | `/radar/analyses/:id/export?format=csv` | CSV (UTF-8 com BOM, separador `;`, valores em reais com vírgula). Consome `radar.export` **uma vez por análise**; baixar de novo é grátis. Células neutralizadas contra injeção de fórmula |

`result` (schemaVersion 1): `scope`, `headline` (indicador completo: faixa, amostra, fontes, período, confiabilidade), `findings[]`, `limitations[]`, `distribution` (histograma), `byModelYear[]`, `byRegion[]`, `byMileage[]` (mediana só com amostra suficiente por faixa), `permanence`, `trend` (retratos reais dos últimos 90 dias), `variation`, `demand`, `opportunities`.

## Créditos (`/credits`, `/admin/credits`)
Política configurável; **hoje em modo `unlimited`** (validação): ninguém é cobrado nem bloqueado e cada uso é só registrado.
| Método | Rota | Quem | Descrição |
|---|---|---|---|
| GET | `/credits` | membro da loja (`X-Store-Id`) | `{mode, unlimited, balance, monthlyGrant{credits,plan}, actions[{code,label,cost,enabled}], usageThisMonth[], ledger[], note}`. Não existe rota para a loja creditar/debitar a si mesma |
| GET / PATCH | `/admin/credits/policy` | admin da plataforma | `{mode: unlimited\|enforced, monthlyGrant}` (parcial); responde política, padrões e ações; auditado (`credits.policy_updated`) |
| PUT | `/admin/credits/actions/:code` | admin | `{cost?, enabled?}`; 404 ação desconhecida; auditado |
| GET / PUT / DELETE | `/admin/credits/plan-grants[/:planId]` | admin | Créditos por período de assinatura por plano (DELETE volta ao padrão) |
| POST | `/admin/credits/adjust` | admin | `{storeId, amount (±), reason (obrigatório), idempotencyKey?}`; 409 se deixaria o saldo negativo; auditado |
| GET | `/admin/credits/usage?month=YYYY-MM` | admin | Consumo por ação (usos, lojas, usuários, custo de referência, cobrado) e distribuição de usos por loja |
| POST | `/admin/credits/run-grants` | admin | Executa agora a concessão por período (idempotente) |

Uso interno (para as rotas das próximas fases): `consume`, `withCredits` (estorna se a ação falhar), `refund`, `addCredits`. Recusa por falta de saldo: **402** com `code: "insufficient_credits"` e `details {balance, cost, action}`.

## Assinatura (`/plans`, `/billing`)

| Método | Rota | Acesso | Descrição |
|---|---|---|---|
| GET | `/plans` | público | Planos ativos (preço vem do banco) |
| GET | `/billing/subscription` | loja:manager | `{subscription, limits, usage, paymentProvider: stripe\|manual, managedByStripe}` |
| POST | `/billing/subscribe` | loja:owner | `{planId}` → 201. Gratuito ativa; pago cria cobrança pendente |
| POST | `/billing/checkout` | loja:owner | `{planId}` → 201 `{url}`: redireciona ao Stripe Checkout (cartão). Exige plano com `stripePriceId`; 409 se já há assinatura paga |
| POST | `/billing/portal` | loja:owner | 201 `{url}`: portal do Stripe (cartão, faturas, troca de plano) |
| POST | `/billing/cancel` | loja:owner | Cancela ao fim do período → 204 (em assinatura paga, também no Stripe) |
| POST | `/webhooks/stripe` | assinatura Stripe | Corpo **bruto** + header `stripe-signature`. 400 assinatura inválida; 500 em falha (Stripe reenvia); 200 `{received, result: processed\|duplicate}`. Eventos: `checkout.session.completed`, `customer.subscription.created/updated/deleted`, `invoice.paid`, `invoice.payment_failed` |
| GET | `/billing/payments` | loja:manager | Histórico |

## Administração da plataforma (`/admin`) — todos `admin`

| Método | Rota | Descrição |
|---|---|---|
| GET | `/admin/overview` | Indicadores gerais |
| GET | `/admin/users?q&status&page&pageSize` | Usuários |
| POST | `/admin/users/:id/status` | `{status: active\|blocked}` → 204 |
| GET | `/admin/stores` | Lojas |
| POST | `/admin/stores/:id/status` | `{status: active\|suspended}` → 204 |
| GET | `/admin/vehicles` | Anúncios |
| POST | `/admin/vehicles/:id/moderate` | `{reason}` — arquiva o anúncio e notifica a loja → 204 |
| GET | `/admin/plans` · POST `/admin/plans` · PATCH `/admin/plans/:id` | CRUD de planos (`code` imutável) |
| GET | `/admin/subscriptions` | Assinaturas |
| POST | `/admin/payments/:id/mark-paid` | Confirma pagamento manual → 204 |
| GET | `/admin/reports?status=` | Denúncias |
| POST | `/admin/reports/:id/resolve` | `{status: resolved\|dismissed, note?, archiveVehicle?}` |
| GET | `/admin/audit?action&storeId&page&pageSize` | Trilha de auditoria |
| GET | `/admin/jobs/health` | Observabilidade dos jobs (S0.2 PR 6; somente leitura): reconciliações pendentes (RC-1/RC-2 com as runs, anomalias e o estado do registro), registros de jobs já apagados, evidências `pending`/`acknowledged` de `job_prestart_evidence` (inclusive de jobs apagados), jobs `dead` de `market.ingest` sem run da tentativa final, uploads `ready` órfãos (mais de 15 min sem job `queued`/`running` da fonte), métrica das devoluções antes do início, alertas (`newPrestartLimit` e `o14SuspectOverThreshold`, patamar 3 por tipo), timeouts classificados (F-02) e jobs lentos com os limiares de `JOB_SLOW_SECONDS` |
| PATCH | `/admin/jobs/reconciliations/:jobId` | `{estado: em_analise\|resolvido, resolucao?: encerrado\|reexecutado, nota?}` — muda o estado do registro por CAS (cria o registro antes, se o `jobs.cleanup` ainda não o tiver criado; `pendente` → `em_analise` → `resolvido`, com a resolução direta de `pendente` aceita). `resolvido` exige `resolucao` e `nota` (3–1000 caracteres); `em_analise` não aceita nem uma nem outra. Segunda resolução = 409; job sem run confirmada = 404. Auditado (`jobs.reconciliation_updated`) |
| PATCH | `/admin/jobs/prestart-evidence/:id` | `{state: acknowledged\|resolved_dismissed\|resolved_reexecuted, note?}` — muda o estado da evidência por CAS; estados resolvidos são finais (segunda resolução = 409). Resolver exige `note` (3–1000 caracteres); reconhecer não aceita nota. Auditado (`jobs.prestart_evidence_updated`) |

### Radar de Mercado — fontes e coletas (`/admin/market`, somente `admin` da plataforma)
Não existe rota de mercado para lojistas nesta etapa.
| Método | Rota | Descrição |
|---|---|---|
| GET | `/admin/market/sources` | Fontes com `termsStatus`, `allowedUses`, `enabled`, `runnable`, `adapterAvailable`, contagem de anúncios e última coleta |
| PATCH | `/admin/market/sources/:id` | `termsStatus` (`unverified`/`approved`/`restricted`), `termsReference`, `allowedUses`, `enabled`, `ingestIntervalSeconds`, `missedRunsThreshold`. 400 se aprovar sem referência documental ou habilitar sem `allowedUses.store`. `restricted`/`unverified` desligam a coleta. Auditado |
| POST | `/admin/market/sources/:id/run` | 202 `{queued}`; 400 se a fonte não é elegível. A trava é reaplicada na execução |
| GET | `/admin/market/runs?sourceId=&limit=` | Histórico de coletas (contagens, status, `errorCode`) |

## Uploads

`GET /uploads/<chave>` serve as imagens do driver local (cabeçalhos `nosniff` e CSP restritiva).

> Esta documentação é manual. Geração OpenAPI automática é roadmap.


## Projetos de pesquisa B1 (`/research/*`) — Fases 2/3/4/5, sem exposição em homologação/produção

As rotas B1 de projetos, alvos, agentes `research`, catálogo `catalog_only`, pedidos manuais e anotações append-only das Fases 2/3/4 e a prontidão G-C da Fase 5 (rate limit por loja+usuário, tetos de criação configuráveis, 503 final) estão implementadas conforme [RESEARCH_B1_CONTRACT.md](RESEARCH_B1_CONTRACT.md) e [RESEARCH_B1_GC_CHECKLIST.md](RESEARCH_B1_GC_CHECKLIST.md). A interface do lojista (D8, fatias 0–5, incluindo a prontidão da fatia 5: textos/honestidade, acessibilidade, responsivo e correções de interface das auditorias) consome esse contrato em `/lojista/projetos` e `/lojista/projetos/:projectId` (lista com filtro, criar, detalhe, editar, status, arquivar e excluir somente vazio; alvos com formulário dos 16 filtros, catálogo marca/modelo, duplicidade 409 e excluir somente owner; agentes de pesquisa com catálogo somente catálogo, ferramentas selecionáveis, limites declarados sem aplicação automática, pausar/retomar e arquivar somente owner; pedidos manuais com construtor de plano por seletor, idempotência no cliente, 422 com motivo, snapshot, confirmar/retirar e anotações note/reference append-only com aviso anti-PII), com menu oculto até a decisão de exposição. A implementação não autoriza exposição em homologação ou produção. O B1 é cadastro/configuração e registro manual de intenção: sem execução de agente/ferramenta, job, crédito ou custo.
