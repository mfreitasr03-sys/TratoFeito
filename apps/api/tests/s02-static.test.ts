/**
 * S0.2 PR 2b — verificações estáticas S1–S4 e S6–S8 (TEST_STRATEGY, linhas TPG e TCOV); S5 desde o PR 4 (H4).
 *
 * Cada regra roda sobre o código real do repositório e, em seguida, sobre fontes sintéticas em memória que a violam:
 * uma verificação que não falha no caso negativo reprova o teste. As regras leem a árvore sintática (API do compilador
 * TypeScript), não texto bruto: comentários não contam; literais de string e de template contam.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { PR4_DELIVERED_KINDS, UNIT_KINDS } from '../src/worker/protocol/unit-kinds.js';

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(apiDir, '../..');
const PROTOCOL_DIR = 'src/worker/protocol/';
const CURRENT_PR = '3'; // PR 3 (G3): 13 tipos
// PR 4 (H2, decisão "incremental"): o inventário do PR ≤ 3 mais a lista explícita dos tipos do PR 4 já entregues; cada
// um deles precisa estar no inventário com PR 4. Ao fim do PR 4 (H6), os 20 tipos e CURRENT_PR = '4'.
const PR4_EXPECTED_DELIVERED = ['tx0', 'tx1', 'tx2', 'tx3', 'txf', 'run_metrics', 'ingest_blocked_audit']; // H2: tx0, tx1; H3: tx3; H4: tx2; H5: txf; H6: run_metrics, ingest_blocked_audit (inventário fechado)

const SELF = 'tests/s02-static.test.ts';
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

const parse = (name: string, text: string) => ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
const isProtocol = (f: string) => f.startsWith(PROTOCOL_DIR);
const isTest = (f: string) => f.startsWith('tests/');
const isScript = (f: string) => f.startsWith('scripts/');

function visit(node: ts.Node, fn: (n: ts.Node) => void): void { fn(node); node.forEachChild((c) => visit(c, fn)); }

function imports(sf: ts.SourceFile): { spec: string; typeOnly: boolean; names: string[] }[] {
  const out: { spec: string; typeOnly: boolean; names: string[] }[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const cl = st.importClause;
      const names: string[] = [];
      let allType = !!cl?.isTypeOnly;
      if (cl && !cl.isTypeOnly) {
        if (cl.name) { names.push(cl.name.text); allType = false; } else allType = true;
        const nb = cl.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) { names.push(nb.name.text); allType = false; }
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) { names.push(el.name.text); if (!el.isTypeOnly) allType = false; }
        }
      }
      out.push({ spec: st.moduleSpecifier.text, typeOnly: !cl ? false : allType, names });
    }
    if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) out.push({ spec: st.moduleSpecifier.text, typeOnly: st.isTypeOnly, names: [] });
  }
  visit(sf, (n) => {
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) out.push({ spec: n.arguments[0].text, typeOnly: false, names: [] });
  });
  return out;
}

function resolveSpec(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  return path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\.js$/, '.ts');
}

function literals(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  visit(sf, (n) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) out.push([n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join(' '));
  });
  return out;
}

// ---------------------------------------------------------------------------------------------- S1
const S1_ALLOWED = new Set(['src/db/pool.ts', `${PROTOCOL_DIR}protocol-pool.ts`, `${PROTOCOL_DIR}dedicated-client.ts`]);
function checkS1(files: Files, lock: string): string[] {
  const v: string[] = [];
  for (const [f, text] of Object.entries(files)) {
    if (S1_ALLOWED.has(f) || isTest(f) || isScript(f)) continue;
    for (const im of imports(parse(f, text))) if ((im.spec === 'pg' || im.spec.startsWith('pg/')) && !im.typeOnly) v.push(`${f}: importação de pg com valor`);
  }
  const pkgs = Object.keys((JSON.parse(lock) as { packages: Record<string, unknown> }).packages);
  const pgCopies = pkgs.filter((k) => /(^|\/)node_modules\/pg$/.test(k));
  if (pgCopies.length !== 1) v.push(`package-lock: ${pgCopies.length} cópias de pg`);
  if (pkgs.some((k) => /(^|\/)node_modules\/pg-native$/.test(k))) v.push('package-lock: pg-native presente');
  return v;
}

// ---------------------------------------------------------------------------------------------- S2
/** Além do envoltório, o módulo dos `Client` dedicados conecta os seus próprios `Client` (exigido pela S1); ver relatório. */
const S2_CONNECT_ALLOWED = new Set([`${PROTOCOL_DIR}envelope.ts`, `${PROTOCOL_DIR}dedicated-client.ts`]);
/**
 * Tipos que dão a um parâmetro a capacidade de consultar por uma conexão do pool (Queryable = Pick<Pool, 'query'>):
 * por nome, por `Pick<…, 'query'>` e por acesso indexado `Pool['query']`. `pg.ClientBase` não entra (decisão do
 * responsável: a S2 mira quem cria ou abre pools e clientes).
 */
function isQueryableType(t: string): boolean {
  return /\b(Queryable|PoolClient)\b/.test(t)
    || /Pick ?<[^>]*\b(Pool|Client|PoolClient)\b[^>]*['"]query['"]/.test(t)
    || /\b(Pool|Client|PoolClient)\s*\[\s*['"]query['"]\s*\]/.test(t);
}

function checkS2(files: Files): string[] {
  const v: string[] = [];
  for (const [f, text] of Object.entries(files)) {
    if (!isProtocol(f)) continue;
    const sf = parse(f, text);
    for (const im of imports(sf)) {
      const r = resolveSpec(f, im.spec);
      if (r === 'src/db/pool.ts' && !im.typeOnly) v.push(`${f}: importa db/pool.js com valor`);
    }
    // PR2B2-03: aliases de tipo locais (type Q = Pick<pg.Pool, 'query'>; interface I { query: pg.Pool['query'] })
    const queryableAliases = new Set<string>();
    visit(sf, (n) => {
      if (ts.isTypeAliasDeclaration(n) && isQueryableType(n.type.getText(sf).replace(/\s+/g, ' '))) queryableAliases.add(n.name.text);
      if (ts.isInterfaceDeclaration(n) && n.members.some((m) => ts.isPropertySignature(m) && m.type && isQueryableType(m.type.getText(sf).replace(/\s+/g, ' ')))) queryableAliases.add(n.name.text);
    });
    visit(sf, (n) => {
      if (ts.isCallExpression(n) && !S2_CONNECT_ALLOWED.has(f)) {
        const e = n.expression;
        const viaDot = ts.isPropertyAccessExpression(e) && e.name.text === 'connect';
        const viaBracket = ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) && e.argumentExpression.text === 'connect';
        if (viaDot || viaBracket) v.push(`${f}: .connect()`);
      }
      if ((ts.isParameter(n)) && n.type && f !== `${PROTOCOL_DIR}envelope.ts`) {
        const t = n.type.getText(sf).replace(/\s+/g, ' ');
        const aliasHit = [...queryableAliases].some((a) => new RegExp(`\\b${a}\\b`).test(t));
        if (isQueryableType(t) || aliasHit) v.push(`${f}: parâmetro ${t}`);
      }
    });
  }
  return v;
}

// ---------------------------------------------------------------------------------------------- S3
const TX_WORDS = /\b(BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT|SET\s+TRANSACTION|SET\s+SESSION\s+CHARACTERISTICS)\b/i;
const S3_TX_ALLOWED = new Set([`${PROTOCOL_DIR}envelope.ts`, `${PROTOCOL_DIR}autotest.ts`]);
// PR 3 (G3, D3-4): o módulo de corpos existe, FORA do protocolo (SA §3.4: "não é módulo do protocolo"); a regra vale para
// todo arquivo do diretório (no PR 2b, o caminho previsto era `protocol/bodies.ts`, que nunca existiu)
const BODIES_DIR = 'src/worker/bodies/';
const BODIES_MODULE = `${BODIES_DIR}run-orphans.ts`;
const isBodies = (f: string) => f.startsWith(BODIES_DIR);
const SET_STMT = /(^|;)\s*SET\s/i;
const SET_APP = /(^|;)\s*SET\s+(SESSION\s+)?application_name\b|set_config\s*\(\s*'application_name'/i;
function checkS3(files: Files): string[] {
  const v: string[] = [];
  for (const [f, text] of Object.entries(files)) {
    const sf = parse(f, text);
    const lits = literals(sf);
    if ((isProtocol(f) || isBodies(f)) && !S3_TX_ALLOWED.has(f)) {
      for (const l of lits) if (TX_WORDS.test(l)) v.push(`${f}: literal de transação "${l.slice(0, 60)}"`);
    }
    if (isBodies(f)) {
      for (const im of imports(sf)) if (im.spec === 'pg' || im.spec.startsWith('pg/') || resolveSpec(f, im.spec) === 'src/db/pool.ts') v.push(`${f}: módulo de corpos importa ${im.spec}`);
      for (const l of lits) if (SET_STMT.test(l)) v.push(`${f}: módulo de corpos envia SET "${l.slice(0, 60)}"`);
      visit(sf, (n) => { if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'connect') v.push(`${f}: módulo de corpos chama .connect()`); });
    }
    if (f !== `${PROTOCOL_DIR}protocol-pool.ts`) for (const l of lits) if (SET_APP.test(l)) v.push(`${f}: SET application_name / set_config`);
    const strip = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) ? strip(e.expression) : e;
    // PR2B2-03: aliases locais de pg.defaults (const d = pg.defaults; const { defaults } = pg)
    const aliases = new Set<string>(['defaults']);
    visit(sf, (n) => {
      if (ts.isVariableDeclaration(n) && n.initializer) {
        const init = strip(n.initializer);
        const isDef = (ts.isPropertyAccessExpression(init) && init.name.text === 'defaults') || (ts.isIdentifier(init) && aliases.has(init.text));
        if (isDef && ts.isIdentifier(n.name)) aliases.add(n.name.text);
        if (ts.isObjectBindingPattern(n.name)) for (const el of n.name.elements) if ((el.propertyName ?? el.name).getText(sf) === 'defaults' && ts.isIdentifier(el.name)) aliases.add(el.name.text);
      }
    });
    const isDefaultsExpr = (e: ts.Expression): boolean => {
      const t = strip(e);
      return (ts.isPropertyAccessExpression(t) && t.name.text === 'defaults') || (ts.isIdentifier(t) && aliases.has(t.text));
    };
    const KEYS = ['application_name', 'fallback_application_name', 'options'];
    visit(sf, (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.arguments[0]) {
        const obj = n.expression.expression.text;
        const fn = n.expression.name.text;
        if (obj === 'Object' && ['assign', 'defineProperty', 'defineProperties'].includes(fn) && isDefaultsExpr(n.arguments[0])) v.push(`${f}: Object.${fn} em pg.defaults`);
        if (obj === 'Reflect' && ['set', 'defineProperty'].includes(fn) && isDefaultsExpr(n.arguments[0])) {
          const k = n.arguments[1];
          if (!k || !ts.isStringLiteralLike(k) || KEYS.includes(k.text)) v.push(`${f}: Reflect.${fn} em pg.defaults`);
        }
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const lhs = strip(n.left);
        let key: string | undefined;
        let obj: ts.Expression | undefined;
        if (ts.isPropertyAccessExpression(lhs)) { key = lhs.name.text; obj = lhs.expression; }
        else if (ts.isElementAccessExpression(lhs) && ts.isStringLiteralLike(lhs.argumentExpression)) { key = lhs.argumentExpression.text; obj = lhs.expression; }
        if (key && obj && isDefaultsExpr(obj) && KEYS.includes(key)) v.push(`${f}: atribuição a pg.defaults.${key}`);
      }
    });
  }
  return v;
}

// ---------------------------------------------------------------------------------------------- S4
const PR_ORDER = ['2b', '2c', '3', '4'];
function inventoryKinds(arch: string, upToPr: string): string[] {
  const kinds: string[] = [];
  const lines = arch.split('\n');
  const start = lines.findIndex((l) => /^\|\s*Tipo\b/.test(l));
  if (start < 0) throw new Error('tabela do inventário não encontrada');
  for (let i = start + 2; i < lines.length && lines[i].startsWith('|'); i++) {
    const cells = lines[i].split('|').map((c) => c.trim());
    const kind = cells[1].replace(/`/g, '');
    const pr = (cells[cells.length - 2].match(/^(2b|2c|3|4)\b/) ?? [])[1];
    if (pr && PR_ORDER.indexOf(pr) <= PR_ORDER.indexOf(upToPr)) kinds.push(kind);
  }
  return kinds;
}

// ---------------------------------------------------------------------------------------------- S6
const FORBIDDEN_CALLS = new Set(['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout', 'setInterval']);
function markedRegions(sf: ts.SourceFile, tag: 'capture' | 'exit'): ts.Node[][] {
  const text = sf.getFullText();
  const regions: ts.Node[][] = [];
  const re = new RegExp(`@s6-${tag}-begin[\\s\\S]*?@s6-${tag}-end`, 'g');
  for (const m of text.matchAll(re)) {
    const a = m.index!;
    const b = a + m[0].length;
    const nodes: ts.Node[] = [];
    visit(sf, (n) => { if (n.getStart(sf) >= a && n.getEnd() <= b && n.kind !== ts.SyntaxKind.SourceFile) nodes.push(n); });
    regions.push(nodes);
  }
  return regions;
}

function checkS6(files: Files, required: { file: string; tag: 'capture' | 'exit' }[]): string[] {
  const v: string[] = [];
  const host = ts.createCompilerHost({ strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext });
  const abs = (f: string) => path.join(apiDir, f);
  const orig = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, onErr, create) => {
    const rel = path.relative(apiDir, name).split(path.sep).join('/');
    if (files[rel] !== undefined) return ts.createSourceFile(name, files[rel], lang, true);
    return orig(name, lang, onErr, create);
  };
  host.fileExists = ((fe) => (name: string) => files[path.relative(apiDir, name).split(path.sep).join('/')] !== undefined || fe(name))(host.fileExists.bind(host));
  host.readFile = ((rf) => (name: string) => files[path.relative(apiDir, name).split(path.sep).join('/')] ?? rf(name))(host.readFile.bind(host));
  const roots = [...new Set(required.map((r) => abs(r.file)))];
  const program = ts.createProgram(roots, { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, noEmit: true, skipLibCheck: true }, host);
  const checker = program.getTypeChecker();
  const isPromiseLike = (t: ts.Type): boolean => {
    if (t.isUnion()) return t.types.some(isPromiseLike);
    return !!t.getProperty('then');
  };
  for (const r of required) {
    const sf = program.getSourceFile(abs(r.file));
    if (!sf) { v.push(`${r.file}: ausente`); continue; }
    for (const d of program.getSemanticDiagnostics(sf)) v.push(`${r.file}: erro de tipo: ${ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 120)}`);
    const regions = markedRegions(sf, r.tag);
    if (!regions.length) { v.push(`${r.file}: bloco ${r.tag} não marcado`); continue; }
    for (const nodes of regions) {
      for (const n of nodes) {
        if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) v.push(`${r.file}: ${r.tag}: await/yield`);
        if (ts.isPropertyAccessExpression(n) && ['then', 'catch', 'finally'].includes(n.name.text)) v.push(`${r.file}: ${r.tag}: .${n.name.text}`);
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) v.push(`${r.file}: ${r.tag}: função async`);
        if (ts.isCallExpression(n)) {
          const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : ts.isIdentifier(n.expression) ? n.expression.text : '';
          if (FORBIDDEN_CALLS.has(callee)) v.push(`${r.file}: ${r.tag}: ${callee}`);
          const allowedConnect = r.tag === 'capture' && callee === 'connect';
          if (!allowedConnect && isPromiseLike(checker.getTypeAtLocation(n))) v.push(`${r.file}: ${r.tag}: chamada que devolve promessa (${n.expression.getText(sf)})`);
        }
      }
      if (r.tag === 'capture' && r.file.endsWith('probe.ts')) {
        // PR2B2-03: a leitura de G_p (captureGeneration) precisa estar dentro da região marcada, e só nela
        const inside = nodes.filter((n) => ts.isCallExpression(n) && /captureGeneration$/.test(n.expression.getText(sf))).length;
        let total = 0;
        visit(sf, (n) => { if (ts.isCallExpression(n) && /captureGeneration$/.test(n.expression.getText(sf))) total++; });
        if (inside !== 1 || total !== 1) v.push(`${r.file}: captureGeneration fora da região marcada (dentro ${inside}, total ${total})`);
      }
      if (r.tag === 'capture' && r.file.endsWith('envelope.ts')) {
        // a captura (beforeAcquire) e o pool.connect() em instruções consecutivas do mesmo bloco
        const stmts = nodes.filter((n) => ts.isStatement(n) && n.parent && ts.isBlock(n.parent)) as ts.Statement[];
        const iCap = stmts.findIndex((s) => /beforeAcquire/.test(s.getText(sf)));
        const iCon = stmts.findIndex((s) => /\.connect\(\)/.test(s.getText(sf)));
        if (iCap < 0 || iCon < 0 || iCon !== iCap + 1 || stmts[iCap].parent !== stmts[iCon].parent) v.push(`${r.file}: captura e pool.connect() não estão em instruções consecutivas do mesmo bloco`);
      }
    }
  }
  return v;
}

const S6_REQUIRED = [
  { file: `${PROTOCOL_DIR}probe.ts`, tag: 'capture' as const },
  { file: `${PROTOCOL_DIR}pause-controller.ts`, tag: 'exit' as const },
  { file: `${PROTOCOL_DIR}pause-controller.ts`, tag: 'capture' as const },
  { file: `${PROTOCOL_DIR}envelope.ts`, tag: 'capture' as const },
];

// ---------------------------------------------------------------------------------------------- S7
function checkS7(files: Files): string[] {
  const v: string[] = [];
  for (const f of [`${PROTOCOL_DIR}protocol-pool.ts`, `${PROTOCOL_DIR}dedicated-client.ts`]) {
    const sf = parse(f, files[f] ?? '');
    visit(sf, (n) => {
      if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && n.name.getText(sf).replace(/['"]/g, '') === 'pipeline') {
        const val = ts.isPropertyAssignment(n) ? n.initializer.getText(sf) : 'pipeline';
        if (val !== 'false') v.push(`${f}: pipeline = ${val}`);
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const l = n.left;
        const name = ts.isPropertyAccessExpression(l) ? l.name.text : ts.isElementAccessExpression(l) && ts.isStringLiteralLike(l.argumentExpression) ? l.argumentExpression.text : '';
        if (name === 'pipeline' && n.right.getText(sf) !== 'false') v.push(`${f}: atribuição pipeline = ${n.right.getText(sf)}`);
      }
      if (ts.isCallExpression(n) && /Object\.defineProperty$/.test(n.expression.getText(sf)) && n.arguments[1] && ts.isStringLiteralLike(n.arguments[1]) && n.arguments[1].text === 'pipeline') {
        v.push(`${f}: defineProperty pipeline`);
      }
    });
  }
  return v;
}

// ---------------------------------------------------------------------------------------------- S8
const FACTORY = 'tests/support/protocol-test-factory.ts';
const INTERNAL = `${PROTOCOL_DIR}envelope-internal.ts`;
const PUBLIC_ENVELOPE = `${PROTOCOL_DIR}envelope.ts`;
const TEST_HOOKS = ['onRfqListenerInstall', 'onProbeClassified', 'onProbeConnectRequested', 'connectionSource', 'testConnectionSource'];
function checkS8(files: Files): string[] {
  const v: string[] = [];
  for (const [f, text] of Object.entries(files)) {
    const sf = parse(f, text);
    for (const im of imports(sf)) {
      const r = resolveSpec(f, im.spec);
      if (r === FACTORY && !isTest(f)) v.push(`${f}: importa a fábrica de teste`);
      if (r === INTERNAL && f !== FACTORY) v.push(`${f}: importa o módulo interno`);
    }
    if (f !== INTERNAL) {
      visit(sf, (n) => {
        if (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ExtendsKeyword && /\b(UnitEnvelope|OrphanSweep|PauseController)\b/.test(n.getText(sf))) v.push(`${f}: estende classe com ganchos de teste`);
      });
    }
  }
  // o módulo público não exporta nem aceita o gancho como opção
  const pub = parse(PUBLIC_ENVELOPE, files[PUBLIC_ENVELOPE] ?? '');
  visit(pub, (n) => {
    if ((ts.isInterfaceDeclaration(n) || ts.isTypeLiteralNode(n)) ) {
      for (const m of n.members) if (m.name && TEST_HOOKS.includes(m.name.getText(pub))) v.push(`${PUBLIC_ENVELOPE}: opção ${m.name.getText(pub)} num tipo`);
    }
    if (ts.isExportDeclaration(n) && /onRfqListenerInstall/.test(n.getText(pub))) v.push(`${PUBLIC_ENVELOPE}: exporta o gancho`);
    if ((ts.isFunctionDeclaration(n) || ts.isVariableStatement(n)) && n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && /onRfqListenerInstall/.test((ts.isFunctionDeclaration(n) ? n.name?.text : n.getText(pub)) ?? '')) v.push(`${PUBLIC_ENVELOPE}: exporta o gancho`);
    if (ts.isConstructorDeclaration(n) && /onRfqListenerInstall|connectionSource/i.test(n.parameters.map((p) => p.getText(pub)).join(','))) v.push(`${PUBLIC_ENVELOPE}: construtor aceita o gancho`);
  });
  return v;
}

// ---------------------------------------------------------------------------------------------- NA (PR 2c-1 → 2c-2 F4)
/**
 * Ponto único de ativação do motor novo. No PR 2c-1 (adendo do PR 2c, seção 5) era a não ativação: nada fora do
 * protocolo importava as unidades, o runtime nem `params-env.ts`. Na F4 do PR 2c-2, que liga o boot, a regra passa a ser:
 * - as unidades e o runtime só são importados de dentro do protocolo, com uma exceção: `src/worker/entry.ts` importa
 *   `runtime/boot.ts` (e só ele) do runtime;
 * - `src/worker/params-env.ts` só é importado por `src/worker/entry.ts`;
 * - `src/worker.ts` só importa `src/worker/entry.ts` de `src/worker/`, e nada do protocolo;
 * - `src/shared/jobs.ts` não importa nada de `src/worker/`.
 */
const UNITS_DIR = `${PROTOCOL_DIR}units/`;
const RUNTIME_DIR = `${PROTOCOL_DIR}runtime/`;
const ENTRY = 'src/worker/entry.ts';
const BOOT = `${RUNTIME_DIR}boot.ts`;
function checkNA(files: Files): string[] {
  const v: string[] = [];
  for (const [f, text] of Object.entries(files)) {
    if (isTest(f) || isScript(f)) continue;
    for (const im of imports(parse(f, text))) {
      const r = resolveSpec(f, im.spec);
      if (!r) continue;
      if ((r.startsWith(UNITS_DIR) || r.startsWith(RUNTIME_DIR)) && !isProtocol(f) && !(f === ENTRY && r === BOOT)) v.push(`${f}: importa ${r}`);
      if (r === 'src/worker/params-env.ts' && f !== ENTRY) v.push(`${f}: importa ${r}`);
      if (f === 'src/worker.ts' && (r.startsWith(PROTOCOL_DIR) || (r.startsWith('src/worker/') && r !== ENTRY))) v.push(`${f}: importa ${r}`);
      if (f === 'src/shared/jobs.ts' && r.startsWith('src/worker/')) v.push(`${f}: importa ${r}`);
    }
  }
  return v;
}

// ---------------------------------------------------------------------------------------------- LQ (PR 2c-2)
/**
 * Fila anterior fora dos caminhos de produção (PR 2c-2, F1; critério de aceite 5 do F0): nenhum arquivo de `src/` fora
 * do protocolo tem SQL que atualize `jobs` (as decisões de posse — claim, conclusão, falha, recuperação — são unidades do
 * protocolo; `enqueue` é `INSERT` e a limpeza é `DELETE` de jobs encerrados); nenhum arquivo de `src/` declara, exporta
 * ou importa os nomes da fila anterior (`runOne`, `recoverStale`, `startWorker`, `VISIBILITY_TIMEOUT_SECONDS`).
 */
const LEGACY_NAMES = new Set(['runOne', 'recoverStale', 'startWorker', 'VISIBILITY_TIMEOUT_SECONDS']);
const UPDATE_JOBS = /\bUPDATE\s+(?:public\.)?jobs\b/i;
function checkLQ(files: Files): string[] {
  const v: string[] = [];
  for (const [f, text] of Object.entries(files)) {
    if (isTest(f) || isScript(f) || !f.startsWith('src/')) continue;
    const sf = parse(f, text);
    if (!isProtocol(f) && literals(sf).some((l) => UPDATE_JOBS.test(l))) v.push(`${f}: SQL que atualiza jobs fora do protocolo`);
    for (const im of imports(sf)) for (const n of im.names) if (LEGACY_NAMES.has(n)) v.push(`${f}: importa ${n}`);
    visit(sf, (n) => {
      const name = (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) || ts.isClassDeclaration(n)) && n.name && ts.isIdentifier(n.name) ? n.name.text
        : ts.isExportSpecifier(n) ? n.name.text : undefined;
      if (name && LEGACY_NAMES.has(name)) v.push(`${f}: declara ${name}`);
    });
  }
  return v;
}

// ---------------------------------------------------------------------------------------------- S5 (PR 4, H4)
/**
 * S5 (TEST_STRATEGY; SYSTEM_ARCHITECTURE §1, D-4; decisão D-S5): o ponto de entrada D (`ingestion.direct.ts`) só é alcançado
 * por arquivos de `tests/` e `scripts/`. Para todo arquivo de `src/` (exceto o próprio módulo D), reprova:
 * - **alcance pelo grafo de importação** de `src/`, por qualquer cadeia (direta ou indireta), com as arestas de `import`
 *   (nominal, `* as`, padrão, só de tipo), `export … from` (reexportação), `import x = require(...)`, `import()` e
 *   `require()`/`createRequire(...)(...)` com literal: o módulo de `src/` que alcança D é violação, não só o que o importa;
 * - **`import()` ou `require()` com argumento não literal** (não verificável estaticamente);
 * - **referência por texto**: literal (de string ou de template) que resolva para o módulo D ou contenha `ingestion.direct`, em
 *   `src/` e nos arquivos de configuração da API (`package.json`, `tsconfig*.json`, `vitest*.ts`), e qualquer menção em
 *   arquivos não TypeScript de `src/` (SQL e JSON);
 * - **reintrodução de um ponto D** fora do módulo D: declaração ou exportação de `runSource`, `claimFeedRun`, `ingestPartnerFeed`,
 *   `DIRECT_PATH` ou `DIRECT_PATH_ORPHAN_GRACE_SECONDS` em `src/`.
 * `dist/` fica fora da análise. Comentários não contam (árvore sintática).
 */
const D_MODULE = 'src/modules/market-radar/ingestion.direct.ts';
const D_NAMES = new Set(['runSource', 'claimFeedRun', 'ingestPartnerFeed', 'DIRECT_PATH', 'DIRECT_PATH_ORPHAN_GRACE_SECONDS']);
const D_TEXT = /ingestion\.direct\b/;

/** Arestas de módulo de um arquivo: todo especificador estático e os não literais (`null`). */
function moduleEdges(sf: ts.SourceFile): (string | null)[] {
  const out: (string | null)[] = [];
  const arg = (a: ts.Expression | undefined) => (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) ? a.text : null);
  visit(sf, (n) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) out.push(arg(n.moduleReference.expression));
    else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const isDynImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      // require(...), createRequire(...)(...) e qualquer chamada a um identificador `require`
      const isRequire = (ts.isIdentifier(callee) && callee.text === 'require') || (ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'createRequire');
      if (isDynImport || isRequire) out.push(arg(n.arguments[0]));
    }
  });
  return out;
}

function checkS5(files: Files, configs: Record<string, string>, otherSrc: Record<string, string>): string[] {
  const v: string[] = [];
  const src = Object.keys(files).filter((f) => f.startsWith('src/'));
  const graph = new Map<string, Set<string>>();
  for (const f of src) {
    const sf = parse(f, files[f]);
    const deps = new Set<string>();
    for (const e of moduleEdges(sf)) {
      if (e === null) { if (f !== D_MODULE) v.push(`${f}: importação dinâmica ou require com argumento não literal`); continue; }
      const r = resolveSpec(f, e);
      if (r) deps.add(r);
    }
    graph.set(f, deps);
    if (f === D_MODULE) continue;
    for (const l of literals(sf)) {
      if (D_TEXT.test(l) || (l.startsWith('.') && resolveSpec(f, l) === D_MODULE)) v.push(`${f}: referência por texto ao módulo D (${JSON.stringify(l)})`);
    }
    visit(sf, (n) => {
      const declared = (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) || ts.isClassDeclaration(n)) && n.name && ts.isIdentifier(n.name) ? n.name.text : undefined;
      const exported = ts.isExportSpecifier(n) ? n.name.text : undefined;
      for (const name of [declared, exported]) if (name && D_NAMES.has(name)) v.push(`${f}: ponto D ${name} fora de ${D_MODULE}`);
    });
  }
  // alcance: todo arquivo de src/ (exceto D) cujo fecho transitivo de importações contém D
  for (const f of src) {
    if (f === D_MODULE) continue;
    const seen = new Set<string>([f]);
    const stack = [f];
    let path: string[] | undefined;
    const parent = new Map<string, string>();
    while (stack.length && !path) {
      const cur = stack.pop()!;
      for (const d of graph.get(cur) ?? []) {
        if (seen.has(d)) continue;
        seen.add(d); parent.set(d, cur);
        if (d === D_MODULE) { path = [d]; let p = cur; while (p !== f) { path.unshift(p); p = parent.get(p)!; } path.unshift(f); break; }
        stack.push(d);
      }
    }
    if (path) v.push(`${f}: alcança o módulo D (${path.join(' → ')})`);
  }
  for (const [f, text] of [...Object.entries(configs), ...Object.entries(otherSrc)]) if (D_TEXT.test(text)) v.push(`${f}: referência ao módulo D`);
  return v;
}

function s5Configs(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(apiDir)) if (/^(package\.json|tsconfig.*\.json|vitest.*\.ts)$/.test(e)) out[e] = fs.readFileSync(path.join(apiDir, e), 'utf8');
  return out;
}

function s5OtherSrc(): Record<string, string> {
  const out: Record<string, string> = {};
  const walkAll = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkAll(p);
      else if (!/\.(ts|tsx|mts)$/.test(e.name)) out[path.relative(apiDir, p).split(path.sep).join('/')] = fs.readFileSync(p, 'utf8');
    }
  };
  walkAll(path.join(apiDir, 'src'));
  return out;
}

// ================================================================================================ testes
const files = realFiles();
const lock = fs.readFileSync(path.join(repoDir, 'package-lock.json'), 'utf8');
const arch = fs.readFileSync(path.join(repoDir, 'docs/SYSTEM_ARCHITECTURE.md'), 'utf8');
const withFile = (f: string, text: string): Files => ({ ...files, [f]: text });

describe('S1 — pg com valor só na lista fechada; uma cópia de pg; sem pg-native', () => {
  it('código real', () => { expect(checkS1(files, lock)).toEqual([]); });
  it('negativos', () => {
    expect(checkS1(withFile('src/modules/x.ts', "import pg from 'pg';\nnew pg.Client();"), lock)).toHaveLength(1);
    expect(checkS1(withFile('src/modules/x.ts', "import { Client } from 'pg';"), lock)).toHaveLength(1);
    expect(checkS1(withFile('src/modules/x.ts', "import type pg from 'pg';\nimport { type Pool } from 'pg';"), lock)).toEqual([]);
    const fake = JSON.stringify({ packages: { 'node_modules/pg': {}, 'node_modules/x/node_modules/pg': {}, 'node_modules/pg-native': {} } });
    expect(checkS1(files, fake)).toHaveLength(2);
  });
});

describe('S2 — módulos do protocolo sem db/pool.js, sem .connect() e sem Queryable/PoolClient (exceto o envoltório)', () => {
  it('código real', () => { expect(checkS2(files)).toEqual([]); });
  it('negativos', () => {
    const f = `${PROTOCOL_DIR}x.ts`;
    expect(checkS2(withFile(f, "import { pool } from '../../db/pool.js';\nvoid pool;"))).toHaveLength(1);
    expect(checkS2(withFile(f, 'export async function a(p: { connect(): Promise<void> }) { await p.connect(); }'))).toHaveLength(1);
    expect(checkS2(withFile(f, "import type pg from 'pg';\nexport function a(c: pg.PoolClient) { return c; }"))).toHaveLength(1);
    expect(checkS2(withFile(f, "import type { pool } from '../../db/pool.js';\nexport type P = typeof pool;"))).toEqual([]);
    // PR2B-08: estrutural e por colchetes
    expect(checkS2(withFile(f, "import type pg from 'pg';\nexport function a(q: Pick<pg.Pool, 'query'>) { return q; }"))).toHaveLength(1);
    expect(checkS2(withFile(f, "import type pg from 'pg';\nexport function a(q: Pick<pg.PoolClient, 'query' | 'release'>) { return q; }"))).toHaveLength(1);
    expect(checkS2(withFile(f, "export async function a(p: { connect(): Promise<void> }) { await p['connect'](); }"))).toHaveLength(1);
    // PR2B2-03: aliases de tipo e acesso indexado
    expect(checkS2(withFile(f, "import type pg from 'pg';\ntype Q = Pick<pg.Pool, 'query'>;\nexport function a(q: Q) { return q; }"))).toHaveLength(1);
    expect(checkS2(withFile(f, "import type pg from 'pg';\nexport function a(q: { query: pg.Pool['query'] }) { return q; }"))).toHaveLength(1);
    expect(checkS2(withFile(f, "import type pg from 'pg';\ninterface Q { query: pg.Pool['query'] }\nexport function a(q: Q) { return q; }"))).toHaveLength(1);
    expect(checkS2(withFile(f, "import type pg from 'pg';\nexport function a(c: pg.ClientBase) { return c; }"))).toEqual([]); // decisão: ClientBase não conta
  });
});

describe('S3 — literais de transação só no envoltório e no autoteste; SET application_name e pg.defaults', () => {
  it('código real (repositório inteiro para application_name e pg.defaults)', () => { expect(checkS3(files)).toEqual([]); });
  it('negativos', () => {
    const f = `${PROTOCOL_DIR}x.ts`;
    for (const sql of ['BEGIN', 'start transaction', 'COMMIT', 'ROLLBACK', 'SAVEPOINT a', 'SET TRANSACTION READ WRITE', 'SET SESSION CHARACTERISTICS AS TRANSACTION READ WRITE']) {
      expect(checkS3(withFile(f, `export const q = '${sql}';`)), sql).toHaveLength(1);
    }
    expect(checkS3(withFile(f, 'export const q = `x; ${1} COMMIT`;'))).toHaveLength(1);
    expect(checkS3(withFile(f, '// COMMIT num comentário não conta\nexport const q = 1;'))).toEqual([]);
    expect(checkS3(withFile(BODIES_MODULE, "import pg from 'pg';\nvoid pg;"))).toHaveLength(1);
    // PR 3 (G3): o módulo de corpos real passa, e cada violação dele reprova
    const body = files[BODIES_MODULE];
    expect(body).toBeDefined();
    expect(checkS3(withFile(BODIES_MODULE, `${body}\nimport { pool } from '../../db/pool.js';\nvoid pool;`))).toHaveLength(1);
    expect(checkS3(withFile(BODIES_MODULE, `${body}\nexport const b = 'BEGIN';`))).toHaveLength(1);
    expect(checkS3(withFile(BODIES_MODULE, `${body}\nexport const c = 'COMMIT';`))).toHaveLength(1);
    expect(checkS3(withFile(BODIES_MODULE, `${body}\nexport const s = 'SET LOCAL statement_timeout = 1';`))).toHaveLength(1);
    expect(checkS3(withFile(BODIES_MODULE, `${body}\nexport const k = (p: { connect(): void }) => p.connect();`))).toHaveLength(1);
    expect(checkS3(withFile('src/worker/bodies/outro.ts', "export const q = 'ROLLBACK';"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/y.ts', "export const q = \"UPDATE t SET a=1\";"))).toEqual([]);
    expect(checkS3(withFile('src/modules/y.ts', "export const q = 'SET application_name = 1';"))).toHaveLength(1);
    expect(checkS3(withFile('tests/y.ts', "export const q = \"SELECT set_config('application_name', 'x', false)\";"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/y.ts', "export const q = 'ALTER ROLE r SET application_name = 1';"))).toEqual([]);
    for (const k of ['application_name', 'fallback_application_name', 'options']) {
      expect(checkS3(withFile('src/modules/z.ts', `import pg from 'pg';\npg.defaults.${k} = 'x';`)), k).toHaveLength(1);
    }
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\n(pg.defaults as any)['options'] = 'x';"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import { defaults } from 'pg';\ndefaults.application_name = 'x';"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\npg.defaults.poolSize = 3;"))).toEqual([]);
    // PR2B-09
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nObject.assign(pg.defaults, { options: '-c x=1' });"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nObject.defineProperty((pg as any).defaults, 'application_name', { value: 'x' });"))).toHaveLength(1);
    // PR2B2-03: alias de pg.defaults e Reflect.set
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nconst d = pg.defaults;\nd.options = '-c x=1';"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nconst { defaults: dd } = pg;\ndd['application_name'] = 'x';"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nReflect.set(pg.defaults, 'application_name', 'x');"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nconst d = pg.defaults;\nReflect.set(d, 'options', 'x');"))).toHaveLength(1);
    expect(checkS3(withFile('src/modules/z.ts', "import pg from 'pg';\nconst d = pg.defaults;\nReflect.set(d, 'poolSize', 3);\nd.poolSize = 4;"))).toEqual([]);
  });
});

describe('S4 — lista de unitKind igual aos tipos do inventário com PR ≤ 3 mais os do PR 4 já entregues', () => {
  const expected = () => [...inventoryKinds(arch, CURRENT_PR), ...PR4_DELIVERED_KINDS].sort();
  it('código real', () => {
    expect(inventoryKinds(arch, CURRENT_PR).sort()).toEqual(['claim', 'claim_release', 'heartbeat', 'heartbeat_initial', 'orphan_release', 'prestart_return_graceful',
      'probe', 'probe_cleanup', 'recovery', 'revoke_complete', 'revoke_fail', 'revoke_graceful', 'schedules_enqueue']);
    // os entregues do PR 4 são exatamente os desta etapa, todos do inventário com PR 4 e nenhum com PR ≤ 3
    expect([...PR4_DELIVERED_KINDS].sort()).toEqual(PR4_EXPECTED_DELIVERED.sort());
    const pr4Only = inventoryKinds(arch, '4').filter((k) => !inventoryKinds(arch, CURRENT_PR).includes(k));
    for (const k of PR4_DELIVERED_KINDS) expect(pr4Only, k).toContain(k);
    expect([...UNIT_KINDS].sort()).toEqual(expected());
  });
  it('negativos: o parser do inventário enxerga os tipos dos PRs seguintes; tipo a mais, a menos ou não entregue reprova', () => {
    expect(inventoryKinds(arch, '2b')).toEqual(['probe']);
    expect(inventoryKinds(arch, '3')).toEqual(expect.arrayContaining(['orphan_release', 'schedules_enqueue', 'probe_cleanup']));
    expect(inventoryKinds(arch, '4')).toContain('ingest_blocked_audit');
    expect(inventoryKinds(arch, '4')).toHaveLength(20);
    expect(inventoryKinds(arch, '2c')).not.toContain('orphan_release');
    expect(inventoryKinds(arch, '3')).not.toContain('tx0');
    expect([...UNIT_KINDS].filter((k) => k !== 'orphan_release').sort()).not.toEqual(expected());
    expect([...UNIT_KINDS].filter((k) => k !== 'tx1').sort()).not.toEqual(expected());
    // PR 4 (H6): o inventário fecha — não resta tipo do PR 4 por entregar; um tipo fora do inventário reprova
    expect(inventoryKinds(arch, '4').filter((k) => !(UNIT_KINDS as readonly string[]).includes(k))).toEqual([]);
    expect([...UNIT_KINDS, 'unidade_inexistente'].sort()).not.toEqual(expected());
    expect([...UNIT_KINDS].filter((k) => k !== 'tx2').sort()).not.toEqual(expected());
    expect(['probe', 'claim'].sort()).not.toEqual(expected());
  });
});

describe('S5 — ponto de entrada D (ingestion.direct.ts) só alcançado por tests/ e scripts/ (PR 4, H4; D-S5)', () => {
  const configs = s5Configs();
  const other = s5OtherSrc();
  const S5 = (f: Files = files, c = configs, o = other) => checkS5(f, c, o);
  const SVC = 'src/modules/market-radar/ingestion.service.ts';
  const PF = 'src/modules/market-radar/partner-feed.service.ts';
  const ADMIN = 'src/modules/market-radar/admin.routes.ts';
  it('código real: nenhum módulo de src/ alcança D; testes e scripts o importam', () => {
    expect(files[D_MODULE]).toBeDefined();
    expect(S5()).toEqual([]);
    // o módulo D é importado por testes e pelo script autorizado (a verificação não é vazia)
    const importers = Object.keys(files).filter((f) => moduleEdges(parse(f, files[f])).some((e) => e !== null && resolveSpec(f, e) === D_MODULE));
    expect(importers.filter((f) => !isTest(f) && !isScript(f))).toEqual([]);
    expect(importers).toContain('scripts/bench-telemetry.ts');
    expect(importers.filter(isTest).length).toBeGreaterThanOrEqual(11);
    // o núcleo da coleta não abre transação própria: TX0–TX3 só pelo porto recebido (o withTransaction da coleta está no módulo D;
    // o do envio de arquivo, em partner-feed.service.ts, é da rota HTTP de upload e não faz parte da coleta)
    expect(files[SVC]).not.toMatch(/\bwithTransaction\b/);
  });
  it('negativos: nominal, namespace, padrão, só de tipo, reexportação, dinâmica, require, createRequire, import = require', () => {
    const z = 'src/modules/market-radar/z.ts';
    expect(S5(withFile(z, "import { runSource } from './ingestion.direct.js';"))).not.toEqual([]);
    expect(S5(withFile(z, "import { claimFeedRun as c } from './ingestion.direct.js';\nexport const k = c;"))).not.toEqual([]);
    expect(S5(withFile(z, "import * as d from './ingestion.direct.js';\nexport const k = d;"))).not.toEqual([]);
    expect(S5(withFile(z, "import d from './ingestion.direct.js';\nexport const k = d;"))).not.toEqual([]);
    expect(S5(withFile(z, "import type { FeedClaim } from './ingestion.direct.js';\nexport type K = FeedClaim;"))).not.toEqual([]);
    expect(S5(withFile(z, "export * from './ingestion.direct.js';"))).not.toEqual([]);
    expect(S5(withFile(z, "export { ingestPartnerFeed as feed } from './ingestion.direct.js';"))).not.toEqual([]);
    expect(S5(withFile(z, "export async function f() { return (await import('./ingestion.direct.js')).runSource('x'); }"))).not.toEqual([]);
    expect(S5(withFile(z, 'export async function f() { return import(`./ingestion.direct.js`); }'))).not.toEqual([]);
    expect(S5(withFile(z, "declare const require: (s: string) => unknown;\nexport const d = require('./ingestion.direct.js');"))).not.toEqual([]);
    expect(S5(withFile(z, "import { createRequire } from 'node:module';\nexport const d = createRequire(import.meta.url)('./ingestion.direct.js');"))).not.toEqual([]);
    expect(S5(withFile(z, "import d = require('./ingestion.direct.js');\nexport const k = d;"))).not.toEqual([]);
  });
  it('negativos: cadeia indireta (src/ → src/ → D), pelo módulo de rotas e pelo feed de arquivo', () => {
    const a = 'src/modules/market-radar/a.ts'; const b = 'src/modules/market-radar/b.ts';
    const chain = { ...files, [a]: "export { x } from './b.js';", [b]: "import { runSource } from './ingestion.direct.js';\nexport const x = runSource;" };
    const v = S5(chain);
    expect(v.some((m) => m.startsWith(`${a}: alcança o módulo D`) && m.includes(`${a} → ${b} → ${D_MODULE}`))).toBe(true);
    // a rota usa `import * as feed` do feed de arquivo: se o feed de arquivo alcançar D, a rota também é reprovada
    const pf = withFile(PF, `${files[PF]}\nexport { ingestPartnerFeed } from './ingestion.direct.js';`);
    const v2 = S5(pf);
    expect(v2.some((m) => m.startsWith(`${PF}: alcança`))).toBe(true);
    expect(v2.some((m) => m.startsWith(`${ADMIN}: alcança`))).toBe(true);
    // o núcleo também: o worker (handler → núcleo) alcançaria D
    const v3 = S5(withFile(SVC, `${files[SVC]}\nimport { DIRECT_PATH } from './ingestion.direct.js';\nexport const dp = DIRECT_PATH;`));
    expect(v3.some((m) => m.startsWith('src/modules/market-radar/jobs.ts: alcança'))).toBe(true);
    expect(v3.some((m) => m.startsWith('src/worker.ts: alcança') || m.startsWith('src/worker/entry.ts: alcança'))).toBe(true);
  });
  it('negativos: importação não literal, referência por texto e configuração', () => {
    const z = 'src/modules/z.ts';
    expect(S5(withFile(z, "export async function f(m: string) { return import(m); }"))).toEqual([`${z}: importação dinâmica ou require com argumento não literal`]);
    expect(S5(withFile(z, "declare const require: (s: string) => unknown;\nexport const f = (m: string) => require(m);"))).toHaveLength(1);
    expect(S5(withFile(z, "export const MOD = 'market-radar/ingestion.direct';"))).toHaveLength(1);
    expect(S5(withFile(z, 'export const MOD = `../modules/market-radar/ingestion.direct.js`;'))).toHaveLength(1);
    expect(S5(files, { ...configs, 'package.json': `${configs['package.json']}\n"x": "tsx src/modules/market-radar/ingestion.direct.ts"` })).toHaveLength(1);
    expect(S5(files, configs, { ...other, 'src/config/jobs.json': '{ "ingest": "./modules/market-radar/ingestion.direct.js" }' })).toHaveLength(1);
  });
  it('negativos: ponto D reintroduzido fora do módulo D; comentário não conta; tests/ e scripts/ podem importar', () => {
    expect(S5(withFile(SVC, `${files[SVC]}\nexport async function runSource() { return null; }`))).toHaveLength(1);
    expect(S5(withFile(PF, `${files[PF]}\nexport function ingestPartnerFeed() { return null; }`))).toHaveLength(1);
    expect(S5(withFile('src/modules/z.ts', "const DIRECT_PATH = 1;\nexport { DIRECT_PATH };"))).toHaveLength(2);
    expect(S5(withFile('src/modules/z.ts', '// ver ingestion.direct.ts (caminho D)\nexport const k = 1;'))).toEqual([]);
    expect(S5(withFile('tests/z.test.ts', "import { runSource } from '../src/modules/market-radar/ingestion.direct.js';"))).toEqual([]);
    expect(S5(withFile('scripts/z.ts', "const { runSource } = await import('../src/modules/market-radar/ingestion.direct.js');"))).toEqual([]);
  });
});

describe('S6 — blocos de saída e de captura síncronos', () => {
  it('código real', () => { expect(checkS6(files, S6_REQUIRED)).toEqual([]); }, 60_000);
  it('negativos', () => {
    const pc = `${PROTOCOL_DIR}pause-controller.ts`;
    const src = files[pc];
    const mutate = (from: string, to: string) => { expect(src.includes(from), from).toBe(true); return withFile(pc, src.replace(from, to)); };
    const exitStart = 'const current = this.generation;';
    const cases: [string, Files][] = [
      ['await', mutate(exitStart, `${exitStart} await Promise.resolve();`.replace('await', '(async () => { await') + ' })();')],
      ['.then', mutate(exitStart, `${exitStart} Promise.resolve().then(() => {});`)],
      ['nextTick', mutate(exitStart, `${exitStart} process.nextTick(() => {});`)],
      ['queueMicrotask', mutate(exitStart, `${exitStart} queueMicrotask(() => {});`)],
      ['setImmediate', mutate(exitStart, `${exitStart} setImmediate(() => {});`)],
      ['setTimeout', mutate(exitStart, `${exitStart} setTimeout(() => {}, 1);`)],
      ['setInterval', mutate(exitStart, `${exitStart} setInterval(() => {}, 1);`)],
      ['async', mutate('private evaluateExit(g: number): void {', 'private async evaluateExit(g: number): Promise<void> {')],
      ['promessa', mutate(exitStart, `${exitStart} void fetch('x');`)],
      ['captura async', mutate('captureGeneration(): number {', 'captureGeneration(): number { void Promise.resolve();')],
    ];
    for (const [name, f] of cases) expect(checkS6(f, S6_REQUIRED).length, name).toBeGreaterThan(0);
    // PR2B-03: captura da sonda atrasada por continuação assíncrona (mutação da auditoria) e variantes
    const pr = `${PROTOCOL_DIR}probe.ts`;
    const ps = files[pr];
    const capture = 'beforeAcquire: () => { g = this.deps.controller.captureGeneration(); return undefined; },';
    expect(ps.includes(capture)).toBe(true);
    for (const [name, text] of [
      ['async + await', 'beforeAcquire: async () => { await null; g = this.deps.controller.captureGeneration(); return undefined; },'],
      ['then', 'beforeAcquire: () => { void Promise.resolve().then(() => { g = this.deps.controller.captureGeneration(); }); return undefined; },'],
      ['queueMicrotask', 'beforeAcquire: () => { queueMicrotask(() => { g = this.deps.controller.captureGeneration(); }); return undefined; },'],
      ['setImmediate', 'beforeAcquire: () => { setImmediate(() => { g = this.deps.controller.captureGeneration(); }); return undefined; },'],
    ] as const) {
      expect(checkS6(withFile(pr, ps.replace(capture, text)), S6_REQUIRED).length, name).toBeGreaterThan(0);
    }
    // PR2B2-03: captura movida para o corpo, com os marcadores mantidos
    const moved = ps.replace(capture, 'beforeAcquire: () => { return undefined; },')
      .replace('body: (tx) => tx.query(PROBE_SQL, [this.deps.workerId, g]),', 'body: (tx) => { g = this.deps.controller.captureGeneration(); return tx.query(PROBE_SQL, [this.deps.workerId, g]); },');
    expect(moved).not.toBe(ps);
    expect(checkS6(withFile(pr, moved), S6_REQUIRED).some((x) => /fora da região marcada/.test(x))).toBe(true);
    // o tipo `() => undefined` da beforeAcquire: trocado por `() => void`, a versão async voltaria a compilar
    const env0 = `${PROTOCOL_DIR}envelope.ts`;
    expect(files[env0]).toMatch(/readonly beforeAcquire\?: \(\) => undefined;/);
    const env = `${PROTOCOL_DIR}envelope.ts`;
    const e = files[env];
    const apart = e.replace('spec.beforeAcquire?.();\n', 'spec.beforeAcquire?.();\n      void 0;\n');
    expect(apart).not.toBe(e);
    expect(checkS6(withFile(env, apart), S6_REQUIRED).some((x) => /consecutivas/.test(x))).toBe(true);
  }, 120_000);
});

describe('S7 — sem pipeline no pool do protocolo nem nos Client dedicados', () => {
  it('código real', () => { expect(checkS7(files)).toEqual([]); });
  it('negativos', () => {
    const f = `${PROTOCOL_DIR}protocol-pool.ts`;
    expect(checkS7(withFile(f, files[f].replace('max: PROTOCOL_POOL_MAX,', 'max: PROTOCOL_POOL_MAX, pipeline: true,')))).toHaveLength(1);
    expect(checkS7(withFile(f, files[f].replace('max: PROTOCOL_POOL_MAX,', 'max: PROTOCOL_POOL_MAX, pipeline: false,')))).toEqual([]);
    // PR2B-07: atribuição e defineProperty
    const d = `${PROTOCOL_DIR}dedicated-client.ts`;
    expect(checkS7(withFile(d, `${files[d]}\nconst cfg: Record<string, unknown> = {};\ncfg.pipeline = true;`))).toHaveLength(1);
    expect(checkS7(withFile(d, `${files[d]}\nconst cfg: Record<string, unknown> = {};\ncfg['pipeline'] = 1;`))).toHaveLength(1);
    expect(checkS7(withFile(d, `${files[d]}\nObject.defineProperty({}, 'pipeline', { value: true });`))).toHaveLength(1);
    expect(checkS7(withFile(d, `${files[d]}\nconst cfg: Record<string, unknown> = {};\ncfg.pipeline = false;`))).toEqual([]);
  });
});

describe('NA — ponto único de ativação do motor novo (PR 2c-1 → 2c-2 F4)', () => {
  it('código real', () => { expect(checkNA(files)).toEqual([]); });
  it('negativos', () => {
    const w = 'src/worker.ts';
    expect(checkNA(withFile(w, `${files[w]}\nimport { runClaim } from './worker/protocol/units/claim.js';`))).toHaveLength(2);
    expect(checkNA(withFile(w, `${files[w]}\nimport { UnitEnvelope } from './worker/protocol/envelope.js';`))).toHaveLength(1);
    expect(checkNA(withFile(w, `${files[w]}\nimport { bootWorker } from './worker/protocol/runtime/boot.js';`))).toHaveLength(2);
    expect(checkNA(withFile(w, `${files[w]}\nimport { readPr2Params } from './worker/params-env.js';`))).toHaveLength(2);
    expect(checkNA(withFile('src/shared/jobs.ts', `${files['src/shared/jobs.ts']}\nimport { unitLimits } from '../worker/protocol/units/timeouts.js';`))).toHaveLength(2);
    expect(checkNA(withFile('src/modules/z.ts', "import { readPr2Params } from '../worker/params-env.js';"))).toHaveLength(1);
    expect(checkNA(withFile('src/modules/z.ts', "import { JobLoop } from '../worker/protocol/runtime/loop.js';"))).toHaveLength(1);
    expect(checkNA(withFile('src/modules/z.ts', "import { bootWorker } from '../worker/protocol/runtime/boot.js';"))).toHaveLength(1);
    expect(checkNA(withFile(ENTRY, `${files[ENTRY]}\nimport { JobLoop } from './protocol/runtime/loop.js';`))).toHaveLength(1);
    expect(checkNA(withFile(ENTRY, `${files[ENTRY]}\nimport { runClaim } from './protocol/units/claim.js';`))).toHaveLength(1);
    expect(checkNA(withFile(`${PROTOCOL_DIR}probe2.ts`, "import { runClaim } from './units/claim.js';"))).toEqual([]);
    expect(checkNA(withFile(`${PROTOCOL_DIR}probe2.ts`, "import { JobLoop } from './runtime/loop.js';"))).toEqual([]);
  });
});

describe('LQ — fila anterior fora dos caminhos de produção (PR 2c-2)', () => {
  it('código real', () => { expect(checkLQ(files)).toEqual([]); });
  it('negativos', () => {
    const j = 'src/shared/jobs.ts';
    expect(checkLQ(withFile(j, `${files[j]}\nexport async function claim() { await query("UPDATE jobs SET status = 'running' WHERE id = $1", []); }`))).toHaveLength(1);
    expect(checkLQ(withFile('src/modules/z.ts', 'export const q = `UPDATE public.jobs SET locked_at = now()`;'))).toHaveLength(1);
    expect(checkLQ(withFile(j, `${files[j]}\nexport async function runOne() { return false; }`))).toHaveLength(1);
    expect(checkLQ(withFile(j, `${files[j]}\nconst recoverStale = 1; export { recoverStale };`))).toHaveLength(2);
    expect(checkLQ(withFile('src/modules/z.ts', "import { startWorker } from '../shared/jobs.js';"))).toHaveLength(1);
    expect(checkLQ(withFile(j, `${files[j]}\nexport const VISIBILITY_TIMEOUT_SECONDS = 900;`))).toHaveLength(1);
    // positivos: SQL de jobs dentro do protocolo; INSERT e DELETE fora dele; o nome só em teste
    expect(checkLQ(withFile(`${PROTOCOL_DIR}units/x.ts`, 'export const q = `UPDATE jobs SET status = 1`;'))).toEqual([]);
    expect(checkLQ(withFile('src/modules/z.ts', 'export const q = `DELETE FROM jobs WHERE id = $1`;'))).toEqual([]);
    expect(checkLQ(withFile('tests/z.test.ts', 'const runOne = 1;'))).toEqual([]);
  });
});

describe('S8 — fábrica de teste e módulo interno restritos; gancho só no construtor interno', () => {
  it('código real', () => { expect(checkS8(files)).toEqual([]); });
  it('negativos', () => {
    expect(checkS8(withFile('src/worker/x.ts', "import { createTestEnvelope } from '../../tests/support/protocol-test-factory.js';\nvoid createTestEnvelope;"))).toHaveLength(1);
    expect(checkS8(withFile('src/worker/x.ts', "import { InternalUnitEnvelope } from './protocol/envelope-internal.js';\nvoid InternalUnitEnvelope;"))).toHaveLength(1);
    expect(checkS8(withFile('tests/x.test.ts', "import { InternalUnitEnvelope } from '../src/worker/protocol/envelope-internal.js';\nvoid InternalUnitEnvelope;"))).toHaveLength(1);
    expect(checkS8(withFile('src/worker/x.ts', "import { UnitEnvelope } from './protocol/envelope.js';\nexport class E extends UnitEnvelope {}"))).toHaveLength(1);
    const pub = files[PUBLIC_ENVELOPE];
    expect(checkS8(withFile(PUBLIC_ENVELOPE, pub.replace('export interface EnvelopeDeps {', 'export interface EnvelopeDeps {\n  onRfqListenerInstall?: () => void;')))).toHaveLength(1);
    expect(checkS8(withFile(PUBLIC_ENVELOPE, `${pub}\nexport function onRfqListenerInstall() {}`))).toHaveLength(1);
    // PR 2c-1 (A-3): a fonte de conexão de teste só pelo construtor interno
    expect(checkS8(withFile(PUBLIC_ENVELOPE, pub.replace('export interface EnvelopeDeps {', 'export interface EnvelopeDeps {\n  connectionSource?: ConnectionSource;')))).toHaveLength(1);
  });
});
