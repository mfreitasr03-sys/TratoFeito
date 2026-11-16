import { registerHandler, registerSchedule } from '../../shared/jobs.js';
import { runMonthlyGrants } from './credits.service.js';

export function registerCreditHandlers() { registerHandler('credits.monthly_grant', async () => { await runMonthlyGrants(); }); }
// Idempotente por (assinatura, período): rodar várias vezes ao dia é seguro e pega renovações sem depender de evento do Stripe.
export async function registerCreditSchedules() { await registerSchedule('credits.monthly_grant', 'credits.monthly_grant', 6 * 3600); }
