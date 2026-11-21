# Regras de Negócio

As 12 regras fundamentais do prompt master, mapeadas para onde são aplicadas no código (`apps/api/src`). Regras com cobertura de teste indicam o arquivo em `apps/api/tests/`.

| # | Regra | Como é aplicada | Teste |
|---|---|---|---|
| 1 | Um usuário pode ter mais de um perfil de atuação | Há uma só tabela `users`. Comprador = `buyer_profiles` (criado no cadastro); lojista = vínculo em `store_members`; admin = `users.is_platform_admin`. `GET /me` devolve `environments: {buyer, seller, admin}` | `auth-and-isolation` ("mesma conta ganha o ambiente lojista") |
| 2 | Comprador e lojista têm interfaces independentes | Rotas separadas por prefixo: `/market`, `/me`, `/chat` (comprador) × `/inventory`, `/crm`, `/billing`, `/stores/current` (lojista, exigem `X-Store-Id`) × `/admin`. No front: `BuyerLayout`, `SellerLayout`, `AdminLayout` | — |
| 3 | Trocar de ambiente não exige novo login | Um único par access/refresh token por usuário; o ambiente é derivado de `GET /me`. A loja ativa é só um header (`X-Store-Id`) | `auth-and-isolation` |
| 4 | Uma empresa pode ter várias lojas | `companies 1—N stores`. `POST /stores` hoje cria empresa + primeira loja; criar lojas adicionais para uma empresa existente **não tem endpoint ainda** (🔜) | — |
| 5 | Uma loja pode ter vários vendedores | `store_members` com papéis `owner`/`manager`/`seller`; convites com validade de 7 dias (`stores.service.invite`) | `auth-and-isolation` ("papéis") |
| 6 | Um veículo pertence a uma loja ou vendedor autorizado | `vehicles.store_id` obrigatório; toda operação B2B passa por `requireStore` e `own(storeId, id)` filtra por `store_id`. `created_by` registra o autor | `auth-and-isolation` ("uma loja não acessa outra") |
| 7 | Um lead tem origem e, quando aplicável, veículo | `leads.source` (CHECK com 7 valores) é `NOT NULL`; `vehicle_id` opcional. Criado por `createFromBuyer` (comprador) ou `createManual`. Lead aberto é único por loja+comprador+veículo (índice parcial) | `business-flow` ("sem duplicar lead") |
| 8 | Toda negociação tem histórico | `lead_activities` registra criação, mudança de etapa, atribuição, notas, ligações, retornos e mensagens; `messages` guarda a conversa | `business-flow` |
| 9 | Toda alteração importante é registrada | `audit_events` (login, cadastro, mudança de preço/status, papéis, moderação, atribuição, assinatura, pagamento) e `vehicle_events` (histórico do anúncio) | `business-flow` ("modera… e audita") |
| 10 | Disponibilidade sincronizada entre marketplace e estoque | Há **uma única fonte**: `vehicles.status`. O marketplace lista só `published` e `reserved` de loja `active` (`LISTED` em `market.service`). Ao sair de `published`/`reserved`, quem favoritou é notificado. Lead `won` pode marcar o veículo como vendido (`markVehicleSold`) | `business-flow` ("só lista publicados") |
| 11 | Leads e conversas respeitam as permissões da empresa | `seller` vê apenas leads/conversas próprios ou sem responsável; `manager`/`owner` veem tudo da loja (`leads.visibility`, `chat.load`). Comprador só acessa suas conversas. Seguidor só é identificado se `share_profile = true` | `business-flow` ("vendedor só vê leads próprios", "seguidor só aparece identificado") |
| 12 | Exclusão respeita integridade histórica e legal | Conta de usuário: **anonimização** (`me.deleteAccount`) — proprietário de loja não pode excluir; leads do titular perdem nome/contato mas permanecem. Veículo: exclusão física só de rascunho sem leads; demais casos, arquivar. FKs históricas usam `SET NULL` | `business-flow` ("exportação e exclusão de conta") |

## Regras complementares implementadas

### Ciclo de vida do anúncio (`vehicles.service.TRANSITIONS`)

```
draft ──► pending ──► published ──► reserved ──► sold ──► archived
  ▲          │            │            │
  └──────────┴────────────┴────────────┘ (voltar a rascunho / arquivar conforme tabela)
archived ──► draft
```

Transições válidas: `draft→{pending,published,archived}`, `pending→{draft,published,archived}`, `published→{draft,reserved,sold,archived}`, `reserved→{published,sold,archived}`, `sold→{archived}`, `archived→{draft}`. Publicar exige **ao menos 1 foto**.

### Pipeline de leads

Etapas: `new → first_contact → in_service → negotiation → proposal_sent → won | lost`. Mover para `lost` exige `lostReason`. Fechar (`won`/`lost`) preenche `closed_at`. A primeira ação humana preenche `first_response_at` (base do "tempo médio de atendimento").

### Contato do comprador

- Exige login; o veículo precisa estar listado.
- Funcionário da própria loja não pode solicitar contato no próprio anúncio (409).
- Reutiliza lead aberto e conversa existentes; sempre posta a primeira mensagem.

### Planos e limites

- Planos/preços são **linhas da tabela `plans`**, administradas em `/admin/plans`. Nenhuma migration cria planos.
- Limites (`max_vehicles`, `max_members`, `max_photos_per_vehicle`) são aplicados por `assertWithinLimit` → HTTP **402** `plan_limit`. Assinatura `past_due` bloqueia criação até regularizar. **Loja sem assinatura não tem limite** (período de implantação).
- Plano gratuito (`price_cents = 0`) ativa na hora; plano pago cria assinatura `past_due` + pagamento `pending`, confirmado manualmente por um administrador da plataforma (sem gateway).

### Equipe

Gerente só convida vendedor; só o proprietário altera papéis; a loja nunca fica sem proprietário ativo; ao inativar um membro, seus leads abertos voltam para a fila.

### Notificações

Novo lead, mensagem, lead atribuído, mudança de preço/disponibilidade de favorito, anúncio denunciado/moderado, convite de equipe.

### Radar de Mercado (camada de dados)
- Anúncio "não observado" significa apenas que não apareceu nas últimas coletas completas. **Não é venda**, e preço anunciado **não é** preço negociado.
- Coleta incompleta, com falha, limitada por quota, vazia (com anúncios existentes) ou com todos os itens rejeitados **nunca** marca anúncios como não observados.
- Só coleta fonte habilitada, com termos aprovados por um administrador (com referência documental) e `allowedUses.store = true`.
- Duplicados entre fontes são *prováveis* (mesma impressão digital: marca, modelo, versão, anos, faixa de 5.000 km, cidade/UF); registros nunca são fundidos nem apagados.
- Valores fora do vocabulário (combustível, câmbio) viram nulos; nada é inventado.

### Radar de Mercado (indicadores) — metodologia
- **Universo:** apenas anúncios *observados* (`observed_status = observed`) de fontes com termos aprovados **e** `allowedUses.aggregate`. Um anúncio por grupo de prováveis duplicados (o observado mais recentemente). Revogar uma fonte a remove dos indicadores imediatamente; histórico que a inclua deixa de servir de base de variação.
- **Faixa de referência:** mediana e intervalo P25–P75 (quantis com interpolação linear) após remover valores extremos pelas cercas de Tukey (1,5×IQR) quando há amostra (≥ 8). O número de extremos excluídos é sempre informado.
- **Amostra insuficiente** (n < `minSampleForStats`, padrão 10): sem faixa, sem mediana, sem posição de preço, sem variação; só o volume e a explicação.
- **Confiabilidade** (0–5 pontos): amostra (≥ mínimo: 1; ≥ `minSampleForHighConfidence`: 2) + 2 ou mais fontes (1) + dados recentes (1) + preços coesos, (P75−P25)/mediana ≤ 0,35 (1). ≥ 4 alta · ≥ 2 média · senão baixa. **Fonte única nunca passa de "média".**
- **Posição do preço:** "abaixo / dentro / acima da faixa observada". Nunca "barato", "caro" ou "suspeito": preço anunciado ≠ preço negociado, e versão, quilometragem e estado do veículo não estão refletidos. Baixo preço não é fraude.
- **Variação:** mediana atual contra o retrato de ~`trendWindowDays` (7) atrás (tolerância de 3 dias), só se ambos tiverem amostra suficiente; marcada *relevante* a partir de `relevantVariationPct` (3%). Sem histórico real → "indisponível", nunca estimada.
- **Interesse na plataforma:** usuários distintos que interagiram com anúncios do Trato Feito (visualizar, favoritar, contato, chat, swipe, compartilhar) por modelo. **Não é a procura do mercado nem venda.** Buscas ainda não entram. Contagens só com ≥ `privacyMinUsers` (5) usuários distintos; abaixo disso nada é divulgado. "Usuários por anúncio" só aparece com oferta suficiente.
- **Valores iniciais** dos parâmetros são conservadores e **sem validação estatística com dados reais**; ajuste em `/admin/market/settings`.

### Radar de Mercado (oportunidades e alertas)
- **Oportunidade ≠ negócio garantido.** "Abaixo da faixa" é a posição do preço **anunciado** frente ao P25 de anúncios observados do mesmo modelo e ano-modelo, exigindo margem mínima (`opportunityBelowBandPct`, padrão 3%) para não marcar ~25% de todo segmento. Só com amostra suficiente no segmento. Quilometragem, versão e conservação **não** estão refletidas; o aviso acompanha todo item.
- **Preço muito abaixo do padrão** (além da cerca de Tukey) recebe aviso de cautela (erro de cadastro, condição diferente, anúncio incompleto). Preço baixo **não** é fraude e não é oportunidade confirmada.
- Só aparecem anúncios de fontes **externas** com termos aprovados **e** uso `display`. Anúncios da própria plataforma nunca aparecem aqui (são de lojas da plataforma). Revogar a fonte remove tudo na hora.
- **Quedas de preço:** queda do preço anunciado entre coletas, ≥ `relevantVariationPct`, dentro da janela; não indica venda nem urgência.
- **Alertas** (4 tipos: variação de preço, aumento de interesse na plataforma, novos anúncios abaixo da faixa, relação interesse/oferta): regra por loja, criada por gerente/proprietário; avaliados pelo job `market.alerts` (a cada 6 h); um alerta por regra e fato por dia. **Sem amostra suficiente, sem histórico real ou com menos de `privacyMinUsers` usuários, nenhum alerta é emitido.** Quem criou a regra é notificado se ainda for membro ativo. Interesse = interesse na plataforma, nunca procura de mercado ou venda.
- Sem créditos: oportunidades e alertas são gratuitos nesta fase; a política de créditos será definida em fase própria.

### Radar de Mercado (cobertura da fonte: completa x amostra)
Quatro conceitos que não se misturam:
- **Coleta completa (`coverage: 'full'`, padrão):** a fonte foi percorrida inteira, sem erro, e o que ela devolveu é o retrato de todo o seu estoque. Só nesse caso a ausência de um anúncio pode ser contada. A coleta fica registrada com `complete = true`.
- **Amostragem (`coverage: 'sample'`):** a fonte só permite ver uma parte do estoque (consulta com teto de resultados, partições, filtros). A coleta pode terminar sem erro, mas nunca é um retrato: fica `status = succeeded` com `complete = false`, e **não ver um anúncio não é evidência de nada**. Nenhum contador de ausência é incrementado e nenhuma disponibilidade muda por "não encontrado". Novos anúncios, preços e atributos observados continuam sendo registrados normalmente.
- **Ausência confirmada:** anúncio de fonte `full` não visto em coletas COMPLETAS seguidas (`missed_runs_threshold`), registrado como `not_seen` com o motivo `not_seen_in_complete_runs`. "Não observado" nunca significa vendido, removido ou indisponível.
- **Anúncio desatualizado (stale):** anúncio cuja última observação é antiga. **Conceito ainda NÃO implementado**: exigirá estado próprio, independente de `not_seen`, sem alterar o histórico de disponibilidade e sem ser interpretado como venda ou remoção. Hoje a idade só entra no cálculo de confiança (`freshnessDays`). Depende de proposta técnica separada, a ser aprovada antes de qualquer implementação.

**Como ler uma coleta:** `status = succeeded` significa apenas "terminou sem erro", **não** "retrato completo". Só `complete = true` indica coleta completa; uma coleta de amostra concluída tem `succeeded` e `complete = false`. Qualquer tela, relatório ou rotina que precise afirmar que uma coleta foi completa deve usar `complete`, nunca apenas `status`.

**"Observado" em fonte de amostra não garante atualização nem disponibilidade.** Significa somente que o anúncio foi visto numa coleta e que não há evidência de que tenha saído. Como a amostra nunca conta ausência, um anúncio dessa fonte que deixou de aparecer continua "observado" até existir regra de desatualização (stale), ainda não implementada. Nenhum texto, indicador ou tela deve apresentar anúncios de fonte de amostra como atuais ou disponíveis.

**Resposta vazia (decisão desta fase):** quando a fonte já tem anúncios observados e a coleta termina com ZERO itens, a coleta é registrada como **falha** (`error_code = empty_response`), tanto em `full` quanto em `sample`. Motivo: ainda não há como distinguir uma amostra legitimamente vazia de uma falha silenciosa da fonte, e é preferível uma falha visível a arriscar um efeito indevido. Efeito garantido: nenhuma ausência contada, nenhuma mudança de disponibilidade, nenhuma linha de histórico e nenhum anúncio alterado. Consequência aceita: uma amostra legitimamente vazia aparece como coleta "falhou" no admin e não é reenfileirada. A decisão pode ser reavaliada em fase futura. Sem anúncios observados, a resposta vazia conclui sem nenhum efeito (não há o que proteger).

Falha, erro no meio da coleta, limite de consultas (429), teto de páginas, resposta vazia e resposta toda rejeitada nunca contam como coleta completa e nunca geram ausência, em qualquer cobertura. Uma indicação EXPLÍCITA da própria fonte de que o anúncio saiu do ar (`available: false`) continua valendo nos dois modos: é evidência da fonte, não "não encontrado".

### Radar de Mercado (telemetria de frescor e coleta — S0)
**O que é:** uma camada EXCLUSIVAMENTE observacional, para o administrador da plataforma, que acumula evidências sobre a idade dos dados, a recorrência dos anúncios entre coletas e a qualidade de cada coleta, a fim de calibrar o Radar no futuro. **Não é indicador de mercado.** Nenhuma consulta de elegibilidade, exibição, indicador, confiança, oportunidade, alerta, análise ou Radar do Estoque lê estas tabelas (há teste que garante isso), e o S0 **não altera a elegibilidade nem a confiança**. Não existe janela de expiração, exclusão automática nem estado "desatualizado".

**Ausência não significa venda.** Nada aqui classifica um anúncio não encontrado como vendido, removido ou indisponível. A telemetria só mede o tempo desde a última observação e quantos anúncios foram reencontrados.

**Semântica dos tempos (três coisas diferentes):**
| Tempo | O que é | Onde está hoje |
|---|---|---|
| **Observação** | Quando o SISTEMA constatou o anúncio presente numa coleta (tempo de processamento) | `market_listings.last_seen_at` (`now()` do lote, só quando a fonte o apresenta disponível). `first_seen_at` é a primeira ingestão |
| **Recebimento** | Quando o sistema recebeu a informação | Upload de arquivo: `market_feed_uploads.created_at`. Fonte de API: `market_ingestion_runs.started_at` |
| **Referência** | A que instante a informação se refere | Só nos feeds de arquivo e só como DATA declarada pelo administrador: `market_feed_uploads.as_of` (opcional) |

`updated_at` do anúncio **não** é avistamento: muda quando o conteúdo muda e também quando a ausência é contada. `market_listing_changes.observed_at` é o momento em que o sistema detectou uma mudança; um reavistamento sem mudança não gera linha. **Limitação conhecida (não corrigida no S0):** nos feeds de arquivo `last_seen_at` recebe a hora da ingestão, e não a data de referência do arquivo (`as_of`); um arquivo aceito com até `freshnessDays` de idade entra como "visto agora", o que superestima o frescor desses dados. A correção (coluna de referência separada, sem trocar um timestamp pelo outro) é uma entrega futura.

**Idade** = `now() − last_seen_at`: tempo desde a última observação pelo sistema. **Não** é a data de publicação nem de atualização do anúncio.

**Escala de medição (versão 1):** 16 faixas logarítmicas de base 2, em HORAS: faixa 0 = [0, 1 h), faixa i = [2^(i−1), 2^i) h para i = 1..14, faixa 15 = 16384 h ou mais (aberta). É uma escala de medição neutra: nenhuma faixa significa "velho", "vencido" ou "indisponível". Intervalo zero cai na faixa 0; intervalo negativo (relógio) e valor inválido são contados à parte e nunca entram nas faixas.

**Por execução (`market_run_metrics`, gravada ao final, fora da transação da coleta):**
- `coverage`: `full` (fonte de cobertura completa percorrida até o fim com resultado confiável); `sample` (fonte de amostragem percorrida até o fim; nunca sugere ausência); `incomplete` (parou antes de esgotar a fonte: limite de consultas, limite de páginas, erro no meio); `unknown` (terminou, mas a coleta foi recusada pelas proteções: resposta vazia ou toda rejeitada). Cobertura é independente do sucesso técnico (`status`) e nunca é inferida quando não existe.
- `observed_before`: anúncios observados da fonte ANTES da coleta (nulo se a contagem falhou).
- `matched`: anúncios já conhecidos reencontrados DISPONÍVEIS, contados uma vez por execução (repetição do mesmo `external_id` na página ou entre páginas vai para `duplicates_in_run`). Reencontro com a fonte informando "indisponível" não conta. Não é `seen − rejected − created`, que é só uma estimativa.
- `reappeared_after_absence`: subconjunto de `matched` que estava `not_seen` antes.
- `gap_buckets`: para cada anúncio reencontrado, o intervalo desde o avistamento ANTERIOR (lido antes de `last_seen_at` ser atualizado), nas faixas acima. É o dado que permitirá calibrar uma janela de frescor no futuro.
- `pages`, `ingest_interval_seconds` (nulo em feed de arquivo, que não tem agendamento), `finished_cleanly` (`true` só se a coleta terminou com sucesso e o coletor não degradou) e `scheme_version`.
Execuções anteriores ao S0, interrompidas antes de terminar ou cuja gravação falhou ficam sem linha: o endpoint informa isso, não inventa valores.

**Retrato diário (`market_freshness_snapshots`, um por fonte e por dia, inclusive fontes desabilitadas):** `stored` (todos os anúncios guardados) é diferente de `observed` (os atualmente `observed`). Faixas e percentis (P25, P50, P75, P90, P95 e máximo, em horas) usam só anúncios OBSERVADOS com data válida e não futura; anúncios observados sem data ou com data futura são contados à parte. `within_freshness`/`outside_freshness` usam o parâmetro global `freshnessDays` vigente (gravado em `freshness_days_used`). Fonte sem anúncios gera linha com zeros e valores nulos. O dia é o `current_date` do banco, o mesmo do retrato de agregados, e o agendamento é por intervalo de 24 h: reexecuções no mesmo dia apenas atualizam (UPSERT).

**Limitações estatísticas — como NÃO ler:**
- Em fonte `full`, a idade é limitada por construção (depois de `missed_runs_threshold` coletas completas o anúncio vira `not_seen`): a distribuição de idade pouco informa. Em fonte de amostragem a idade alta é ambígua: pode ser anúncio ainda ativo que a amostra não revisitou, ou anúncio que saiu. O S0 não consegue distinguir isso (exigiria verdade externa).
- Só consideram anúncios observados (viés de sobrevivência); sempre por fonte (misturar fontes esconde diferenças).
- O intervalo mínimo é o intervalo de agendamento (registrado por execução); em feed de arquivo o intervalo mede a cadência de envio, não o comportamento do mercado.
- Anúncio republicado na mesma fonte com outro `external_id` aparece como um que sumiu e outro que nasceu (o agrupamento de duplicatas só atua entre fontes diferentes).
- Mudanças de quilometragem ou cidade trocam a impressão digital (preço não); não há coluna de URL, então não é possível reverificar um anúncio.
- Os intervalos usam o relógio da aplicação contra o do banco: desvio entre eles pode gerar intervalos negativos (contados à parte).
- No início da operação todos os anúncios têm a mesma data de primeira observação; as séries só começam na implantação e não são recuperáveis para trás.
- "Fonte com dados insuficientes" usa apenas mínimos lógicos (nenhuma execução; nenhuma bem-sucedida; menos de duas bem-sucedidas, que é o mínimo para comparar; nenhum anúncio observado; fonte de amostragem). Não há limiar numérico inventado.
- Não usar estas faixas para criar janelas de expiração, regras comerciais ou ajustes de confiança sem decisão explícita e evidência do piloto.

**Isolamento de falhas:** a telemetria nunca derruba a coleta. A gravação das métricas é feita depois do desfecho da coleta, fora de qualquer transação dela, com dupla proteção; falha vira log e a coleta segue válida. O coletor mantém memória O(1) (16 contadores) e nunca retém anúncios.

### Radar de Mercado (referência temporal dos feeds CSV — S0.1)
**Dois tempos distintos, nunca misturados.** `last_seen_at` e `first_seen_at` continuam significando **recebimento** (quando o sistema viu); `source_as_of` e `first_source_as_of` são a **referência declarada pela fonte** (`as_of` do arquivo). Nada disso muda elegibilidade, `confidenceOf`, indicadores, oportunidades, alertas ou a telemetria S0: nesta etapa os campos novos só são **gravados**, nenhuma regra os lê.
- **`as_of` continua opcional.** Sem ele: `uploads.as_of = NULL`, `regressive = false`, `prior_reference = NULL`, `runs.source_as_of = NULL` e nenhum campo F do anúncio é preenchido ou alterado. A data **nunca** é inferida de `now()`, `ingested_at` ou `last_seen_at`; nenhum anúncio histórico é preenchido retroativamente. As validações de formato, futuro e antiguidade (`freshnessDays`) permanecem como eram.
- **Campos do anúncio (F):** `source_as_of = GREATEST(source_as_of, referência)` (monotônico, atômico no SQL; nunca regride) e `first_source_as_of = COALESCE(first_source_as_of, referência)` (a **primeira referência conhecida**, imutável depois de preenchida; **não** é a menor data cronológica). Só avançam para observações **disponíveis**. Gravar F não é "mudança": não altera `updated_at`, `market_listing_changes` nem contadores.
- **Marca d'água de sucesso da fonte** = `MAX(market_ingestion_runs.source_as_of)` entre execuções `succeeded` (a **maior**, não a concluída mais recentemente). `failed`, `partial`, `stale` e `running` nunca entram. **Upload regressivo:** `as_of` menor que a marca d'água é **aceito**, gravado com `regressive = true` e `prior_reference` = a marca vigente, e registrado na auditoria (`market.feed_uploaded`). `as_of` igual ou maior não é regressivo. O `as_of` do upload é preservado como trilha de auditoria e a referência do anúncio nunca regride por causa dele.
- **Referência observada no anúncio × marca d'água de execução bem-sucedida.** O F do anúncio é a maior referência declarada por qualquer arquivo em que ele foi visto, **inclusive** uma execução que falhou depois (o lote é transacional: lotes confirmados ficam, o lote que falha não deixa nada). A marca d'água só considera execuções integralmente bem-sucedidas. Exemplo: marca d'água 18; uma execução com referência 20 falha na página 3 → anúncios das páginas 1–2 ficam com F = 20, a marca d'água continua 18, e um upload com referência 19 **não** é regressivo.
- **Vínculo upload → execução.** O `as_of` da execução vem **exclusivamente** do registro do upload reivindicado (`runs.feed_upload_id`, `runs.source_as_of`); `uploads.run_id` aponta a tentativa mais recente e cada retry cria uma nova execução para o **mesmo** upload e a mesma referência. Se o upload foi substituído antes da reivindicação, nada é criado.
- **Serialização por fonte (HTTP 409).** Upload e reivindicação da execução tomam o mesmo bloqueio `SELECT … FOR NO KEY UPDATE` na linha de `market_sources` (exige READ COMMITTED, o padrão), então não há janela entre verificar "sem coleta ativa" e inserir a execução. Com uma execução `running` na fonte, o upload recebe **409** ("Há uma coleta em andamento para esta fonte…") sem gravar nada (nem upload, nem substituição, nem auditoria, nem job). `dryRun` não é bloqueado. O índice parcial `market_runs_one_running_uq` segue como segunda defesa.
- **Substituição de pendentes** continua pela ordem de **recebimento**, independentemente do `as_of`: um arquivo mais novo, mas com `as_of` mais antigo, substitui o pendente (o `as_of` do substituído fica preservado).
- **Impacto de execução órfã.** Se o worker morrer com a execução `running`, uploads dessa fonte recebem 409 até que ela seja marcada `failed/stale`. Essa marcação ocorre no início da **próxima reivindicação** e só vale para execuções com mais de 60 min; o upload **não** a limpa. Procedimento atual: ver "Execução órfã" em [DEPLOYMENT.md](DEPLOYMENT.md) (reiniciar o worker **não** basta antes de 60 min). Com a S0.2 (especificada, não implementada; aguarda revisão independente), a liberação passará a ocorrer pela perda de posse do job (~3 min), mantendo a regra de 60 min só para execuções sem job.
- **Lacunas conhecidas (não corrigidas nesta etapa):** (1) fontes de arquivo **não têm agendamento**: cada envio dispara o próprio job (`dedupKey = market.ingest:<fonte>:upload`); se o job do upload anterior ainda estiver ativo, o job do novo é descartado pela deduplicação e o upload fica `ready` sem ser coletado até haver novo envio ou execução manual. Com o 409, o envio novo deixou de ser aceito enquanto há execução `running`; restam as duas janelas descritas na regra 13 da S0.2 (v3.5.8): entre a escolha do upload anterior e a sua reivindicação, e entre o fim da execução do anterior (com sucesso ou com falha) e o término do job. (2) Janela de finalização: entre a execução terminar com sucesso e `ingestPartnerFeed` marcar o upload como `ingested`, não há execução `running`; um upload novo pode entrar nesse intervalo e marcar o anterior como `superseded`, e o status final volta a `ingested` (efeito apenas de rótulo; F e a marca d'água não são afetados). (3) `confidenceOf` continua usando o recebimento (`last_seen_at`); quando passar a usar a referência da fonte será uma PR independente. (4) `first_seen_at` de CSV continua sendo "primeira ingestão".

### Jobs e worker: posse, tentativas e backoff (S0.2 v3.5.9 — NÃO IMPLEMENTADO)
Regras para os PRs 2 a 6 da S0.2. O desenho de segurança foi aprovado com ressalvas na auditoria independente da v3.4; as regras 10 a 12 são da v3.5 (ajustadas até a v3.5.4) e a regra 13 é da v3.5.3 (escopo declarado na v3.5.4, formulação revista na v3.5.6); a especificação v3.5.9 aguarda conferência direcionada. **Hoje vale o comportamento descrito em [SYSTEM_ARCHITECTURE.md](SYSTEM_ARCHITECTURE.md#jobs-e-worker)**; o desenho completo está na seção S0.2 do mesmo documento.

1. **Posse do job** é o `lease_token` gerado a cada reivindicação; **posse da run** é a run `running` vinculada ao caminho de execução. Uma não substitui a outra.
2. **Dois caminhos de execução:** coleta executada pelo worker (**caminho J**) cria a run com `job_id` e `job_lease_token` não nulos e é protegida pelo token; execução direta ou legada sem job (**caminho D**: testes, código anterior à S0.2) cria a run com esses campos nulos, protegida pelo lock da run e pela unicidade de run ativa por fonte, sem token. Em produção, o worker usa sempre o caminho J.
3. **Só o dono altera o job:** heartbeat, conclusão, falha e liberação exigem `lease_token` e `status='running'` iguais; sem posse, nada muda e nada é lançado. **Toda operação que revoga a posse** (altera `status` ou `lease_token`) **adquire `FOR UPDATE` na linha do job, filtrando pelo token esperado**: conclusão, falha e liberação **esperam** um lote aberto do próprio dono; recuperação e claim **pulam** a linha (`SKIP LOCKED`). Se o token não confere (o job já é de outro worker), a operação termina com 0 linhas, sem esperar e sem repetir; se esperar além de 5 s (`55P03`), tenta no máximo 3 vezes e depois desiste: o heartbeat é parado, o lease vence e a recuperação devolve o job a `queued` ou o marca `dead` se as tentativas acabaram, **mesmo que o trabalho de negócio já tenha sido confirmado**; conclusão do trabalho não é conclusão do job. No caso `queued`, a nova tentativa só reexecuta normalmente se nenhuma tentativa anterior tiver confirmado a finalização; se uma tiver confirmado, vale a regra 13 (não repetir a execução confirmada; solução pendente antes dos PRs 3 e 4). Coletas posteriores por outros jobs continuam legítimas. O heartbeat não revoga.
4. **Alterar manualmente `status` ou `lease_token` de um job `running` é proibido.** Com a migration 015 (aprovada para o PR 2) um `UPDATE` desse tipo passa a esperar o lote aberto em vez de revogar a posse com ele aberto, mas a proibição continua: o índice é a segunda camada, não autorização para intervir. O `SELECT … FOR UPDATE` explícito segue obrigatório em toda revogação feita pelo código.
5. **Uma run só sai de `running` sob lock** da sua linha (CAS na finalização; `FOR UPDATE` na liberação). Um lote aberto (`FOR SHARE` na run) faz qualquer finalização, liberação ou limpeza esperar.
6. **Validade do lease nas gravações da coleta (caminho J):** a criação da run (TX1) e cada lote (TX2) exigem as duas posses **e** o lease no prazo; a finalização (TX3), o encerramento no SIGTERM e as métricas exigem as duas posses (token e linha do job fixada), **sem** conferir o prazo, porque ninguém pode assumir enquanto a linha do job está fixada. Tudo é verificado dentro da própria transação que grava.
7. **Finalização atômica:** status final da run, upload `ingested`/`failed`, exclusão das linhas brutas e ausências na **mesma transação**. A marca d'água de sucesso só avança por uma run que concluiu por inteiro. `ingested_at` continua sendo gravado só em upload `ingested`.
   **Classificação dos desfechos (como hoje, mais os novos):** resultados de negócio não `succeeded` (`all_rejected`, `empty_response`, `page_limit`, `rate_limited`) marcam o upload `failed` e apagam as linhas brutas. **Exceções** (`error`, `unavailable` e, planejado para o PR 4, `timeout` para prazo esgotado), **abort**, **`shutdown`** e **`lease_lost`** marcam só a run (`failed`), deixam o upload **`ready`** e preservam as linhas brutas para a nova tentativa; o abort e o `shutdown` não passam pelo tratamento genérico de falha.
8. **Upload que deixou de ser elegível** (substituído ou já processado) quando a coleta tenta reivindicá-lo: **nenhuma run é criada**; a limpeza de runs órfãs/legadas da fonte feita na mesma transação **é confirmada**, como hoje; a coleta termina como "nada a coletar".
9. **Limpeza legada de 60 min (`stale`) vale só para runs sem job** (caminho D). Uma coleta do caminho J nunca é encerrada pela idade, qualquer que seja a duração; só pela perda de posse do dono.
10. **Novas tentativas em erros transitórios são limitadas por unidade** (cada lote, a finalização, o fechamento por falha e cada revogação): lote, finalização e fechamento têm até 3 novas tentativas cada (4 execuções), somando deadlock e timeout de lock; revogações têm 3 execuções no total. Falhas de uma unidade não consomem o limite de outra. Esgotado o limite, a coleta é fechada como falha (upload continua pendente, linhas brutas preservadas) e o job segue a política de falha, que também é limitada (`max_attempts`). Prazo esgotado não gera nova tentativa da transação de lote ou de finalização e será registrado com o código `timeout` (planejado para o PR 4; não existe hoje). O mesmo upload falhando por prazo em tentativas seguidas é um **sinal** para o operador analisar (pode ser volume, carga transitória ou cancelamento manual), não uma conclusão automática; a detecção automática é do PR 6, e a repetição nunca passa de `max_attempts`; nenhuma nova tentativa altera job ou run de outro dono. Resultado incerto de uma gravação é resolvido relendo o próprio registro, nunca repetindo às cegas.
11. **Trabalho confirmado ≠ job concluído (reconciliação).** Uma coleta cuja finalização confirmou o resultado de negócio (concluída, parcial por limite ou recusada por regra de negócio) está registrada na execução, mesmo que o job termine `dead`. Esse caso é **reconciliado** (planejado para o PR 6): identificado pela execução e pela tentativa, classificado e resolvido pelo operador da plataforma, que **encerra** (trabalho confirmado), **reexecuta** (sempre por um job novo, pela ação administrativa existente, nunca reanimando o `dead`) ou **encaminha para análise**. A reconciliação nunca altera jobs, execuções nem uploads, e cada resolução fica registrada com autor e data.
12. **Retenção da evidência:** um job `dead` com execução de trabalho confirmado **não é apagado** pela limpeza de 14 dias enquanto não houver registro de reconciliação dele (guarda no PR 4; registro no PR 6, criado a cada limpeza diária, sem condição de idade). Execuções nunca são apagadas pela aplicação. Reverter o código da guarda, a tabela de registros ou, depois do PR 4, as migrations 014 e 013 apaga evidência e só é feito depois de exportá-la (DEPLOYMENT, "Reverter"); não há reimportação.
13. **Trabalho confirmado não é refeito (v3.5.3; escopo declarado na v3.5.4; formulação revista na v3.5.6; solução pendente antes dos PRs 3 e 4):** depois que a finalização de uma coleta confirmou o resultado, **essa execução confirmada** não pode ser executada de novo como se não tivesse ocorrido, nem pelo encerramento do worker nem pela recuperação do job. **Continuam legítimas:** coletas agendadas, `:manual`, `:upload` e `:retry`, reexecuções pedidas pelo operador como execução nova e qualquer coleta posterior da mesma fonte; uma nova coleta legítima deve continuar possível sem ser confundida com a repetição da execução confirmada. Uma repetição indevida de fonte não arquivo duplicaria o processamento e, **só** se for uma coleta completa de fonte com cobertura total e não terminar como `all_rejected` ou `empty_response`, somaria uma ausência a **todos** os anúncios não vistos nela, antecipando em uma coleta a marcação como não visto de cada um deles (de imediato para os que já estavam a um passo do limite) (SYSTEM_ARCHITECTURE §5.1). A regra também não pode deixar sem processamento um upload legítimo mais novo que ainda não foi processado (requisito da decisão, v3.5.5). **Ressalvas (v3.5.6):** a descrição "o mesmo job, depois da tentativa confirmada", usada até a v3.5.5, é provisória e insuficiente: tentativa, job, upload associado e execução confirmada são coisas diferentes. **Já definido:** numa fonte que não é de arquivo, uma coleta feita por tentativa posterior do mesmo job depois da finalização confirmada é repetição. **Pendente (decisão):** o mecanismo para reconhecer e impedir essa repetição e, em fonte de arquivo, a fronteira com um upload mais novo. **Nunca bloqueado pela regra:** coleta por job novo e processamento de um upload mais novo ainda não processado (v3.5.9). Hoje esse upload mais novo já pode ficar sem processamento mesmo sem a regra (v3.5.7): com um job de envio ativo da fonte, o job do upload mais novo é descartado pela deduplicação, e o upload fica sem processamento quando, **antes da chegada do mais novo**, o job ativo (1) já escolheu o upload anterior sem chegar a reivindicá-lo, ou (2) já fechou a coleta do upload anterior com um **resultado de negócio**, isto é, concluída, parcial por limite de páginas ou recusada por regra de negócio (todos os itens rejeitados ou resposta vazia) (o fim parcial por limite de taxa da fonte não ocorre hoje em fonte de arquivo, porque nenhum adaptador o sinaliza; se ocorresse, o job de continuação que ele enfileira escolheria o upload pendente mais recente), ou (3) já a fechou como **falha por exceção** (erro ou fonte indisponível), e **depois** termina sem processar o mais novo: em (1), a reivindicação não ocorre e o job termina "nada a coletar" e é concluído; em (2), o upload anterior fica processado ou recusado e o job é concluído normalmente, mesmo quando o resultado foi parcial ou recusado; em (3), o upload anterior continua pendente até ser substituído, e o job termina `dead` se era a última tentativa (numa tentativa anterior à última, volta a `queued` com backoff, a tentativa seguinte escolhe o mais novo e nada se perde) (v3.5.9, SF-02). A deduplicação descarta o job do mais novo porque, quando ele chega, o job ativo ainda está `queued` ou `running` (v3.5.8, S9-03). A correção da deduplicação está **prevista** no PR 5 da S0.2 (não iniciado); hoje nenhum mecanismo processa esse upload automaticamente nesses casos, e esta regra não cria um. Se, quando e por qual mecanismo ele será processado depois de uma finalização confirmada é decisão pendente, assim como o caso em que ele falha numa tentativa posterior e o job tem mais uma tentativa (SYSTEM_ARCHITECTURE §5.1, cenários).

**Tentativas e backoff** (`attempts` continua sendo incrementado no claim; backoff = `min(30 × 2^(attempts−1), 21600)` s, calculado a partir da linha; dead-letter quando `attempts ≥ max_attempts`):
| Situação | Tentativa | Backoff | Resultado | Decisão |
|---|---|---|---|---|
| Falha do handler (exceção) | consumida | sim (como hoje) | `queued` ou `dead` | mantida |
| Worker morto ou lease expirado (recuperação) | consumida | **sim (novo; hoje é imediato)** | `queued` ou `dead` | P1 |
| Encerramento graceful (SIGTERM) | **devolvida** (`attempts − 1`) | não | `queued` | P2 |
| Banco indisponível no claim | não há claim | — | inalterado | — |
| Banco indisponível durante a execução | consumida (o lease vence e a recuperação conta) | sim | `queued` ou `dead` | P1 |
| Limite atingido | — | — | `dead` com `finished_at` | mantida |

**Códigos de erro da run:** `lease_lost` (novo, P7) = run do caminho J liberada porque o dono perdeu a posse; `stale` permanece **somente** para runs do caminho D (`job_id` nulo) pela regra de 60 min; `shutdown` = run fechada pelo próprio dono no encerramento graceful. A telemetria S0 agrega por `error_code` e passa a mostrar os novos baldes sem mudança de consulta. **Cada código tem um único autor** (v3.5): a finalização grava `succeeded`, `page_limit`, `rate_limited`, `all_rejected` e `empty_response`; o fechamento por falha grava `error`, `unavailable`, `timeout` (prazo esgotado: `statement_timeout` ou prazo total do lote; v3.5.1), `lease_lost` e `shutdown`; a liberação de órfã grava `lease_lost`; a limpeza legada grava `stale` (SYSTEM_ARCHITECTURE §3.5).

**Idempotência (P9):** `market.aggregate`, `market.freshness_snapshot`, `market.alerts`, `credits.monthly_grant`, `jobs.cleanup` e `market.sync_schedules` não recebem fence de recurso porque já são idempotentes (UPSERT, `ON CONFLICT`, chave de idempotência). **Todo handler novo com efeito não idempotente precisa de fence no próprio recurso**; o fence na linha do job não basta.

**Réplicas:** a regra operacional continua **uma única réplica do worker** até os PRs 2 a 6 estarem integrados e a homologação com 2+ réplicas ser executada com autorização.

### Radar de Mercado (feeds de parceiros)
- A camada é aberta a qualquer parceiro: o que muda entre parceiros é só o mapeamento de colunas, cadastrado no admin. Todos passam pela mesma trava de termos, normalização, deduplicação e regras de confiabilidade das demais fontes.
- Cada arquivo é um retrato COMPLETO do estoque do parceiro. Anúncios ausentes deixam de ser "observados" só após o número configurado de coletas completas seguidas; isso nunca é tratado como venda.
- Valores não confiáveis não são adivinhados: preço, quilometragem, anos ou categoria inválidos descartam a linha (com o motivo); UF inválida vira "sem estado"; combustível/câmbio desconhecidos ficam vazios; tipo de vendedor desconhecido vira "não informado".
- Um arquivo é processado uma única vez; arquivo com mais dias que `freshnessDays` é recusado para que dado antigo não seja exibido como atual.

### Radar de Mercado (radar do estoque)
- Compara o preço ANUNCIADO do estoque publicado/reservado da loja com a faixa observada (P25–P75) do mesmo modelo e ano-modelo; sem amostra mínima no ano, usa o modelo inteiro; sem amostra suficiente, não compara.
- Anúncios da própria loja ficam fora da base de comparação. A comparação é nacional.
- Linguagem neutra: "abaixo/dentro/acima da faixa observada", nunca "barato" ou "caro demais". Sugestão de revisão só para anúncio acima da faixa há `stockStaleDays` ou mais. Nenhum preço é alterado automaticamente.
- Lacunas de estoque usam interesse agregado com k-anonimato (`privacyMinUsers`) e não representam procura do mercado nem vendas.

### Radar de Mercado (análise aprofundada e exportação)
- **Análise** = relatório de UM modelo (opcionalmente UF e ano-modelo), gerado a pedido e **salvo como retrato**: reabrir não cobra e não muda os números. Cada pedido novo é uma nova análise.
- **Sem amostra suficiente, não há análise nem cobrança** (422 com a contagem e o mínimo). O crédito só é consumido após essa verificação; se a geração falhar depois, a cobrança é estornada.
- **Cobrança só por pedido novo e uma vez por chave de idempotência** (duplo clique, retry ou recarregar não cobra de novo). **Exportação:** cobra uma única vez por análise; novo download é grátis.
- Conteúdo: faixa de preço, ano-modelo, região, quilometragem (só com amostra por faixa), distribuição, evolução (apenas retratos reais), variação, interesse na plataforma (k-anonimato), oportunidades (contagem), conclusões e **limitações explícitas**. Preço anunciado ≠ negociado; **permanência observada ≠ tempo de venda**; anúncio que some ≠ venda; preço baixo ≠ fraude.
- Tudo agregado: nenhuma loja, vendedor, comprador ou identificador de anúncio entra no resultado ou no CSV.
- Modo atual dos créditos: ilimitado (só registra o uso). Radar geral, oportunidades e alertas continuam gratuitos.

### Créditos (política)
- **Nenhum preço, limite ou modo no código.** Tudo vem de `credit_settings`, `credit_actions` e `credit_plan_grants`, editáveis pelo admin da plataforma (auditado). O código só define o catálogo de ações (código + rótulo): hoje `radar.deep_analysis` e `radar.export`.
- **Modo `unlimited` (padrão, fase de validação):** o uso nunca é cobrado nem bloqueado; cada uso grava um lançamento `metered` (valor 0) com o custo que teria (`would_cost`). O relatório `/admin/credits/usage` mostra o consumo real (usos, lojas, mediana/P90 por loja) para calibrar custos e concessões antes de cobrar.
- **Modo `enforced`:** a ação debita o saldo; sem saldo = 402 `insufficient_credits`. Ação com custo 0 só registra. Ação **desabilitada** é recusada (403) em qualquer modo.
- **Troca de modo ou de valores = só configuração**, sem deploy nem migration. Trocar para `enforced` pede confirmação na tela e fica na auditoria.
- **Integridade:** saldo nunca negativo; débito/estorno/ajuste sob bloqueio da carteira (sem corrida); idempotência por chave (repetir não cobra de novo); estorno único por débito; `withCredits` estorna se a ação falha; extrato nunca é alterado, só acrescido.
- **Concessão por período de assinatura:** créditos do plano (ou concessão padrão da política) uma vez por período de assinatura **ativa ou em teste**; renovação concede de novo; reexecução não duplica (chave `monthly:<assinatura>:<início do período>`). Assinatura cancelada ou em atraso não concede. Padrão atual: 0 (sem concessão).
- **Independente de créditos de fornecedor** e **não cobra o Radar geral** (visão geral, comparativo, regiões, oportunidades, alertas seguem gratuitos).
- **Pendente de decisão comercial** (não existe no código por design): preços por ação, concessão por plano, expiração/rollover de saldo, venda de créditos avulsos.

### IA

Só sugere (resumo, intenção, objeções, próximos passos, respostas, classificação de lead, ranqueamento do feed). `autoSend: false`. Toda saída do provedor `rules` deriva dos dados recebidos.
