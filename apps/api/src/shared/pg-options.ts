/**
 * Leitura de `options` (ou `PGOPTIONS`) do libpq/pg: nomes de configuração definidos por `-c nome=valor`,
 * `-cnome=valor` e `--nome=valor`, com `-` ≡ `_`. Puro; usado pelo pool do protocolo e pela validação antecipada
 * de `config/env.ts` (S0.2 PR 2b).
 */
/** Divide `options` como o servidor: espaços separam argumentos; `\ ` é espaço literal. */
export function splitOptions(options: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  for (let i = 0; i < options.length; i++) {
    const ch = options[i];
    if (ch === '\\' && i + 1 < options.length) { cur += options[++i]; has = true; continue; }
    if (/\s/.test(ch)) { if (has) { out.push(cur); cur = ''; has = false; } continue; }
    cur += ch; has = true;
  }
  if (has) out.push(cur);
  return out;
}

/** Nomes de configuração definidos em `options`, nas grafias `-c nome=valor`, `-cnome=valor` e `--nome=valor`. */
export function optionNames(options: string): string[] {
  const args = splitOptions(options);
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let assign: string | undefined;
    if (a === '-c') assign = args[++i];
    else if (a.startsWith('-c')) assign = a.slice(2);
    else if (a.startsWith('--')) assign = a.slice(2);
    if (assign === undefined) continue;
    const eq = assign.indexOf('=');
    const name = (eq >= 0 ? assign.slice(0, eq) : assign).replace(/-/g, '_').toLowerCase();
    if (name) names.push(name);
  }
  return names;
}

