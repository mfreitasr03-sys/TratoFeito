import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ago, brl, centsToReais, dateShort, dateTime, km, L, minutes, num, reaisToCents, SOURCES, STAGES } from '../lib/format';

// NBSP (U+00A0) entre "R$" e o valor: o Intl pt-BR usa espaço inseparável.
const NBSP = ' ';

describe('brl', () => {
  it('formata centavos em reais sem casas decimais', () => {
    expect(brl(123456)).toBe(`R$${NBSP}1.235`);
    expect(brl(100)).toBe(`R$${NBSP}1`);
    expect(brl(0)).toBe(`R$${NBSP}0`);
  });
  it('devolve travessão para nulo/ausente', () => {
    expect(brl(null)).toBe('—');
    expect(brl(undefined)).toBe('—');
  });
});

describe('km / num / minutes', () => {
  it('km usa separador de milhar pt-BR', () => {
    expect(km(1500)).toBe('1.500 km');
    expect(km(0)).toBe('0 km');
  });
  it('num trata nulo como zero', () => {
    expect(num(1500)).toBe('1.500');
    expect(num(null)).toBe('0');
    expect(num(undefined)).toBe('0');
  });
  it('minutes escolhe a unidade por faixa', () => {
    expect(minutes(null)).toBe('—');
    expect(minutes(30)).toBe('30 min');
    expect(minutes(90)).toBe('1.5 h');
    expect(minutes(2880)).toBe('2.0 d');
  });
});

describe('reaisToCents / centsToReais', () => {
  it('converte ida e volta sem perder centavos', () => {
    expect(reaisToCents('1.234,56')).toBe(123456);
    expect(reaisToCents('10')).toBe(1000);
    expect(centsToReais(123456)).toBe('1234,56');
    expect(centsToReais(100)).toBe('1');
  });
  it('centsToReais devolve vazio para nulo/ausente', () => {
    expect(centsToReais(null)).toBe('');
    expect(centsToReais(undefined)).toBe('');
  });
});

describe('dateShort / dateTime', () => {
  // Meio-dia local: a asserção não depende do fuso do ambiente.
  const noon = new Date(2026, 0, 5, 12, 0, 0);
  it('formata data curta pt-BR', () => {
    expect(dateShort(noon)).toBe('05 de jan.');
    expect(dateShort('2026-01-05T12:00:00')).toBe('05 de jan.');
    expect(dateShort(null)).toBe('—');
    expect(dateShort(undefined)).toBe('—');
  });
  it('formata data e hora pt-BR', () => {
    expect(dateTime(noon)).toBe('05/01, 12:00');
    expect(dateTime(null)).toBe('—');
  });
});

describe('ago', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 10, 12, 0, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('escolhe a unidade por faixa de tempo', () => {
    expect(ago(new Date(2026, 0, 10, 11, 59, 30))).toBe('agora');
    expect(ago(new Date(2026, 0, 10, 11, 30, 0))).toBe('30 min');
    expect(ago(new Date(2026, 0, 10, 9, 0, 0))).toBe('3 h');
    expect(ago(new Date(2026, 0, 5, 12, 0, 0))).toBe('5 d');
  });
  it('além de uma semana devolve a data curta', () => {
    expect(ago(new Date(2025, 11, 20, 12, 0, 0))).toBe('20 de dez.');
  });
});

describe('tabelas de rótulos L / STAGES / SOURCES', () => {
  it('cobre os estágios do pipeline e as fontes de lead', () => {
    expect(L.stage.won).toBe('Venda concluída');
    expect(L.stage.lost).toBe('Perdido');
    expect(L.vehicleStatus.published).toBe('Publicado');
    expect(L.fuel.flex).toBe('Flex');
    expect(STAGES).toHaveLength(7);
    expect(STAGES).toContain('proposal_sent');
    expect(SOURCES).toContain('contact_request');
    expect(SOURCES).toContain('chat');
  });
});
