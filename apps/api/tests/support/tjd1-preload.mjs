/**
 * TJD1 (S0.2 PR 4, H4): instrumentação de teste carregada no processo do worker por `--import`, depois do tsx. Só é usada
 * por `tests/s02-h4-tjd1.test.ts` (o worker de produção nunca a carrega).
 *
 * Dois espiões, gravados em `TJD1_LOG` (JSON por linha):
 * - **módulos**: um gancho de carga (`module.register`) registra cada URL carregada dos módulos de ingestão; o ponto de
 *   entrada D (`ingestion.direct.ts`) carregado no processo do worker é violação (o J, `ingestion.service.ts`, prova que o
 *   gancho enxerga a coleta);
 * - **instruções**: `pg.Client.prototype.query` envolvido (a mesma cópia de `pg` do worker): texto, parâmetros e
 *   `application_name` de cada instrução, e as linhas devolvidas pelo claim (`id` e `lease_token`), para conferir que o
 *   porto J usa o `jobId` e o token **da posse válida** sem expor o token ao handler.
 */
import { appendFileSync } from 'node:fs';
import { createRequire, register } from 'node:module';

const LOG = process.env.TJD1_LOG;
if (!LOG) throw new Error('TJD1_LOG ausente');
register(new URL('./tjd1-hooks.mjs', import.meta.url), { data: { log: LOG } });

const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const write = (rec) => { try { appendFileSync(LOG, `${JSON.stringify(rec)}\n`); } catch { /* instrumentação nunca derruba o worker */ } };
const orig = pg.Client.prototype.query;
pg.Client.prototype.query = function tjd1Query(config, values, cb) {
  const text = typeof config === 'string' ? config : config && typeof config.text === 'string' ? config.text : '';
  const params = Array.isArray(values) ? values : config && Array.isArray(config.values) ? config.values : null;
  const rec = { kind: 'query', app: this.connectionParameters?.application_name ?? '', pid: process.pid, text, values: params };
  const r = orig.apply(this, arguments);
  if (r && typeof r.then === 'function') {
    r.then(
      (res) => write({ ...rec, rowCount: res?.rowCount ?? null, rows: /^\s*UPDATE jobs j SET status='running'/.test(text) ? res?.rows?.map((x) => ({ id: x.id, lease_token: x.lease_token })) : undefined }),
      (e) => write({ ...rec, error: e?.code ?? String(e?.message ?? e) }),
    );
  } else {
    write(rec);
  }
  return r;
};
