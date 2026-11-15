import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../components/Icon';
import { Badge, Empty, ErrorBox, Modal, Pager, Spinner, errMsg, useDebounced, useFetch, useToast } from '../../components/ui';
import { api } from '../../lib/api';
import { brl, km, L } from '../../lib/format';
import { useSession } from '../../lib/session';
import type { Vehicle } from '../../lib/types';
import { isManager } from './core';

export const TRANSITIONS: Record<string, string[]> = {
  draft: ['pending', 'published', 'archived'], pending: ['draft', 'published', 'archived'],
  published: ['draft', 'reserved', 'sold', 'archived'], reserved: ['published', 'sold', 'archived'],
  sold: ['archived'], archived: ['draft'],
};
const tone = (s: string) => (s === 'published' ? 'green' : s === 'reserved' ? 'amber' : s === 'sold' ? 'solid' : s === 'draft' || s === 'archived' ? 'gray' : '') as any;

export default function Inventory() {
  const { store } = useSession();
  const toast = useToast();
  const [status, setStatus] = useState(''); const [q, setQ] = useState(''); const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  const { data, loading, error, reload } = useFetch<{ total: number; items: Vehicle[] }>('/inventory/vehicles', { status, q: dq, page, pageSize: 12 });
  const [del, setDel] = useState<Vehicle | null>(null);

  const change = async (v: Vehicle, s: string) => {
    if (!s) return;
    try { await api(`/inventory/vehicles/${v.id}/status`, { body: { status: s } }); toast(`${v.brand} ${v.model}: ${L.vehicleStatus[s]}`, 'success'); reload(); } catch (e) { toast(errMsg(e), 'error'); }
  };
  const remove = async () => {
    if (!del) return;
    try { await api(`/inventory/vehicles/${del.id}`, { method: 'DELETE' }); toast('Veículo excluído', 'success'); setDel(null); reload(); } catch (e) { toast(errMsg(e), 'error'); setDel(null); }
  };
  const StatusSel = ({ v }: { v: Vehicle }) => (
    <select className="select s-core-status-select" aria-label={`Status de ${v.brand} ${v.model}`} value="" onChange={(e) => change(v, e.target.value)}>
      <option value="">{L.vehicleStatus[v.status]} ▾</option>
      {(TRANSITIONS[v.status] ?? []).map((s) => <option key={s} value={s}>{s === 'archived' ? 'Arquivar' : `→ ${L.vehicleStatus[s]}`}</option>)}
    </select>
  );
  const Actions = ({ v }: { v: Vehicle }) => (
    <div className="row">
      <Link to={`/lojista/estoque/${v.id}`} className="btn btn-ghost btn-sm"><Icon name="edit" size={16} />Editar</Link>
      {isManager(store?.role) && <button className="btn btn-ghost btn-sm btn-icon" aria-label={`Excluir ${v.brand} ${v.model}`} onClick={() => setDel(v)}><Icon name="trash" size={16} /></button>}
    </div>
  );
  const items = data?.items ?? [];

  return (
    <div>
      <div className="page-head"><div><h1>Estoque</h1><p className="muted">{data ? `${data.total} veículo(s)` : ' '}</p></div>
        <Link to="/lojista/estoque/novo" className="btn btn-primary"><Icon name="plus" size={18} />Novo veículo</Link></div>
      <div className="s-core-toolbar">
        <input className="input grow-search" type="search" placeholder="Buscar marca, modelo…" aria-label="Buscar" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
        <select className="select" aria-label="Filtrar por status" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
          <option value="">Todos os status</option>{Object.entries(L.vehicleStatus).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
        {loading && <Spinner />}
      </div>
      {error && <ErrorBox msg={error} retry={reload} />}
      {data && !items.length && <div className="card"><Empty icon="box" title="Nenhum veículo encontrado" text="Cadastre seu primeiro veículo para publicá-lo no marketplace." action={<Link to="/lojista/estoque/novo" className="btn btn-primary">Cadastrar veículo</Link>} /></div>}
      {items.length > 0 && <>
        <div className="card flush s-core-mobile-only">
          {items.map((v) => (
            <div key={v.id} className="s-core-row-card" style={{ flexWrap: 'wrap' }}>
              <div className="s-core-inv-thumb">{v.coverUrl ? <img src={v.coverUrl} alt="" loading="lazy" /> : <Icon name="image" size={26} />}</div>
              <div className="grow"><div className="bold truncate">{v.brand} {v.model}</div><div className="small muted">{v.modelYear} · {km(v.mileage)}</div><div className="price" style={{ color: 'var(--navy)' }}>{brl(v.priceCents)}</div></div>
              <div style={{ flexBasis: '100%' }} className="row between"><StatusSel v={v} /><Actions v={v} /></div>
            </div>
          ))}
        </div>
        <div className="card flush s-core-desktop-only"><div className="table-wrap"><table className="table">
          <thead><tr><th>Veículo</th><th>Ano</th><th className="num">Km</th><th className="num">Preço</th><th className="num">Views</th><th className="num">Fav.</th><th>Status</th><th /></tr></thead>
          <tbody>{items.map((v) => (
            <tr key={v.id}>
              <td><div className="row"><div className="s-core-inv-thumb">{v.coverUrl ? <img src={v.coverUrl} alt="" loading="lazy" /> : <Icon name="image" size={24} />}</div>
                <div><b>{v.brand} {v.model}</b><div className="xs faint">{v.version} · {v.photoCount} foto(s)</div></div></div></td>
              <td>{v.modelYear}</td><td className="num">{km(v.mileage)}</td><td className="num bold">{brl(v.priceCents)}</td><td className="num">{v.viewsCount}</td><td className="num">{v.favoritesCount}</td>
              <td><div className="row"><Badge tone={tone(v.status)}>{L.vehicleStatus[v.status]}</Badge><StatusSel v={v} /></div></td><td><Actions v={v} /></td>
            </tr>))}</tbody></table></div></div>
        <Pager page={page} total={data?.total ?? 0} pageSize={12} onPage={setPage} />
      </>}
      {del && <Modal title="Excluir veículo" onClose={() => setDel(null)}>
        <p>Excluir <b>{del.brand} {del.model}</b>? Veículos com leads ou histórico serão preservados quando exigido pelas regras de integridade — considere arquivar.</p>
        <div className="row" style={{ justifyContent: 'flex-end', marginTop: 16 }}><button className="btn btn-ghost" onClick={() => setDel(null)}>Cancelar</button><button className="btn btn-red" onClick={remove}>Excluir</button></div>
      </Modal>}
    </div>
  );
}
