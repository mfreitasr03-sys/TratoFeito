/**
 * Ambiente das suítes de componentes do protocolo (S0.2 PR 2b): URL do protocolo com a role de teste (sem expor a
 * senha em log), parâmetros reduzidos dentro das regras do P5 e captura dos eventos em memória.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import { inject } from 'vitest';
import type { EventFields, EventLevel, ProtocolEvents } from '../../src/worker/protocol/events.js';
import { DEFAULT_PROTOCOL_PARAMS, deriveParams, type DerivedParams, type ProtocolParams } from '../../src/worker/protocol/params.js';
import { ROLES } from './s02-provision.js';

/** `DATABASE_URL` da suíte com a role de teste; opcionalmente com host e porta de um proxy. */
/**
 * `app`: a credencial da própria `DATABASE_URL` de teste (a role de `db/pool.ts`, que a paridade exige também no pool
 * do protocolo), sem configuração própria de sessão; usada no TY3 (m19)(ii) (PR2B-10).
 */
export type ProtocolTestRole = typeof ROLES.hostile | typeof ROLES.diag | 'app';

export function protocolUrl(role: ProtocolTestRole = ROLES.hostile, via?: { port: number }, query = ''): string {
  const u = new URL(process.env.DATABASE_URL!);
  if (role !== 'app') {
    u.username = role;
    u.password = inject('s02').loginPassword;
  }
  if (via) { u.hostname = '127.0.0.1'; u.port = String(via.port); }
  u.search = query;
  return u.toString();
}

/** Parâmetros reduzidos: LT 500 ms, ST 1000 ms (QT 1,5 s), IT 5000 ms, HB 5 s, TTL 15 s, G 5 s. */
export function smallParams(over: Partial<ProtocolParams> = {}): DerivedParams {
  return deriveParams({ ...DEFAULT_PROTOCOL_PARAMS, lockTimeoutMs: 500, statementTimeoutMs: 1000, idleInTxTimeoutMs: 5000,
    heartbeatSeconds: 5, leaseSeconds: 15, recoveryGraceSeconds: 5, ...over });
}

export interface CapturedEvent { event: string; level: EventLevel; fields: EventFields }

export function captureEvents(): { events: ProtocolEvents; log: CapturedEvent[]; named(e: string): CapturedEvent[] } {
  const log: CapturedEvent[] = [];
  return {
    events: (event, level, fields) => { log.push({ event, level, fields: { ...fields } }); },
    log,
    named: (e) => log.filter((x) => x.event === e),
  };
}
