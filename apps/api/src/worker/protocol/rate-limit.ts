import type { TimeSource } from '../../shared/clock.js';

/**
 * Limite de frequência por chave: no máximo um evento por janela (1 minuto nos eventos da S0.2), com a contagem dos
 * suprimidos entregue no próximo evento emitido da mesma chave.
 */
export class RateLimiter {
  private readonly last = new Map<string, number>();
  private readonly suppressed = new Map<string, number>();

  constructor(private readonly time: TimeSource, private readonly windowMs = 60_000) {}

  /** Decide se o evento da chave sai agora. Se sair, devolve quantos foram suprimidos desde o anterior. */
  hit(key: string): { emit: boolean; suppressed: number } {
    const now = this.time.now();
    const prev = this.last.get(key);
    if (prev !== undefined && now - prev < this.windowMs) {
      this.suppressed.set(key, (this.suppressed.get(key) ?? 0) + 1);
      return { emit: false, suppressed: 0 };
    }
    const n = this.suppressed.get(key) ?? 0;
    this.last.set(key, now);
    this.suppressed.delete(key);
    return { emit: true, suppressed: n };
  }
}
