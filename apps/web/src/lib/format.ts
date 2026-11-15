export const brl = (cents: number | null | undefined) =>
  cents == null ? '—' : (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
export const km = (n: number) => `${n.toLocaleString('pt-BR')} km`;
export const num = (n: number | null | undefined) => (n ?? 0).toLocaleString('pt-BR');
export const reaisToCents = (s: string) => Math.round(parseFloat(s.replace(/\./g, '').replace(',', '.')) * 100);
export const centsToReais = (c: number | null | undefined) => (c == null ? '' : String(c / 100).replace('.', ','));

export const dateShort = (d: string | Date | null | undefined) => d ? new Date(d).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }) : '—';
export const dateTime = (d: string | Date | null | undefined) => d ? new Date(d).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
export function ago(d: string | Date) {
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return 'agora';
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  if (s < 604800) return `${Math.floor(s / 86400)} d`;
  return dateShort(d);
}
export const minutes = (m: number | null | undefined) => (m == null ? '—' : m < 60 ? `${m} min` : m < 1440 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} d`);

export const L = {
  fuel: { gasoline: 'Gasolina', ethanol: 'Etanol', flex: 'Flex', diesel: 'Diesel', electric: 'Elétrico', hybrid: 'Híbrido' } as Record<string, string>,
  transmission: { manual: 'Manual', automatic: 'Automático', cvt: 'CVT', automated: 'Automatizado' } as Record<string, string>,
  category: { car: 'Carro', motorcycle: 'Moto' } as Record<string, string>,
  vehicleStatus: { draft: 'Rascunho', pending: 'Pendente de publicação', published: 'Publicado', reserved: 'Reservado', sold: 'Vendido', archived: 'Arquivado' } as Record<string, string>,
  stage: { new: 'Novo lead', first_contact: 'Primeiro contato', in_service: 'Em atendimento', negotiation: 'Negociação', proposal_sent: 'Proposta enviada', won: 'Venda concluída', lost: 'Perdido' } as Record<string, string>,
  source: { feed: 'Feed', search: 'Busca', favorites: 'Favoritos', contact_request: 'Solicitação de contato', chat: 'Chat', share: 'Compartilhamento', manual: 'Cadastro manual' } as Record<string, string>,
  role: { owner: 'Proprietário', manager: 'Gerente', seller: 'Vendedor' } as Record<string, string>,
  subStatus: { trialing: 'Em teste', active: 'Ativa', past_due: 'Pagamento pendente', canceled: 'Cancelada' } as Record<string, string>,
  payStatus: { pending: 'Pendente', paid: 'Pago', failed: 'Falhou', refunded: 'Reembolsado' } as Record<string, string>,
  event: { view: 'Visualizou', favorite: 'Favoritou', unfavorite: 'Removeu dos favoritos', search: 'Buscou', share: 'Compartilhou', contact: 'Solicitou contato', chat: 'Iniciou conversa', swipe_like: 'Curtiu (descoberta)', swipe_pass: 'Descartou (descoberta)' } as Record<string, string>,
  reason: { fraud: 'Suspeita de fraude', wrong_info: 'Informações incorretas', inappropriate: 'Conteúdo impróprio', sold: 'Já vendido', other: 'Outro' } as Record<string, string>,
  intent: { high: 'Alta', medium: 'Média', low: 'Baixa', unknown: 'Indefinida' } as Record<string, string>,
  temp: { hot: 'Quente', warm: 'Morno', cold: 'Frio' } as Record<string, string>,
};
export const STAGES = ['new', 'first_contact', 'in_service', 'negotiation', 'proposal_sent', 'won', 'lost'] as const;
export const SOURCES = ['feed', 'search', 'favorites', 'contact_request', 'chat', 'share', 'manual'] as const;
