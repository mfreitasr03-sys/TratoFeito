import type { SVGProps } from 'react';

// Ícones vetoriais 2D (traço), um único conjunto consistente para as duas experiências.
const P: Record<string, string> = {
  home: 'M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10',
  compass: 'M12 3a9 9 0 100 18 9 9 0 000-18zM15.5 8.5l-2 5-5 2 2-5z',
  heart: 'M12 20s-7-4.5-9-9.2C1.600 7.400 4 4 7.200 4c1.800 0 3.200.9 4.800 2.700C13.600 4.900 15 4 16.800 4 20 4 22.400 7.400 21 10.800 19 15.500 12 20 12 20z',
  chat: 'M4 5h16v11H9l-5 4z',
  user: 'M12 4a4 4 0 100 8 4 4 0 000-8zM4 21c0-4 3.600-6 8-6s8 2 8 6',
  bell: 'M6 16v-5a6 6 0 1112 0v5l2 2H4zM10 21h4',
  search: 'M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4',
  filter: 'M3 5h18l-7 8v6l-4-2v-4z',
  close: 'M6 6l12 12M18 6L6 18',
  check: 'M5 12l5 5L20 7',
  plus: 'M12 5v14M5 12h14',
  pin: 'M12 21s-7-6-7-11a7 7 0 0114 0c0 5-7 11-7 11zM12 7.500a2.500 2.500 0 100 5 2.500 2.500 0 000-5z',
  share: 'M12 3v12M7 8l5-5 5 5M5 14v6h14v-6',
  compare: 'M7 4v16M3 8l4-4 4 4M17 20V4M13 16l4 4 4-4',
  right: 'M5 12h14M13 6l6 6-6 6',
  left: 'M19 12H5M11 6l-6 6 6 6',
  up: 'M6 15l6-6 6 6', down: 'M6 9l6 6 6-6', chevron: 'M9 6l6 6-6 6',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  chart: 'M4 20V10M10 20V4M16 20v-8M22 20H2',
  users: 'M16 20v-2a4 4 0 00-4-4H7a4 4 0 00-4 4v2M9.500 3a3.500 3.500 0 100 7 3.500 3.500 0 000-7zM21 20v-2a4 4 0 00-3-3.800M16 3.200a3.500 3.500 0 010 6.600',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5a2 2 0 100 4 2 2 0 000-4zM9 15a2 2 0 100 4 2 2 0 000-4z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  logout: 'M9 4H5v16h4M16 8l4 4-4 4M20 12H9',
  box: 'M3 7l9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4M12 11v10',
  kanban: 'M3 4h5v16H3zM10 4h5v10h-5zM17 4h4v7h-4z',
  file: 'M6 3h8l4 4v14H6zM14 3v4h4M9 13h6M9 17h6',
  card: 'M3 6h18v12H3zM3 10h18',
  shield: 'M12 3l8 3v6c0 5-3.500 8-8 9-4.500-1-8-4-8-9V6z',
  phone: 'M5 4h4l2 5-2.500 1.500a11 11 0 005 5L15 13l5 2v4a2 2 0 01-2 2A16 16 0 013 6a2 2 0 012-2z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13 7l4 4',
  upload: 'M12 16V4M7 9l5-5 5 5M4 20h16',
  zap: 'M13 2L4 14h7l-1 8 9-12h-7z',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 100 6 3 3 0 000-6z',
  calendar: 'M4 5h16v16H4zM4 10h16M8 3v4M16 3v4',
  clock: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 7v5l3 2',
  image: 'M3 4h18v16H3zM9 8a2 2 0 100 4 2 2 0 000-4zM3 18l6-5 4 3 3-2 5 4',
  car: 'M4 16v-4l2-5h12l2 5v4M4 16h16M4 16v2h3v-2M17 16v2h3v-2M7 12h10',
  moto: 'M6 13a3 3 0 100 6 3 3 0 000-6zM18 13a3 3 0 100 6 3 3 0 000-6zM6 16l4-7h5l3 7M9 9H7M14 9l-2 7',
  flame: 'M12 3c1 4 5 5 5 10a5 5 0 01-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-3-1-5 1-9z',
  trend: 'M3 17l6-6 4 4 8-8M15 7h6v6',
  tag: 'M3 12V4h8l10 10-8 8zM7.500 7.500h.01',
  send: 'M4 12l16-8-6 16-3-7z',
  store: 'M4 9l1-5h14l1 5M4 9v11h16V9M4 9c0 2 4 2 4 0M8 9c0 2 4 2 4 0M12 9c0 2 4 2 4 0M16 9c0 2 4 2 4 0',
  swap: 'M7 4L3 8l4 4M3 8h14M17 20l4-4-4-4M21 16H7',
  lock: 'M6 11h12v9H6zM8 11V8a4 4 0 118 0v3',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  alert: 'M12 3l10 18H2zM12 10v5M12 18h.01',
  info: 'M12 3a9 9 0 100 18 9 9 0 000-18zM12 11v6M12 7.500h.01',
  dl: 'M12 4v12M7 11l5 5 5-5M4 20h16',
  history: 'M3 12a9 9 0 109-9 9 9 0 00-7 3.500M3 4v4h4M12 7v5l3 2',
};

export type IconName = keyof typeof P;
export function Icon({ name, size = 22, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...rest}>
      <path d={P[name]} />
    </svg>
  );
}
