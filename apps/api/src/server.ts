import { createApp } from './app.js';
import { env, isProd } from './config/env.js';
import { migrate } from './db/migrate.js';
import { pool, poolApp, verifyPoolAppIdentity } from './db/pool.js';
import { assertNoReservedPrefix } from './db/reserved-prefix.js';
import { logger } from './shared/logger.js';

async function main() {
  // S0.2: valor efetivo de application_name antes de qualquer outra operação de banco (antes do migrate e do listen).
  await assertNoReservedPrefix(pool);
  // Em produção as migrations rodam como etapa explícita de deploy (npm run migrate).
  if (!isProd) await migrate((m) => logger.info(m));
  // F-5 Fase 1: DATABASE_URL_APP configurada precisa ser exatamente trf_app (sem
  // superusuário/bypass de RLS/memberships); errada ou inacessível impede o boot antes
  // de escutar. Ausente mantém o legado no ar com B1 indisponível e withTenant recusando.
  // Depois do migrate de dev: a 019 pode ser quem cria o papel trf_app.
  const appIdentity = await verifyPoolAppIdentity();
  if (appIdentity === 'fallback') {
    logger.warn('DATABASE_URL_APP ausente: rotas B1 indisponíveis (withTenant recusa rodar)');
  } else {
    logger.info('DATABASE_URL_APP verificada: identidade trf_app');
  }
  const app = createApp();
  const server = app.listen(env.PORT, () => logger.info(`Trato Feito API em http://localhost:${env.PORT}`));
  const stop = (sig: string) => {
    logger.info({ sig }, 'encerrando');
    server.close(() => Promise.allSettled([pool.end(), poolApp.end()]).then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((e) => {
  logger.error({ err: e }, 'falha ao iniciar');
  process.exit(1);
});
