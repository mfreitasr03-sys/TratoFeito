import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseConnectionString } from 'pg-connection-string';
import { z } from 'zod';
import { optionNames } from '../shared/pg-options.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// Carrega .env da raiz do monorepo e, se existir, de apps/api (este tem precedência).
dotenv.config({ path: path.resolve(here, '../../../../.env') });
dotenv.config({ path: path.resolve(here, '../../.env') });

// Inteiro positivo opcional: variável vazia (comum em painéis de provedor)
// conta como ausente em vez de quebrar o boot por coerção para zero.
const optionalPositiveInt = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.coerce.number().int().positive().optional(),
);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  // Fundação RLS (F-1): credencial do papel de runtime trf_app, uma URL por papel. Opcional no
  // boot (o legado segue no pool dono), mas withTenant recusa rodar sem ela — nunca cai para a
  // credencial do dono silenciosamente. Segredo do provedor; nunca commitada.
  DATABASE_URL_APP: z.string().min(1).optional(),
  // F-5 Fase 5 (prontidão G-C): limites operacionais das rotas B1 /research/*.
  // Rate limit separado leitura/escrita (decisão P1, Marlon 13/12/2026):
  // padrões 300 e 60 por janela de 15 min (10.000 em teste). Tetos de criação
  // sem valor = sem teto: os valores decididos (P2) entram como configuração
  // verificável no runbook A-HOM/G-C; o mecanismo (contagem sob trava +
  // 409 limit_exceeded) já está implementado e testado.
  RESEARCH_RATE_LIMIT_WINDOW_MS: optionalPositiveInt,
  RESEARCH_RATE_LIMIT_READ_MAX: optionalPositiveInt,
  RESEARCH_RATE_LIMIT_WRITE_MAX: optionalPositiveInt,
  RESEARCH_MAX_PROJECTS_PER_STORE: optionalPositiveInt,
  RESEARCH_MAX_AGENTS_PER_PROJECT: optionalPositiveInt,
  RESEARCH_MAX_REQUESTS_PER_AGENT: optionalPositiveInt,
  RESEARCH_MAX_ANNOTATIONS_PER_REQUEST: optionalPositiveInt,
  // TTL do cache de identidade trf_app (withTenant): após expirar, a próxima
  // transação reverifica. Sem valor = 60 s.
  APP_IDENTITY_CACHE_TTL_MS: optionalPositiveInt,
  JWT_SECRET: z.string().min(32, 'JWT_SECRET precisa ter pelo menos 32 caracteres'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().default(30),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
  // Janela de tolerância multi-aba (nº 39): refresh recém-rotacionado apresentado de
  // novo dentro dela é corrida entre abas, não reuso; depois dela, é reuso (C2).
  // Teto de 300s: janela alta demais enfraqueceria a detecção de reuso em silêncio.
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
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

// Prefixo reservado `tfp1:` (S0.2; SYSTEM_ARCHITECTURE §3.4, "Validação antecipada"): diagnóstico, não autoritativo.
// Os cinco casos visíveis no ambiente; o valor efetivo no servidor é conferido no boot (`db/reserved-prefix.ts`).
// A mensagem nomeia só o caso, nunca a URL (que pode conter a senha).
{
  const RESERVED = 'tfp1:';
  const cases: string[] = [];
  if ((process.env.PGAPPNAME ?? '').startsWith(RESERVED)) cases.push('PGAPPNAME');
  let url: Record<string, unknown> = {};
  try { url = parseConnectionString(parsed.data.DATABASE_URL) as Record<string, unknown>; } catch { /* o pg recusará adiante */ }
  if (typeof url.application_name === 'string' && url.application_name.startsWith(RESERVED)) cases.push('DATABASE_URL application_name');
  if (typeof url.fallback_application_name === 'string' && url.fallback_application_name.startsWith(RESERVED)) cases.push('DATABASE_URL fallback_application_name');
  if (process.env.PGOPTIONS && optionNames(process.env.PGOPTIONS).includes('application_name')) cases.push('PGOPTIONS com application_name');
  if (typeof url.options === 'string' && optionNames(url.options).includes('application_name')) cases.push('options da DATABASE_URL com application_name');
  if (cases.length) {
    console.error(`Violação de configuração (prefixo reservado ${RESERVED}): ${cases.join('; ')}`);
    process.exit(1);
  }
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
