import crypto from 'node:crypto';
import { z } from 'zod';
import type { CandidateListing } from './sources/types.js';

/** "Ford  Ka+" → "ford ka": minúsculas, sem acento, só letras/números, espaços colapsados. */
export function normalizeKey(text: string | null | undefined): string {
  return (text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

const FUELS = new Set(['gasoline', 'ethanol', 'flex', 'diesel', 'electric', 'hybrid']);
const TRANSMISSIONS = new Set(['manual', 'automatic', 'cvt', 'automated']);
const thisYear = () => new Date().getFullYear();

export const candidateSchema = z.object({
  externalId: z.string().trim().min(1).max(200),
  category: z.enum(['car', 'motorcycle']),
  brand: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(120),
  version: z.string().trim().max(160).nullish(),
  manufactureYear: z.number().int().min(1950),
  modelYear: z.number().int().min(1950),
  mileage: z.number().int().min(0).max(3_000_000),
  fuel: z.string().nullish(),
  transmission: z.string().nullish(),
  state: z.string().trim().length(2).nullish(),
  city: z.string().trim().max(120).nullish(),
  sellerType: z.enum(['dealer', 'private', 'unknown']).optional(),
  priceCents: z.number().int().positive(),
  available: z.boolean().optional(),
  refVehicleId: z.string().uuid().nullish(),
}).refine((c) => c.manufactureYear <= thisYear() + 1 && c.modelYear <= thisYear() + 2, { message: 'ano fora do intervalo plausível' })
  .refine((c) => c.modelYear >= c.manufactureYear - 1 && c.modelYear <= c.manufactureYear + 2, { message: 'ano-modelo incompatível com o ano de fabricação' });

export interface Aliases { brand: Map<string, string>; model: Map<string, string> /* chave: `${brandKey}|${aliasKey}` */ }
export const emptyAliases = (): Aliases => ({ brand: new Map(), model: new Map() });

export interface NormalizedListing extends Omit<CandidateListing, 'fuel' | 'transmission' | 'state' | 'sellerType'> {
  brandKey: string; modelKey: string; versionKey: string | null;
  fuel: string | null; transmission: string | null; state: string | null;
  sellerType: 'dealer' | 'private' | 'unknown';
  available: boolean; fingerprint: string;
}

/**
 * Valida e normaliza. Lança ZodError se o item não for confiável — o pipeline o conta como rejeitado.
 * Valores fora do vocabulário (combustível/câmbio) viram nulos: nunca são inventados.
 */
export function normalizeCandidate(c: CandidateListing, aliases: Aliases = emptyAliases()): NormalizedListing {
  const v = candidateSchema.parse(c);
  const rawBrand = normalizeKey(v.brand);
  const brandKey = aliases.brand.get(rawBrand) ?? rawBrand;
  const rawModel = normalizeKey(v.model);
  const modelKey = aliases.model.get(`${brandKey}|${rawModel}`) ?? rawModel;
  if (!brandKey || !modelKey) throw new Error('marca/modelo vazios após normalização');
  const state = v.state ? v.state.toUpperCase() : null;
  const n = {
    ...v, state, city: v.city ?? null, version: v.version ?? null, refVehicleId: v.refVehicleId ?? null,
    brandKey, modelKey, versionKey: normalizeKey(v.version) || null,
    fuel: v.fuel && FUELS.has(v.fuel) ? v.fuel : null,
    transmission: v.transmission && TRANSMISSIONS.has(v.transmission) ? v.transmission : null,
    sellerType: v.sellerType ?? 'unknown', available: v.available ?? true,
  };
  return { ...n, fingerprint: fingerprintOf(n) };
}

/**
 * Impressão digital para achar PROVÁVEIS duplicados entre fontes. Não inclui preço (muda) nem identificadores da fonte.
 * Quilometragem entra em faixas de 5.000 km: tolera pequenas diferenças, mas anúncios na fronteira de uma faixa podem não casar.
 */
export function fingerprintOf(n: { category: string; brandKey: string; modelKey: string; versionKey: string | null; manufactureYear: number; modelYear: number; mileage: number; state: string | null; city?: string | null }): string {
  const parts = [n.category, n.brandKey, n.modelKey, n.versionKey ?? '', n.manufactureYear, n.modelYear, Math.floor(n.mileage / 5000), n.state ?? '', normalizeKey(n.city)];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex');
}
