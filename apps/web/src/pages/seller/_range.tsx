import { useState } from 'react';
import { Field } from '../../components/ui';

const iso = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

/** Período (padrão: últimos N dias). `query` é o formato esperado pela API. */
export function useRange(days = 30) {
  const [from, setFrom] = useState(() => iso(new Date(Date.now() - days * 86400000)));
  const [to, setTo] = useState(() => iso(new Date()));
  return { from, to, setFrom, setTo, query: { from, to: `${to}T23:59:59` } };
}

export function RangeFields({ r }: { r: ReturnType<typeof useRange> }) {
  return (
    <>
      <Field label="De"><input className="input" type="date" value={r.from} max={r.to} onChange={(e) => r.setFrom(e.target.value)} /></Field>
      <Field label="Até"><input className="input" type="date" value={r.to} min={r.from} onChange={(e) => r.setTo(e.target.value)} /></Field>
    </>
  );
}
