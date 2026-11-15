import pino from 'pino';
import { env, isTest } from '../config/env.js';

export const logger = pino({
  level: isTest ? 'silent' : env.LOG_LEVEL,
  base: { service: 'tratofeito-api' },
  redact: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.password_hash', '*.refreshToken'],
});
