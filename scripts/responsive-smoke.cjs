/**
 * Teste de fumaça de responsividade (sem dependências no repositório).
 * Pré-requisitos: API e web rodando, `npm run seed` executado e Playwright disponível
 *   (npm i -D playwright && npx playwright install chromium).
 * Uso: node scripts/responsive-smoke.cjs [http://localhost:5173]
 * Falha (exit 1) se alguma tela tiver scroll horizontal na página nos breakpoints do DESIGN_SYSTEM.
 */
const { chromium } = require('playwright');
const BASE = process.argv[2] || 'http://localhost:5173';
const WIDTHS = [375, 390, 414, 768, 1280, 1440, 1920];
const SELLER = ['/lojista', '/lojista/estoque', '/lojista/leads', '/lojista/pipeline', '/lojista/conversas', '/lojista/mais', '/lojista/equipe', '/lojista/relatorios', '/lojista/indicadores', '/lojista/radar', '/lojista/projetos', '/lojista/creditos', '/lojista/radar?tab=opportunities', '/lojista/radar?tab=alerts', '/lojista/radar?tab=analyses', '/lojista/radar?tab=stock', '/lojista/assinatura', '/lojista/configuracoes'];
const ADMIN = ['/admin', '/admin/usuarios', '/admin/lojas', '/admin/anuncios', '/admin/planos', '/admin/assinaturas', '/admin/denuncias', '/admin/creditos', '/admin/mercado', '/admin/auditoria'];
const PUBLIC = ['/entrar', '/cadastro', '/esqueci-senha', '/redefinir-senha?token=teste'];
const BUYER = ['/', '/explorar', '/descobrir', '/favoritos', '/conversas', '/perfil'];

async function login(p, email) {
  await p.goto(`${BASE}/entrar`);
  await p.fill('input[type=email]', email); await p.fill('input[type=password]', 'Demo@12345');
  await p.getByRole('button', { name: 'Entrar', exact: true }).click();
  await p.waitForURL((u) => !u.pathname.startsWith('/entrar'), { timeout: 15000 });
}

(async () => {
  const b = await chromium.launch(); let failures = 0;
  for (const [email, routes] of [[null, PUBLIC], ['dono.rio@demo.tratofeito.dev', SELLER], ['dono.rio@demo.tratofeito.dev', BUYER], ['admin@demo.tratofeito.dev', ADMIN]]) {
    const p = await (await b.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
    if (email) await login(p, email);
    for (const w of WIDTHS) {
      await p.setViewportSize({ width: w, height: 800 });
      for (const r of routes) {
        await p.goto(BASE + r); await p.waitForTimeout(600);
        const { sw, W } = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, W: window.innerWidth }));
        if (sw > W + 1) { failures++; console.error(`✗ ${w}px ${r}: scrollWidth ${sw} > ${W}`); }
      }
    }
    await p.context().close();
  }
  await b.close();
  console.log(failures ? `${failures} falha(s) de overflow horizontal` : '✓ nenhuma tela com scroll horizontal indevido');
  process.exit(failures ? 1 : 0);
})();
