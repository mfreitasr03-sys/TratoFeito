/**
 * Bancos de teste da S0.2 (TEST_STRATEGY, "Duas configurações de banco isoladas"; NV14): resolve e valida, a partir do
 * ambiente, a URL da suíte principal (K15) e a URL da configuração K14. Fonte única para `vitest.config.ts`,
 * `vitest.k14.config.ts`, `tests/global-setup.ts` e `tests/k14/global-setup.ts`. Lança em qualquer inconsistência;
 * nunca corrige um valor recebido.
 *
 * Limite de segurança: o banco K14 é **descartável** (o setup faz `DROP DATABASE`), por isso o nome vem de uma
 * **allowlist fechada** com um único valor, `tratofeito_s02_k14_test`. `TF_TEST_K14_DATABASE`, se definida, só pode
 * repetir um nome da lista; nada é aceito por "conter test". O K15 também tem lista fechada (`tratofeito_test`): a
 * suíte principal faz `DROP SCHEMA public CASCADE` nele.
 */
export const DEFAULT_TEST_DATABASE_URL = 'postgres://tratofeito:tratofeito_dev@localhost:5432/tratofeito_test';

/** Lista fechada do banco descartável K14 (o único que o setup K14 cria e apaga). */
export const K14_ALLOWED_DATABASES: readonly string[] = Object.freeze(['tratofeito_s02_k14_test']);
/** Lista fechada do banco da suíte principal (K15). */
export const K15_ALLOWED_DATABASES: readonly string[] = Object.freeze(['tratofeito_test']);

export interface TestDatabases {
  /** URL do K15 (a de `TEST_DATABASE_URL`). */
  readonly k15Url: string;
  readonly k15: string;
  /** URL do K14: a do K15 com o nome do banco trocado. */
  readonly k14Url: string;
  readonly k14: string;
}

function dbNameOf(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\//, ''));
}

function allowed(kind: 'K14' | 'K15', name: string, list: readonly string[]): string {
  if (!list.includes(name)) throw new Error(`${kind}: banco ${JSON.stringify(name)} fora da lista fechada (${list.join(', ')})`);
  return name;
}

export function resolveTestDatabases(env: Readonly<Record<string, string | undefined>>): TestDatabases {
  const raw = env.TEST_DATABASE_URL || DEFAULT_TEST_DATABASE_URL;
  let base: URL;
  try { base = new URL(raw); } catch { throw new Error('TEST_DATABASE_URL não é uma URL válida'); }
  if (base.protocol !== 'postgres:' && base.protocol !== 'postgresql:') throw new Error('TEST_DATABASE_URL precisa usar postgres://');
  // parâmetros de consulta poderiam trocar o banco ou o destino (por exemplo `?dbname=` / `?host=`): recusados
  if (base.search || base.hash) throw new Error('TEST_DATABASE_URL não pode ter parâmetros de consulta nem fragmento nos testes da S0.2');
  const k15 = allowed('K15', env.TF_TEST_K15_DATABASE ?? K15_ALLOWED_DATABASES[0], K15_ALLOWED_DATABASES);
  const k14 = allowed('K14', env.TF_TEST_K14_DATABASE ?? K14_ALLOWED_DATABASES[0], K14_ALLOWED_DATABASES);
  if (k14 === k15) throw new Error('K14 e K15 não podem usar o mesmo banco'); // inalcançável com as listas disjuntas; defesa
  const actual = dbNameOf(base);
  if (actual !== k15) throw new Error(`TEST_DATABASE_URL aponta para "${actual}"; a suíte principal (K15) exige exatamente "${k15}"`);
  const k14u = new URL(base.toString());
  k14u.pathname = `/${k14}`;
  if (dbNameOf(k14u) !== k14 || k14u.host !== base.host || k14u.username !== base.username) throw new Error('K14: URL derivada inconsistente');
  return Object.freeze({ k15Url: base.toString(), k15, k14Url: k14u.toString(), k14 });
}

/** Nome exato do banco de uma URL (para os guards em execução). */
export function databaseOf(url: string): string {
  return dbNameOf(new URL(url));
}

/**
 * Identificador SQL do banco K14 para DDL, só para nomes da lista fechada (os da lista são identificadores simples,
 * sem aspas). Qualquer outro nome lança: o `DROP`/`CREATE DATABASE` nunca é montado com texto não autorizado.
 */
export function k14DdlIdentifier(name: string): string {
  allowed('K14', name, K14_ALLOWED_DATABASES);
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) throw new Error('K14: identificador inválido na lista fechada');
  return `"${name}"`;
}
