# Segurança

Estado real da implementação e o que falta para produção.

## Autenticação e sessões

- **Senhas:** bcrypt (custo 11; custo 12 para o admin de bootstrap). Mínimo 8 caracteres (12 para o admin da plataforma).
- **Access token:** JWT HS256 com `sub`, validade `ACCESS_TOKEN_TTL_MINUTES` (padrão 30). A cada requisição o usuário é recarregado do banco: conta `blocked` ou excluída perde acesso imediatamente.
- **Refresh token:** 48 bytes aleatórios; no banco fica apenas o **hash SHA-256** (`sessions.refresh_hash`). Validade `REFRESH_TOKEN_TTL_DAYS` (padrão 30).
- **Rotação:** `POST /auth/refresh` revoga o token usado e emite novo par na mesma família de sessão (`sessions.family_id`, migration 020).
- **Detecção de reuso (C2, nº 38):** refresh revogado reapresentado fora da janela de tolerância multi-aba (`REFRESH_REUSE_GRACE_SECONDS`, padrão 30 s, teto 300 s no schema de ambiente) revoga **toda a família**, audita `user.refresh_reuse_detected` e responde 401. Dentro da janela é corrida entre abas: a cabeça da família rotaciona e nenhuma aba é deslogada (nº 39).
- **CSP da SPA (C1, nº 38):** meta `Content-Security-Policy` injetada no build (`script-src 'self'`, sem origem de script externa; exceções documentadas em `apps/web/src/lib/csp.ts`). Em produção, servir também como header é recomendado (cobre `frame-ancestors`, que meta ignora).
- **Reload não-destrutivo (nº 39):** erro transitório em `GET /me` ou no próprio refresh (5xx/rede/429) mantém sessão e tokens; só 401 com refresh recusado de forma definitiva limpa.
- **Logout** com qualquer token da família revoga as sessões ativas da família inteira, preservando o `revoked_at` histórico das linhas já rotacionadas (logout com token antigo não reabre a janela de tolerância do C2); **troca de senha** revoga todas.
- **Anti-enumeração:** o login compara hash mesmo sem usuário e devolve a mesma mensagem para e-mail inexistente e senha errada; falhas são auditadas (`user.login_failed`).
- **Administrador da plataforma:** não existe endpoint público para criá-lo; apenas `npm run bootstrap:admin` (variáveis de ambiente). `PLATFORM_ADMIN_*` não deve permanecer no ambiente após a criação.
- **Tempo real:** o stream SSE usa ticket de uso único (30 s); o JWT nunca vai em URL.

## Autorização (RBAC) e isolamento

| Camada | Mecanismo |
|---|---|
| Autenticado | `authenticate` / `optionalAuth` (`shared/auth.ts`) |
| Papel na loja | `requireStore(minRole)`: lê `X-Store-Id`, confirma `store_members` ativo e loja `active`, compara hierarquia `seller<manager<owner` |
| Plataforma | `requirePlatformAdmin` — **independente** de qualquer papel de loja (admin de loja ≠ admin da plataforma; testado) |
| Dados | Todo service B2B recebe `storeId` do contexto validado e filtra por ele (`own(storeId,id)`, `WHERE store_id = $1`). Recurso de outra loja responde 404 |
| Escopo de vendedor | `seller` só vê leads/conversas próprios ou sem responsável; só atribui a si mesmo |
| Comprador | Só lê as próprias conversas, favoritos, histórico |

> Regra de ouro para novos endpoints B2B: montar sempre depois de `authenticate` + `requireStore(...)` e nunca aceitar `storeId` do corpo/URL como fonte de autorização.

A ordem 401 → 403 (loja/papel) → 404 (recurso de outra loja/pai errado) está fixada em [ACCESS_ERROR_POLICY.md](ACCESS_ERROR_POLICY.md). As rotas B1 `/research/*` seguem [RESEARCH_B1_CONTRACT.md](RESEARCH_B1_CONTRACT.md), acessam as tabelas B1 só via `withTenant` com identidade efetiva `trf_app` verificada e auditam pela taxonomia de [AUDIT_TAXONOMY.md](AUDIT_TAXONOMY.md); projetos/alvos/agentes/catálogo/pedidos/anotações das Fases 2/3/4 não estão expostos em homologação/produção.

## Validação e erros

- Zod valida corpo e query de todas as rotas; falhas → 400 com `details` por campo.
- Tratamento centralizado: erros inesperados viram 500 genérico (stack só no log). Códigos Postgres conhecidos são mapeados (`23505`→409, `22P02`→400).
- SQL sempre **parametrizado**.
- JSON limitado a 1 MB; uploads: foto de veículo ≤ 8 MB (até 20), avatar ≤ 4 MB.

## Uploads

Tipo detectado por **magic bytes** (JPG/PNG/WebP), não pelo mimetype enviado; nome do arquivo gerado no servidor (UUID); remoção protegida contra *path traversal*; no driver S3 o bucket deve ser somente leitura pública (sem listagem) e as credenciais da API limitadas a `PutObject`/`DeleteObject` no prefixo; `/uploads` servido com `X-Content-Type-Options: nosniff` e `Content-Security-Policy: default-src 'none'; sandbox`.

## Cabeçalhos e rede

`helmet` ativo; `x-powered-by` desligado; CORS restrito a `CORS_ORIGINS`; `trust proxy` = 1 (ajustar conforme a topologia); rate limit de **30 req/15 min por IP** em `register`, `login` e `refresh` (contador em memória).

## LGPD

- Consentimento registrado no cadastro (`users.lgpd_consent_at`; `acceptTerms` é obrigatório).
- **Controle do comprador:** `store_follows.share_profile` (padrão `false`) — a loja só vê nome/contato do seguidor se ele autorizou.
- **Portabilidade:** `GET /me/export`.
- **Eliminação:** `DELETE /me` anonimiza (nome, e-mail, telefone, avatar, cidade) e sessões; leads do titular são desidentificados mas mantidos para integridade das vendas.
- Minimização: o e-mail do usuário não é exposto a lojas fora de lead/seguidor autorizado.
- Pendentes: política de retenção (expurgo de `interest_events`, `audit_events`), canal formal de DPO, registro granular de consentimentos, Termos/Política de Privacidade publicados.

## Radar de Mercado (coleta)
Fonte externa só roda com termos aprovados por administrador da plataforma (referência do contrato, quem aprovou e quando ficam registrados; toda alteração e tentativa bloqueada vai para `audit_events`). A trava é reaplicada na execução do job. Não se armazenam telefone, nome de vendedor, loja nem fotos de terceiros. Credenciais de fornecedores ficarão só em variáveis de ambiente do backend. Rotas de mercado são exclusivas do admin da plataforma; as tabelas `market_*` não têm `store_id`, e a fonte interna não carrega a identidade da loja.

## Radar de Mercado (indicadores)
Rotas `/radar` exigem login e vínculo com loja, mas devolvem somente agregados de mercado: sem `store_id`, vendedor, comprador ou contato (coberto por teste). O interesse de usuários é agregado com k-anonimato (`privacyMinUsers`, padrão 5): abaixo do limite, nem a contagem é divulgada. Parâmetros só mudam por admin da plataforma, com auditoria.

Oportunidades e alertas: regras e alertas têm `store_id` e toda consulta/alteração filtra pela loja do contexto (outra loja recebe 404; testado). Escrita de regras exige gerente/proprietário e é auditada (`market.alert_rule_*`). Oportunidades não expõem loja, vendedor, id externo nem contato, e só usam fontes com uso `display` aprovado. O `payload` dos alertas contém apenas agregados.

Análises e exportações: pertencem à loja (`store_id`; outra loja = 404), só carregam agregados, não aceitam parâmetros livres de SQL (filtros validados e parametrizados), e o CSV neutraliza injeção de fórmula (`=`, `+`, `-`, `@`). O consumo de crédito é idempotente e estornado em caso de falha.

## Radar do estoque
`/radar/stock` exige papel `seller` na loja do `X-Store-Id`; só lê veículos dessa loja e métricas agregadas. Interesse nos próprios veículos vem como contagens, sem identificar compradores; lacunas de estoque respeitam o k-anonimato. Coberto por testes de isolamento entre lojas e acesso.

## Feeds de parceiros
Rotas só para administrador da plataforma. Nenhum dado do parceiro é gravado antes da aprovação dos termos e da permissão de armazenar (a validação sem gravar não persiste nada). Só os campos mapeados são guardados, e as linhas brutas são apagadas após a coleta (minimização, LGPD). Limite de 10 MB e 50.000 linhas por arquivo; hash SHA-256 e autor de cada envio ficam no histórico; cadastro, mapeamento e envios são auditados.

## Créditos
Somente o admin da plataforma altera política, custos, concessões e saldo (todas as ações auditadas); a loja só **lê** a própria carteira (isolada por `store_id`; não-membro recebe 403). Saldo e extrato mudam apenas dentro de transação com bloqueio da linha da carteira, com chave de idempotência e restrições no banco (saldo ≥ 0, um estorno por débito). O extrato não é editável.

## Confirmação de e-mail
Token de 256 bits, só o hash no banco, 48 h, uso único, novo envio invalida o anterior, intervalo mínimo de 60 s e rate limit. O link só vale para o e-mail para o qual foi emitido. Redefinir a senha pelo link do e-mail também marca o e-mail como verificado. O cadastro nunca falha por erro de envio. `REQUIRE_VERIFIED_EMAIL=true` (padrão `false`) bloqueia criação de loja e pedido de contato; ao ativar, contas antigas ficam não verificadas e precisarão confirmar.

## Pagamentos (Stripe)
- Dados de cartão **nunca** tocam a plataforma: Checkout e Portal são hospedados pelo Stripe.
- O webhook é a fonte da verdade da assinatura: assinatura verificada sobre o corpo bruto; inválida → 400 sem tocar no banco. Idempotente por `stripe_events.id`; eventos antigos não sobrescrevem estado mais novo; assinatura cancelada é estado final.
- Valor/moeda/periodicidade do Price são conferidos com o Stripe ao vincular ao plano, para não cobrar diferente do exibido. Chaves só no backend (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`).
- Plano pago não pode ser ativado por `/billing/subscribe` quando o Stripe está ligado; confirmação manual só vale para pagamentos `manual`.

## Auditoria

`audit_events` registra: cadastro, login/falha de login, troca de senha, criação de loja, convites e mudanças de equipe, mudança de preço e de status de veículo, exclusão de veículo, atribuição de lead/conversa, mudança de etapa, assinatura/cancelamento/pagamento, ações do administrador (bloqueio, suspensão, moderação, planos, denúncias). Consulta em `GET /admin/audit`. Cada evento guarda ator, loja, entidade, dados e IP.

## Segredos

- `.env` fora do Git (`.gitignore`); `.env.example` só com valores de exemplo.
- `JWT_SECRET` ≥ 32 caracteres, validado na inicialização (a API não sobe sem ele).
- Chaves de IA/terceiros ficam **apenas no backend**; o frontend não recebe nenhuma chave.
- O seed é bloqueado em `NODE_ENV=production`.

## O que falta para produção (checklist)

- [ ] Segredos em gerenciador (não em arquivo `.env` no servidor); rotação do `JWT_SECRET`.
- [ ] Rate limit e tickets SSE em armazenamento compartilhado (Redis) para múltiplas instâncias; limites também em rotas de escrita, chat e busca.
- [x] Recuperação de senha: token aleatório de 256 bits, só o hash no banco, 60 min, uso único (consumo atômico), pedido novo invalida o anterior, resposta idêntica para conta existente/inexistente, limite próprio por IP, redefinir **encerra todas as sessões**, tudo auditado (`user.password_reset_requested` / `user.password_reset`).
- [ ] Bloqueio progressivo/CAPTCHA em login; verificação de e-mail (**não existe**).
- [x] Detecção de reutilização de refresh token com revogação da cadeia de sessões (C2, nº 38; família de sessão na migration 020).
- [ ] Autenticação em dois fatores para administradores da plataforma.
- [ ] HTTPS/HSTS no proxy; cookies `HttpOnly` em vez de `localStorage` para tokens (migração diferida com condições, nº 11; CSP do frontend entregue no C1, nº 38).
- [ ] Armazenamento S3/CDN com URLs assinadas e varredura de imagens.
- [ ] Política de retenção e expurgo LGPD; backup criptografado.
- [ ] Teste de penetração e revisão de dependências (`npm audit`) no CI.
- [ ] Verificação de identidade do comprador (CPF/biometria) — roadmap de produto.
