import { useEffect, useMemo, useState } from 'react';
import { Empty, ErrorBox, Field, PageLoading, useFetch } from '../../components/ui';

export interface Selected { category: 'car' | 'motorcycle'; brandKey: string; modelKey: string; label: string }
export const UFS = ['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO'];
// Rotas /radar valem para a loja selecionada: envia X-Store-Id (o cliente só o inclui por padrão em alguns prefixos).
export const STORE = { store: true } as const;

export function ModelPicker({ sel, setSel }: { sel: Selected | null; setSel: (s: Selected | null) => void }) {
  const cat = useFetch<{ brands: { brand: string; brandKey: string; category: 'car' | 'motorcycle'; models: { model: string; modelKey: string; listings: number }[] }[] }>('/radar/catalog', undefined, STORE);
  const brands = cat.data?.brands ?? [];
  const brand = useMemo(() => brands.find((b) => sel && b.brandKey === sel.brandKey && b.category === sel.category), [brands, sel]);
  const [brandId, setBrandId] = useState('');
  useEffect(() => { if (sel) setBrandId(`${sel.category}|${sel.brandKey}`); }, [sel]);
  const chosen = brands.find((b) => `${b.category}|${b.brandKey}` === brandId) ?? brand;
  if (cat.loading && !cat.data) return <PageLoading />;
  if (cat.error) return <ErrorBox msg={cat.error} retry={cat.reload} />;
  if (!brands.length) return <Empty icon="search" title="Catálogo vazio" text="Ainda não há modelos observados em fontes autorizadas." />;
  return (
    <div className="form-grid two">
      <Field label="Marca"><select className="input" value={brandId} onChange={(e) => { setBrandId(e.target.value); setSel(null); }}>
        <option value="">Selecione…</option>{brands.map((b) => <option key={`${b.category}|${b.brandKey}`} value={`${b.category}|${b.brandKey}`}>{b.brand} ({b.category === 'car' ? 'carro' : 'moto'})</option>)}
      </select></Field>
      <Field label="Modelo"><select className="input" disabled={!chosen} value={sel?.modelKey ?? ''} onChange={(e) => {
        const m = chosen?.models.find((x) => x.modelKey === e.target.value);
        setSel(m && chosen ? { category: chosen.category, brandKey: chosen.brandKey, modelKey: m.modelKey, label: `${chosen.brand} ${m.model}` } : null);
      }}>
        <option value="">Selecione…</option>{chosen?.models.map((m) => <option key={m.modelKey} value={m.modelKey}>{m.model} ({m.listings})</option>)}
      </select></Field>
    </div>
  );
}
