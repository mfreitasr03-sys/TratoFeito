import { createApp } from './app.js';
import { env, isProd } from './config/env.js';
import { migrate } from './db/migrate.js';
import { pool } from './db/pool.js';
import { assertNoReservedPrefix } from './db/reserved-prefix.js';
import { logger } from './shared/logger.js';

async function main() {
  // S0.2: valor efetivo de application_name antes de qualquer outra operação de banco (antes do migrate e do listen).
  await assertNoReservedPrefix(pool);
  // Em produção as migrations rodam como etapa explícita de deploy (npm run migrate).
  if (!isProd) await migrate((m) => logger.info(m));
  const app = createApp();
  const server = app.listen(env.PORT, () => logger.info(`Trato Feito API em http://localhost:${env.PORT}`));
  const stop = (sig: string) => {
    logger.info({ sig }, 'encerrando');
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

main().catch((e) => {
  logger.error({ err: e }, 'falha ao iniciar');
  process.exit(1);
});
