import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S3Storage, detectImageExt } from '../src/shared/storage.js';
import { PNG_1X1 } from './helpers.js';

// Servidor S3 mínimo (PUT/DELETE em path-style) para exercitar o SDK real sem rede externa.
const objects = new Map<string, { body: Buffer; headers: http.IncomingHttpHeaders }>();
let server: http.Server; let endpoint = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const key = decodeURIComponent((req.url ?? '').split('?')[0]);
      if (req.method === 'PUT') { objects.set(key, { body: Buffer.concat(chunks), headers: req.headers }); res.writeHead(200, { ETag: '"x"' }).end(); }
      else if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); }
      else res.writeHead(405).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });

const make = () => new S3Storage({ bucket: 'tf', region: 'auto', endpoint, accessKeyId: 'k', secretAccessKey: 's', publicUrl: 'https://cdn.exemplo.dev/', forcePathStyle: true });

describe('armazenamento S3', () => {
  it('envia o objeto com tipo, cache imutável e devolve a URL do CDN', async () => {
    const out = await make().save(PNG_1X1, detectImageExt(PNG_1X1)!, 'vehicles/abc');
    expect(out.key).toMatch(/^vehicles\/abc\/[0-9a-f-]{36}\.png$/);
    expect(out.url).toBe(`https://cdn.exemplo.dev/${out.key}`);
    const stored = objects.get(`/tf/${out.key}`)!;
    expect(stored.body.equals(PNG_1X1)).toBe(true);
    expect(stored.headers['content-type']).toBe('image/png');
    expect(stored.headers['cache-control']).toContain('immutable');
  });

  it('remove o objeto e ignora chave com path traversal', async () => {
    const s = make();
    const { key } = await s.save(PNG_1X1, 'png', 'avatars');
    await s.remove('../fora');
    expect(objects.has(`/tf/${key}`)).toBe(true);
    await s.remove(key);
    expect(objects.has(`/tf/${key}`)).toBe(false);
  });

  it('propaga erro do provedor (upload não pode "parecer" salvo)', async () => {
    const bad = new S3Storage({ bucket: 'tf', region: 'auto', endpoint: 'http://127.0.0.1:1', accessKeyId: 'k', secretAccessKey: 's', publicUrl: 'https://x', forcePathStyle: true });
    await expect(bad.save(PNG_1X1, 'png', 'a')).rejects.toBeTruthy();
  });
});
