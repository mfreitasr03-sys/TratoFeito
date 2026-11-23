import { randomBytes } from 'node:crypto';
import type { ProtocolEvents } from './events.js';
import { ProtocolConfigViolation } from './params.js';

/**
 * Identificador do processo no protocolo (SYSTEM_ARCHITECTURE §3.4, "Identificador").
 * `application_name = 'tfp1:' || <id>`, com `<id>` de 128 bits aleatórios em base32 minúsculo (26 caracteres ASCII):
 * 31 bytes no total, abaixo de 63 (NAMEDATALEN − 1). O mesmo `<id>` é o `worker_id` da sonda.
 */
export const RESERVED_PREFIX = 'tfp1:';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function base32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function generateWorkerId(random: (n: number) => Uint8Array = randomBytes): string {
  const id = base32Lower(random(16));
  if (id.length !== 26) throw new Error('identificador do protocolo com tamanho inesperado');
  return id;
}

export function appNameOf(workerId: string): string {
  return RESERVED_PREFIX + workerId;
}

export function hasReservedPrefix(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.startsWith(RESERVED_PREFIX);
}

/** Consulta de colisão, só de leitura: outra sessão com o mesmo `application_name` (C_q = 1 s). */
export const COLLISION_SQL = 'SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()';
export const COLLISION_QUERY_TIMEOUT_MS = 1000;
export const MAX_ID_ATTEMPTS = 3;

export interface IdSelectionDeps {
  generate?: () => string;
  /** Verdadeiro se outra sessão usa o nome; lança em erro ou estouro (falha da tentativa). */
  collides(appName: string): Promise<boolean>;
  /** Autoteste completo com o `<id>` da tentativa; lança se falhar. */
  autotest(workerId: string): Promise<void>;
  events: ProtocolEvents;
}

/**
 * Sorteia o `<id>` do processo: até 3 tentativas, cada uma com a consulta de colisão e o autoteste completo.
 * Esgotadas, lança (no boot, saída com código 1; ligação no PR 2c).
 */
export async function selectWorkerId(deps: IdSelectionDeps): Promise<string> {
  const generate = deps.generate ?? (() => generateWorkerId());
  for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt++) {
    const id = generate();
    if (await deps.collides(appNameOf(id))) {
      const exhausted = attempt === MAX_ID_ATTEMPTS;
      deps.events('worker.app_name_collision', exhausted ? 'error' : 'warn', { attempt, exhausted });
      if (exhausted) throw new ProtocolConfigViolation('app_name_collision', 'colisão de application_name em todas as tentativas');
      continue;
    }
    await deps.autotest(id);
    return id;
  }
  /* c8 ignore next */
  throw new Error('inalcançável');
}
