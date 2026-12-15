<p align="center"><img src="apps/web/public/icon-192.png" alt="Trato Feito" width="96"></p>

# Trato Feito

## English summary

**TratoFeito is a B2B2C automotive ecosystem** with two sides in one product: a **marketplace for car buyers** (feed, swipe, search, favorites, comparison and chat) and a **cockpit for used-car dealers** (inventory, leads, Kanban pipeline, conversations with assistive AI, team, reports and subscription), plus a platform administration panel. A single account can act as both buyer and dealer, switching environments without a new login.

**How it works:** buyers discover and compare cars and talk to dealers in the marketplace, while dealers run their commercial operation — stock, leads and conversations — from the cockpit, with AI assisting the team rather than deciding for it.

**Current status:** the API, front-end, end-to-end and load-testing phases are complete in code; external homologations and remaining owner decisions are tracked in the development roadmap.

**Stack:** TypeScript, Node 20+/Express, PostgreSQL, React + Vite (mobile-first SPA), Zod, Pino, Vitest.

The rest of this README is in Portuguese.

Ecossistema automotivo B2B2C: **marketplace para compradores** (feed, swipe, busca, favoritos, comparação, chat) e **cockpit para lojistas** (estoque, leads, pipeline Kanban, conversas com IA assistiva, equipe, relatórios, assinatura), mais um painel de **administração da plataforma**. Uma única conta pode ser compradora e lojista, alternando de ambiente sem novo login.

## Status
**Em produção — 4 lojas usando e pagando** — S0.2 e Fase 6 (testes de API, do front, E2E e carga) concluídas no código; o que ainda falta (homologações externas e decisões do responsável) está em [docs/DEVELOPMENT_ROADMAP.md](docs/DEVELOPMENT_ROADMAP.md).

## Stack
TypeScript · Node 20+/Express · PostgreSQL · React + Vite (SPA mobile first) · Zod · Pino · Vitest.

## Começando
```bash
cp .env.example .env          # ajuste DATABASE_URL e gere um JWT_SECRET
npm install
npm run migrate               # cria/atualiza o schema
npm run seed                  # SOMENTE dev: dados DEMO identificados
npm run dev:api               # http://localhost:4000
npm run dev:web               # http://localhost:5173
```

Contas demo (senha `Demo@12345`): `dono.rio@demo.tratofeito.dev` (proprietário), `gerente.rio@…`, `vendedor.rio@…`, `admin@demo.tratofeito.dev` (plataforma).

## Comandos
| | |
|---|---|
| `npm test` | testes de API (banco `TEST_DATABASE_URL`, recriado a cada execução) |
| `npm run typecheck` | TypeScript em api e web |
| `npm run build` | build de produção |
| `node scripts/responsive-smoke.cjs` | smoke de responsividade (requer Playwright e a stack rodando) |

## Estrutura

- `apps/` — aplicações (API e web)
- `docs/` — documentação do produto e da engenharia
- `scripts/` — scripts utilitários

## Documentação
[Visão](docs/VISION.md) · [Requisitos](docs/PRODUCT_REQUIREMENTS.md) · [Arquitetura](docs/SYSTEM_ARCHITECTURE.md) · [Banco de dados](docs/DATABASE_SCHEMA.md) · [Regras de negócio](docs/BUSINESS_RULES.md) · [API](docs/API_DOCUMENTATION.md) · [Segurança](docs/SECURITY.md) · [Design system](docs/DESIGN_SYSTEM.md) · [Roadmap](docs/DEVELOPMENT_ROADMAP.md) · [Testes](docs/TEST_STRATEGY.md) · [Deploy](docs/DEPLOYMENT.md) · [Changelog](docs/CHANGELOG.md) · [Contribuição](CONTRIBUTING.md)

Índice completo: [docs/README.md](docs/README.md).
