/**
 * B0-D2 — exceções intencionais ao inventário de rotas B2B (lista fechada).
 *
 * Cada entrada é uma rota que NÃO segue a regra da sua classe, por motivo registrado. A lista é fechada: uma rota
 * fora dela sem guarda reprova o teste, e cada exceção só é aceita se a guarda real for EXATAMENTE a registrada
 * aqui — se alguém "corrigir" a rota adicionando ou removendo uma guarda, o teste reprova pedindo a atualização
 * desta lista; se a rota sumir, o teste reprova pedindo a remoção da entrada órfã. Nova exceção só entra com
 * registro e justificativa no PR (mesmo processo de auditoria independente da governança vigente).
 *
 * As guardas são comparadas por nome, na ordem da cadeia efetiva; papéis mínimos de `requireStore` (`seller` /
 * `manager` / `owner`) não entram na comparação — qualquer papel mínimo satisfaz a regra B2B.
 */
export interface B0Exception {
  /** Método HTTP em maiúsculas (`GET`, `POST`, ...). */
  method: string;
  /** Caminho completo sob `/api` (ex.: `/stores`). */
  path: string;
  /** Sequência exata de guardas na cadeia efetiva ordenada (só guardas; não-guardas da allowlist não contam). */
  guards: string[];
  /** Justificativa em uma frase. */
  reason: string;
}

export const B0_EXCEPTIONS: B0Exception[] = [
  {
    method: 'POST',
    path: '/stores',
    guards: ['authenticate', 'requireVerifiedEmail'],
    reason: 'Criação da empresa + primeira loja: ainda não existe loja para selecionar (requireStore exige o header X-Store-Id).',
  },
  {
    method: 'POST',
    path: '/invitations/accept',
    guards: ['authenticate'],
    reason: 'O aceite cria o vínculo com a loja; exigir loja antes do aceite seria impossível.',
  },
  {
    method: 'GET',
    path: '/plans',
    guards: [],
    reason: 'Catálogo público de planos (preços); nenhuma informação de loja ou de usuário.',
  },
];
