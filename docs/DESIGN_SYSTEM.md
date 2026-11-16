# Design System

Fonte dos tokens: `apps/web/src/styles/tokens.css`. Estilos de componentes: `base.css` (compartilhado), `buyer.css`, `seller.css`, `admin.css`.

## Marca

- **Nome:** TRATO FEITO.
- **Logotipo:** monograma "TF" branco, com seta à direita, sobre azul-marinho (`#0A3B82`). Arquivos em `apps/web/src/assets/` (`tf-icon.png`, `tf-mark-white.png`) e ícones PWA em `apps/web/public/` (`favicon.png`, `icon-32/64/192/512.png`).
- **PWA:** `manifest.webmanifest` com `theme_color` e `background_color` `#0A3B82`, `display: standalone`.
- Não distorcer, recolorir nem aplicar efeitos ao monograma; usar a versão branca sobre fundo azul.

## Cores

| Token | Valor | Uso |
|---|---|---|
| `--navy` | `#0a3b82` | Cor institucional, botão primário, links |
| `--navy-900` / `--navy-800` / `--navy-600` / `--navy-500` | `#06265a` / `#082f70` / `#1c4f9b` / `#3a66ad` | Hover, foco, barras escuras |
| `--navy-200` / `--navy-100` / `--navy-50` | `#b9cbe8` / `#dce6f5` / `#f0f4fb` | Superfícies tonais, chips, hover |
| `--green` / `--green-700` / `--green-50` | `#14a06a` / `#0d7a50` / `#e5f6ee` | Sucesso, venda concluída, ação positiva |
| `--red` / `--red-700` / `--red-50` | `#d83a3a` / `#b32626` / `#fdecec` | Erro, perda, contadores não lidos |
| `--amber` / `--amber-50` | `#d98b0b` / `#fdf2d9` | Alertas e avisos |
| `--ink` / `--ink-2` / `--ink-3` | `#0f1b33` / `#4a5873` / `#8592a8` | Texto primário/secundário/terciário |
| `--line` / `--bg` / `--surface` | `#e2e8f1` / `#f4f6fb` / `#ffffff` | Bordas, fundo, cartões |

Azul-marinho = base; branco = superfícies e elementos; vermelho e verde = identidade e semântica (nunca como cor dominante de tela).

## Tipografia, raios e sombras

- Fonte: `Inter`, com *fallback* para `system-ui`. Corpo 15 px / 1,45. H1 24 px/800, H2 19 px/700, H3 16 px/700, espaçamento −0,01em.
- Raios: `--r-sm 8px`, `--r 14px`, `--r-lg 20px` (botões 12 px, chips/badges pílula).
- Sombras: `--shadow-1` (cartões), `--shadow-2` (elevados/modais).
- Movimento: `--ease cubic-bezier(.2,.7,.2,1)`; transições curtas (≈ .12–.15 s); `prefers-reduced-motion` desliga animações.

## Componentes base (classes em `base.css`)

`.btn` (+ `-primary`, `-green`, `-red`, `-ghost`, `-sm`, `-block`, `-icon`) · `.field/.input/.select/.textarea` (altura mínima 46 px) · `.check` · `.alert` (+ `.ok`, `.info`) · `.card` · `.badge` (`.b-green/.b-red/.b-amber/.b-gray/.b-solid`) · `.chip(.on)` · `.avatar` · `.dot` (contador) · `.modal/.overlay` · `.toasts` · `.tabbar` (mobile) / `.top-nav` (desktop) · `.vgrid` (grade de veículos) · `.kpis` · `.grid-2` · `.thread` (chat) · Kanban (`.kcol`). Em React: `components/ui.tsx`, `components/vehicle.tsx`, `components/Icon.tsx` (ícones vetoriais 2D).

Alvos de toque ≥ 44 px (botões) e foco visível (`:focus-visible` 3 px).

## Indicadores de mercado (`components/Indicator.tsx`)
Todo número do Radar usa `PriceBand` (faixa P25–P75, mediana e marcador do preço informado), `IndicatorMeta` (confiabilidade, **fonte, período, região e amostra** sempre visíveis), `Variation` e `Demand`. Amostra insuficiente vira um bloco tracejado com a barra "X de N anúncios necessários": nunca um número estimado.

## Dois ambientes, uma identidade

| | Comprador | Lojista | Admin |
|---|---|---|---|
| Layout | `BuyerLayout` | `SellerLayout` | `AdminLayout` |
| Estilo | Leve, visual, orientado a imagens (cards grandes, swipe) | Funcional: KPIs, tabelas, gráficos, filtros, Kanban | Utilitário/denso |
| Navegação (mobile) | Início · Explorar · Favoritos · Conversas · Perfil | Dashboard · Estoque · Leads · Pipeline · Conversas · Mais (Equipe, Relatórios, Indicadores, Assinatura, Configurações) | Visão geral, Usuários, Lojas, Anúncios, Planos, Assinaturas, Denúncias, Auditoria |
| Desktop | Barra superior | Barra superior | Barra superior |

Todos compartilham tokens, botões, formulários e ícones.

## Responsividade

Mobile first. Breakpoints usados no CSS:

| Largura | Efeito |
|---|---|
| base (< 560) | 1 coluna; `tabbar` inferior |
| ≥ 560 px | grade de veículos em 2 colunas |
| ≥ 640 px | formulários em 2–3 colunas; modais centralizados |
| ≥ 700 px | KPIs em 4 colunas; hero em linha |
| ≥ 900 px | `tabbar` some, barra superior; filtros em painel lateral; chat em 2 painéis; detalhe do veículo em 2 colunas; grade em 3 |
| ≥ 1100 px | formulário de veículo com painel lateral fixo |
| ≥ 1200–1280 px | Kanban com colunas de 264 px; grade em 4 |

Larguras de verificação exigidas: **375, 390, 414, 768, 1280, 1440, 1920 px**. Proibido: elementos cortados, scroll horizontal indevido, botões inacessíveis, sobreposição, texto ilegível. (A verificação automatizada em múltiplas larguras está na Fase 6 — ver [TEST_STRATEGY.md](TEST_STRATEGY.md).)

## Acessibilidade

Rótulos em campos, `aria-invalid` em erro, foco visível, classe `.sr` para texto de leitor de tela, contraste do texto `--ink` sobre `--surface`. Auditoria de contraste completa e navegação por teclado nos fluxos principais ainda não foram feitas.
