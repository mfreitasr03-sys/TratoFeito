import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';
import { assertNoReservedPrefix } from './reserved-prefix.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(log: (m: string) => void = console.log) {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql')).sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      log(`migration aplicada: ${file}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Falha na migration ${file}: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
}

/**
 * Desfaz as últimas `steps` migrations aplicadas, usando o arquivo `NNN_nome.down.sql` correspondente.
 * As migrations 001–004 são anteriores a esta convenção e não têm reversão: o comando recusa em vez de adivinhar.
 */
export async function rollback(steps = 1, log: (m: string) => void = console.log) {
  const applied = (await pool.query('SELECT name FROM schema_migrations ORDER BY name DESC LIMIT $1', [steps])).rows.map((r) => r.name as string);
  const downOf = (f: string) => path.join(dir, f.replace(/\.sql$/, '.down.sql'));
  // Valida tudo antes de executar qualquer reversão: ou desfaz o pedido inteiro, ou não toca em nada.
  for (const file of applied) if (!fs.existsSync(downOf(file))) throw new Error(`Migration ${file} não é reversível (sem ${path.basename(downOf(file))}).`);
  for (const file of applied) {
    const downFile = downOf(file);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(fs.readFileSync(downFile, 'utf8'));
      await client.query('DELETE FROM schema_migrations WHERE name = $1', [file]);
      await client.query('COMMIT');
      log(`migration revertida: ${file}`);
    } catch (e) {
      await client.query('ROLLBACK');
      throw new Error(`Falha ao reverter ${file}: ${(e as Error).message}`);
    } finally {
      client.release();
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const down = process.argv.includes('--down');
  const steps = Number(process.argv.find((a) => a.startsWith('--steps='))?.split('=')[1] ?? 1);
  // S0.2: o CLI confere o prefixo reservado antes da primeira escrita (o migrate() já escreve em schema_migrations).
  assertNoReservedPrefix(pool)
    .then(() => (down ? rollback(steps) : migrate()))
    .then(() => pool.end())
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
