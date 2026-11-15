/**
 * Camada de IA independente de provedor.
 *
 * Os módulos de negócio só conhecem esta interface. Um provedor externo (LLM) pode ser
 * plugado implementando `AiProvider` e selecionado por AI_PROVIDER; as chaves ficam apenas
 * no backend. Regra de ouro: a IA só pode usar fatos presentes nos dados recebidos —
 * nunca inventar características de veículos.
 */

export interface VehicleFacts {
  id: string;
  category: 'car' | 'motorcycle';
  brand: string;
  model: string;
  version?: string | null;
  manufactureYear: number;
  modelYear: number;
  mileage: number;
  fuel: string;
  transmission: string;
  engine?: string | null;
  color?: string | null;
  priceCents: number;
  features: string[];
  city?: string | null;
  state?: string | null;
  storeId?: string;
  publishedAt?: Date | string | null;
}

export interface BuyerSignals {
  preferredCategories: string[];
  preferredBrands: string[];
  priceMinCents?: number | null;
  priceMaxCents?: number | null;
  city?: string | null;
  state?: string | null;
  favorites: VehicleFacts[];
  viewedIds: string[];
  passedIds: string[];
}

export interface RankedVehicle {
  vehicleId: string;
  score: number;
  /** Motivos legíveis e verificáveis (derivados dos dados), exibidos ao comprador. */
  reasons: string[];
}

export interface ChatMessage {
  side: 'buyer' | 'store';
  body: string;
  createdAt: Date | string;
}

export interface ConversationAnalysis {
  summary: string;
  intent: 'high' | 'medium' | 'low' | 'unknown';
  objections: string[];
  nextSteps: string[];
}

export interface LeadClassification {
  temperature: 'hot' | 'warm' | 'cold';
  score: number; // 0-100
  reasons: string[];
}

export interface AiProvider {
  readonly name: string;
  rankVehicles(candidates: VehicleFacts[], signals: BuyerSignals): Promise<RankedVehicle[]>;
  analyzeConversation(messages: ChatMessage[], vehicle?: VehicleFacts | null): Promise<ConversationAnalysis>;
  suggestReplies(messages: ChatMessage[], vehicle?: VehicleFacts | null): Promise<string[]>;
  classifyLead(input: {
    stage: string;
    source: string;
    messages: ChatMessage[];
    daysSinceCreated: number;
    hasPhone: boolean;
    vehicle?: VehicleFacts | null;
  }): Promise<LeadClassification>;
  generateListingDescription(v: VehicleFacts): Promise<string>;
}
