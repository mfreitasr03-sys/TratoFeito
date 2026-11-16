import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DeleteObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from '../config/env.js';

/**
 * Abstração de armazenamento de imagens. `local` (disco; dev/homologação) ou `s3` (S3/R2/MinIO + CDN; produção).
 * O banco guarda `storage_key` + `url`; trocar de driver não exige migration.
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

const CONTENT_TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml' };

export class S3Storage implements StorageDriver {
  private client: S3Client;
  constructor(private o: { bucket: string; region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string; publicUrl: string; forcePathStyle: boolean }) {
    this.client = new S3Client({
      region: o.region, endpoint: o.endpoint, forcePathStyle: o.forcePathStyle,
      credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey },
      // Evita checksums opcionais que alguns provedores compatíveis ainda não aceitam.
      requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async save(buffer: Buffer, ext: string, folder: string) {
    const key = `${folder}/${crypto.randomUUID()}.${ext}`;
    await this.client.send(new PutObjectCommand({
      Bucket: this.o.bucket, Key: key, Body: buffer, ContentLength: buffer.length,
      ContentType: CONTENT_TYPES[ext] ?? 'application/octet-stream',
      // A chave é um UUID novo a cada upload, então o conteúdo nunca muda: cache longo é seguro.
      CacheControl: 'public, max-age=31536000, immutable',
    }));
    return { key, url: `${this.o.publicUrl.replace(/\/$/, '')}/${key}` };
  }

  async remove(key: string) {
    if (key.includes('..')) return;
    await this.client.send(new DeleteObjectCommand({ Bucket: this.o.bucket, Key: key }));
  }
}

/** Raiz do disco local: sempre servida em /uploads, inclusive para arquivos antigos após migrar para S3. */
export const localUploadsRoot = path.resolve(env.STORAGE_LOCAL_DIR);

export const storage: StorageDriver = env.STORAGE_DRIVER === 's3'
  ? new S3Storage({
    bucket: env.S3_BUCKET!, region: env.S3_REGION, endpoint: env.S3_ENDPOINT, accessKeyId: env.S3_ACCESS_KEY_ID!,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!, publicUrl: env.S3_PUBLIC_URL!, forcePathStyle: env.S3_FORCE_PATH_STYLE,
  })
  : new LocalStorage();

/** Tipos aceitos (validação por magic bytes, não só pelo mimetype informado pelo cliente). */
export function detectImageExt(buf: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 12 && buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}
