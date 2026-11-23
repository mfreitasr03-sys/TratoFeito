/**
 * Lacra, em tempo de execução, os campos de configuração só de teste (listas de SQLSTATE, ganchos e predicado de
 * espera): depois do construtor, viram não graváveis e não configuráveis. `protected` só vale na compilação; sem o
 * lacre, `(obj as any).lists = …` trocaria as listas de um envoltório de produção (PR2B-09). A subclasse do módulo
 * interno define os valores e lacra no fim do próprio construtor; a classe de produção lacra no seu.
 */
export function sealFields<T extends object>(obj: T, keys: readonly (keyof T | string)[]): void {
  for (const k of keys) {
    const value = (obj as Record<string, unknown>)[k as string];
    Object.defineProperty(obj, k as string, { value, writable: false, configurable: false, enumerable: false });
  }
}
