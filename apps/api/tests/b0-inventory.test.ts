/**
 * B0-D2 — teste estático de inventário de rotas B2B (B0-D9 item 1; plano v3, §5).
 *
 * Verifica, por análise da árvore sintática (API do compilador TypeScript, mesmo padrão de
 * `s02-static.test.ts` — `realFiles`, `parse`, `visit`, `imports` + `resolveSpec`, `withFile`, casos negativos em
 * memória), que toda rota B2B tem a cadeia de middlewares exigida, na ordem certa. Não sobe servidor, não faz
 * HTTP, não toca em banco: roda no job `inventory` do CI com a configuração `vitest.static.config.ts`
 * (sem `globalSetup`, sem `DATABASE_URL`).
 *
 * Regras verificadas (backend, por arquivo `src/modules/ *.routes.ts`):
 * - A cadeia efetiva de middlewares é uma LISTA ORDENADA: middlewares dos `use`s declarados ANTES da rota
 *   (na ordem de declaração) + middlewares da própria rota, na ordem dos argumentos. Um `use` declarado
 *   depois da rota não a guarda; a montagem de um sub-router só herda os `use`s declarados antes dela.
 * - Classe B2B (`/crm`, `/inventory`, `/billing`, `/radar`, `/credits`, `/research`, `/stores/current`): `authenticate`
 *   ANTES de `requireStore` (qualquer papel mínimo: `seller`, `manager` ou `owner`).
 * - Classe admin (`/admin`, incluindo `/admin/credits` e `/admin/market`): `authenticate` +
 *   `requirePlatformAdmin`, e NÃO `requireStore`.
 * - Exceções intencionais (`b0-inventory-exceptions.ts`, lista fechada): a guarda real tem que ser
 *   EXATAMENTE a registrada; entrada órfã reprova.
 * - Classes não-B2B ("no mínimo", não "exato"): `/market/*` (`optionalAuth` ou mais), `/me/*`
 *   (`authenticate`), `/chat` de comprador (`authenticate`), `/auth/*` (tabela por rota, com rate limit),
 *   `GET /stream` (ticket, sem middleware) e `POST /stream/ticket` (`authenticate`).
 * - Origem do import: cada guarda reconhecida tem que vir do módulo de origem correto (alias via
 *   `propertyName`; `import * as auth` também resolve). Guarda de outro arquivo é violação (fail-closed).
 * - Referência nua a `requireStore` é VIOLAÇÃO: `requireStore` é uma fábrica; nua, trava a requisição.
 *   (`authenticate`, `optionalAuth`, `requirePlatformAdmin` e `requireVerifiedEmail` já são middlewares
 *   prontos — a referência nua vale para eles.)
 * - Guardas têm que preceder o handler (último argumento); guarda após o handler é violação.
 * - Fail-closed: identificador desconhecido, registro condicional/dinâmico (só statements de nível superior
 *   do módulo contam), caminho não-literal, `router.route(...)`, array de middlewares, chamadas `router.*`
 *   fora de arquivos `*.routes.ts` (exceto `src/app.ts`, cujas montagens são conferidas por inspeção —
 *   ver limitações) e handler por identificador não reconhecido são violações.
 * - Allowlist de não-guardas: `upload.*` (multer), `express.raw(...)`, `express.json(...)` (parser B1 de 64 KiB), `limiter`/`recoveryLimiter`
 *   (`rateLimit(...)`), `researchReadRateLimit`/`researchWriteRateLimit` importados de
 *   `src/shared/rate-limit.ts` (Fase 5 + decisão P1, origem verificada)
 *   e error-handler de 4 aridades. Fronteira de prefixo por segmento (`/crm` não casa
 *   `/crmx`).
 *
 * Regras verificadas (front, `apps/web/src/App.tsx`, parsing TSX fora de `realFiles()`):
 * - Toda `<Route path="/lojista/*">` envolvida por `RequireEnv env="seller"` (no próprio `element` ou no
 *   `element` de um `<Route>` ancestral), exceto `/lojista/nova-loja` (exceção intencional: a guarda ali
 *   criaria um laço de redirecionamento — a rota DEVE estar sem `RequireEnv`).
 * - Toda `<Route path="/admin/*">` sob um `<Route>` ancestral com `RequireEnv env="admin"`.
 *
 * Correções ao plano v3 aplicadas aqui (verificadas no código da base `5dfd348`):
 * - (C1) `requireVerifiedEmail` NÃO vive em `src/shared/auth.ts` (o §5.3 item 3 dizia que todas as guardas
 *   resolviam para lá): é exportada por `src/modules/auth/verification.service.ts`. A origem aceita para
 *   ela é esse módulo.
 * - (C2) O §5.3 item 4, lido literalmente, classificaria como violação o array de literais no `use`
 *   (`storesRouter.use(['/stores', '/invitations'], authenticate)`). Isso contradiz o §5.3 item 1 (que
 *   descreve esse `use` como legítimo) e o §5.7 (o backend passa). Array de literais de string no `use`
 *   é, portanto, um caminho legítimo (um prefixo por elemento); violação é o caminho NÃO literal (ou
 *   array com elemento não literal).
 * - (C3) As rotas de `auth.routes.ts` são declaradas SEM o prefixo `/auth` (`/register`, `/login`, ...);
 *   o prefixo só existe na montagem em `app.ts` (`api.use('/auth', authRouter)`). O teste aplica o
 *   prefixo como fato registrado por inspeção (`FILE_MOUNT_PREFIX`, ver §5.6) — sem ele, as rotas
 *   `/auth/*` cairiam em "rota sem classe". Remover a montagem em `app.ts` continua NÃO detectado.
 *
 * O que este teste NÃO detecta (limitações do §5.6, mantidas — sem ampliar a cobertura declarada):
 * - Remoção da montagem de um router em `app.ts`, prefixo extra na montagem em `app.ts`, arquivo inteiro
 *   de rotas apagado (perda de funcionalidade, não bypass de guarda).
 * - `requireStore('buyer')` (papel inexistente): passa aqui; o erro é de tipo, pego pelo `typecheck` do
 *   job `verify` (que não roda neste job). Há um teste abaixo registrando esse limite.
 * - Comportamento em runtime (o teste não prova que a guarda executa), filtro `store_id` dentro de cada
 *   handler/SQL (B0-D4), padrão de resposta por rota (403 vs. 404) e envio de `X-Store-Id` pelo front
 *   (B0-D3). Rotas de `app.ts` (`POST /api/webhooks/stripe`, `GET /api/health`) estão fora do escopo por
 *   desenho.
 *
 * Cada regra roda sobre o código real e, em seguida, sobre fontes sintéticas em memória que a violam: uma
 * verificação que não falha no caso negativo reprova o teste. Comentários não contam (AST, não texto).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { B0_EXCEPTIONS } from './b0-inventory-exceptions.js';

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(apiDir, '../..');
const SELF = 'tests/b0-inventory.test.ts';
const APP_TSX = 'apps/web/src/App.tsx';
type Files = Record<string, string>; // caminho relativo a apps/api → conteúdo

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === 'dist') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function realFiles(): Files {
  const files: Files = {};
  for (const d of ['src', 'tests', 'scripts']) {
    const abs = path.join(apiDir, d);
    if (!fs.existsSync(abs)) continue;
    for (const f of walk(abs)) {
      const rel = path.relative(apiDir, f).split(path.sep).join('/');
      if (rel === SELF) continue; // este arquivo contém as fontes sintéticas dos casos negativos
      files[rel] = fs.readFileSync(f, 'utf8');
    }
  }
  return files;
}

const parse = (name: string, text: string, kind: ts.ScriptKind = ts.ScriptKind.TS) =>
  ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, kind);

function visit(node: ts.Node, fn: (n: ts.Node) => void): void { fn(node); node.forEachChild((c) => visit(c, fn)); }

function resolveSpec(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\.js$/, '.ts');
}

/** Desembrulha parênteses, `as`, `satisfies`, `!` e asserções de tipo. */
function strip(e: ts.Expression): ts.Expression {
  return (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)
    || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e)) ? strip(e.expression) : e;
}

/** Literal de string (ou template sem substituição); `undefined` para qualquer outra coisa. */
function literalString(e: ts.Expression): string | undefined {
  const s = strip(e);
  if (ts.isStringLiteral(s) || ts.isNoSubstitutionTemplateLiteral(s)) return s.text;
  return undefined;
}

// ---------------------------------------------------------------------------------------------- guardas
type GuardName = 'authenticate' | 'optionalAuth' | 'requireStore' | 'requirePlatformAdmin' | 'requireVerifiedEmail';
const GUARD_ORIGINS: Record<GuardName, string> = {
  authenticate: 'src/shared/auth.ts',
  optionalAuth: 'src/shared/auth.ts',
  requireStore: 'src/shared/auth.ts',
  requirePlatformAdmin: 'src/shared/auth.ts',
  // C1 (ver cabeçalho): requireVerifiedEmail vive em verification.service.ts, não em shared/auth.ts.
  requireVerifiedEmail: 'src/modules/auth/verification.service.ts',
};
const isGuardName = (s: string): s is GuardName => Object.prototype.hasOwnProperty.call(GUARD_ORIGINS, s);

interface ImportBinding {
  local: string;
  exported: string; // nome exportado ('default' para import padrão, '*' para namespace)
  spec: string; // especificador bruto ('../../shared/auth.js', 'express', ...)
  resolved: string | undefined; // caminho resolvido para imports relativos; `undefined` para pacotes
  kind: 'named' | 'default' | 'namespace';
  typeOnly: boolean;
}

/** Ligações de import de um arquivo, com o nome exportado original (alias via `propertyName`). */
function importBindings(sf: ts.SourceFile, from: string): ImportBinding[] {
  const out: ImportBinding[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const resolved = resolveSpec(from, spec);
    const cl = st.importClause;
    if (!cl) continue;
    if (cl.name) out.push({ local: cl.name.text, exported: 'default', spec, resolved, kind: 'default', typeOnly: !!cl.isTypeOnly });
    const nb = cl.namedBindings;
    if (nb && ts.isNamespaceImport(nb)) out.push({ local: nb.name.text, exported: '*', spec, resolved, kind: 'namespace', typeOnly: !!cl.isTypeOnly });
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        out.push({
          local: el.name.text,
          exported: el.propertyName ? el.propertyName.text : el.name.text,
          spec,
          resolved,
          kind: 'named',
          typeOnly: !!cl.isTypeOnly || !!el.isTypeOnly,
        });
      }
    }
  }
  return out;
}

/** A guarda que um identificador local representa, ou `undefined` (desconhecida / origem errada / sombreada). */
function guardOfIdentifier(bindings: ImportBinding[], shadowed: Set<string>, name: string): GuardName | undefined {
  if (shadowed.has(name)) return undefined;
  const b = bindings.find((x) => x.local === name && x.kind === 'named' && !x.typeOnly);
  if (!b || !isGuardName(b.exported)) return undefined;
  return GUARD_ORIGINS[b.exported] === b.resolved ? b.exported : undefined;
}

/** A guarda que um acesso `ns.prop` representa (import `* as ns` do módulo de origem), ou `undefined`. */
function guardOfMember(bindings: ImportBinding[], obj: string, prop: string): GuardName | undefined {
  if (!isGuardName(prop)) return undefined;
  const ns = bindings.find((x) => x.local === obj && x.kind === 'namespace' && !x.typeOnly);
  if (!ns) return undefined;
  return GUARD_ORIGINS[prop] === ns.resolved ? prop : undefined;
}

/** `true` se o identificador é um limiter B1 importado da origem verificada (Fase 5 + P1). */
function isImportedResearchLimiter(bindings: ImportBinding[], shadowed: Set<string>, name: string): boolean {
  if (shadowed.has(name)) return false;
  return bindings.some((x) => x.local === name
    && (x.exported === 'researchReadRateLimit' || x.exported === 'researchWriteRateLimit')
    && x.kind === 'named' && !x.typeOnly && x.resolved === 'src/shared/rate-limit.ts');
}

/** `true` se o identificador é o import padrão do pacote dado (ex.: `express` de 'express'). */
function isDefaultImportOf(bindings: ImportBinding[], name: string, spec: string): boolean {
  return bindings.some((x) => x.local === name && x.kind === 'default' && !x.typeOnly && x.spec === spec);
}

// ---------------------------------------------------------------------------------------------- tokens
type ChainToken =
  | { kind: 'guard'; name: GuardName; role?: string }
  | { kind: 'limiter'; label: string }
  | { kind: 'upload' }
  | { kind: 'raw' }
  | { kind: 'json' };

type Classified =
  | { token: ChainToken }
  | { ignore: true } // error-handler de 4 aridades: não é guarda, não é violação
  | { violation: string };

function isErrorHandler(e: ts.Expression): boolean {
  const s = strip(e);
  if (!ts.isArrowFunction(s) && !ts.isFunctionExpression(s)) return false;
  return s.parameters.length === 4;
}

// ---------------------------------------------------------------------------------------------- análise de um arquivo *.routes.ts
const HTTP_METHODS = new Set(['get', 'post', 'patch', 'put', 'delete', 'all', 'head', 'options']);
const ROUTER_METHODS = new Set([...HTTP_METHODS, 'use', 'route']);

interface UseReg { prefixes: string[]; tokens: ChainToken[]; stmtIndex: number; mount?: string; }
interface RouteDecl { method: string; path: string; middlewares: ChainToken[]; stmtIndex: number; }
interface Scope { varName: string; exported: boolean; uses: UseReg[]; routes: RouteDecl[]; }
interface InventoriedRoute { file: string; method: string; path: string; chain: ChainToken[]; }

interface FileCtx {
  file: string;
  bindings: ImportBinding[];
  shadowed: Set<string>;
  routerVars: Map<string, Scope>;
  rateLimitVars: Set<string>;
  multerVars: Set<string>;
  jsonParserVars: Set<string>;
  violations: string[];
  processed: Set<ts.Node>;
}

/** Nomes declarados no nível superior do módulo (para detectar guarda sombreada por definição local). */
function topLevelDeclared(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) out.add(st.name.text);
    if (ts.isClassDeclaration(st) && st.name) out.add(st.name.text);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) out.add(d.name.text);
    }
  }
  return out;
}

/** Variáveis ligadas a `Router()` / `*.Router()` no nível superior (nome → escopo). */
function collectRouterVars(sf: ts.SourceFile): Map<string, Scope> {
  const out = new Map<string, Scope>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      const init = strip(d.initializer);
      if (!ts.isCallExpression(init)) continue;
      const callee = init.expression;
      const isRouter = (ts.isIdentifier(callee) && callee.text === 'Router')
        || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'Router');
      if (isRouter) out.set(d.name.text, { varName: d.name.text, exported, uses: [], routes: [] });
    }
  }
  return out;
}

/** Variáveis ligadas a chamadas de fábrica no nível superior (`rateLimit(...)`, `multer(...)`). */
function collectFactoryVars(sf: ts.SourceFile, bindings: ImportBinding[], factory: string, spec: string): Set<string> {
  const out = new Set<string>();
  if (!isDefaultImportOf(bindings, factory, spec)) return out;
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      const init = strip(d.initializer);
      if (ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === factory) out.add(d.name.text);
    }
  }
  return out;
}

/** Variáveis ligadas a `express.json(...)` no nível superior (parser, não guarda). */
function collectJsonParserVars(sf: ts.SourceFile, bindings: ImportBinding[]): Set<string> {
  const out = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      const init = strip(d.initializer);
      if (!ts.isCallExpression(init)) continue;
      const callee = init.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
        && callee.name.text === 'json'
        && isDefaultImportOf(bindings, callee.expression.text, 'express')) {
        out.add(d.name.text);
      }
    }
  }
  return out;
}

function stripTrailingSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** Casamento de prefixo com fronteira de segmento: `/crm` casa `/crm/leads`, não `/crmx`. */
function matchesPrefix(prefix: string, path: string): boolean {
  const p = stripTrailingSlash(prefix);
  const q = stripTrailingSlash(path);
  if (p === '') return true;
  return q === p || q.startsWith(`${p}/`);
}

function joinPaths(a: string, b: string): string {
  const left = stripTrailingSlash(a);
  const right = b.replace(/^\/+/, '').replace(/\/+$/, '');
  if (right === '') return left || '/';
  return `${left}/${right}`;
}

/** Classifica um argumento intermediário (middleware) de `use` ou de rota. */
function classifyArg(ctx: FileCtx, arg: ts.Expression): Classified {
  const e = strip(arg);
  if (ts.isIdentifier(e)) {
    const g = guardOfIdentifier(ctx.bindings, ctx.shadowed, e.text);
    if (g === 'requireStore') {
      return { violation: 'referência nua a requireStore (é uma fábrica; nua, trava a requisição — ver §5.3 item 2)' };
    }
    if (g) return { token: { kind: 'guard', name: g } };
    if (ctx.rateLimitVars.has(e.text)) return { token: { kind: 'limiter', label: e.text } };
    if (isImportedResearchLimiter(ctx.bindings, ctx.shadowed, e.text)) return { token: { kind: 'limiter', label: e.text } };
    if (ctx.jsonParserVars.has(e.text)) return { token: { kind: 'json' } };
    return { violation: `identificador desconhecido como middleware: ${e.text}` };
  }
  if (ts.isPropertyAccessExpression(e)) {
    const obj = e.expression;
    if (ts.isIdentifier(obj)) {
      const g = guardOfMember(ctx.bindings, obj.text, e.name.text);
      if (g === 'requireStore') {
        return { violation: 'referência nua a requireStore (é uma fábrica; nua, trava a requisição — ver §5.3 item 2)' };
      }
      if (g) return { token: { kind: 'guard', name: g } };
    }
    return { violation: `referência desconhecida como middleware: ${e.getText()}` };
  }
  if (ts.isCallExpression(e)) {
    const callee = e.expression;
    if (ts.isIdentifier(callee)) {
      const g = guardOfIdentifier(ctx.bindings, ctx.shadowed, callee.text);
      if (g === 'requireStore') {
        if (e.arguments.length > 1) return { violation: 'requireStore com mais de um argumento' };
        if (e.arguments.length === 1) {
          const role = literalString(e.arguments[0]);
          if (role === undefined) return { violation: 'papel de requireStore não literal' };
          return { token: { kind: 'guard', name: 'requireStore', role } };
        }
        return { token: { kind: 'guard', name: 'requireStore' } }; // default: 'seller'
      }
      if (g) return { violation: `guarda pronta ${g} chamada como fábrica (${callee.text}(...))` };
      if (callee.text === 'rateLimit' && isDefaultImportOf(ctx.bindings, 'rateLimit', 'express-rate-limit')) {
        return { token: { kind: 'limiter', label: 'rateLimit' } };
      }
      return { violation: `chamada desconhecida como middleware: ${callee.text}(...)` };
    }
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
      const obj = callee.expression.text;
      const prop = callee.name.text;
      if (ctx.multerVars.has(obj)) return { token: { kind: 'upload' } };
      const g = guardOfMember(ctx.bindings, obj, prop);
      if (g === 'requireStore') {
        if (e.arguments.length > 1) return { violation: 'requireStore com mais de um argumento' };
        if (e.arguments.length === 1) {
          const role = literalString(e.arguments[0]);
          if (role === undefined) return { violation: 'papel de requireStore não literal' };
          return { token: { kind: 'guard', name: 'requireStore', role } };
        }
        return { token: { kind: 'guard', name: 'requireStore' } };
      }
      if (g) return { violation: `guarda pronta ${g} chamada como fábrica (${obj}.${prop}(...))` };
      if (prop === 'raw' && isDefaultImportOf(ctx.bindings, obj, 'express')) return { token: { kind: 'raw' } };
      if (prop === 'json' && isDefaultImportOf(ctx.bindings, obj, 'express')) return { token: { kind: 'json' } };
      return { violation: `chamada desconhecida como middleware: ${obj}.${prop}(...)` };
    }
    return { violation: 'chamada desconhecida como middleware' };
  }
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) {
    if (isErrorHandler(e)) return { ignore: true };
    return { violation: 'middleware inline não reconhecido (só error-handler de 4 aridades entra na allowlist)' };
  }
  if (ts.isArrayLiteralExpression(e)) return { violation: 'array de middlewares não suportado (fail-closed)' };
  return { violation: 'argumento de middleware não reconhecido' };
}

/** `true` se a chamada tem forma de chamada de router (`X.<método>(...)`). */
function isRouterPatternCall(n: ts.CallExpression, routerVars: Map<string, Scope>): boolean {
  const callee = n.expression;
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
  const name = callee.name.text;
  if (!ROUTER_METHODS.has(name)) return false;
  if (routerVars.has(callee.expression.text)) return true;
  if (name === 'use' || name === 'route') return true;
  if (n.arguments.length > 0) {
    const first = literalString(n.arguments[0]);
    if (first !== undefined && first.startsWith('/')) return true;
  }
  return false;
}

function processUse(ctx: FileCtx, scope: Scope, call: ts.CallExpression, stmtIndex: number): void {
  const f = ctx.file;
  const args = [...call.arguments];
  if (args.length === 0) { ctx.violations.push(`${f}: use sem argumentos`); return; }
  let prefixes: string[] = [];
  let rest: ts.Expression[] = args;
  const firstExpr = strip(args[0]);
  const firstLit = literalString(args[0]);
  if (firstLit !== undefined) {
    prefixes = [firstLit];
    rest = args.slice(1);
  } else if (ts.isArrayLiteralExpression(firstExpr)) {
    const els: string[] = [];
    let bad = false;
    for (const el of firstExpr.elements) {
      const lit = ts.isExpression(el) ? literalString(el) : undefined;
      if (lit === undefined) { bad = true; break; }
      els.push(lit);
    }
    if (bad) { ctx.violations.push(`${f}: caminho não literal no use (array com elemento não literal)`); return; }
    prefixes = els; // C2: array de literais de string no `use` é caminho legítimo (um prefixo por elemento)
    rest = args.slice(1);
  } else {
    prefixes = ['']; // use sem caminho: vale para todas as rotas seguintes deste router
  }
  const tokens: ChainToken[] = [];
  let mount: string | undefined;
  rest.forEach((arg, i) => {
    const e = strip(arg);
    if (ts.isIdentifier(e) && ctx.routerVars.has(e.text)) {
      if (mount !== undefined) { ctx.violations.push(`${f}: use com duas montagens de sub-router`); return; }
      if (i !== rest.length - 1) { ctx.violations.push(`${f}: middleware após montagem de sub-router (nunca executa)`); return; }
      mount = e.text;
      return;
    }
    const c = classifyArg(ctx, arg);
    if ('violation' in c) ctx.violations.push(`${f}: ${c.violation}`);
    else if ('token' in c) tokens.push(c.token);
  });
  scope.uses.push({ prefixes, tokens, stmtIndex, mount });
}

function processRoute(ctx: FileCtx, scope: Scope, method: string, call: ts.CallExpression, stmtIndex: number): void {
  const f = ctx.file;
  const args = [...call.arguments];
  if (args.length === 0) { ctx.violations.push(`${f}: rota ${method.toUpperCase()} sem caminho nem handler`); return; }
  const path = literalString(args[0]);
  if (path === undefined) { ctx.violations.push(`${f}: rota ${method.toUpperCase()} com caminho não literal`); return; }
  const handler = args[args.length - 1];
  const middlewares = args.slice(1, -1);
  // O handler é o último argumento: guarda ali é violação (nunca executa — o handler responde antes).
  const h = strip(handler);
  if (ts.isCallExpression(h) && ts.isIdentifier(h.expression)) {
    const g = guardOfIdentifier(ctx.bindings, ctx.shadowed, h.expression.text);
    if (g) ctx.violations.push(`${f}: ${method.toUpperCase()} ${path}: guarda ${g} após o handler`);
  } else if (ts.isPropertyAccessExpression(h) && ts.isIdentifier(h.expression)) {
    const g = guardOfMember(ctx.bindings, h.expression.text, h.name.text);
    if (g) ctx.violations.push(`${f}: ${method.toUpperCase()} ${path}: guarda ${g} após o handler`);
  } else if (ts.isIdentifier(h)) {
    ctx.violations.push(`${f}: ${method.toUpperCase()} ${path}: handler por identificador não reconhecido (${h.text})`);
  } else if ((ts.isArrowFunction(h) || ts.isFunctionExpression(h)) && isErrorHandler(h)) {
    ctx.violations.push(`${f}: ${method.toUpperCase()} ${path}: error-handler como handler de rota`);
  } else if (!ts.isCallExpression(h) && !ts.isArrowFunction(h) && !ts.isFunctionExpression(h)) {
    ctx.violations.push(`${f}: ${method.toUpperCase()} ${path}: handler não reconhecido`);
  }
  const tokens: ChainToken[] = [];
  for (const arg of middlewares) {
    const c = classifyArg(ctx, arg);
    if ('violation' in c) ctx.violations.push(`${f}: ${method.toUpperCase()} ${path}: ${c.violation}`);
    else if ('token' in c) tokens.push(c.token);
  }
  scope.routes.push({ method, path, middlewares: tokens, stmtIndex });
}

/** Elo de montagem: como um escopo foi alcançado a partir do seu pai (para subir a cadeia de ancestrais). */
interface MountLink { parentScope: Scope; use: UseReg; parentMount: MountLink | null; }

/** Cadeia herdada de `scope` e dos seus ancestrais para `fullPath` (só `use`s antes de `beforeStmtIndex`). */
function chainUpTo(ctx: FileCtx, scope: Scope, fullPath: string, beforeStmtIndex: number,
  viaMount: MountLink | null, seen: Set<string>): ChainToken[] {
  if (seen.has(scope.varName)) return []; // ciclo: a violação é registrada no percurso dos escopos
  const nextSeen = new Set(seen);
  nextSeen.add(scope.varName);
  const own = scope.uses
    .filter((u) => !u.mount && u.stmtIndex < beforeStmtIndex && u.prefixes.some((p) => matchesPrefix(p, fullPath)))
    .flatMap((u) => u.tokens);
  if (!viaMount) return own;
  const up = chainUpTo(ctx, viaMount.parentScope, fullPath, viaMount.use.stmtIndex, viaMount.parentMount, nextSeen);
  return [...up, ...viaMount.use.tokens, ...own];
}

interface MountCtx extends MountLink { prefix: string; }

/** Percorre um escopo e os sub-routers montados nele, resolvendo caminho completo + cadeia efetiva. */
function walkScope(ctx: FileCtx, scope: Scope, mount: MountCtx | null, seen: Set<string>,
  out: InventoriedRoute[], visitedScopes: Set<string>): void {
  visitedScopes.add(scope.varName);
  for (const route of scope.routes) {
    const fullPath = mount ? joinPaths(mount.prefix, route.path) : route.path;
    let chain: ChainToken[];
    if (!mount) {
      chain = [
        ...scope.uses
          .filter((u) => !u.mount && u.stmtIndex < route.stmtIndex && u.prefixes.some((p) => matchesPrefix(p, route.path)))
          .flatMap((u) => u.tokens),
        ...route.middlewares,
      ];
    } else {
      const up = chainUpTo(ctx, mount.parentScope, fullPath, mount.use.stmtIndex, mount.parentMount, new Set<string>());
      chain = [
        ...up,
        ...mount.use.tokens,
        ...scope.uses
          .filter((u) => !u.mount && u.stmtIndex < route.stmtIndex && u.prefixes.some((p) => matchesPrefix(p, route.path)))
          .flatMap((u) => u.tokens),
        ...route.middlewares,
      ];
    }
    out.push({ file: ctx.file, method: route.method, path: fullPath, chain });
  }
  if (seen.has(scope.varName)) return;
  const nextSeen = new Set(seen);
  nextSeen.add(scope.varName);
  for (const use of scope.uses) {
    if (!use.mount) continue;
    const child = ctx.routerVars.get(use.mount);
    if (!child) continue; // inalcançável: a montagem só é registrada para router conhecido (ver processUse)
    for (const prefix of use.prefixes) {
      if (nextSeen.has(child.varName)) {
        ctx.violations.push(`${ctx.file}: montagem cíclica de sub-router (${child.varName})`);
        continue;
      }
      walkScope(ctx, child, { parentScope: scope, use, prefix, parentMount: mount }, nextSeen, out, visitedScopes);
    }
  }
}

function analyzeRoutesFile(f: string, text: string): { routes: InventoriedRoute[]; violations: string[] } {
  const sf = parse(f, text);
  const bindings = importBindings(sf, f);
  const declared = topLevelDeclared(sf);
  const guardLocals = new Set(bindings.filter((b) => b.kind === 'named' && isGuardName(b.exported)).map((b) => b.local));
  const shadowed = new Set([...declared].filter((n) => guardLocals.has(n)));
  const routerVars = collectRouterVars(sf);
  const ctx: FileCtx = {
    file: f,
    bindings,
    shadowed,
    routerVars,
    rateLimitVars: collectFactoryVars(sf, bindings, 'rateLimit', 'express-rate-limit'),
    multerVars: collectFactoryVars(sf, bindings, 'multer', 'multer'),
    jsonParserVars: collectJsonParserVars(sf, bindings),
    violations: [],
    processed: new Set(),
  };
  sf.statements.forEach((st, stmtIndex) => {
    if (ts.isVariableStatement(st)) return; // criação de router / limiter / upload: já coletada
    if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)) {
      const call = st.expression;
      if (isRouterPatternCall(call, routerVars)) {
        ctx.processed.add(call);
        const callee = call.expression as ts.PropertyAccessExpression;
        const obj = (callee.expression as ts.Identifier).text;
        const scope = routerVars.get(obj);
        if (!scope) {
          ctx.violations.push(`${f}: chamada de router sobre variável desconhecida (${obj}.${callee.name.text})`);
          return;
        }
        const name = callee.name.text;
        if (name === 'use') processUse(ctx, scope, call, stmtIndex);
        else if (name === 'route') ctx.violations.push(`${f}: router.route(...) não suportado (fail-closed)`);
        else if (HTTP_METHODS.has(name)) processRoute(ctx, scope, name, call, stmtIndex);
        else ctx.violations.push(`${f}: método de router desconhecido (${name})`);
        return;
      }
      return; // outra chamada de nível superior: não é registro de rota
    }
    // Qualquer outro statement de nível superior com chamada de router dentro é registro condicional/dinâmico.
    visit(st, (n) => {
      if (ts.isCallExpression(n) && isRouterPatternCall(n, routerVars) && !ctx.processed.has(n)) {
        ctx.processed.add(n);
        ctx.violations.push(`${f}: registro de rota fora do nível superior do módulo (condicional/dinâmico)`);
      }
    });
  });
  // Chamadas de router aninhadas que não passaram pelo nível superior (ex.: dentro de função).
  visit(sf, (n) => {
    if (ts.isCallExpression(n) && isRouterPatternCall(n, routerVars) && !ctx.processed.has(n)) {
      ctx.processed.add(n);
      ctx.violations.push(`${f}: registro de rota fora do nível superior do módulo (condicional/dinâmico)`);
    }
  });
  const routes: InventoriedRoute[] = [];
  const visitedScopes = new Set<string>();
  for (const scope of routerVars.values()) {
    if (scope.exported) walkScope(ctx, scope, null, new Set(), routes, visitedScopes);
  }
  for (const scope of routerVars.values()) {
    if (!visitedScopes.has(scope.varName)) {
      ctx.violations.push(`${f}: sub-router ${scope.varName} criado mas nunca montado`);
    }
  }
  return { routes, violations: ctx.violations };
}

// ---------------------------------------------------------------------------------------------- fail-closed fora de *.routes.ts
/** Chamadas `router.*` em `src/` fora dos arquivos de rotas (exceto `src/app.ts`, por inspeção — ver §5.6). */
function checkOutsideFile(f: string, text: string): string[] {
  const v: string[] = [];
  const sf = parse(f, text);
  const routerVars = collectRouterVars(sf);
  visit(sf, (n) => {
    if (ts.isCallExpression(n) && isRouterPatternCall(n, routerVars)) {
      const callee = n.expression as ts.PropertyAccessExpression;
      v.push(`${f}: chamada de router fora de arquivo *.routes.ts (${(callee.expression as ts.Identifier).text}.${callee.name.text})`);
    }
  });
  return v;
}

// ---------------------------------------------------------------------------------------------- classificação por classe (backend)
const B2B_PREFIXES = ['/crm', '/inventory', '/billing', '/radar', '/credits', '/research', '/stores/current'];

/** Classe `/auth/*`: guarda real por rota (classe pública com rate limit — ver §5.3 item 11).
 * Caminhos COMPLETOS (com o prefixo de montagem `/auth` de `app.ts` — ver FILE_MOUNT_PREFIX). */
const AUTH_ROUTES: { method: string; path: string; tokens: string[]; reason: string }[] = [
  { method: 'POST', path: '/auth/register', tokens: ['limiter'], reason: 'cadastro público com rate limit' },
  { method: 'POST', path: '/auth/login', tokens: ['limiter'], reason: 'login público com rate limit' },
  { method: 'POST', path: '/auth/refresh', tokens: ['limiter'], reason: 'renovação de token com rate limit' },
  { method: 'POST', path: '/auth/logout', tokens: [], reason: 'logout só invalida o refresh token enviado; sem sessão para proteger' },
  { method: 'POST', path: '/auth/forgot-password', tokens: ['recoveryLimiter'], reason: 'recuperação com rate limit mais restrito' },
  { method: 'POST', path: '/auth/reset-password', tokens: ['recoveryLimiter'], reason: 'recuperação com rate limit mais restrito' },
  { method: 'POST', path: '/auth/verify-email', tokens: ['recoveryLimiter'], reason: 'confirmação com rate limit mais restrito' },
  { method: 'POST', path: '/auth/resend-verification', tokens: ['recoveryLimiter', 'authenticate'], reason: 'reenvio exige login + rate limit mais restrito' },
  { method: 'POST', path: '/auth/change-password', tokens: ['authenticate'], reason: 'troca de senha exige login' },
];

/** Entradas explícitas da lista de classes (§5.3 item 11): stream autenticado por ticket. */
const STREAM_ROUTES: { method: string; path: string; tokens: string[]; reason: string }[] = [
  { method: 'GET', path: '/stream', tokens: [], reason: 'autenticado por ticket (realtime/hub.js), não por middleware' },
  { method: 'POST', path: '/stream/ticket', tokens: ['authenticate'], reason: 'emissão do ticket exige login' },
];

function arraysEqual(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function guardNames(chain: ChainToken[]): string[] {
  return chain.filter((t): t is { kind: 'guard'; name: GuardName; role?: string } => t.kind === 'guard').map((t) => t.name);
}

/** Sequência completa da classe (guardas + limiters) — usada pela tabela `/auth/*`. */
function classSequence(chain: ChainToken[]): string[] {
  return chain.map((t) => (t.kind === 'guard' ? t.name : t.kind === 'limiter' ? t.label : t.kind));
}

function classifyRoute(route: InventoriedRoute): string[] {
  const v: string[] = [];
  const f = route.file;
  const m = route.method.toUpperCase();
  const guards = guardNames(route.chain);
  const ex = B0_EXCEPTIONS.find((e) => e.method === m && e.path === route.path);
  if (ex) {
    if (!arraysEqual(guards, ex.guards)) {
      v.push(`${f}: ${m} ${route.path}: exceção registrada com guardas [${ex.guards.join(', ') || 'nenhuma'}], cadeia real [${guards.join(', ') || 'nenhuma'}]`);
    }
    return v;
  }
  if (B2B_PREFIXES.some((p) => matchesPrefix(p, route.path))) {
    const iAuth = guards.indexOf('authenticate');
    const iStore = guards.indexOf('requireStore');
    if (iAuth < 0) v.push(`${f}: ${m} ${route.path}: rota B2B sem authenticate`);
    else if (iStore < 0) v.push(`${f}: ${m} ${route.path}: rota B2B sem requireStore`);
    else if (iStore < iAuth) v.push(`${f}: ${m} ${route.path}: requireStore antes de authenticate`);
    return v;
  }
  if (matchesPrefix('/admin', route.path)) {
    const iAuth = guards.indexOf('authenticate');
    const iAdmin = guards.indexOf('requirePlatformAdmin');
    if (iAuth < 0) v.push(`${f}: ${m} ${route.path}: rota /admin sem authenticate`);
    else if (iAdmin < 0) v.push(`${f}: ${m} ${route.path}: rota /admin sem requirePlatformAdmin`);
    else if (iAdmin < iAuth) v.push(`${f}: ${m} ${route.path}: requirePlatformAdmin antes de authenticate`);
    if (guards.includes('requireStore')) v.push(`${f}: ${m} ${route.path}: rota /admin com requireStore (a guarda de admin é independente de loja)`);
    return v;
  }
  if (matchesPrefix('/market', route.path)) {
    if (!guards.includes('optionalAuth') && !guards.includes('authenticate')) {
      v.push(`${f}: ${m} ${route.path}: rota /market sem optionalAuth (nem guarda mais forte)`);
    }
    return v;
  }
  if (matchesPrefix('/me', route.path)) {
    if (!guards.includes('authenticate')) v.push(`${f}: ${m} ${route.path}: rota /me sem authenticate`);
    return v;
  }
  if (matchesPrefix('/chat', route.path)) {
    if (!guards.includes('authenticate')) v.push(`${f}: ${m} ${route.path}: rota /chat sem authenticate`);
    return v;
  }
  if (matchesPrefix('/auth', route.path)) {
    const entry = AUTH_ROUTES.find((e) => e.method === m && e.path === route.path);
    if (!entry) {
      v.push(`${f}: ${m} ${route.path}: rota /auth sem classe registrada na tabela AUTH_ROUTES`);
    } else if (!arraysEqual(classSequence(route.chain), entry.tokens)) {
      v.push(`${f}: ${m} ${route.path}: classe /auth registrada [${entry.tokens.join(', ') || 'nenhuma'}], cadeia real [${classSequence(route.chain).join(', ') || 'nenhuma'}]`);
    }
    return v;
  }
  const stream = STREAM_ROUTES.find((e) => e.method === m && e.path === route.path);
  if (stream) {
    if (!arraysEqual(classSequence(route.chain), stream.tokens)) {
      v.push(`${f}: ${m} ${route.path}: classe registrada [${stream.tokens.join(', ') || 'nenhuma'}], cadeia real [${classSequence(route.chain).join(', ') || 'nenhuma'}]`);
    }
    return v;
  }
  v.push(`${f}: ${m} ${route.path}: rota sem classe (nem B2B, nem admin, nem /market, /me, /chat, /auth, /stream, nem exceção registrada)`);
  return v;
}

/**
 * Prefixo de montagem em `app.ts`, por arquivo de rotas — fato registrado por inspeção (§5.6), não resolvido
 * dinamicamente: `app.ts` monta os routers em `/api` sem prefixo adicional, EXCETO o `authRouter`, montado
 * em `/auth` (`api.use('/auth', authRouter)`). As rotas de `auth.routes.ts` são declaradas como `/register`,
 * `/login`, etc. — sem este prefixo, elas cairiam em "rota sem classe". A contrapartida honesta: remover a
 * montagem em `app.ts` NÃO é detectada por este teste (limitação do §5.6 — o prefixo aqui é estático).
 */
const FILE_MOUNT_PREFIX: Record<string, string> = {
  'src/modules/auth/auth.routes.ts': '/auth',
};

function analyzeBackend(files: Files): { violations: string[]; routes: InventoriedRoute[] } {
  const violations: string[] = [];
  const routes: InventoriedRoute[] = [];
  for (const [f, text] of Object.entries(files)) {
    if (!f.startsWith('src/') || !f.endsWith('.routes.ts')) continue;
    const r = analyzeRoutesFile(f, text);
    violations.push(...r.violations);
    const prefix = FILE_MOUNT_PREFIX[f];
    for (const route of r.routes) routes.push(prefix ? { ...route, path: joinPaths(prefix, route.path) } : route);
  }
  for (const [f, text] of Object.entries(files)) {
    if (!f.startsWith('src/') || f.endsWith('.routes.ts') || f === 'src/app.ts') continue;
    violations.push(...checkOutsideFile(f, text));
  }
  for (const route of routes) violations.push(...classifyRoute(route));
  for (const ex of B0_EXCEPTIONS) {
    if (!routes.some((r) => r.method.toUpperCase() === ex.method && r.path === ex.path)) {
      violations.push(`b0-inventory-exceptions.ts: exceção órfã: ${ex.method} ${ex.path} (a rota não existe mais)`);
    }
  }
  for (const entry of [...AUTH_ROUTES, ...STREAM_ROUTES]) {
    if (!routes.some((r) => r.method.toUpperCase() === entry.method && r.path === entry.path)) {
      violations.push(`b0-inventory.test.ts: entrada órfã na tabela de classes: ${entry.method} ${entry.path} (a rota não existe mais)`);
    }
  }
  return { violations, routes };
}

function checkBackend(files: Files): string[] {
  return analyzeBackend(files).violations;
}

// ---------------------------------------------------------------------------------------------- front (App.tsx)
type JsxRouteEl = ts.JsxElement | ts.JsxSelfClosingElement;

function tagName(n: JsxRouteEl): string {
  // JsxElement guarda a tag em openingElement.tagName; só o self-closing tem tagName direto.
  const tag = ts.isJsxElement(n) ? n.openingElement.tagName : n.tagName;
  return ts.isIdentifier(tag) ? tag.text : tag.getText();
}

function jsxAttributes(n: JsxRouteEl): ts.JsxAttributes {
  return ts.isJsxElement(n) ? n.openingElement.attributes : n.attributes;
}

function jsxAttr(n: JsxRouteEl, name: string): ts.JsxAttribute | undefined {
  return jsxAttributes(n).properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && ts.isIdentifier(p.name) && p.name.text === name);
}

/** Valor de um atributo JSX quando é literal de string (ou `{ 'literal' }`); `undefined` caso contrário. */
function jsxAttrString(attr: ts.JsxAttribute | undefined): string | undefined {
  if (!attr || !attr.initializer) return undefined;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression && ts.isStringLiteral(attr.initializer.expression)) {
    return attr.initializer.expression.text;
  }
  return undefined;
}

/** O elemento JSX do atributo `element` de um `<Route>`; `undefined` se ausente ou não-JSX. */
function routeElement(n: JsxRouteEl): ts.Node | undefined {
  const attr = jsxAttr(n, 'element');
  if (!attr || !attr.initializer || !ts.isJsxExpression(attr.initializer)) return undefined;
  const expr = attr.initializer.expression;
  if (!expr || (!ts.isJsxElement(expr) && !ts.isJsxSelfClosingElement(expr))) return undefined;
  return expr;
}

/**
 * `true` se a árvore JSX contém um `<RequireEnv env="...">` ENVOLVENDO um componente (filho JSX).
 * Um `RequireEnv` sem filho (irmão do conteúdo) não guarda nada — não conta.
 */
function hasGuardingRequireEnv(node: ts.Node | undefined, env: string): boolean {
  if (!node) return false;
  let found = false;
  visit(node, (n) => {
    if (found) return;
    if (!ts.isJsxElement(n) && !ts.isJsxSelfClosingElement(n)) return;
    if (tagName(n) !== 'RequireEnv') return;
    if (jsxAttrString(jsxAttr(n, 'env')) !== env) return;
    const children = ts.isJsxElement(n) ? n.children : [];
    const wraps = children.some((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c)
      || (ts.isJsxExpression(c) && c.expression && (ts.isJsxElement(c.expression) || ts.isJsxSelfClosingElement(c.expression))));
    if (wraps) found = true;
  });
  return found;
}

function checkFront(appTsx: string): string[] {
  const v: string[] = [];
  const sf = parse(APP_TSX, appTsx, ts.ScriptKind.TSX);
  let lojistaRoutes = 0;
  let adminRoutes = 0;
  const visitRoute = (node: ts.Node, ancestors: JsxRouteEl[]): void => {
    if ((ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) && tagName(node) === 'Route') {
      const pathAttr = jsxAttr(node, 'path');
      const path = jsxAttrString(pathAttr);
      if (pathAttr && path === undefined) {
        v.push(`${APP_TSX}: <Route> com path não literal`);
      } else if (path !== undefined) {
        const isLojista = path === '/lojista' || path.startsWith('/lojista/');
        const isAdmin = path === '/admin' || path.startsWith('/admin/');
        if (isLojista || isAdmin) {
          if (isLojista) lojistaRoutes++;
          if (isAdmin) adminRoutes++;
          const el = routeElement(node);
          if (!jsxAttr(node, 'element')) {
            v.push(`${APP_TSX}: <Route path="${path}"> sem element`);
          } else if (el === undefined) {
            v.push(`${APP_TSX}: <Route path="${path}"> com element não-JSX (não verificável)`);
          } else if (path === '/lojista/nova-loja') {
            // Exceção intencional: a guarda aqui criaria um laço (RequireEnv redireciona para cá).
            const guarded = hasGuardingRequireEnv(el, 'seller') || hasGuardingRequireEnv(el, 'admin')
              || ancestors.some((a) => hasGuardingRequireEnv(routeElement(a), 'seller') || hasGuardingRequireEnv(routeElement(a), 'admin'));
            if (guarded) v.push(`${APP_TSX}: /lojista/nova-loja com RequireEnv (exceção intencional: sem guarda)`);
          } else if (isLojista) {
            const guarded = hasGuardingRequireEnv(el, 'seller')
              || ancestors.some((a) => hasGuardingRequireEnv(routeElement(a), 'seller'));
            if (!guarded) v.push(`${APP_TSX}: <Route path="${path}"> sem RequireEnv env="seller"`);
          } else {
            const guarded = hasGuardingRequireEnv(el, 'admin')
              || ancestors.some((a) => hasGuardingRequireEnv(routeElement(a), 'admin'));
            if (!guarded) v.push(`${APP_TSX}: <Route path="${path}"> sem RequireEnv env="admin" (nem no Route ancestral)`);
          }
        }
      }
      // Rotas aninhadas: filhas do elemento JSX (não do atributo `element`).
      if (ts.isJsxElement(node)) for (const c of node.children) visitRoute(c, [...ancestors, node]);
      return;
    }
    node.forEachChild((c) => visitRoute(c, ancestors));
  };
  visitRoute(sf, []);
  if (lojistaRoutes === 0) v.push(`${APP_TSX}: nenhuma rota /lojista/* encontrada (verificação vazia)`);
  if (adminRoutes === 0) v.push(`${APP_TSX}: nenhuma rota /admin/* encontrada (verificação vazia)`);
  return v;
}

function checkB0(files: Files, appTsx: string): string[] {
  return [...checkBackend(files), ...checkFront(appTsx)];
}

// ================================================================================================ testes
const files = realFiles();
const appTsx = fs.readFileSync(path.join(repoDir, APP_TSX), 'utf8');
const withFile = (f: string, text: string): Files => ({ ...files, [f]: text });

describe('B0-D2 — inventário de rotas B2B (backend)', () => {
  it('código real: nenhuma violação; o inventário não é vazio', () => {
    const { violations, routes } = analyzeBackend(files);
    expect(violations).toEqual([]);
    expect(routes.length).toBeGreaterThan(0);
  });

  it('mutação: remover requireStore de uma rota /crm reprova', () => {
    const f = 'src/modules/leads/leads.routes.ts';
    const from = "leadsRouter.use('/crm', authenticate, requireStore('seller'));";
    expect(files[f].includes(from), from).toBe(true);
    const mutated = withFile(f, files[f].replace(from, "leadsRouter.use('/crm', authenticate);"));
    expect(checkBackend(mutated)).not.toEqual([]);
    expect(checkBackend(mutated).some((m) => /sem requireStore/.test(m))).toBe(true);
  });

  it('negativos: rota nova sem guarda; só authenticate; ordem trocada; rota antes do use', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    // rota nova /crm/relatorios declarada ANTES do use que guarda /crm
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.get('/crm/relatorios', ${handler});\nxRouter.use('/crm', authenticate, requireStore('seller'));\n`))).not.toEqual([]);
    // /inventory com só authenticate
    expect(checkBackend(withFile('src/modules/vehicles/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/inventory', authenticate);\nxRouter.get('/inventory/vehicles', ${handler});\n`))).not.toEqual([]);
    // ordem trocada dentro da chamada (requireStore antes de authenticate)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/crm', requireStore('seller'), authenticate);\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
    // requireStore só em comentário não conta
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\n// requireStore('seller') protege esta rota\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
  });

  it('F-5 Fase 1: /research é classe B2B antes da primeira rota (mutação sem guarda reprova)', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    // rota B1 sintética sem guardas
    expect(checkBackend(withFile('src/modules/research/research.routes.ts',
      `${head}export const researchRouter = Router();\nresearchRouter.get('/research/projects', ${handler});\n`))).not.toEqual([]);
    // só authenticate não basta
    expect(checkBackend(withFile('src/modules/research/research.routes.ts',
      `${head}export const researchRouter = Router();\nresearchRouter.use('/research', authenticate);\nresearchRouter.post('/research/projects', ${handler});\n`))).not.toEqual([]);
    // cadeia correta passa; /researchx não é a classe B1
    expect(checkBackend(withFile('src/modules/research/research.routes.ts',
      `${head}export const researchRouter = Router();\nresearchRouter.use('/research', authenticate, requireStore('seller'));\nresearchRouter.get('/research/projects', ${handler});\n`))).toEqual([]);
  });

  it('negativos: referência nua a requireStore; guarda após o handler; guarda de outro arquivo; alias', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    // referência nua a requireStore (fábrica sem chamada)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/crm', authenticate, requireStore);\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
    // guarda após o handler
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/crm', authenticate);\nxRouter.get('/crm/leads', ${handler}, requireStore('seller'));\n`))).not.toEqual([]);
    // guarda importada de outro arquivo, sem registro (fail-closed)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      "import { Router } from 'express';\nimport { sellerOnly } from './guards.js';\nimport { ah } from '../../shared/http.js';\n"
      + `export const xRouter = Router();\nxRouter.use('/crm', sellerOnly);\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
    // alias válido (import { requireStore as rs }) resolve pela origem — passa
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      "import { Router } from 'express';\nimport { authenticate, requireStore as rs } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n"
      + `export const xRouter = Router();\nxRouter.use('/crm', authenticate, rs('seller'));\nxRouter.get('/crm/leads', ${handler});\n`))).toEqual([]);
    // alias da origem errada não resolve — reprova
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      "import { Router } from 'express';\nimport { authenticate } from '../../shared/auth.js';\nimport { requireStore as rs } from './guards.js';\nimport { ah } from '../../shared/http.js';\n"
      + `export const xRouter = Router();\nxRouter.use('/crm', authenticate, rs('seller'));\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
    // definição local sombreando o import (impostor de mesmo nome) — reprova
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nfunction requireStore() { return (req: any, res: any, next: any) => next(); }\nxRouter.use('/crm', authenticate, requireStore('seller'));\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
  });

  it('negativos: registro condicional/dinâmico, caminho não-literal, router.route(...), fora de *.routes.ts', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    // registro condicional (if)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nif (true) { xRouter.use('/crm', authenticate, requireStore('seller')); }\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
    // caminho não-literal (identificador)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nconst p = '/crm/leads';\nxRouter.get(p, ${handler});\n`))).not.toEqual([]);
    // caminho não-literal (template com substituição)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nconst s = 'leads';\nxRouter.get(\`/crm/\${s}\`, ${handler});\n`))).not.toEqual([]);
    // router.route(...)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/crm', authenticate, requireStore('seller'));\nxRouter.route('/crm/leads').get(${handler});\n`))).not.toEqual([]);
    // chamada de router fora de arquivo *.routes.ts (arquivo novo fora do glob)
    expect(checkBackend(withFile('src/modules/leads/extra.ts',
      `${head}export const r = Router();\nr.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
    // array de middlewares não suportado (fail-closed)
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/crm', [authenticate, requireStore('seller')]);\nxRouter.get('/crm/leads', ${handler});\n`))).not.toEqual([]);
  });

  it('negativos: use de prefixo e montagem de sub-router trocados de ordem', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    const good = `${head}export const storesRouter = Router();\n`
      + `storesRouter.use(['/stores', '/invitations'], authenticate);\n`
      + `const current = Router();\ncurrent.use(requireStore('seller'));\ncurrent.get('/', ${handler});\n`
      + `storesRouter.use('/stores/current', current);\n`;
    expect(checkBackend(withFile('src/modules/stores/x.routes.ts', good))).toEqual([]);
    // MUTAÇÃO: montagem antes do use que guarda /stores — o authenticate nunca executa para /stores/current
    const swapped = `${head}export const storesRouter = Router();\n`
      + `const current = Router();\ncurrent.use(requireStore('seller'));\ncurrent.get('/', ${handler});\n`
      + `storesRouter.use('/stores/current', current);\n`
      + `storesRouter.use(['/stores', '/invitations'], authenticate);\n`;
    const v = checkBackend(withFile('src/modules/stores/x.routes.ts', swapped));
    expect(v).not.toEqual([]);
    expect(v.some((m) => /sem authenticate/.test(m))).toBe(true);
  });

  it('negativos: rota /admin sem requirePlatformAdmin; /admin com requireStore', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requirePlatformAdmin, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    expect(checkBackend(withFile('src/modules/admin/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/admin', authenticate);\nxRouter.get('/admin/overview', ${handler});\n`))).not.toEqual([]);
    expect(checkBackend(withFile('src/modules/admin/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/admin', authenticate, requireStore('seller'));\nxRouter.get('/admin/overview', ${handler});\n`))).not.toEqual([]);
  });

  it('negativos: exceções desatualizadas e exceção órfã', () => {
    // POST /stores com requireStore adicionado — a exceção registrada diverge da guarda real
    const f = 'src/modules/stores/stores.routes.ts';
    const from = "storesRouter.post('/stores', requireVerifiedEmail, ah(";
    expect(files[f].includes(from), from).toBe(true);
    const mutated = withFile(f, files[f].replace(from, "storesRouter.post('/stores', requireVerifiedEmail, requireStore('seller'), ah("));
    expect(checkBackend(mutated)).not.toEqual([]);
    // GET /plans removido — a entrada da lista vira órfã
    const b = 'src/modules/billing/billing.routes.ts';
    const plans = "billingRouter.get('/plans', ah(async (_req, res) => {\n  res.json({ plans: await svc.listActivePlans() });\n}));\n";
    expect(files[b].includes(plans), 'GET /plans').toBe(true);
    expect(checkBackend(withFile(b, files[b].replace(plans, '')))).not.toEqual([]);
  });

  it('limitação conhecida (§5.6): requireStore com papel inválido passa aqui (o typecheck do verify pega)', () => {
    const head = "import { Router } from 'express';\nimport { authenticate, requireStore } from '../../shared/auth.js';\nimport { ah } from '../../shared/http.js';\n";
    const handler = "ah(async (req, res) => { res.json({}); })";
    // 'buyer' não é um StoreRole: o erro é de tipo, não de inventário. Este teste registra o limite —
    // se um dia o inventário passar a validar papéis, ele deve ser atualizado junto com o §5.6.
    expect(checkBackend(withFile('src/modules/leads/x.routes.ts',
      `${head}export const xRouter = Router();\nxRouter.use('/crm', authenticate, requireStore('buyer'));\nxRouter.get('/crm/leads', ${handler});\n`))).toEqual([]);
  });
});

describe('B0-D2 — inventário de rotas B2B (front, App.tsx)', () => {
  it('código real: nenhuma violação', () => {
    expect(checkFront(appTsx)).toEqual([]);
  });

  it('negativos: remover RequireEnv de /lojista/leads; rota /lojista nova sem guarda', () => {
    const from = '          <Route path="/lojista/leads" element={<RequireEnv env="seller"><Leads /></RequireEnv>} />';
    expect(appTsx.includes(from), from).toBe(true);
    expect(checkFront(appTsx.replace(from, '          <Route path="/lojista/leads" element={<Leads />} />'))).not.toEqual([]);
    // rota nova /lojista/nova sem RequireEnv e fora da lista de exceções
    const anchor = '          <Route path="/lojista/configuracoes" element={<RequireEnv env="seller"><StoreSettings /></RequireEnv>} />';
    expect(appTsx.includes(anchor), anchor).toBe(true);
    const added = appTsx.replace(anchor, `${anchor}\n          <Route path="/lojista/nova" element={<More />} />`);
    expect(checkFront(added)).not.toEqual([]);
  });

  it('negativos: remover RequireEnv env="admin" do pai de /admin/*; guardar /lojista/nova-loja', () => {
    const from = '        <Route element={<RequireAuth><RequireEnv env="admin"><AdminLayout /></RequireEnv></RequireAuth>}>';
    expect(appTsx.includes(from), from).toBe(true);
    expect(checkFront(appTsx.replace(from, '        <Route element={<RequireAuth><AdminLayout /></RequireAuth>}>'))).not.toEqual([]);
    // /lojista/nova-loja COM guarda criaria um laço de redirecionamento — a exceção exige ausência
    const nova = '          <Route path="/lojista/nova-loja" element={<Onboarding />} />';
    expect(appTsx.includes(nova), nova).toBe(true);
    expect(checkFront(appTsx.replace(nova, '          <Route path="/lojista/nova-loja" element={<RequireEnv env="seller"><Onboarding /></RequireEnv>} />'))).not.toEqual([]);
  });
});

describe('B0-D2 — inventário combinado (backend + front)', () => {
  it('código real: nenhuma violação', () => {
    expect(checkB0(files, appTsx)).toEqual([]);
  });
});
