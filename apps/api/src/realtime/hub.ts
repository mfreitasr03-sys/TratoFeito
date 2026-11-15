import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { unauthorized } from '../shared/errors.js';

/**
 * Hub de tempo real via Server-Sent Events. Instância única (memória do processo).
 * Para escalar horizontalmente, trocar `publishToUsers` por Redis pub/sub mantendo a assinatura.
 *
 * Autenticação do stream: EventSource não envia headers, então o cliente troca o access token
 * por um ticket de uso único (30 s) — o token JWT nunca trafega em URL.
 */
const clients = new Map<string, Set<Response>>();
const tickets = new Map<string, { userId: string; exp: number }>();

export function issueTicket(userId: string): string {
  const t = crypto.randomBytes(24).toString('base64url');
  tickets.set(t, { userId, exp: Date.now() + 30_000 });
  for (const [k, v] of tickets) if (v.exp < Date.now()) tickets.delete(k);
  return t;
}

export function openStream(req: Request, res: Response) {
  const ticket = String(req.query.ticket ?? '');
  const entry = tickets.get(ticket);
  tickets.delete(ticket); // uso único
  if (!entry || entry.exp < Date.now()) throw unauthorized('Ticket inválido ou expirado');

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  let set = clients.get(entry.userId);
  if (!set) clients.set(entry.userId, (set = new Set()));
  set.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(ping);
    set!.delete(res);
    if (!set!.size) clients.delete(entry.userId);
  });
}

export function publishToUsers(userIds: string[], event: string, data: Record<string, unknown> = {}) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const id of new Set(userIds)) clients.get(id)?.forEach((res) => res.write(payload));
}

export const connectedUsers = () => clients.size;
