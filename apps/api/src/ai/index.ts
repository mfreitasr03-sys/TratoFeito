import { env } from '../config/env.js';
import type { AiProvider } from './provider.js';
import { RulesAiProvider } from './rules.provider.js';

function createProvider(): AiProvider {
  switch (env.AI_PROVIDER) {
    case 'rules':
      return new RulesAiProvider();
    default:
      // Para adicionar um LLM: implementar AiProvider em src/ai/<nome>.provider.ts e registrar aqui.
      throw new Error(`AI_PROVIDER desconhecido: ${env.AI_PROVIDER}`);
  }
}

export const ai: AiProvider = createProvider();
export type { AiProvider } from './provider.js';
