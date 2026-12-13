import type { IconName } from '../components/Icon';

/**
 * Visibilidade da área B1 (I5): a entrada existe no código, mas permanece
 * oculta até a decisão expressa de exposição (G-C.11). Separado do cliente
 * tipado para a navegação não carregar o módulo `/research` inteiro.
 */
export const RESEARCH_MENU_VISIBLE = false;

export interface ResearchNavItem {
  to: string;
  label: string;
  icon: IconName;
}

export const RESEARCH_NAV_ITEM: ResearchNavItem = {
  to: '/lojista/projetos',
  label: 'Projetos de pesquisa',
  icon: 'search',
};

export function researchNavItems(visible = RESEARCH_MENU_VISIBLE): ResearchNavItem[] {
  return visible ? [RESEARCH_NAV_ITEM] : [];
}
