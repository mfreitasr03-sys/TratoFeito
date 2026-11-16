import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { ah, clientIp, parse } from '../../shared/http.js';
import { requireVerifiedEmail } from '../auth/verification.service.js';
import * as svc from './stores.service.js';

export const storesRouter = Router();

// Escopo por caminho: este router é montado em /api e não pode exigir login nas rotas públicas.
storesRouter.use(['/stores', '/invitations'], authenticate);

// Criar empresa + primeira loja (o usuário vira proprietário — ganha o ambiente Lojista na mesma conta).
storesRouter.post('/stores', requireVerifiedEmail, ah(async (req, res) => {
  const out = await svc.createCompanyAndStore(req.user!.id, parse(svc.createStoreSchema, req.body), clientIp(req));
  res.status(201).json(out);
}));

storesRouter.post('/invitations/accept', ah(async (req, res) => {
  const { token } = parse(z.object({ token: z.string().min(10) }), req.body);
  res.json({ store: await svc.acceptInvitation(req.user!.id, req.user!.email, token) });
}));

const current = Router();
current.use(requireStore('seller'));

current.get('/', ah(async (req, res) => {
  res.json({ store: await svc.getStore(req.store!.id), role: req.store!.role });
}));

current.patch('/', requireStore('manager'), ah(async (req, res) => {
  res.json({ store: await svc.updateStore(req.store!.id, req.user!.id, parse(svc.updateStoreSchema, req.body)) });
}));

current.get('/team', ah(async (req, res) => {
  res.json(await svc.listTeam(req.store!.id));
}));

current.post('/team/invitations', requireStore('manager'), ah(async (req, res) => {
  const out = await svc.invite(req.store!.id, { id: req.user!.id, role: req.store!.role }, parse(svc.inviteSchema, req.body));
  res.status(201).json(out);
}));

current.patch('/team/:memberId', requireStore('owner'), ah(async (req, res) => {
  await svc.updateMember(req.store!.id, req.user!.id, String(req.params.memberId), parse(svc.memberUpdateSchema, req.body));
  res.status(204).end();
}));

current.get('/followers', requireStore('manager'), ah(async (req, res) => {
  res.json(await svc.listFollowers(req.store!.id));
}));

storesRouter.use('/stores/current', current);
