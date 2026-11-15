import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Badge, Empty, ErrorBox, PageLoading, errMsg, useFetch, useToast } from '../../components/ui';
import { VehicleCard, useCompare } from '../../components/vehicle';
import { api } from '../../lib/api';
import { brl } from '../../lib/format';
import type { Vehicle } from '../../lib/types';

type Fav = Vehicle & { favoritedAt: string };

export default function Favorites() {
  const { data, loading, error, reload, setData } = useFetch<{ favorites: Fav[] }>('/me/favorites');
  const cmp = useCompare();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);

  if (loading && !data) return <PageLoading />;
  if (error || !data) return <ErrorBox msg={error ?? 'Falha ao carregar'} retry={reload} />;
  const items = data.favorites;
  const changed = items.filter((v) => v.available === false || (v.priceChangeCents ?? 0) !== 0).length;

  const remove = async (id: string) => {
    setBusy(id);
    try {
      await api(`/me/favorites/${id}`, { method: 'DELETE' });
      setData({ favorites: items.filter((v) => v.id !== id) });
      toast('Removido dos favoritos', 'success');
    } catch (e) { toast(errMsg(e), 'error'); } finally { setBusy(null); }
  };

  return (
    <div>
      <div className="page-head">
        <h1>Favoritos</h1>
        {cmp.ids.length >= 2 && <Link to={`/comparar?ids=${cmp.ids.join(',')}`} className="btn btn-primary btn-sm"><Icon name="compare" size={16} />Comparar {cmp.ids.length}</Link>}
      </div>
      {changed > 0 && <div className="alert info" role="status" style={{ marginBottom: 12 }}>{changed} {changed === 1 ? 'favorito teve' : 'favoritos tiveram'} alteração de preço ou disponibilidade.</div>}
      {!items.length ? (
        <Empty icon="heart" title="Nenhum favorito ainda" text="Toque no coração de um veículo para salvá-lo e acompanhar mudanças de preço." action={<Link to="/explorar" className="btn btn-primary">Explorar veículos</Link>} />
      ) : (
        <div className="vgrid">
          {items.map((v) => (
            <div key={v.id} className={`col ${v.available === false ? 'unavailable' : ''}`} style={{ gap: 8 }}>
              <VehicleCard v={v} footer={
                <div className="col" style={{ gap: 6, marginTop: 6 }}>
                  {v.available === false && <Badge tone="red">Indisponível · {v.status === 'sold' ? 'vendido' : 'fora do ar'}</Badge>}
                  {v.priceChangeCents ? <div className="xs muted">Preço quando você salvou: {brl(v.priceAtFavoriteCents)}</div> : null}
                  <button className="btn btn-ghost btn-sm" disabled={busy === v.id} onClick={() => remove(v.id)}><Icon name="trash" size={15} />Remover</button>
                </div>
              } />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
