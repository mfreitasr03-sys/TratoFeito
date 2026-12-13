/**
 * C1 (nº 38) — Content-Security-Policy da SPA, injetada como <meta> apenas no
 * build de produção (o dev server do Vite usa script inline/HMR e quebraria).
 *
 * Exceções deliberadas e documentadas:
 * - `style-src 'unsafe-inline'`: o app usa estilos inline do React em centenas
 *   de pontos; estilo inline não executa script. `script-src` fica só 'self',
 *   que é a barreira contra o vetor principal (XSS roubando token).
 * - Google Fonts: stylesheet em fonts.googleapis.com, arquivos em
 *   fonts.gstatic.com (únicas origens externas atuais).
 * - `img-src https:`: avatar/capa podem vir de URL externa cadastrada; imagem
 *   não executa script.
 * Nenhuma origem de script externa é permitida; adicionar uma exige revisar
 * esta política e o controle C3 do diferimento (nº 11).
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "manifest-src 'self'",
  "worker-src 'self' blob:",
].join('; ');

export const cspMetaTag = () => `<meta http-equiv="Content-Security-Policy" content="${CSP}" />`;
