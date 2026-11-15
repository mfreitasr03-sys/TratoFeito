# Requisitos de Produto

Legenda de status: ✅ implementado na API (com teste) · 🟡 implementado parcialmente · 🔜 roadmap (não existe ainda).
O status do **front-end** está em [DEVELOPMENT_ROADMAP.md](DEVELOPMENT_ROADMAP.md) — esta tabela cobre o que a API já entrega.

## Comprador (B2C)

| Requisito | Status | Onde |
|---|---|---|
| Cadastro, login, perfil e preferências | ✅ | `auth`, `me` (`PATCH /me`, avatar) |
| Feed personalizado com motivos explicáveis | ✅ | `GET /market/feed?mode=feed` (`ai.rankVehicles`) |
| Descoberta estilo swipe (like/pass) | ✅ | `GET /market/feed?mode=swipe`, `POST /me/swipes` |
| Busca e filtros combináveis + ordenação | ✅ | `GET /market/vehicles` (categoria, marca, modelo, ano, preço, km, combustível, câmbio, cidade/UF, loja, características) |
| Favoritos com aviso de mudança de preço/disponibilidade | ✅ | `/me/favorites`, notificações |
| Comparação lado a lado (2–4 veículos) | ✅ | `GET /market/compare?ids=` |
| Histórico de interesses | ✅ | `GET /me/history` |
| Compartilhar anúncio (registra evento) | ✅ | `POST /market/vehicles/:id/share` |
| Solicitar contato → cria lead + conversa | ✅ | `POST /market/vehicles/:id/contact` |
| Chat com lojistas, não lidas, tempo real | ✅ | `/chat/*`, `GET /stream` (SSE) |
| Acompanhar lojas (com opção de compartilhar perfil) | ✅ | `/me/following` |
| Denunciar anúncio | ✅ | `POST /market/reports` |
| Exportar e excluir dados (LGPD) | ✅ | `GET /me/export`, `DELETE /me` |
| Notificações in-app | ✅ | `/me/notifications` |
| Verificação do comprador (Face ID/CPF) | 🔜 | não existe |

## Lojista (B2B)

| Requisito | Status | Onde |
|---|---|---|
| Criar empresa + loja (usuário vira proprietário) | ✅ | `POST /stores` |
| Estoque: criar/editar/arquivar/excluir, status, histórico | ✅ | `/inventory/vehicles*` |
| Upload, ordenação e foto principal (JPG/PNG/WebP até 8 MB) | ✅ | `/inventory/vehicles/:id/photos*` |
| Publicação exige ao menos 1 foto | ✅ | `changeStatus` |
| Dashboard e indicadores comerciais | ✅ | `/crm/dashboard`, `/crm/indicators` |
| Gestão de leads (origem, responsável, histórico) | ✅ | `/crm/leads*` |
| Pipeline Kanban com 7 etapas, motivo de perda, retorno agendado | ✅ | `/crm/pipeline`, `/crm/leads/:id/stage`, `/activities` |
| Chat comprador↔loja + assistência de IA (sugestão apenas) | ✅ | `/crm/conversations*` |
| Match comprador↔loja e seguidores (respeitando privacidade) | ✅ | `/crm/matches`, `/stores/current/followers` |
| Equipe: convites, papéis, atribuição | ✅ | `/stores/current/team*`, `/invitations/accept` |
| Relatórios filtráveis + exportação CSV | ✅ | `/crm/reports`, `/crm/reports/export.csv` |
| Assinatura e limites do plano, histórico de pagamentos | 🟡 | `/billing/*` — cobrança manual; **sem gateway** |
| Descrição de anúncio gerada por IA | 🟡 | `ai.generateListingDescription` existe na camada de IA; sem endpoint dedicado |
| Enriquecimento automático de anúncios via IA | 🔜 | arquitetura preparada (interface), sem implementação |

## Administração da plataforma

| Requisito | Status | Onde |
|---|---|---|
| Usuários, empresas/lojas (bloquear/suspender) | ✅ | `/admin/users`, `/admin/stores` |
| Moderação de anúncios | ✅ | `/admin/vehicles`, `/moderate` |
| Planos configuráveis (sem preço no código) | ✅ | `/admin/plans` |
| Assinaturas e confirmação manual de pagamento | ✅ | `/admin/subscriptions`, `/admin/payments/:id/mark-paid` |
| Denúncias | ✅ | `/admin/reports` |
| Auditoria e indicadores gerais | ✅ | `/admin/audit`, `/admin/overview` |

## Fora do escopo atual (roadmap)

Pagamentos reais (gateway), armazenamento S3/CDN, provedor de IA externo (LLM), push/e-mail, escala horizontal do tempo real (Redis), verificação de identidade do comprador, contratos gerados por IA.

## Critérios de aceite do produto

Definidos no prompt master e acompanhados em [DEVELOPMENT_ROADMAP.md](DEVELOPMENT_ROADMAP.md#critérios-de-aceite-do-produto).
