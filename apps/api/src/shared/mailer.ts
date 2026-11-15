import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export interface MailMessage { to: string; subject: string; text: string; html?: string }
export interface Mailer { send(m: MailMessage): Promise<void> }

/** Caixa de saída em memória — usada apenas nos testes (MAIL_DRIVER=memory). */
export const outbox: MailMessage[] = [];

class MemoryMailer implements Mailer {
  async send(m: MailMessage) { outbox.push(m); }
}

/** Dev: não envia nada, só registra no log. NUNCA usar em produção (env.ts bloqueia). */
class LogMailer implements Mailer {
  async send(m: MailMessage) { logger.info({ to: m.to, subject: m.subject, text: m.text }, 'e-mail (driver log, não enviado)'); }
}

class SmtpMailer implements Mailer {
  private tx = nodemailer.createTransport(env.SMTP_URL!);
  async send(m: MailMessage) { await this.tx.sendMail({ from: env.MAIL_FROM, ...m }); }
}

export const mailer: Mailer = env.MAIL_DRIVER === 'smtp' ? new SmtpMailer() : env.MAIL_DRIVER === 'memory' ? new MemoryMailer() : new LogMailer();
