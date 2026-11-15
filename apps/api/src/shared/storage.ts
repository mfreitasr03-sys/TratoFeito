import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Abstração de armazenamento de imagens. Hoje: disco local (dev/homologação).
 * Produção: implementar S3/R2 satisfazendo esta interface e trocar em `createStorage`.
 */
export interface StorageDriver {
  save(buffer: Buffer, ext: string, folder: string): Promise<{ key: string; url: string }>;
  remove(key: string): Promise<void>;
}

class LocalStorage implements StorageDriver {
  readonly root = path.resolve(env.STORAGE_LOCAL_DIR);

  async save(buffer: Buffer, ext: string, folder: string) {
    const key = `${folder}/${crypto.randomUUID()}.${ext}`;
    const full = path.join(this.root, key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, buffer);
    return { key, url: `${env.PUBLIC_API_URL}/uploads/${key}` };
  }

  async remove(key: string) {
    const full = path.resolve(this.root, key);
    if (!full.startsWith(this.root)) return; // proteção contra path traversal
    await fs.rm(full, { force: true });
  }
}

export const storage = new LocalStorage();

/** Tipos aceitos (validação por magic bytes, não só pelo mimetype informado pelo cliente). */
export function detectImageExt(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 12 && buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}
