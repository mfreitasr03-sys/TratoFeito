# Trato Feito — Visão do Produto

## O que é

O **Trato Feito** é um ecossistema automotivo B2B2C que conecta **compradores** e **lojistas** de veículos (carros e motos) em uma única plataforma.

| Produto | Público | Proposta de valor |
|---|---|---|
| **Trato Feito Comprador (B2C)** | Pessoas que querem encontrar, comparar e negociar um veículo | Encontrar o veículo certo, com menos esforço e uma experiência inteligente de compra |
| **Trato Feito Lojista (B2B)** | Lojas, revendedores e suas equipes comerciais | Transformar anúncios e oportunidades em vendas, com CRM, IA assistiva e gestão comercial |
| **Administração da plataforma** | Equipe interna do Trato Feito | Moderar, governar planos e auditar a operação |

## Princípio arquitetural

Não são dois aplicativos isolados. É **um único ecossistema**:

- identidade e autenticação compartilhadas (uma conta, vários perfis);
- interfaces distintas por ambiente (comprador, lojista, administração);
- banco de dados e regras de negócio centralizados;
- troca de ambiente sem novo login — a mesma pessoa pode ser compradora e lojista.

## Identidade

- Nome oficial: **TRATO FEITO**.
- Logotipo: monograma **"TF"** em branco com seta à direita sobre azul-marinho.
- Base institucional azul-marinho, branco nas superfícies, vermelho e verde como acentos (detalhes em [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md)).

## Princípios de produto

1. **Nada simulado.** Dados de demonstração existem apenas em desenvolvimento e são identificados como DEMO.
2. **A IA assiste, não decide.** Nunca inventa dados de veículo e nunca envia mensagem em nome do vendedor.
3. **Privacidade desde a modelagem (LGPD).** O comprador controla o que a loja enxerga.
4. **Isolamento entre lojas.** Uma loja jamais acessa dados privados de outra.
5. **Mobile first.** Todo fluxo é pensado primeiro para celular.

## Horizonte

De um MVP validado com poucas lojas até uma operação nacional. O estado real de cada fase está em [DEVELOPMENT_ROADMAP.md](DEVELOPMENT_ROADMAP.md).
