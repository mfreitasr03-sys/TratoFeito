/** Anúncio já normalizado por um adaptador, ainda sem as chaves canônicas do catálogo. */
export interface CandidateListing {
  externalId: string;
  category: 'car' | 'motorcycle';
  brand: string;
  model: string;
  version?: string | null;
  manufactureYear: number;
  modelYear: number;
  mileage: number;
  fuel?: string | null;
  transmission?: string | null;
  state?: string | null;
  city?: string | null;
  sellerType?: 'dealer' | 'private' | 'unknown';
  priceCents: number;
  /** false = a fonte informa expressamente que o anúncio saiu do ar (ex.: fonte interna). Omitido = presente. */
  available?: boolean;
  /** Referência ao veículo na própria plataforma (somente fonte interna). */
  refVehicleId?: string | null;
}

export interface Page { items: unknown[]; nextCursor: string | null }

/**
 * Contrato de uma fonte de mercado. O núcleo só conhece esta interface: nenhuma fonte externa é importada pelo núcleo.
 * `normalize` pode lançar para itens inválidos; o pipeline os conta como rejeitados e segue.
 */
export type SourceCoverage = 'full' | 'sample';

export interface MarketSourceAdapter {
  readonly code: string;
  /**
   * Cobertura da fonte. `full` (padrão): uma coleta que percorre a fonte inteira é um retrato completo, e só então a AUSÊNCIA de um
   * anúncio em coletas completas seguidas pode ser contada. `sample`: a fonte só permite ver uma AMOSTRA (consultas limitadas, partições,
   * tetos de paginação); não ver um anúncio nunca é evidência de que ele saiu, então nenhuma ausência é contada.
   */
  readonly coverage?: SourceCoverage;
  fetchPage(cursor: string | null): Promise<Page>;
  normalize(raw: unknown): CandidateListing;
}

/** Fonte pediu espera (limite de consulta). O pipeline encerra a coleta como parcial e reagenda. */
export class RateLimitedError extends Error {
  constructor(public retryAfterSeconds: number, msg = 'limite de consultas da fonte atingido') { super(msg); this.name = 'RateLimitedError'; }
}
/** Fonte indisponível/erro de rede. A coleta falha e a fila tenta de novo com espera crescente. */
export class SourceUnavailableError extends Error {
  constructor(msg = 'fonte indisponível') { super(msg); this.name = 'SourceUnavailableError'; }
}
/** Fonte sem aprovação de termos / desabilitada / sem permissão de armazenamento. */
export class TermsNotApprovedError extends Error {
  constructor(msg = 'fonte sem termos aprovados para armazenamento') { super(msg); this.name = 'TermsNotApprovedError'; }
}
