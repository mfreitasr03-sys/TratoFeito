import type {
  AiProvider, BuyerSignals, ChatMessage, ConversationAnalysis, LeadClassification, RankedVehicle, VehicleFacts,
} from './provider.js';

const brl = (cents: number) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const km = (n: number) => `${n.toLocaleString('pt-BR')} km`;
const title = (v: VehicleFacts) => `${v.brand} ${v.model}${v.version ? ' ' + v.version : ''} ${v.modelYear}`;

const FUEL: Record<string, string> = { gasoline: 'gasolina', ethanol: 'etanol', flex: 'flex', diesel: 'diesel', electric: 'elétrico', hybrid: 'híbrido' };
const TRANS: Record<string, string> = { manual: 'manual', automatic: 'automático', cvt: 'CVT', automated: 'automatizado' };

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const INTENT_HIGH = ['quero comprar', 'fechar', 'posso ir', 'visitar', 'test drive', 'testdrive', 'reservar', 'entrada', 'financiar', 'financiamento', 'aceita troca', 'quando posso', 'pix', 'tenho interesse', 'ainda esta disponivel', 'ainda disponivel'];
const OBJECTIONS: Array<{ label: string; words: string[] }> = [
  { label: 'Preço acima do esperado', words: ['caro', 'desconto', 'baixar o preco', 'abaixar', 'melhor preco', 'ultimo preco', 'mais barato', 'nao cabe'] },
  { label: 'Dúvida sobre procedência/estado', words: ['batido', 'leilao', 'revisao', 'historico', 'laudo', 'procedencia', 'sinistro'] },
  { label: 'Quilometragem alta', words: ['km alto', 'rodou muito', 'quilometragem'] },
  { label: 'Necessidade de financiamento/troca', words: ['financ', 'parcela', 'troca', 'entrada'] },
  { label: 'Distância/logística', words: ['longe', 'frete', 'outra cidade', 'entrega'] },
];

/**
 * Provedor determinístico baseado em regras. Não chama serviços externos, não precisa de
 * chave e nunca inventa dados: toda saída é derivada dos campos recebidos.
 */
export class RulesAiProvider implements AiProvider {
  readonly name = 'rules';

  async rankVehicles(candidates: VehicleFacts[], s: BuyerSignals): Promise<RankedVehicle[]> {
    const favBrands = new Map<string, number>();
    const favModels = new Set<string>();
    for (const f of s.favorites) {
      favBrands.set(f.brand.toLowerCase(), (favBrands.get(f.brand.toLowerCase()) ?? 0) + 1);
      favModels.add(`${f.brand}|${f.model}`.toLowerCase());
    }
    const favIds = new Set(s.favorites.map((f) => f.id));
    const viewed = new Set(s.viewedIds);
    const passed = new Set(s.passedIds);
    const prefBrands = new Set(s.preferredBrands.map((b) => b.toLowerCase()));
    const prefCats = new Set(s.preferredCategories);

    const out: RankedVehicle[] = [];
    for (const v of candidates) {
      if (passed.has(v.id)) continue;
      let score = 10;
      const reasons: string[] = [];
      const key = `${v.brand}|${v.model}`.toLowerCase();

      if (favIds.has(v.id)) { score -= 5; }
      if (favModels.has(key) && !favIds.has(v.id)) { score += 30; reasons.push(`Mesmo modelo de um veículo que você favoritou (${v.brand} ${v.model})`); }
      else if (favBrands.has(v.brand.toLowerCase())) { score += 15; reasons.push(`Mesma marca de seus favoritos (${v.brand})`); }

      if (prefBrands.has(v.brand.toLowerCase())) { score += 18; reasons.push(`Marca de preferência: ${v.brand}`); }
      if (prefCats.size && prefCats.has(v.category)) { score += 8; reasons.push(v.category === 'car' ? 'Categoria de interesse: carros' : 'Categoria de interesse: motos'); }

      // Faixa de preço declarada ou inferida dos favoritos (±20%)
      let lo = s.priceMinCents ?? null;
      let hi = s.priceMaxCents ?? null;
      if (lo == null && hi == null && s.favorites.length) {
        const avg = s.favorites.reduce((a, f) => a + f.priceCents, 0) / s.favorites.length;
        lo = Math.round(avg * 0.8); hi = Math.round(avg * 1.2);
        if (v.priceCents >= lo && v.priceCents <= hi) { score += 12; reasons.push('Preço próximo ao dos seus favoritos'); }
      } else if ((lo == null || v.priceCents >= lo) && (hi == null || v.priceCents <= hi)) {
        score += 14; reasons.push('Dentro da sua faixa de preço');
      } else if (hi != null && v.priceCents > hi * 1.15) { score -= 10; }

      if (s.state && v.state === s.state) { score += 6; if (s.city && v.city === s.city) { score += 4; reasons.push(`Em ${v.city}`); } else reasons.push(`No seu estado (${v.state})`); }

      // Frescor do anúncio
      if (v.publishedAt) {
        const days = (Date.now() - new Date(v.publishedAt).getTime()) / 86400_000;
        if (days <= 7) { score += 5; reasons.push('Anúncio recente'); }
      }
      if (viewed.has(v.id)) score -= 3;
      out.push({ vehicleId: v.id, score, reasons: reasons.slice(0, 3) });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  async analyzeConversation(messages: ChatMessage[], vehicle?: VehicleFacts | null): Promise<ConversationAnalysis> {
    const buyer = messages.filter((m) => m.side === 'buyer');
    const text = norm(buyer.map((m) => m.body).join(' \n '));
    const highHits = INTENT_HIGH.filter((w) => text.includes(w));
    const objections = OBJECTIONS.filter((o) => o.words.some((w) => text.includes(w))).map((o) => o.label);

    let intent: ConversationAnalysis['intent'] = 'unknown';
    if (buyer.length) intent = highHits.length >= 2 ? 'high' : highHits.length === 1 || buyer.length >= 3 ? 'medium' : 'low';

    const subject = vehicle ? title(vehicle) : 'um veículo';
    const last = buyer[buyer.length - 1];
    const summary = !messages.length
      ? 'Conversa ainda sem mensagens.'
      : `${buyer.length} mensagem(ns) do comprador sobre ${subject}, ${messages.length} no total. ` +
        (last ? `Última do comprador: "${last.body.length > 140 ? last.body.slice(0, 140) + '…' : last.body}"` : 'Comprador ainda não escreveu.');

    const nextSteps: string[] = [];
    const lastMsg = messages[messages.length - 1];
    if (lastMsg?.side === 'buyer') nextSteps.push('Responder o comprador o quanto antes');
    if (highHits.some((w) => ['visitar', 'test drive', 'testdrive', 'posso ir', 'quando posso'].includes(w))) nextSteps.push('Propor dia e horário para visita/test drive');
    if (objections.includes('Preço acima do esperado')) nextSteps.push('Avaliar condição de preço ou valorizar diferenciais do veículo');
    if (objections.includes('Necessidade de financiamento/troca')) nextSteps.push('Apresentar simulação de financiamento e avaliar o veículo de troca');
    if (objections.includes('Dúvida sobre procedência/estado')) nextSteps.push('Enviar laudo/histórico e fotos adicionais');
    if (!nextSteps.length && messages.length) nextSteps.push('Manter contato e confirmar o interesse');
    return { summary, intent, objections, nextSteps };
  }

  async suggestReplies(messages: ChatMessage[], vehicle?: VehicleFacts | null): Promise<string[]> {
    const last = [...messages].reverse().find((m) => m.side === 'buyer');
    const text = norm(last?.body ?? '');
    const name = vehicle ? `${vehicle.brand} ${vehicle.model} ${vehicle.modelYear}` : 'o veículo';
    const out: string[] = [];
    if (/disponivel|ainda tem|ainda esta/.test(text)) out.push(`Olá! Sim, o ${name} está disponível. Quer agendar uma visita?`);
    if (/preco|valor|desconto|baixar|caro/.test(text) && vehicle) out.push(`O ${name} está anunciado por ${brl(vehicle.priceCents)}. Posso verificar condições para você — qual valor você tem em mente?`);
    if (/financ|parcela|entrada/.test(text)) out.push('Trabalhamos com financiamento. Se me passar o valor de entrada, preparo uma simulação.');
    if (/troca/.test(text)) out.push('Avaliamos seu veículo na troca. Me envie marca, modelo, ano e quilometragem?');
    if (/visit|test|ir ai|posso ir/.test(text)) out.push('Claro! Qual dia e horário ficam melhores para você?');
    if (/km|quilometr|revisao|historico|batido|leilao/.test(text) && vehicle) out.push(`O ${name} tem ${km(vehicle.mileage)}. Posso enviar fotos adicionais e as informações de histórico que temos.`);
    if (!out.length) out.push(`Olá! Obrigado pelo interesse no ${name}. Como posso ajudar?`);
    return out.slice(0, 3);
  }

  async classifyLead(i: Parameters<AiProvider['classifyLead']>[0]): Promise<LeadClassification> {
    let score = 20;
    const reasons: string[] = [];
    const stageBoost: Record<string, number> = { new: 0, first_contact: 8, in_service: 18, negotiation: 35, proposal_sent: 45, won: 100, lost: 0 };
    score += stageBoost[i.stage] ?? 0;
    if (i.source === 'contact_request' || i.source === 'chat') { score += 15; reasons.push('Pediu contato diretamente'); }
    else if (i.source === 'favorites') { score += 8; reasons.push('Favoritou o veículo'); }
    if (i.hasPhone) { score += 5; reasons.push('Telefone disponível'); }
    const buyerMsgs = i.messages.filter((m) => m.side === 'buyer');
    if (buyerMsgs.length >= 3) { score += 10; reasons.push('Conversa ativa'); }
    const text = norm(buyerMsgs.map((m) => m.body).join(' '));
    if (INTENT_HIGH.some((w) => text.includes(w))) { score += 15; reasons.push('Linguagem de intenção de compra'); }
    if (i.daysSinceCreated > 14 && ['new', 'first_contact'].includes(i.stage)) { score -= 15; reasons.push('Lead parado há mais de 14 dias'); }
    score = Math.max(0, Math.min(100, score));
    return { score, temperature: score >= 65 ? 'hot' : score >= 40 ? 'warm' : 'cold', reasons };
  }

  async generateListingDescription(v: VehicleFacts): Promise<string> {
    const parts = [
      `${title(v)}${v.color ? ` na cor ${v.color.toLowerCase()}` : ''}, ano de fabricação ${v.manufactureYear}.`,
      `Motor ${v.engine ?? 'conforme especificação do fabricante'}, combustível ${FUEL[v.fuel] ?? v.fuel}, câmbio ${TRANS[v.transmission] ?? v.transmission}.`,
      `Quilometragem: ${km(v.mileage)}.`,
    ];
    if (v.features.length) parts.push(`Itens: ${v.features.join(', ')}.`);
    if (v.city) parts.push(`Disponível em ${v.city}${v.state ? '/' + v.state : ''}.`);
    parts.push(`Valor: ${brl(v.priceCents)}. Fale com a loja para agendar uma visita.`);
    return parts.join(' ');
  }
}
