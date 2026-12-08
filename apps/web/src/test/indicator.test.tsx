import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConfidenceBadge, IndicatorMeta, PriceBand, type IndicatorData } from '../components/Indicator';

const base: IndicatorData = {
  region: 'SP',
  regionLabel: 'São Paulo',
  sample: { n: 40, observed: 12, excludedOutliers: 2, minRequired: 30 },
  price: {
    medianCents: 8500000,
    p25Cents: 8000000,
    p75Cents: 9200000,
    minCents: 7500000,
    maxCents: 9900000,
  },
  sources: [{ code: 'internal', name: 'Trato Feito', kind: 'internal' }],
  period: { from: '2026-01-01T12:00:00', to: '2026-01-31T12:00:00' },
  basis: 'anúncios publicados',
  confidence: { level: 'high', score: 0.9, reasons: ['amostra suficiente', 'fonte interna'] },
  message: 'Estimativa com base em anúncios recentes.',
};

describe('ConfidenceBadge', () => {
  it.each([
    ['high', 'Confiabilidade alta'],
    ['medium', 'Confiabilidade média'],
    ['low', 'Confiabilidade baixa'],
    ['insufficient', 'Amostra insuficiente'],
  ] as const)('nível %s mostra o rótulo "%s"', (level, label) => {
    render(<ConfidenceBadge c={{ ...base.confidence, level }} />);
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it('expõe os motivos no título', () => {
    render(<ConfidenceBadge c={base.confidence} />);
    expect(screen.getByText('Confiabilidade alta').closest('span[title]')).toHaveAttribute(
      'title',
      'amostra suficiente · fonte interna',
    );
  });
});

describe('IndicatorMeta', () => {
  it('mostra fonte, período, região e amostra junto do número', () => {
    render(<IndicatorMeta i={base} />);
    expect(screen.getByText(/Fonte: Trato Feito/)).toBeInTheDocument();
    expect(screen.getByText(/Período: 01 de jan.–31 de jan\./)).toBeInTheDocument();
    expect(screen.getByText(/Região: São Paulo/)).toBeInTheDocument();
    expect(screen.getByText(/Amostra: 12 anúncios \(2 extremos fora do cálculo\)/)).toBeInTheDocument();
  });

  it('usa singular para um único anúncio e travessão sem fonte', () => {
    render(
      <IndicatorMeta
        i={{ ...base, sources: [], sample: { ...base.sample, observed: 1, excludedOutliers: 0 } }}
      />,
    );
    expect(screen.getByText(/Fonte: —/)).toBeInTheDocument();
    expect(screen.getByText(/Amostra: 1 anúncio$/)).toBeInTheDocument();
  });
});

describe('PriceBand', () => {
  it('sem preço, explica a amostra insuficiente e mostra o progresso', () => {
    render(<PriceBand i={{ ...base, price: null }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Sem estimativa de preço.');
    expect(screen.getByText('12 de 30 anúncios necessários')).toBeInTheDocument();
    const fill = document.querySelector('.bar-fill') as HTMLElement;
    expect(fill.style.width).toBe('40%');
  });

  it('com preço, mostra mediana, faixa e escala', () => {
    render(<PriceBand i={base} />);
    expect(screen.getByText(/R\$\s*85\.000/)).toBeInTheDocument();
    expect(
      screen.getByRole('img', { name: /Faixa observada de R\$\s*80\.000 a R\$\s*92\.000, mediana R\$\s*85\.000/ }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Faixa: R\$\s*80\.000 – R\$\s*92\.000/)).toBeInTheDocument();
  });

  it('com preço marcado, mostra o marcador com o preço do lojista', () => {
    render(<PriceBand i={base} mark={8800000} />);
    const mark = document.querySelector('.radar-mark') as HTMLElement;
    expect(mark).toHaveAttribute('title', expect.stringContaining('88.000'));
  });
});
