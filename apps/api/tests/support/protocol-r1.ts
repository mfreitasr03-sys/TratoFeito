/**
 * Regras do R1 específicas do protocolo, sobre o registro do PR 2a (TEST_STRATEGY, R1): toda transação aberta numa
 * conexão `tfp1:` sem a marca de papel `autotest` começa exatamente com o modo A; nenhum `Client` sem `tfp1:` é criado
 * num módulo do protocolo; nenhuma conexão `tfp1:` usa `pipeline`. A pilha é só diagnóstico.
 * Só é importado por arquivos de `apps/api/tests/`.
 */
import { OPEN_MODE_A } from '../../src/worker/protocol/envelope.js';
import type { QueryRecord, Recorder } from './pg-recorder.js';

export interface ProtocolR1Violation { kind: 'mode_a' | 'non_prefixed_protocol_client' | 'pipeline'; detail: string; query?: QueryRecord }

const TX_START = /^\s*(BEGIN|START\s+TRANSACTION)\b/i;

export function protocolR1(rec: Recorder): ProtocolR1Violation[] {
  const out: ProtocolR1Violation[] = [];
  for (const c of rec.clients) {
    const prefixed = (c.applicationName ?? '').startsWith('tfp1:');
    if (!prefixed && /src[\\/]worker[\\/]protocol[\\/]/.test(c.firstStack)) out.push({ kind: 'non_prefixed_protocol_client', detail: c.applicationName ?? '(sem nome)' });
    if (prefixed && c.pipeline) out.push({ kind: 'pipeline', detail: c.applicationName ?? '' });
  }
  for (const q of rec.queries) {
    const app = q.client.applicationName ?? '';
    if (!app.startsWith('tfp1:') || rec.isAutotest(q.client)) continue;
    for (const s of q.statements) if (TX_START.test(s) && s.trim() !== OPEN_MODE_A) out.push({ kind: 'mode_a', detail: s, query: q });
  }
  return out;
}
