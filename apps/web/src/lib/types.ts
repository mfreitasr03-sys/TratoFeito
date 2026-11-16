export interface Store { id: string; name: string; slug: string; city?: string | null; state?: string | null; logoUrl?: string | null; phone?: string | null; whatsapp?: string | null; description?: string | null }
export interface Photo { id: string; url: string; position: number; isPrimary: boolean }
export interface Vehicle {
  id: string; storeId: string; category: 'car' | 'motorcycle'; brand: string; model: string; version?: string | null;
  manufactureYear: number; modelYear: number; mileage: number; fuel: string; transmission: string; engine?: string | null; color?: string | null;
  priceCents: number; description?: string | null; features: string[]; city?: string | null; state?: string | null; status: string;
  viewsCount: number; favoritesCount: number; photoCount: number; coverUrl: string | null; publishedAt?: string | null; updatedAt: string;
  store?: Store; photos?: Photo[]; isFavorite?: boolean; reasons?: string[];
  priceChangeCents?: number; available?: boolean; priceAtFavoriteCents?: number;
}
export interface Me {
  user: { id: string; name: string; email: string; phone?: string | null; avatarUrl?: string | null; city?: string | null; state?: string | null; isPlatformAdmin: boolean; emailVerified?: boolean };
  buyerProfile: { preferredCategories: string[]; preferredBrands: string[]; priceMinCents: number | null; priceMaxCents: number | null };
  environments: { buyer: boolean; seller: boolean; admin: boolean };
  stores: { id: string; name: string; slug: string; logoUrl?: string | null; role: 'owner' | 'manager' | 'seller'; status: string }[];
}
export interface Lead {
  id: string; name: string; phone?: string | null; email?: string | null; source: string; stage: string; lostReason?: string | null;
  assignedTo?: string | null; assigneeName?: string | null; nextFollowupAt?: string | null; createdAt: string; unreadMessages: number;
  vehicle: { id: string; title: string; priceCents: number; status: string; coverUrl?: string | null } | null;
}
export interface Conversation {
  id: string; status: string; lastMessageAt: string; lastBody?: string; unread: number;
  store: { id: string; name: string; logoUrl?: string | null }; buyer: { id: string; name: string; avatarUrl?: string | null };
  assignedTo?: string | null; assigneeName?: string | null; leadId?: string | null; leadStage?: string | null;
  vehicle: { id: string; title: string; priceCents: number; status: string; coverUrl?: string | null } | null;
}
export interface Message { id: string; side: 'buyer' | 'store'; senderId: string; senderName: string; body: string; createdAt: string; readAt?: string | null }
