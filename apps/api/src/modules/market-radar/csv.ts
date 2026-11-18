/** Leitor de CSV (RFC 4180): aspas, aspas escapadas (""), quebras de linha dentro de campos, CRLF/LF e BOM. Sem dependências. */
export type Delimiter = ',' | ';' | '\t' | '|';
const CANDIDATES: Delimiter[] = [';', ',', '\t', '|'];

/** Decodifica bytes: UTF-8 estrito; se não for UTF-8 válido, assume Windows-1252 (comum em planilhas brasileiras). */
export function decodeBytes(buf: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); }
  catch { return new TextDecoder('windows-1252').decode(buf); }
}

/** Escolhe o separador que mais aparece fora de aspas na primeira linha. */
export function detectDelimiter(text: string): Delimiter {
  const counts = new Map<Delimiter, number>(CANDIDATES.map((d) => [d, 0]));
  let inQ = false;
  for (const ch of text) {
    if (ch === '"') inQ = !inQ;
    else if (!inQ && (ch === '\n' || ch === '\r')) break;
    else if (!inQ && counts.has(ch as Delimiter)) counts.set(ch as Delimiter, counts.get(ch as Delimiter)! + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][1] > 0 ? [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0] : ',';
}

export class CsvError extends Error { constructor(message: string) { super(message); this.name = 'CsvError'; } }

export function parseCsv(text: string, delimiter: Delimiter, maxRows = 50_001): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let field = ''; let inQ = false; let i = 0;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); if (row.length > 1 || row[0].trim() !== '') rows.push(row); row = []; if (rows.length > maxRows) throw new CsvError(`Arquivo com mais de ${maxRows - 1} linhas de dados.`); };
  while (i < text.length) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch;
    } else if (ch === '"' && field === '') inQ = true;
    else if (ch === delimiter) endField();
    else if (ch === '\n') endRow();
    else if (ch === '\r') { if (text[i + 1] === '\n') i++; endRow(); }
    else field += ch;
    i++;
  }
  if (inQ) throw new CsvError('Arquivo inválido: aspas não fechadas.');
  if (field !== '' || row.length) endRow();
  return rows;
}
