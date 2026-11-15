import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { authenticate, requireStore } from '../../shared/auth.js';
import { badRequest } from '../../shared/errors.js';
import { ah, parse } from '../../shared/http.js';
import * as svc from './vehicles.service.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 20 } });

export const vehiclesRouter = Router();
vehiclesRouter.use('/inventory', authenticate, requireStore('seller'));

const listQuery = z.object({
  status: z.enum(['draft', 'pending', 'published', 'reserved', 'sold', 'archived']).optional(),
  q: z.string().max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

vehiclesRouter.get('/inventory/vehicles', ah(async (req, res) => {
  res.json(await svc.list(req.store!.id, parse(listQuery, req.query)));
}));

vehiclesRouter.post('/inventory/vehicles', ah(async (req, res) => {
  res.status(201).json({ vehicle: await svc.create(req.store!.id, req.user!.id, parse(svc.vehicleSchema, req.body)) });
}));

vehiclesRouter.get('/inventory/vehicles/:id', ah(async (req, res) => {
  res.json({ vehicle: await svc.get(req.store!.id, String(req.params.id)) });
}));

vehiclesRouter.patch('/inventory/vehicles/:id', ah(async (req, res) => {
  res.json({ vehicle: await svc.update(req.store!.id, req.user!.id, String(req.params.id), parse(svc.vehicleUpdateSchema, req.body)) });
}));

vehiclesRouter.post('/inventory/vehicles/:id/status', ah(async (req, res) => {
  const { status } = parse(z.object({ status: z.enum(['draft', 'pending', 'published', 'reserved', 'sold', 'archived']) }), req.body);
  res.json({ vehicle: await svc.changeStatus(req.store!.id, req.user!.id, String(req.params.id), status) });
}));

vehiclesRouter.delete('/inventory/vehicles/:id', requireStore('manager'), ah(async (req, res) => {
  await svc.remove(req.store!.id, req.user!.id, String(req.params.id));
  res.status(204).end();
}));

vehiclesRouter.get('/inventory/vehicles/:id/events', ah(async (req, res) => {
  res.json({ events: await svc.events(req.store!.id, String(req.params.id)) });
}));

vehiclesRouter.post('/inventory/vehicles/:id/photos', upload.array('photos', 20), ah(async (req, res) => {
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  res.status(201).json({ vehicle: await svc.addPhotos(req.store!.id, req.user!.id, String(req.params.id), files) });
}));

vehiclesRouter.put('/inventory/vehicles/:id/photos/order', ah(async (req, res) => {
  const { photoIds } = parse(z.object({ photoIds: z.array(z.string().uuid()).min(1) }), req.body);
  res.json({ vehicle: await svc.reorderPhotos(req.store!.id, String(req.params.id), photoIds) });
}));

vehiclesRouter.post('/inventory/vehicles/:id/photos/:photoId/primary', ah(async (req, res) => {
  res.json({ vehicle: await svc.setPrimaryPhoto(req.store!.id, String(req.params.id), String(req.params.photoId)) });
}));

vehiclesRouter.delete('/inventory/vehicles/:id/photos/:photoId', ah(async (req, res) => {
  res.json({ vehicle: await svc.removePhoto(req.store!.id, String(req.params.id), String(req.params.photoId)) });
}));

// Erros do multer (arquivo grande demais etc.) viram 400 amigável.
vehiclesRouter.use((err: any, _req: any, _res: any, next: any) => {
  if (err?.name === 'MulterError') return next(badRequest(err.code === 'LIMIT_FILE_SIZE' ? 'Imagem maior que 8 MB' : 'Falha no upload'));
  next(err);
});
