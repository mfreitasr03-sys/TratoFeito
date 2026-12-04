import type { SourceCoverage } from './sources/types.js';

/**
 * Telemetria do Radar (S0): funções PURAS e o coletor em memória. Nada aqui acessa o banco nem é lido por indicadores,
 * elegibilidade, oportunidades, alertas ou confiança. É observação, não regra de negócio.
 *
 * ESCALA (scheme_version 1): faixas logarítmicas de base 2, em HORAS, 16 faixas:
 *   índice 0  = [0, 1h)            (inclui intervalo zero)
 *   índice i  = [2^(i-1), 2^i) h   para i = 1..14   (1–2h, 2–4h, … 8192–16384h)
 *   índice 15 = [16384h, ∞)        (cerca de 683 dias ou mais; faixa aberta)
 * É uma ESCALA DE MEDIÇÃO neutra. Nenhuma faixa significa "velho", "vencido" ou "indisponível", e nenhuma regra de negócio
 * (janela, expiração, confiança) pode ser derivada dela sem aprovação explícita.
 */
export const SCHEME_VERSION = 1;
export const BUCKET_COUNT = 16;
/** Limites inferiores (em horas) das faixas 1..15: 1, 2, 4, …, 16384. */
export const BUCKET_EDGES_HOURS: readonly number[] = Array.from({ length: BUCKET_COUNT - 1 }, (_, i) => 2 ** i);

export const bucketLabel = (i: number) =>
  i <= 0 ? '<1h' : i >= BUCKET_COUNT - 1 ? `>=${BUCKET_EDGES_HOURS[BUCKET_COUNT - 2]}h` : `${BUCKET_EDGES_HOURS[i - 1]}-${BUCKET_EDGES_HOURS[i]}h`;

export type IntervalClass = { bucket: number } | { invalid: 'negative' | 'invalid' };

/**
 * Classifica um intervalo (em horas) na faixa log2.
 *  - zero → faixa 0 (é um intervalo válido: duas observações no mesmo instante);
 *  - negativo (relógio, ordem dos eventos) → `invalid: 'negative'`, fora das faixas;
 *  - NaN, Infinity, não numérico → `invalid: 'invalid'`, fora das faixas;
 *  - muito longo (finito) → última faixa, aberta.
 */
export function classifyIntervalHours(hours: unknown): IntervalClass {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return { invalid: 'invalid' };
  if (hours < 0) return { invalid: 'negative' };
  let b = 0;
  while (b < BUCKET_EDGES_HOURS.length && hours >= BUCKET_EDGES_HOURS[b]) b++;
  return { bucket: b };
}

/** Horas entre `from` e `to`. `null` quando `from` é ausente ou inválido (nunca inventa um valor). */
export function hoursBetween(from: Date | string | null | undefined, to: Date): number | null {
  if (from == null) return null;
  const t = from instanceof Date ? from.getTime() : new Date(from).getTime();
  if (!Number.isFinite(t)) return null;
  return (to.getTime() - t) / 3_600_000;
}

export type RunCoverage = 'full' | 'sample' | 'incomplete' | 'unknown';
/**
 * Como a execução terminou, do ponto de vista da cobertura (independente de sucesso técnico):
 *  - exhausted: a fonte foi percorrida até o fim e o resultado é confiável;
 *  - stopped_early: parou antes de esgotar a fonte (rate limit, limite de páginas, erro no meio);
 *  - untrusted: percorreu a fonte, mas o resultado foi recusado pelas proteções (resposta vazia, todos rejeitados).
 */
export type RunOutcome = 'exhausted' | 'stopped_early' | 'untrusted';

/** `full` e `sample` só existem quando a fonte foi esgotada com resultado confiável: parcial ou interrompida nunca é "completa". */
export function coverageOf(outcome: RunOutcome, adapterCoverage: SourceCoverage): RunCoverage {
  if (outcome === 'stopped_early') return 'incomplete';
  if (outcome === 'untrusted') return 'unknown';
  return adapterCoverage === 'full' ? 'full' : 'sample';
}

export interface PriorListing { last_seen_at: Date | string | null; first_seen_at: Date | string | null; observed_status: string }

/**
 * Coletor em memória de UMA execução. Memória O(1): contadores e um vetor fixo de faixas; nenhum anúncio é retido.
 * Nunca lança: qualquer erro interno marca `degraded` (contadores podem estar incompletos) e a ingestão segue intacta.
 * Mede o intervalo ANTES de `last_seen_at` ser atualizado (recebe o registro anterior carregado pela ingestão).
 */
export class RunProbe {
  matched = 0; reappeared = 0; created = 0; duplicates = 0;
  counts: number[] = new Array(BUCKET_COUNT).fill(0);
  negative = 0; invalid = 0;
  observedBefore: number | null = null;
  degraded = false;

  constructor(private readonly runStartedAt: Date, private readonly now: () => Date = () => new Date()) {}

  newListing() { try { this.created++; } catch { this.degraded = true; } }

  /** Mesmo external_id repetido dentro da mesma página/execução (ignorado em `matched`). */
  duplicateInPage() { try { this.duplicates++; } catch { this.degraded = true; } }

  /**
   * Anúncio já conhecido, `prior` = estado ANTERIOR à atualização. Só reencontro DISPONÍVEL conta (é o que renova last_seen_at).
   * Repetição na mesma execução é detectada pelo próprio banco: se o registro já foi tocado por esta execução
   * (last_seen_at ou first_seen_at >= início da execução), é a segunda ocorrência do external_id e não conta de novo.
   * `at` (S0.2 PR 4, H4): instante da observação, quando ela é aplicada depois do `COMMIT` do lote; ausente = agora.
   */
  existing(prior: PriorListing, available: boolean, at?: Date) {
    try {
      if (!available) return;
      const started = this.runStartedAt.getTime();
      const last = prior.last_seen_at == null ? NaN : new Date(prior.last_seen_at).getTime();
      const first = prior.first_seen_at == null ? NaN : new Date(prior.first_seen_at).getTime();
      if (last >= started || first >= started) { this.duplicates++; return; }
      this.matched++;
      if (prior.observed_status === 'not_seen') this.reappeared++;
      const c = classifyIntervalHours(hoursBetween(prior.last_seen_at, at ?? this.now()) ?? NaN);
      if ('bucket' in c) this.counts[c.bucket]++; else if (c.invalid === 'negative') this.negative++; else this.invalid++;
    } catch { this.degraded = true; }
  }

  gapBuckets() { return { counts: this.counts, negative: this.negative, invalid: this.invalid }; }
}
