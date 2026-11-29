import type { TimeSource } from '../../shared/clock.js';
import type { ProtocolEvents } from './events.js';

/**
 * Canais, regra do canal, cota e conjunto de órfãos não confirmados (SYSTEM_ARCHITECTURE §3.4, "Falha segura e cota
 * de órfãos"). Cada atividade que envia `COMMIT` do protocolo é um canal; um canal com órfão não confirmado não envia
 * outro `COMMIT` até a contenção confirmar. Como cada canal tem no máximo um órfão, a cota é o número de canais:
 * 5 no PR 2 e 6 a partir do PR 3, com o canal `maintenance` (o laço de manutenção: recuperação, liberação de órfãs e
 * schedules, em série; SA §3.4, canal 6).
 */
export const CHANNELS = Object.freeze(['job_unit', 'heartbeat', 'graceful', 'deferred_release', 'probe', 'maintenance'] as const);
export type ChannelId = (typeof CHANNELS)[number];
export const ORPHAN_QUOTA = CHANNELS.length;

export interface OrphanIdentity {
  readonly processID: number;
  readonly secretKey: number;
  readonly pid: number;
  readonly bs: string;
}

interface Entry { readonly channel: ChannelId; readonly identity: OrphanIdentity; readonly since: number }

export class OrphanRegistry {
  private readonly entries = new Map<ChannelId, Entry>();
  private readonly listeners = new Set<() => void>();
  private unresolvedReported = false;
  /** Instante em que o conjunto passou de vazio para não vazio (SA:790); indefinido com o conjunto vazio. */
  private nonEmptySince: number | undefined;

  constructor(private readonly time: TimeSource, private readonly events: ProtocolEvents) {}

  /** Passo 1 da contenção: a identidade entra no conjunto. Lança se o canal já tiver órfão (violação da regra). */
  add(channel: ChannelId, identity: OrphanIdentity): void {
    if (this.entries.has(channel)) throw new Error(`regra do canal violada: ${channel} já tem órfão não confirmado`);
    this.entries.set(channel, { channel, identity, since: this.time.now() });
    if (this.nonEmptySince === undefined) this.nonEmptySince = this.time.now();
    if (this.entries.size > ORPHAN_QUOTA) throw new Error('cota de órfãos excedida');
    this.notify();
  }

  /** Passo 6: confirmada, a identidade sai do conjunto. */
  confirm(channel: ChannelId, identity: OrphanIdentity): void {
    const e = this.entries.get(channel);
    if (e && e.identity.pid === identity.pid && e.identity.bs === identity.bs) {
      this.entries.delete(channel);
      if (this.entries.size === 0) this.nonEmptySince = undefined;
      this.notify();
    }
  }

  blocked(channel: ChannelId): boolean { return this.entries.has(channel); }
  get size(): number { return this.entries.size; }
  get isEmpty(): boolean { return this.entries.size === 0; }

  /** Identidades em contenção (a varredura do próprio processo as ignora). */
  has(pid: number, bs: string): boolean {
    for (const e of this.entries.values()) if (e.identity.pid === pid && e.identity.bs === bs) return true;
    return false;
  }

  /** Identidades completas do conjunto (com a chave do CancelRequest), para a fase de cancelamento do timer (PR 3, G5). */
  suspects(): { channel: ChannelId; identity: OrphanIdentity }[] {
    return [...this.entries.values()].map((e) => ({ channel: e.channel, identity: e.identity }));
  }

  /** Identidades do conjunto, sem dados pessoais (canal, pid e `backend_start`), para `worker.orphan_unresolved`. */
  identities(): { channel: ChannelId; pid: number; bs: string }[] {
    return [...this.entries.values()].map((e) => ({ channel: e.channel, pid: e.identity.pid, bs: e.identity.bs }));
  }

  onChange(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private notify(): void { for (const f of [...this.listeners]) f(); }

  /**
   * Saída por TTL + G: se o conjunto continuar não vazio por mais que esse prazo, registra `worker.orphan_unresolved`
   * (identidades, sem dados pessoais) e chama `onUnresolved` (no PR 2c, o caminho do SIGTERM com código 1). Uma vez.
   */
  checkUnresolved(limitMs: number, onUnresolved: () => void): boolean {
    if (this.unresolvedReported) return true;
    // SA:790: o que conta é o tempo contínuo com o CONJUNTO não vazio, não a idade de cada órfão (órfãos que se
    // revezam entre canais não podem adiar a saída indefinidamente).
    if (this.nonEmptySince === undefined || this.time.now() - this.nonEmptySince <= limitMs) return false;
    this.unresolvedReported = true;
    this.events('worker.orphan_unresolved', 'error', {
      non_empty_ms: this.time.now() - this.nonEmptySince,
      orphans: this.identities(),
    });
    onUnresolved();
    return true;
  }
}
