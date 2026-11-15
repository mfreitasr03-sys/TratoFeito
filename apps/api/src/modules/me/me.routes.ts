import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate } from '../../shared/auth.js';
import { badRequest } from '../../shared/errors.js';
import { ah, clientIp, parse } from '../../shared/http.js';
import { detectImageExt, storage } from '../../shared/storage.js';
import { issueTicket, openStream } from '../../realtime/hub.js';
import * as svc from './me.service.js';
import * as market from '../market/market.service.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 1 } });

export const meRouter = Router();

// Stream de eventos em tempo real (o ticket substitui o header Authorization).
meRouter.get('/stream', (req, res, next) => { try { openStream(req, res); } catch (e) { next(e); } });
meRouter.post('/stream/ticket', authenticate, (req, res) => { res.json({ ticket: issueTicket(req.user!.id) }); });

meRouter.use('/me', authenticate);

meRouter.get('/me', ah(async (req, res) => { res.json(await svc.getMe(req.user!.id)); }));
meRouter.patch('/me', ah(async (req, res) => { res.json(await svc.updateMe(req.user!.id, parse(svc.profileSchema, req.body))); }));
meRouter.get('/me/summary', ah(async (req, res) => { res.json(await svc.summary(req.user!.id)); }));

meRouter.post('/me/avatar', upload.single('avatar'), ah(async (req, res) => {
  if (!req.file) throw badRequest('Envie uma imagem');
  const ext = detectImageExt(req.file.buffer);
  if (!ext) throw badRequest('Formato de imagem não suportado (use JPG, PNG ou WebP)');
  const saved = await storage.save(req.file.buffer, ext, 'avatars');
  await svc.setAvatar(req.user!.id, saved.url);
  res.json(await svc.getMe(req.user!.id));
}));

meRouter.get('/me/export', ah(async (req, res) => { res.json(await svc.exportData(req.user!.id)); }));
meRouter.delete('/me', ah(async (req, res) => {
  const out = await svc.deleteAccount(req.user!.id, clientIp(req));
  if (!out.ok) throw badRequest(out.reason);
  res.status(204).end();
}));

meRouter.get('/me/notifications', ah(async (req, res) => { res.json({ notifications: await svc.listNotifications(req.user!.id) }); }));
meRouter.post('/me/notifications/read', ah(async (req, res) => {
  const { ids } = parse(z.object({ ids: z.array(z.string().uuid()).optional() }), req.body ?? {});
  await svc.markNotificationsRead(req.user!.id, ids);
  res.status(204).end();
}));

// Dados do comprador no marketplace
meRouter.get('/me/favorites', ah(async (req, res) => { res.json({ favorites: await market.listFavorites(req.user!.id) }); }));
meRouter.put('/me/favorites/:vehicleId', ah(async (req, res) => {
  await market.addFavorite(req.user!.id, String(req.params.vehicleId));
  res.status(204).end();
}));
meRouter.delete('/me/favorites/:vehicleId', ah(async (req, res) => {
  await market.removeFavorite(req.user!.id, String(req.params.vehicleId));
  res.status(204).end();
}));
meRouter.post('/me/swipes', ah(async (req, res) => {
  const b = parse(z.object({ vehicleId: z.string().uuid(), action: z.enum(['like', 'pass']) }), req.body);
  await market.swipe(req.user!.id, b.vehicleId, b.action);
  res.status(204).end();
}));
meRouter.get('/me/history', ah(async (req, res) => {
  const type = typeof req.query.type === 'string' ? req.query.type : undefined;
  res.json({ events: await market.history(req.user!.id, type) });
}));
meRouter.get('/me/following', ah(async (req, res) => { res.json({ stores: await market.listFollowing(req.user!.id) }); }));
meRouter.put('/me/following/:storeId', ah(async (req, res) => {
  const { shareProfile } = parse(z.object({ shareProfile: z.boolean().default(false) }), req.body ?? {});
  await market.follow(req.user!.id, String(req.params.storeId), shareProfile);
  res.status(204).end();
}));
meRouter.delete('/me/following/:storeId', ah(async (req, res) => {
  await market.unfollow(req.user!.id, String(req.params.storeId));
  res.status(204).end();
}));
