import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import markWhite from '../assets/tf-mark-white.png';
import { Icon, type IconName } from './Icon';
import { api, ApiError } from '../lib/api';

/* ---------- Marca ---------- */
export function Brand({ to = '/', sub }: { to?: string; sub?: string }) {
  return (
    <Link to={to} className="brand" aria-label="Trato Feito">
      <img src={markWhite} alt="" />
      <span>Trato Feito{sub && <small>{sub}</small>}</span>
    </Link>
  );
}

/* ---------- Dados ---------- */
export function useFetch<T = any>(path: string | null, query?: Record<string, unknown>, opts: { store?: boolean } = {}) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(!!path);
  const [error, setError] = useState<string | null>(null);
  const key = path ? path + JSON.stringify(query ?? {}) : '';
  const seq = useRef(0);
  const load = useCallback(async (silent = false) => {
    if (!path) { setData(null); setLoading(false); return; }
    const id = ++seq.current;
    if (!silent) setLoading(true);
    try {
      const d = await api<T>(path, { query, store: opts.store });
      if (id === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (id === seq.current) setError(e instanceof ApiError ? e.message : 'Falha ao carregar');
    } finally { if (id === seq.current) setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { load(); }, [load]);
  return { data, loading, error, reload: () => load(true), setData };
}

export function useDebounced<T>(value: T, ms = 350) {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

export function useRealtime(handler: (event: string, data: any) => void) {
  const ref = useRef(handler); ref.current = handler;
  useEffect(() => {
    const fn = (e: Event) => { const d = (e as CustomEvent).detail; ref.current(d.event, d.data); };
    window.addEventListener('tf:rt', fn);
    return () => window.removeEventListener('tf:rt', fn);
  }, []);
}

/* ---------- Toasts ---------- */
type ToastT = { id: number; msg: string; type: 'info' | 'error' | 'success' };
const ToastCtx = createContext<(msg: string, type?: ToastT['type']) => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<ToastT[]>([]);
  const push = useCallback((msg: string, type: ToastT['type'] = 'info') => {
    const id = Date.now() + Math.random();
    setList((l) => [...l, { id, msg, type }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), 3800);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">{list.map((t) => <div key={t.id} className={`toast ${t.type}`}>{t.msg}</div>)}</div>
    </ToastCtx.Provider>
  );
}
export const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : 'Algo deu errado. Tente novamente.');

/* ---------- Peças visuais ---------- */
export function Spinner() { return <div className="spinner" role="progressbar" aria-label="Carregando" />; }
export const PageLoading = () => <div className="page-loading"><Spinner /></div>;
export function Empty({ icon = 'search', title, text, action }: { icon?: IconName; title: string; text?: string; action?: ReactNode }) {
  return <div className="empty"><Icon name={icon} size={44} /><h3>{title}</h3>{text && <p className="muted">{text}</p>}{action}</div>;
}
export const ErrorBox = ({ msg, retry }: { msg: string; retry?: () => void }) => (
  <div className="alert" role="alert">{msg} {retry && <button className="link-btn" onClick={retry}>Tentar de novo</button>}</div>
);
export function Avatar({ name, src, size }: { name: string; src?: string | null; size?: 'lg' }) {
  const ini = name.split(' ').filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase();
  return <span className={`avatar ${size ?? ''}`}>{src ? <img src={src} alt="" /> : ini}</span>;
}
export const Badge = ({ children, tone = '' }: { children: ReactNode; tone?: '' | 'green' | 'red' | 'amber' | 'gray' | 'solid' }) => <span className={`badge ${tone ? 'b-' + tone : ''}`}>{children}</span>;

export function Field({ label, error, hint, children }: { label: string; error?: string; hint?: string; children: ReactNode }) {
  return <div className="field"><label>{label}</label>{children}{hint && !error && <span className="hint">{hint}</span>}{error && <span className="err" role="alert">{error}</span>}</div>;
}

export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', k);
    const prev = document.body.style.overflow; document.body.style.overflow = 'hidden';
    return () => { document.removeEventListener('keydown', k); document.body.style.overflow = prev; };
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="modal-head"><h2>{title}</h2><button className="btn btn-ghost btn-icon btn-sm" onClick={onClose} aria-label="Fechar"><Icon name="close" size={18} /></button></div>
        {children}
      </div>
    </div>
  );
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { id: T; label: string }[] }) {
  return <div className="tabs" role="tablist">{items.map((i) => <button key={i.id} role="tab" aria-selected={value === i.id} className={`tab ${value === i.id ? 'on' : ''}`} onClick={() => onChange(i.id)}>{i.label}</button>)}</div>;
}

export function Dropdown({ trigger, children, label }: { trigger: ReactNode; children: (close: () => void) => ReactNode; label: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', h); document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', h); document.removeEventListener('keydown', k); };
  }, [open]);
  return (
    <div className="menu-wrap" ref={ref}>
      <button className="icon-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{trigger}</button>
      {open && <div className="menu" role="menu">{children(() => setOpen(false))}</div>}
    </div>
  );
}

/* ---------- Gráficos (SVG, sem dependências) ---------- */
export function BarList({ items, tone = '', format = (n: number) => String(n) }: { items: { label: string; value: number }[]; tone?: '' | 'green' | 'red'; format?: (n: number) => string }) {
  const max = Math.max(1, ...items.map((i) => i.value));
  if (!items.length) return <p className="muted small">Sem dados no período.</p>;
  return <div>{items.map((i) => (
    <div className="bar-row" key={i.label}>
      <span className="truncate" title={i.label}>{i.label}</span>
      <div className="bar-track"><div className={`bar-fill ${tone}`} style={{ width: `${(i.value / max) * 100}%` }} /></div>
      <b>{format(i.value)}</b>
    </div>
  ))}</div>;
}

export function LineChart({ series, labels }: { series: { name: string; color: string; values: number[] }[]; labels: string[] }) {
  const W = 640, H = 190, pad = { l: 30, r: 8, t: 10, b: 24 };
  const max = Math.max(1, ...series.flatMap((s) => s.values));
  const niceMax = Math.ceil(max / 4) * 4 || 4;
  const x = (i: number) => pad.l + (labels.length <= 1 ? 0 : (i * (W - pad.l - pad.r)) / (labels.length - 1));
  const y = (v: number) => pad.t + (1 - v / niceMax) * (H - pad.t - pad.b);
  const ticks = [0, 0.5, 1].map((t) => Math.round(niceMax * t));
  const step = Math.max(1, Math.ceil(labels.length / 6));
  return (
    <div>
      <svg className="chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={series.map((s) => s.name).join(' e ') + ' por dia'}>
        {ticks.map((t) => <g key={t}><line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="#e2e8f1" /><text x={pad.l - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#8592a8">{t}</text></g>)}
        {labels.map((l, i) => i % step === 0 && <text key={l} x={x(i)} y={H - 6} textAnchor="middle" fontSize="11" fill="#8592a8">{l.slice(8)}/{l.slice(5, 7)}</text>)}
        {series.map((s) => (
          <g key={s.name}>
            <polyline fill="none" stroke={s.color} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" points={s.values.map((v, i) => `${x(i)},${y(v)}`).join(' ')} />
            {s.values.length <= 31 && s.values.map((v, i) => v > 0 && <circle key={i} cx={x(i)} cy={y(v)} r="3.5" fill={s.color}><title>{`${labels[i]}: ${v}`}</title></circle>)}
          </g>
        ))}
      </svg>
      <div className="legend">{series.map((s) => <span key={s.name}><i style={{ background: s.color }} />{s.name}</span>)}</div>
    </div>
  );
}

export const Kpi = ({ label, value, sub, tone = '', icon }: { label: string; value: ReactNode; sub?: string; tone?: '' | 'accent' | 'good' | 'alert'; icon?: IconName }) => (
  <div className={`kpi ${tone}`}><div className="k-label">{icon && <Icon name={icon} size={15} />}{label}</div><div className="k-value">{value}</div>{sub && <div className="k-sub">{sub}</div>}</div>
);

export function Pager({ page, total, pageSize, onPage }: { page: number; total: number; pageSize: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (pages <= 1) return null;
  return <div className="row" style={{ justifyContent: 'center', marginTop: 16 }}>
    <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Anterior</button>
    <span className="small muted">Página {page} de {pages}</span>
    <button className="btn btn-ghost btn-sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Próxima</button>
  </div>;
}
