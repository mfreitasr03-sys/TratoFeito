import pg from 'pg';
import { parse } from 'pg-connection-string';
import type { ProtocolEvents } from './events.js';
import { ProtocolConfigViolation, type DerivedParams } from './params.js';

/**
 * Pool exclusivo do protocolo (SYSTEM_ARCHITECTURE §3.4, "Pool exclusivo do protocolo").
 *
 * A configuração é o objeto devolvido por `pg-connection-string` (dependência do `pg`) a partir da mesma
 * `DATABASE_URL`, com as chaves no nível em que o `parse` as deixa, menos as descartadas, sem `connectionString` e com
 * `application_name` explícito. Lista fechada de chaves; `options` (ou `PGOPTIONS`) sem as configurações proibidas.
 * Nenhum timeout é padrão de sessão: os timeouts vão por `SET LOCAL` em cada unidade.
 *
 * Este módulo é o único fora de `db/pool.ts` e de `dedicated-client.ts` que cria objetos do `pg` com valor (S1).
 * Nada aqui é ligado ao `worker.ts` no PR 2b.
 */
export const PROTOCOL_POOL_MAX = 8; // PR 2: duas conexões por canal que usa pool (unidade do job, graceful, adiada, sonda)

const ACCEPTED_KEYS: ReadonlySet<string> = new Set([
  'host', 'port', 'user', 'password', 'database', 'ssl', 'client_encoding',
  'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslnegotiation', 'uselibpqcompat',
  'options', 'db', 'encoding',
]);
const DISCARDED_KEYS: ReadonlySet<string> = new Set(['application_name', 'fallback_application_name']);
const REFUSED_KEYS: ReadonlySet<string> = new Set([
  'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'query_timeout', 'replication',
]);
/** Configurações proibidas em `options`/`PGOPTIONS` (nome normalizado com `_`). */
export const FORBIDDEN_OPTIONS: ReadonlySet<string> = new Set([
  'application_name', 'statement_timeout', 'lock_timeout', 'idle_in_transaction_session_timeout', 'role',
  'session_authorization', 'default_transaction_isolation', 'default_transaction_read_only', 'idle_session_timeout',
]);

/** Divide `options` como o servidor: espaços separam argumentos; `\ ` é espaço literal. */
export function splitOptions(options: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  for (let i = 0; i < options.length; i++) {
    const ch = options[i];
    if (ch === '\\' && i + 1 < options.length) { cur += options[++i]; has = true; continue; }
    if (/\s/.test(ch)) { if (has) { out.push(cur); cur = ''; has = false; } continue; }
    cur += ch; has = true;
  }
  if (has) out.push(cur);
  return out;
}

/** Nomes de configuração definidos em `options`, nas grafias `-c nome=valor`, `-cnome=valor` e `--nome=valor`. */
export function optionNames(options: string): string[] {
  const args = splitOptions(options);
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let assign: string | undefined;
    if (a === '-c') assign = args[++i];
    else if (a.startsWith('-c')) assign = a.slice(2);
    else if (a.startsWith('--')) assign = a.slice(2);
    if (assign === undefined) continue;
    const eq = assign.indexOf('=');
    const name = (eq >= 0 ? assign.slice(0, eq) : assign).replace(/-/g, '_').toLowerCase();
    if (name) names.push(name);
  }
  return names;
}

export function forbiddenOptionsIn(options: string | undefined): string[] {
  if (!options) return [];
  return optionNames(options).filter((n) => FORBIDDEN_OPTIONS.has(n));
}

export interface ProtocolConnectionConfig extends pg.ClientConfig {
  application_name: string;
}

/**
 * Monta a configuração das conexões do protocolo (pool e `Client` dedicados) a partir da `DATABASE_URL`.
 * Lança `ProtocolConfigViolation` (saída 1 no boot) nas chaves recusadas, desconhecidas e nas `options` proibidas.
 */
export function buildProtocolConnectionConfig(databaseUrl: string, appName: string, env: NodeJS.ProcessEnv, events: ProtocolEvents): ProtocolConnectionConfig {
  const parsed = parse(databaseUrl) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (DISCARDED_KEYS.has(k)) continue;
    if (REFUSED_KEYS.has(k)) {
      events('worker.url_param_rejected', 'error', { key: k, reason: 'refused' });
      throw new ProtocolConfigViolation('url_param_refused', `parâmetro recusado na DATABASE_URL: ${k}`, { key: k });
    }
    if (!ACCEPTED_KEYS.has(k)) {
      events('worker.url_param_rejected', 'error', { key: k, reason: 'unknown' });
      throw new ProtocolConfigViolation('url_param_unknown', `parâmetro fora da lista fechada na DATABASE_URL: ${k}`, { key: k });
    }
    out[k] = v;
  }
  // options: o da URL ou, na falta dele, PGOPTIONS (como o pg faz em connection-parameters.js:83), repassado explicitamente.
  const options = (typeof parsed.options === 'string' ? parsed.options : undefined) ?? env.PGOPTIONS;
  const bad = forbiddenOptionsIn(options);
  if (bad.length) {
    throw new ProtocolConfigViolation('options_forbidden', `options com configuração proibida: ${bad.join(', ')}`, { names: bad });
  }
  if (options !== undefined) out.options = options;
  if ('connectionString' in out) throw new ProtocolConfigViolation('connection_string', 'connectionString na configuração do protocolo');
  out.application_name = appName;
  return out as unknown as ProtocolConnectionConfig;
}

export interface ProtocolPoolDeps {
  /** Consulta de inicialização (identidade); rejeitar destrói o cliente e libera a vaga. */
  onConnect(client: pg.ClientBase): Promise<void>;
  events: ProtocolEvents;
}

/** Cria o pool do protocolo: `max` 8, `connectionTimeoutMillis = CA`, `onConnect` e `pool.on('error')`. */
export function createProtocolPool(config: ProtocolConnectionConfig, params: DerivedParams, deps: ProtocolPoolDeps): pg.Pool {
  const pool = new pg.Pool({
    ...config,
    max: PROTOCOL_POOL_MAX,
    connectionTimeoutMillis: params.acquireTimeoutMs,
    onConnect: deps.onConnect,
  } as unknown as pg.PoolConfig);
  pool.on('error', (err: Error & { code?: string }) => {
    deps.events('worker.protocol_pool_error', 'warn', { sqlstate: err.code ?? null });
  });
  return pool;
}
