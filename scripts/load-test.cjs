#!/usr/bin/env node
/**
 * Fase 6 (E6c) — teste de carga (fumaça) da API com autocannon.
 *
 *   npm run test:load
 *
 * Contra API em ambiente efêmero (dev + PostgreSQL + migrate + seed DEMO), o mesmo
 * padrão dos jobs `responsive`/`e2e` do CI. NUNCA contra produção nem banco real:
 * o script aborta se LOAD_BASE_URL não for localhost, salvo LOAD_ALLOW_REMOTE=1.
 *
 * Patamares (definidos ANTES de rodar; ver docs/TEST_STRATEGY.md e o plano da E6c em
 * hidden_files/E6c-plano.md da meta): o script impõe todos e sai com código 1 se
 * qualquer um for violado. Isto é uma guarda de regressão (smoke), NÃO uma aferição
 * de capacidade de produção: 1 instância dev (tsx) + PG local, hardware compartilhado.
 *
 * Cenários:
 *   S1 feed        GET  /api/market/feed?mode=feed&limit=20        20 conexões
 *   S2 busca       GET  /api/market/vehicles?limit=20              20 conexões
 *   S3 contato     POST /api/market/vehicles/:id/contact           5 conexões (escrita)
 *   S4 crm-leads   GET  /api/crm/leads                             10 conexões
 * Duração por cenário: LOAD_DURATION_S (padrão 30; o CI usa 15).
 *
 * Setup (fora da medição): health check, login do lojista demo, registro de um
 * comprador novo e único por execução e listagem dos veículos do seed (alvos do S3,
 * rotacionados; cada contato cria um lead/conversa novo).
 */

const autocannon = require('autocannon');

const BASE = (process.env.LOAD_BASE_URL ?? 'http://localhost:4000').replace(/\/$/, '');
const DURATION_S = Number(process.env.LOAD_DURATION_S ?? 30);
const SELLER_EMAIL = 'dono.rio@demo.tratofeito.dev';
const SELLER_PASSWORD = 'Demo@12345'; // Senha DEMO pública do seed (README/DEPLOYMENT); nunca usar fora do ambiente efêmero.

if (!Number.isFinite(DURATION_S) || DURATION_S <= 0) {
  console.error(`LOAD_DURATION_S inválido: ${process.env.LOAD_DURATION_S}`);
  process.exit(2);
}

const u = new URL(BASE);
if (!['localhost', '127.0.0.1', '::1'].includes(u.hostname) && process.env.LOAD_ALLOW_REMOTE !== '1') {
  console.error(
    `load-test abortado: LOAD_BASE_URL (${BASE}) não é localhost. ` +
      'Testes de carga só rodam contra ambiente efêmero local (defina LOAD_ALLOW_REMOTE=1 se souber o que faz).',
  );
  process.exit(2);
}

// Patamares — definidos antes de rodar (E6c). p95/p99 em ms; erros incluem non-2xx e timeouts.
// O p95 é imposto pela porta p97,5 do autocannon (ver check(): conservadora).
const THRESHOLDS = {
  S1: { name: 'S1 feed', p95: 800, p99: 2000, maxErrorRate: 0.01, minRps: 30 },
  S2: { name: 'S2 busca', p95: 800, p99: 2000, maxErrorRate: 0.01, minRps: 30 },
  S3: { name: 'S3 contato', p95: 1500, p99: 3000, maxErrorRate: 0.01, minRps: 2 },
  S4: { name: 'S4 crm-leads', p95: 800, p99: 2000, maxErrorRate: 0.01, minRps: 15 },
};

async function json(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    // Corpo não-JSON (ex.: 204): segue com null.
  }
  return { status: res.status, data, text };
}

function runAutocannon(opts) {
  return new Promise((resolve, reject) => {
    autocannon(opts, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

function check(name, result, t) {
  const total = result.requests.total || 0;
  const errors = (result.errors || 0) + (result.non2xx || 0) + (result.timeouts || 0);
  const errorRate = total > 0 ? errors / total : 1;
  // O autocannon não emite p95: usa-se p97,5 como porta conservadora do patamar p95
  // (p97,5 >= p95 sempre; se p97,5 < patamar, p95 < patamar necessariamente).
  const p95gate = result.latency.p97_5 ?? Number.NaN;
  const p99 = result.latency.p99 ?? Number.NaN;
  const rps = result.requests.average ?? 0;
  const failures = [];
  if (!(p95gate < t.p95)) failures.push(`p97,5 ${p95gate} ms >= patamar p95 de ${t.p95} ms`);
  if (!(p99 < t.p99)) failures.push(`p99 ${p99} ms >= ${t.p99} ms`);
  if (!(errorRate < t.maxErrorRate)) {
    failures.push(`erros ${(errorRate * 100).toFixed(2)}% (${errors}/${total}) >= ${(t.maxErrorRate * 100).toFixed(0)}%`);
  }
  if (!(rps >= t.minRps)) failures.push(`vazão ${rps.toFixed(1)} req/s < ${t.minRps} req/s`);
  console.log(
    `${name}: req=${total} rps=${rps.toFixed(1)} p50=${result.latency.p50} ms p97,5=${p95gate} ms ` +
      `p99=${p99} ms erros=${errors} (${(errorRate * 100).toFixed(2)}%) ` +
      `-> ${failures.length === 0 ? 'PASS' : `FAIL (${failures.join('; ')})`}`,
  );
  return failures;
}

async function main() {
  console.log(`Alvo: ${BASE} · duração por cenário: ${DURATION_S}s · autocannon ${require('autocannon/package.json').version}`);

  // --- Setup (fora da medição) ---
  const health = await json('GET', '/api/health');
  if (health.status !== 200) throw new Error(`health check falhou (HTTP ${health.status})`);

  const seller = await json('POST', '/api/auth/login', { email: SELLER_EMAIL, password: SELLER_PASSWORD });
  if (seller.status !== 200 || !seller.data?.accessToken) {
    throw new Error(`login do lojista demo falhou (HTTP ${seller.status}) — rode o seed DEMO antes do teste`);
  }
  const sellerToken = seller.data.accessToken;

  const suffix = Date.now().toString(36);
  const buyer = await json('POST', '/api/auth/register', {
    name: `Comprador Carga ${suffix}`,
    email: `load-${suffix}@example.com`,
    password: 'Load@12345',
    acceptTerms: true,
  });
  if (buyer.status !== 201 || !buyer.data?.accessToken) {
    throw new Error(`registro do comprador de carga falhou (HTTP ${buyer.status}): ${buyer.text.slice(0, 200)}`);
  }
  const buyerToken = buyer.data.accessToken;

  const vehicles = await json('GET', '/api/market/vehicles?limit=50');
  // A busca devolve { total, page, pageSize, items: [...] }.
  const vehicleIds = (Array.isArray(vehicles.data?.items) ? vehicles.data.items : []).map((v) => v.id).filter(Boolean);
  if (vehicleIds.length === 0) throw new Error('nenhum veículo no seed — rode o seed DEMO antes do teste');

  // O CRM exige o header X-Store-Id (requireStore): usa a loja demo do lojista.
  const stores = await json('GET', '/api/market/stores');
  const rio = (Array.isArray(stores.data?.stores) ? stores.data.stores : []).find((s) => s.slug === 'demo-motors-rio');
  if (!rio?.id) throw new Error('loja demo-motors-rio não encontrada no seed — rode o seed DEMO antes do teste');
  console.log(`Setup OK: ${vehicleIds.length} veículos no seed; comprador load-${suffix}@example.com; loja ${rio.id}`);

  const authHeader = (token) => ({ Authorization: `Bearer ${token}` });
  const failures = [];

  // S1 — feed (leitura, sem auth).
  failures.push(
    ...check(
      THRESHOLDS.S1.name,
      await runAutocannon({
        url: `${BASE}/api/market/feed?mode=feed&limit=20`,
        connections: 20,
        duration: DURATION_S,
      }),
      THRESHOLDS.S1,
    ),
  );

  // S2 — busca (leitura, sem auth).
  failures.push(
    ...check(
      THRESHOLDS.S2.name,
      await runAutocannon({
        url: `${BASE}/api/market/vehicles?limit=20`,
        connections: 20,
        duration: DURATION_S,
      }),
      THRESHOLDS.S2,
    ),
  );

  // S3 — contato (escrita): rotaciona o veículo e usa mensagem única por requisição.
  let i = 0;
  failures.push(
    ...check(
      THRESHOLDS.S3.name,
      await runAutocannon({
        url: `${BASE}/api/market/vehicles/${vehicleIds[0]}/contact`,
        method: 'POST',
        connections: 5,
        duration: DURATION_S,
        headers: { ...authHeader(buyerToken), 'Content-Type': 'application/json' },
        setupRequest: (req) => {
          const id = vehicleIds[i++ % vehicleIds.length];
          req.path = `/api/market/vehicles/${id}/contact`;
          req.body = JSON.stringify({ message: `Carga E6c ${suffix}-${i}: tenho interesse neste veículo.` });
          return req;
        },
      }),
      THRESHOLDS.S3,
    ),
  );

  // S4 — lista de leads do lojista (leitura autenticada; exige X-Store-Id).
  failures.push(
    ...check(
      THRESHOLDS.S4.name,
      await runAutocannon({
        url: `${BASE}/api/crm/leads`,
        connections: 10,
        duration: DURATION_S,
        headers: { ...authHeader(sellerToken), 'X-Store-Id': rio.id },
      }),
      THRESHOLDS.S4,
    ),
  );

  console.log(`\nPatamares: ${failures.length === 0 ? 'TODOS ATENDIDOS' : `${failures.length} VIOLAÇÃO(ÕES)`}`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`load-test: ${e.message}`);
  process.exit(2);
});
