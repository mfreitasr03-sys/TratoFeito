/**
 * Saída de eventos estruturados dos módulos do protocolo. Os módulos não importam o logger da aplicação (que lê o
 * ambiente): recebem uma função por injeção. Campos nunca levam payload de job nem dados pessoais.
 */
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';
export type EventFields = Record<string, string | number | boolean | null | undefined | readonly unknown[] | Readonly<Record<string, unknown>>>;
export type ProtocolEvents = (event: string, level: EventLevel, fields: EventFields) => void;

export const NO_EVENTS: ProtocolEvents = () => {};
