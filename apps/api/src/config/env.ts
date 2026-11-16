import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const here = path.dirname(fileURLToPath(import.meta.url));
// Carrega .env da raiz do monorepo e, se existir, de apps/api (este tem precedência).
dotenv.config({ path: path.resolve(here, '../../../../.env') });
dotenv.config({ path: path.resolve(here, '../../.env') });

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET precisa ter pelo menos 32 caracteres'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().default(30),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  STORAGE_LOCAL_DIR: z.string().default('./storage'),
  // Driver s3: serve AWS S3, Cloudflare R2, MinIO etc. (qualquer API compatível com S3).
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('auto'),
  S3_ENDPOINT: z.string().optional(),                 // vazio = AWS S3
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_PUBLIC_URL: z.string().optional(),               // base pública/CDN das imagens, ex.: https://cdn.tratofeito.com.br
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  PUBLIC_API_URL: z.string().default('http://localhost:4000'),
  AI_PROVIDER: z.string().default('rules'),
  // E-mail transacional. log = só imprime no log (dev); memory = caixa em memória (testes); smtp = envio real.
  MAIL_DRIVER: z.enum(['log', 'memory', 'smtp']).default('log'),
  SMTP_URL: z.string().optional(),
  MAIL_FROM: z.string().default('Trato Feito <nao-responda@tratofeito.com.br>'),
  WEB_URL: z.string().default('http://localhost:5173'),
  // Quando true, criar loja e pedir contato exigem e-mail confirmado. Padrão false (o aviso aparece, nada é bloqueado).
  REQUIRE_VERIFIED_EMAIL: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  // Pagamentos (Stripe). Sem chaves, a plataforma opera no modo manual (somente dev/homologação).
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  PLATFORM_ADMIN_EMAIL: z.string().optional(),
  PLATFORM_ADMIN_PASSWORD: z.string().optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('Configuração de ambiente inválida:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

if (parsed.data.NODE_ENV === 'production' && (parsed.data.MAIL_DRIVER !== 'smtp' || !parsed.data.SMTP_URL)) {
  // Em produção, sem e-mail real a recuperação de senha não funcionaria — falha rápido em vez de silenciar.
  console.error('Em produção é obrigatório MAIL_DRIVER=smtp e SMTP_URL (recuperação de senha por e-mail).');
  process.exit(1);
}

if (parsed.data.STORAGE_DRIVER === 's3') {
  const d = parsed.data;
  const missing = (['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_PUBLIC_URL'] as const).filter((k) => !d[k]);
  if (missing.length) { console.error(`STORAGE_DRIVER=s3 exige: ${missing.join(', ')}`); process.exit(1); }
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
