/**
 * F-5 Fase 1 — guardas estáticas antes da primeira rota B1 (sem banco, job inventory).
 *
 * - Módulos B1 futuros vivem em src/modules/research/** e só acessam banco via withTenant:
 *   sem pool legado, poolApp, withTenantOnPool, query/one/withTransaction, sem import de pg
 *   e sem DATABASE_URL. audit() em módulo B1 exige o client transacional (2º argumento).
 * - poolApp só é importado por app.ts/server.ts (health/boot/encerramento); withTenantOnPool
 *   não é importado por nenhum módulo de src (só testes com pools reais o usam).
 * - Tabelas B1 não são referenciadas em SQL fora de migrations e do módulo research.
 * - SECURITY DEFINER / BYPASSRLS / row_security=off: busca em literais TS (comentários fora
 *   da AST) e em SQL com lexer que respeita strings/dollar-quotes ao remover comentários —
 *   um `--` ou `$$` dentro de string não esconde o restante do arquivo.
 * - Taxonomia de auditoria (docs/AUDIT_TAXONOMY.md) confere com as ações audit() do código:
 *   56 existentes + 17 B1. Contrato B1 e política 403/404 presentes e completos.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
const apiDir = path.join(here, '..');
const repoDir = path.join(apiDir, '..', '..');
const srcDir = path.join(apiDir, 'src');

function walk(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, ext));
    else if (ext.test(entry.name)) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(apiDir, file).split(path.sep).join('/');
const isResearch = (file: string) => rel(file).startsWith('src/modules/research/');
const isMigration = (file: string) => rel(file).startsWith('src/db/migrations/');

interface ImportBinding { imported: string; local: string }
interface ImportInfo { specifier: string; names: string[]; bindings: ImportBinding[] }

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
}

function importsOf(sf: ts.SourceFile): ImportInfo[] {
  const out: ImportInfo[] = [];
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const names: string[] = [];
    const importBindings: ImportBinding[] = [];
    const clause = stmt.importClause;
    if (clause?.name) {
      names.push('default');
      importBindings.push({ imported: 'default', local: clause.name.text });
    }
    const bindings = clause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) {
      names.push('*');
      importBindings.push({ imported: '*', local: bindings.name.text });
    }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        names.push(imported);
        importBindings.push({ imported, local: el.name.text });
      }
    }
    out.push({ specifier: stmt.moduleSpecifier.text, names, bindings: importBindings });
  }
  return out;
}

function stringLiterals(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push(node.text);
    if (ts.isTemplateExpression(node)) {
      out.push(node.head.text + node.templateSpans.map((s) => ` ${s.literal.text}`).join(''));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const B1_TABLES = /\b(projects|project_targets|project_agents|agent_requests|agent_annotations)\b/;
const FORBIDDEN_RLS =
  /SECURITY\s+DEFINER|\bBYPASSRLS\b|row_security\s*(?:=|\bto\b)\s*['"]?off\b|set_config\s*\(\s*['"]row_security['"]\s*,\s*['"]off['"]/i;
const RESEARCH_ALLOWED_IMPORTS = new Set([
  'express',
  'zod',
  '../../db/pool.js',
  '../../shared/audit.js',
  '../../shared/auth.js',
  '../../shared/errors.js',
  '../../shared/http.js',
  // Fase 5: limiter B1 (express-rate-limit encapsulado; não acessa banco/pool).
  '../../shared/rate-limit.js',
]);
const RESEARCH_ALLOWED_POOL_IMPORTS = new Set(['withTenant', 'Queryable']);

export function analyzeTsSource(file: string, text: string): string[] {
  const v: string[] = [];
  const sf = parse(file, text);
  for (const imp of importsOf(sf)) {
    const fromPool = /(^|\/)db\/pool\.js$/.test(imp.specifier);
    if (imp.names.includes('withTenantOnPool')) {
      v.push(`${file}: withTenantOnPool é só para testes; src usa withTenant`);
    }
    if (imp.names.includes('poolApp') && !['src/app.ts', 'src/server.ts'].includes(file)) {
      v.push(`${file}: poolApp só pode ser importado por app.ts/server.ts (health/boot)`);
    }
    if (isResearch(path.join(apiDir, file))) {
      if (imp.specifier === 'pg') v.push(`${file}: módulo B1 não importa pg diretamente`);
      if (!RESEARCH_ALLOWED_IMPORTS.has(imp.specifier) && !imp.specifier.startsWith('./')) {
        v.push(`${file}: módulo B1 importa ${imp.specifier} fora da allowlist (risco de pool legado transitivo)`);
      }
      if (fromPool) {
        for (const binding of imp.bindings) {
          if (!RESEARCH_ALLOWED_POOL_IMPORTS.has(binding.imported) || binding.local !== binding.imported) {
            v.push(`${file}: módulo B1 importa ${binding.imported} de db/pool; só withTenant/Queryable sem alias`);
          }
        }
      }
      if (/(^|\/)shared\/audit\.js$/.test(imp.specifier)) {
        for (const binding of imp.bindings) {
          if (binding.imported !== 'audit' || binding.local !== 'audit') {
            v.push(`${file}: módulo B1 importa audit com alias/default/namespace`);
          }
        }
      }
    }
  }
  if (isResearch(path.join(apiDir, file))) {
    if (/\bDATABASE_URL(_APP)?\b/.test(text)) v.push(`${file}: módulo B1 não lê DATABASE_URL/DATABASE_URL_APP`);
    for (const stmt of sf.statements) {
      if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
        v.push(`${file}: módulo B1 não re-exporta de outro módulo`);
      }
    }
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          v.push(`${file}: módulo B1 não usa import dinâmico`);
        }
        if (ts.isIdentifier(node.expression) && ['require', 'createRequire'].includes(node.expression.text)) {
          v.push(`${file}: módulo B1 não usa require/createRequire`);
        }
        if (ts.isIdentifier(node.expression) && node.expression.text === 'audit') {
          if (node.arguments.length < 2) v.push(`${file}: audit() em módulo B1 exige o client de withTenant`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  const literals = stringLiterals(sf);
  if (FORBIDDEN_RLS.test(literals.join('\n'))) {
    v.push(`${file}: SECURITY DEFINER/BYPASSRLS/row_security=off em literal`);
  }
  if (!isResearch(path.join(apiDir, file)) && !isMigration(path.join(apiDir, file))) {
    for (const lit of literals) {
      if (B1_TABLES.test(lit) && /\b(select|insert|update|delete|from|join|into)\b/i.test(lit)) {
        v.push(`${file}: SQL referencia tabela B1 fora do módulo research: ${lit.slice(0, 80)}`);
      }
    }
    // SQL concatenado com + não esconde a tabela B1 da guarda.
    const literalParts = (node: ts.Node): string[] => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        return [...literalParts(node.left), ...literalParts(node.right)];
      }
      return [];
    };
    const visitConcat = (node: ts.Node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const parts = literalParts(node);
        const combined = parts.join('');
        if (parts.length > 1 && B1_TABLES.test(combined)
          && /\b(select|insert|update|delete|from|join|into)\b/i.test(combined)) {
          v.push(`${file}: SQL concatenado referencia tabela B1 fora do módulo research`);
        }
      }
      ts.forEachChild(node, visitConcat);
    };
    visitConcat(sf);
  }
  return v;
}

/** Remove comentários SQL respeitando strings simples/duplas e dollar-quotes. */
export function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', i);
      i = end < 0 ? sql.length : end;
      continue;
    }
    if (rest.startsWith('/*')) {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql.startsWith('/*', i)) { depth += 1; i += 2; }
        else if (sql.startsWith('*/', i)) { depth -= 1; i += 2; }
        else i += 1;
      }
      out += ' ';
      continue;
    }
    const dollar = rest.match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
    if (dollar) {
      const tag = dollar[0];
      const end = sql.indexOf(tag, i + tag.length);
      const stop = end < 0 ? sql.length : end + tag.length;
      out += sql.slice(i, stop);
      i = stop;
      continue;
    }
    const ch = sql[i];
    if ((ch === 'E' || ch === 'e') && sql[i + 1] === "'"
      && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      let j = i + 2;
      while (j < sql.length) {
        if (sql[j] === '\\') { j += 2; continue; }
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      out += sql.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

describe('F-5 Fase 1 — guarda de módulos B1 e pools', () => {
  it('código real sem violações', () => {
    const violations: string[] = [];
    for (const file of walk(srcDir, /\.ts$/)) {
      violations.push(...analyzeTsSource(rel(file), fs.readFileSync(file, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  it('negativos: módulo B1 com pool legado/query/pg/audit sem client reprova', () => {
    const f = 'src/modules/research/research.service.ts';
    expect(analyzeTsSource(f, "import { pool } from '../../db/pool.js';\nexport const x = pool;")).not.toEqual([]);
    expect(analyzeTsSource(f, "import { query } from '../../db/pool.js';\nexport const x = query;")).not.toEqual([]);
    expect(analyzeTsSource(f, "import { withTenantOnPool } from '../../db/pool.js';\nexport const x = withTenantOnPool;")).not.toEqual([]);
    expect(analyzeTsSource(f, "import pg from 'pg';\nexport const x = pg;")).not.toEqual([]);
    expect(analyzeTsSource(f, "import { audit } from '../../shared/audit.js';\nexport const x = () => audit({ action: 'project.created' });")).not.toEqual([]);
    expect(analyzeTsSource('src/modules/leads/x.service.ts',
      "import { poolApp } from '../../db/pool.js';\nexport const x = poolApp;")).not.toEqual([]);
    expect(analyzeTsSource('src/modules/admin/x.service.ts',
      "import { query } from '../../db/pool.js';\nexport const x = () => query('SELECT * FROM projects');")).not.toEqual([]);
    // Endurecimento pré-Fase 2: contornos indiretos também reprovam.
    expect(analyzeTsSource(f, "export const x = () => import('../../db/pool.js');")).not.toEqual([]);
    expect(analyzeTsSource(f, "export { pool } from '../../db/pool.js';")).not.toEqual([]);
    expect(analyzeTsSource(f, "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\nexport const x = require('pg');")).not.toEqual([]);
    expect(analyzeTsSource(f, "import { audit as record } from '../../shared/audit.js';\nexport const x = (c: unknown) => record({ action: 'project.created' }, c);")).not.toEqual([]);
    expect(analyzeTsSource(f, "import { list } from '../leads/leads.service.js';\nexport const x = list;")).not.toEqual([]);
    expect(analyzeTsSource('src/modules/admin/x.service.ts',
      "export const q = 'SELECT * FROM ' + 'projects';")).not.toEqual([]);
  });

  it('positivo: módulo B1 só com withTenant + audit transacional passa', () => {
    const f = 'src/modules/research/research.service.ts';
    const src = [
      "import { withTenant } from '../../db/pool.js';",
      "import { audit } from '../../shared/audit.js';",
      "export const list = (storeId: string, userId: string) => withTenant(storeId, userId, async (client) => {",
      "  const rows = await client.query('SELECT id FROM projects WHERE store_id = $1', [storeId]);",
      "  await audit({ action: 'project.created' }, client);",
      '  return rows;',
      '});',
    ].join('\n');
    expect(analyzeTsSource(f, src)).toEqual([]);
  });
});

describe('F-5 Fase 1 — guarda RLS fortalecida', () => {
  it('SQL real das migrations sem SECURITY DEFINER/BYPASSRLS/row_security=off fora de comentários', () => {
    for (const file of walk(path.join(srcDir, 'db', 'migrations'), /\.sql$/)) {
      const sql = stripSqlComments(fs.readFileSync(file, 'utf8'));
      expect(sql, rel(file)).not.toMatch(FORBIDDEN_RLS);
    }
  });

  it('controles negativos: -- ou $$ dentro de string não escondem o restante', () => {
    expect(stripSqlComments("SELECT '--'; CREATE FUNCTION f() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;"))
      .toMatch(/SECURITY\s+DEFINER/i);
    expect(stripSqlComments("SELECT '$$'; ALTER ROLE x BYPASSRLS;")).toMatch(/\bBYPASSRLS\b/i);
    expect(stripSqlComments('-- SECURITY DEFINER em comentário\nSELECT 1;')).not.toMatch(/SECURITY\s+DEFINER/i);
    expect(stripSqlComments('/* BYPASSRLS */ SELECT 1;')).not.toMatch(/\bBYPASSRLS\b/i);
    expect(analyzeTsSource('src/modules/leads/x.ts', "export const q = 'SET row_security=off';")).not.toEqual([]);
    expect(analyzeTsSource('src/modules/leads/x.ts', "export const q = 'SET LOCAL row_security TO off';")).not.toEqual([]);
    expect(analyzeTsSource('src/modules/leads/x.ts', `export const q = "SELECT set_config('row_security', 'off', true)";`)).not.toEqual([]);
    expect(stripSqlComments("SELECT E'\\'; --'; ALTER ROLE x BYPASSRLS;")).toMatch(/\bBYPASSRLS\b/i);
    expect(analyzeTsSource('src/modules/leads/x.ts', '// SECURITY DEFINER em comentário\nexport const q = 1;')).toEqual([]);
  });
});

const TEMPLATE_EXPANSIONS: Record<string, string[]> = {
  'admin.user_': ['admin.user_active', 'admin.user_blocked'],
  'admin.store_': ['admin.store_active', 'admin.store_suspended'],
  'admin.report_': ['admin.report_resolved', 'admin.report_dismissed'],
};

function auditActionsInCode(): { actions: Set<string>; unknownTemplates: string[] } {
  const actions = new Set<string>();
  const unknownTemplates: string[] = [];
  for (const file of walk(srcDir, /\.ts$/)) {
    const sf = parse(rel(file), fs.readFileSync(file, 'utf8'));
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const isAudit = (ts.isIdentifier(callee) && callee.text === 'audit')
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'ingestBlockedAudit');
        const first = node.arguments[0];
        if (isAudit && first && ts.isObjectLiteralExpression(first)) {
          for (const prop of first.properties) {
            if (!ts.isPropertyAssignment(prop) || prop.name.getText(sf) !== 'action') continue;
            const init = prop.initializer;
            if (ts.isStringLiteral(init)) actions.add(init.text);
            else if (ts.isTemplateExpression(init)) {
              const expansion = TEMPLATE_EXPANSIONS[init.head.text];
              if (expansion) expansion.forEach((a) => actions.add(a));
              else unknownTemplates.push(`${rel(file)}: ${init.head.text}\${...}`);
            } else unknownTemplates.push(`${rel(file)}: action não literal`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { actions, unknownTemplates };
}

describe('Fase 0 — taxonomia, contrato e política 403/404', () => {
  const taxonomy = fs.readFileSync(path.join(repoDir, 'docs', 'AUDIT_TAXONOMY.md'), 'utf8');
  const contract = fs.readFileSync(path.join(repoDir, 'docs', 'RESEARCH_B1_CONTRACT.md'), 'utf8');
  const policy = fs.readFileSync(path.join(repoDir, 'docs', 'ACCESS_ERROR_POLICY.md'), 'utf8');

  it('taxonomia confere com o código: 56 existentes + 17 B1, sem drift', () => {
    const [existingPart, b1Part] = taxonomy.split('## Eventos B1 (17)');
    const documentedExisting = new Set([...existingPart.matchAll(/^- `([a-z0-9_.]+)`$/gm)].map((m) => m[1]));
    const documentedB1 = new Set([...b1Part.matchAll(/^\| `([a-z0-9_.]+)` \|/gm)].map((m) => m[1]));
    const { actions, unknownTemplates } = auditActionsInCode();
    expect(unknownTemplates).toEqual([]);
    expect(documentedExisting.size).toBe(56);
    expect(documentedB1.size).toBe(17);
    // Fases 2/3/4 emitem os eventos B1: existentes continuam todos no código e
    // nenhum evento fora da taxonomia (56 + 17) pode aparecer.
    for (const action of documentedExisting) expect(actions.has(action), action).toBe(true);
    for (const action of actions) {
      expect(documentedExisting.has(action) || documentedB1.has(action), action).toBe(true);
    }
    for (const action of [
      'project.created', 'project.updated', 'project.archived', 'project.deleted',
      'project.target_created', 'project.target_updated', 'project.target_deleted',
      'agent.created', 'agent.updated', 'agent.paused', 'agent.resumed', 'agent.archived',
      'agent.request_created', 'agent.request_recorded', 'agent.request_withdrawn',
      'agent.request_rejected', 'agent.annotation_recorded',
    ]) expect(actions.has(action), action).toBe(true);
  });

  it('contrato B1 cobre rotas, catálogo, papéis e fechamentos D1–D9', () => {
    for (const route of [
      '/research/agent-tools', '/research/projects', '/research/projects/:projectId/targets',
      '/research/projects/:projectId/agents', '/research/projects/:projectId/agents/:agentId/requests',
      '/research/projects/:projectId/agents/:agentId/requests/:requestId/annotations',
    ]) expect(contract).toContain(route);
    for (const tool of [
      'radar.indicator', 'radar.compare', 'radar.deep_analysis', 'inventory.read',
      'leads.read', 'leads.classify', 'chat.assist_read', 'credits.read',
    ]) expect(contract).toContain(`\`${tool}\``);
    expect(contract).toContain('catalog_only');
    expect(contract).toContain('As Fases 2/3/4 implementam projetos, alvos, agentes, catálogo, pedidos manuais e anotações');
    expect(contract).toContain('`automated`');
    expect(contract).toContain('`dealer`, `private`, `unknown`');
    expect(contract).not.toContain('`store`, `private` ou `null`');
    expect(contract).toContain('idempotency_conflict');
    expect(contract).toContain('request_rejected');
    expect(contract).toContain('acentos preservados');
  });

  it('política 403/404 fixa a ordem e a matriz cross-store', () => {
    expect(policy).toContain('Recurso de outra loja responde igual a recurso inexistente');
    expect(policy).toContain('| Papel abaixo do mínimo da operação | 403 |');
    expect(policy).toContain('| Recurso existente em outra loja | 404 |');
    expect(policy).toContain('| Filho existente, mas sob outro pai da mesma loja | 404 |');
  });
});
