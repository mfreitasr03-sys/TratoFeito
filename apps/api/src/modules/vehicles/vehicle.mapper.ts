/** SQL reutilizável: colunas do veículo + foto de capa + dados da loja anunciante. */
export const VEHICLE_SELECT = `
  v.*,
  (SELECT url FROM vehicle_photos p WHERE p.vehicle_id = v.id ORDER BY p.is_primary DESC, p.position, p.created_at LIMIT 1) AS cover_url,
  (SELECT count(*)::int FROM vehicle_photos p WHERE p.vehicle_id = v.id) AS photo_count,
  (SELECT count(*)::int FROM favorites f WHERE f.vehicle_id = v.id) AS favorites_count,
  s.name AS store_name, s.slug AS store_slug, s.city AS store_city, s.state AS store_state, s.logo_url AS store_logo_url`;

export function mapVehicle(v: any) {
  return {
    id: v.id,
    storeId: v.store_id,
    category: v.category,
    brand: v.brand,
    model: v.model,
    version: v.version,
    manufactureYear: v.manufacture_year,
    modelYear: v.model_year,
    mileage: v.mileage,
    fuel: v.fuel,
    transmission: v.transmission,
    engine: v.engine,
    color: v.color,
    priceCents: v.price_cents,
    description: v.description,
    features: v.features ?? [],
    city: v.city,
    state: v.state,
    status: v.status,
    viewsCount: v.views_count,
    favoritesCount: v.favorites_count,
    photoCount: v.photo_count,
    coverUrl: v.cover_url ?? null,
    publishedAt: v.published_at,
    createdAt: v.created_at,
    updatedAt: v.updated_at,
    store: v.store_name
      ? { id: v.store_id, name: v.store_name, slug: v.store_slug, city: v.store_city, state: v.store_state, logoUrl: v.store_logo_url }
      : undefined,
  };
}

export const mapPhoto = (p: any) => ({ id: p.id, url: p.url, position: p.position, isPrimary: p.is_primary });
