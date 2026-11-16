import { query } from '../../../db/pool.js';
import type { CandidateListing, MarketSourceAdapter, Page } from './types.js';

const PAGE = 500;

/**
 * Fonte interna: veículos que já foram publicados no próprio Trato Feito.
 * Anúncios publicados/reservados estão disponíveis; vendidos/arquivados/despublicados saem como indisponíveis.
 * Não expõe loja, vendedor nem contato: só atributos do veículo, preço e região.
 */
export class InternalAdapter implements MarketSourceAdapter {
  readonly code = 'tratofeito';

  async fetchPage(cursor: string | null): Promise<Page> {
    const rows = await query<any>(
      `SELECT id, category, brand, model, version, manufacture_year, model_year, mileage, fuel, transmission,
              state, city, price_cents, status
         FROM vehicles
        WHERE published_at IS NOT NULL AND ($1::uuid IS NULL OR id > $1::uuid)
        ORDER BY id LIMIT $2`, [cursor, PAGE]);
    return { items: rows, nextCursor: rows.length === PAGE ? rows[rows.length - 1].id : null };
  }

  normalize(r: any): CandidateListing {
    return {
      externalId: r.id, category: r.category, brand: r.brand, model: r.model, version: r.version,
      manufactureYear: r.manufacture_year, modelYear: r.model_year, mileage: r.mileage,
      fuel: r.fuel, transmission: r.transmission, state: r.state, city: r.city,
      sellerType: 'dealer', priceCents: Number(r.price_cents),
      available: r.status === 'published' || r.status === 'reserved',
      refVehicleId: r.id,
    };
  }
}
