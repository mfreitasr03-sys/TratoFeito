import { logger } from './shared/logger.js';
import { startWorkerProcess } from './worker/entry.js';

// Processo separado da API: jobs e agendas. Módulos futuros registram seus handlers em `worker/entry.ts`.
//
// S0.2 PR 2c-2 (F4): boot da SYSTEM_ARCHITECTURE §9 e laço de posse com lease, heartbeat, pausa, sonda e varredura
// (`worker/entry.ts` → `worker/protocol/runtime/boot.ts`). Decisão D-5: este worker não vai para produção antes do PR 4.
startWorkerProcess().catch((e) => { logger.error({ err: e }, 'falha ao iniciar worker'); process.exit(1); });
