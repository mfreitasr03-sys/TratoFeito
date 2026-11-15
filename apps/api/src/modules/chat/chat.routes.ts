import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './chat.service.js';

export const chatRouter = Router();

const asBuyer = (req: any): svc.Viewer => ({ kind: 'buyer', userId: req.user.id });
const asStore = (req: any) => ({ kind: 'store' as const, storeId: req.store.id, userId: req.user.id, role: req.store.role });

// ---- Comprador ----
chatRouter.use('/chat', authenticate);
chatRouter.get('/chat/conversations', ah(async (req, res) => { res.json({ conversations: await svc.listConversations(asBuyer(req)) }); }));
chatRouter.get('/chat/conversations/:id', ah(async (req, res) => { res.json(await svc.getConversation(String(req.params.id), asBuyer(req))); }));
chatRouter.post('/chat/conversations/:id/messages', ah(async (req, res) => {
  res.status(201).json({ message: await svc.postMessage(String(req.params.id), asBuyer(req), parse(svc.messageSchema, req.body).body) });
}));

// ---- Lojista ----
chatRouter.use('/crm/conversations', authenticate, requireStore('seller'));
chatRouter.get('/crm/conversations', ah(async (req, res) => { res.json({ conversations: await svc.listConversations(asStore(req)) }); }));
chatRouter.get('/crm/conversations/:id', ah(async (req, res) => { res.json(await svc.getConversation(String(req.params.id), asStore(req))); }));
chatRouter.post('/crm/conversations/:id/messages', ah(async (req, res) => {
  res.status(201).json({ message: await svc.postMessage(String(req.params.id), asStore(req), parse(svc.messageSchema, req.body).body) });
}));
chatRouter.post('/crm/conversations/:id/assign', ah(async (req, res) => {
  const { userId } = parse(z.object({ userId: z.string().uuid().nullable() }), req.body);
  await svc.assign(String(req.params.id), asStore(req), userId);
  res.status(204).end();
}));
chatRouter.post('/crm/conversations/:id/status', ah(async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['open', 'closed']) }), req.body);
  await svc.setStatus(String(req.params.id), asStore(req), status);
  res.status(204).end();
}));
chatRouter.get('/crm/conversations/:id/ai', ah(async (req, res) => { res.json(await svc.aiAssist(String(req.params.id), asStore(req))); }));
