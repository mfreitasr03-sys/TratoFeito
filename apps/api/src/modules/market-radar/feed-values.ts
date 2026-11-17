import { z } from 'zod';
import { normalizeKey } from './normalize.js';
import type { CandidateListing } from './sources/types.js';

/** Campos, mapeamento e conversão de valores dos feeds de parceiros (puro: sem acesso a banco). */

export const FIELDS = ['externalId', 'category', 'brand', 'model', 'version', 'manufactureYear', 'modelYear', 'years', 'mileage', 'fuel', 'transmission', 'state', 'city', 'sellerType', 'price', 'available'] as const;
export type Field = (typeof FIELDS)[number];
export const FIELD_HELP: Record<Field, string> = {
  externalId: 'Identificador único do anúncio no parceiro (obrigatório)', category: 'Carro ou moto', brand: 'Marca (obrigatório)', model: 'Modelo (obrigatório)', version: 'Versão',
  manufactureYear: 'Ano de fabricação', modelYear: 'Ano-modelo', years: 'Coluna única com os dois anos (ex.: 2022/2023: fabricação/modelo), no lugar das duas colunas acima',
  mileage: 'Quilometragem (obrigatório)', fuel: 'Combustível', transmission: 'Câmbio', state: 'UF', city: 'Cidade', sellerType: 'Tipo de vendedor', price: 'Preço anunciado (obrigatório)', available: 'Disponibilidade (sim/não); sem a coluna, tudo o que está no arquivo é considerado disponível',
};
const DELIMITERS = ['auto', ',', ';', '\t', '|'] as const;

export const configSchema = z.object({
  delimiter: z.enum(DELIMITERS).default('auto'),
  mapping: z.partialRecord(z.enum(FIELDS), z.string().trim().min(1).max(120)),
  defaults: z.object({
    category: z.enum(['car', 'motorcycle']).optional(),
    sellerType: z.enum(['dealer', 'private', 'unknown']).optional(),
    state: z.string().trim().length(2).optional(),
  }).default({}),
  priceUnit: z.enum(['reais', 'cents']).default('reais'),
}).superRefine((c, ctx) => {
  const m = c.mapping;
  for (const f of ['externalId', 'brand', 'model', 'mileage', 'price'] as const) if (!m[f]) ctx.addIssue({ code: 'custom', message: `Mapeie a coluna do campo obrigatório "${f}".`, path: ['mapping', f] });
  if (!m.years && !(m.manufactureYear && m.modelYear)) ctx.addIssue({ code: 'custom', message: 'Mapeie "manufactureYear" e "modelYear", ou a coluna única "years".', path: ['mapping'] });
  if (m.years && (m.manufactureYear || m.modelYear)) ctx.addIssue({ code: 'custom', message: 'Use "years" OU as duas colunas de ano, não ambos.', path: ['mapping'] });
  if (!m.category && !c.defaults.category) ctx.addIssue({ code: 'custom', message: 'Mapeie "category" ou defina a categoria padrão.', path: ['defaults', 'category'] });
  const cols = Object.values(m).map(normalizeKey);
  if (new Set(cols).size !== cols.length) ctx.addIssue({ code: 'custom', message: 'A mesma coluna não pode alimentar dois campos.', path: ['mapping'] });
});
export type FeedConfig = z.infer<typeof configSchema>;

/* ------------------------------ conversão de valores ------------------------------ */

/** Número em formato brasileiro ou internacional: "R$ 89.900,50", "89900.5", "45.000 km". Só "." com grupos de 3 dígitos é milhar. */
export function parseDecimal(raw: string): number | null {
  const t = raw.replace(/[^\d.,-]/g, '');
  if (!/\d/.test(t)) return null;
  const lc = t.lastIndexOf(','); const ld = t.lastIndexOf('.');
  let n: string;
  if (lc >= 0 && ld >= 0) n = lc > ld ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  else if (lc >= 0) n = t.replace(/\./g, '').replace(',', '.');
  else if (ld >= 0) n = /^-?\d{1,3}(\.\d{3})+$/.test(t) ? t.replace(/\./g, '') : t;
  else n = t;
  const v = Number(n);
  return Number.isFinite(v) ? v : null;
}
const toInt = (raw: string, what: string): number => { const v = parseDecimal(raw); if (v == null) throw new Error(`${what} inválido: "${raw.slice(0, 40)}"`); return Math.round(v); };

const CATEGORY: Record<string, 'car' | 'motorcycle'> = { car: 'car', carro: 'car', automovel: 'car', auto: 'car', passeio: 'car', motorcycle: 'motorcycle', moto: 'motorcycle', motocicleta: 'motorcycle' };
const FUEL: Record<string, string> = { gasoline: 'gasoline', gasolina: 'gasoline', ethanol: 'ethanol', etanol: 'ethanol', alcool: 'ethanol', flex: 'flex', 'total flex': 'flex', 'gasolina etanol': 'flex', 'etanol gasolina': 'flex', diesel: 'diesel', electric: 'electric', eletrico: 'electric', hybrid: 'hybrid', hibrido: 'hybrid' };
const TRANSMISSION: Record<string, string> = { manual: 'manual', automatic: 'automatic', automatico: 'automatic', aut: 'automatic', cvt: 'cvt', automated: 'automated', automatizado: 'automated', automatizada: 'automated' };
const SELLER: Record<string, 'dealer' | 'private'> = { dealer: 'dealer', loja: 'dealer', lojista: 'dealer', concessionaria: 'dealer', revenda: 'dealer', pj: 'dealer', private: 'private', particular: 'private', pf: 'private' };
const YES = new Set(['sim', 's', 'true', '1', 'yes', 'y', 'disponivel', 'ativo']);
const NO = new Set(['nao', 'n', 'false', '0', 'no', 'indisponivel', 'vendido', 'inativo']);

/** Linha preparada: só os campos mapeados (texto) + a unidade de preço. */
export type StagedRow = Partial<Record<Field, string>> & { priceUnit: 'reais' | 'cents' };

/** Converte a linha preparada em anúncio candidato. Lança erro com motivo legível se algum valor não for confiável. */
export function toCandidate(r: StagedRow): CandidateListing {
  let manufactureYear: number; let modelYear: number;
  if (r.years) {
    const m = r.years.match(/(\d{4})\D+(\d{4})/);
    if (!m) throw new Error(`anos inválidos: "${r.years.slice(0, 40)}" (esperado fabricação/modelo)`);
    manufactureYear = Number(m[1]); modelYear = Number(m[2]);
  } else { manufactureYear = toInt(r.manufactureYear ?? '', 'ano de fabricação'); modelYear = toInt(r.modelYear ?? '', 'ano-modelo'); }
  const category = CATEGORY[normalizeKey(r.category)];
  if (!category) throw new Error(`categoria desconhecida: "${(r.category ?? '').slice(0, 40)}"`);
  const priceNum = parseDecimal(r.price ?? '');
  if (priceNum == null) throw new Error(`preço inválido: "${(r.price ?? '').slice(0, 40)}"`);
  const k = (v?: string) => normalizeKey(v);
  let available: boolean | undefined;
  if (r.available) { const a = k(r.available); if (YES.has(a)) available = true; else if (NO.has(a)) available = false; else throw new Error(`disponibilidade desconhecida: "${r.available.slice(0, 40)}"`); }
  const state = r.state && /^[A-Za-z]{2}$/.test(r.state.trim()) ? r.state.trim() : null; // texto que não é UF vira "sem estado", nunca é adivinhado
  return {
    externalId: r.externalId ?? '', category, brand: r.brand ?? '', model: r.model ?? '', version: r.version || null,
    manufactureYear, modelYear, mileage: toInt(r.mileage ?? '', 'quilometragem'),
    fuel: FUEL[k(r.fuel)] ?? null, transmission: TRANSMISSION[k(r.transmission)] ?? null, state, city: r.city || null,
    sellerType: SELLER[k(r.sellerType)] ?? 'unknown',
    priceCents: r.priceUnit === 'cents' ? Math.round(priceNum) : Math.round(priceNum * 100),
    available,
  };
}

