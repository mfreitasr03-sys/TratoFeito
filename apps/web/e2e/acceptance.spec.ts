import { expect, test, type Browser, type Page } from '@playwright/test';

/**
 * Fase 6 (E6b) — fluxo de aceite: cadastro → contato → lead → venda.
 *
 * Usa os dados DEMO do seed (loja "Demo Motors Rio", dono `dono.rio@demo.tratofeito.dev`)
 * e cria um comprador novo e único por execução (e-mail com sufixo de timestamp), para
 * re-execuções no mesmo banco não colidirem no e-mail único.
 *
 * Nota sobre os localizadores: o `Field` do front renderiza `<label>` sem `htmlFor` e sem
 * envolver o controle, então `getByLabel` NÃO funciona nesses campos — usa-se
 * `.field:has-text("<rótulo>") input|select|textarea`. Os seletores com `aria-label`
 * (`Buscar leads`, `Buscar no pipeline`, `Mover para…`, `Conta e ambientes`) usam `getByLabel`.
 *
 * Nota sobre re-execuções no mesmo banco (M1): cada execução vende 1 veículo do pool DEMO
 * da Demo Motors Rio (10 veículos); após 10 execuções o filtro não retorna cards. Em CI o
 * banco é efêmero (migrate + seed por run); localmente, recrie o banco (migrate + seed)
 * quando o pool se esgotar.
 */

const SELLER_EMAIL = 'dono.rio@demo.tratofeito.dev';
const SELLER_PASSWORD = 'Demo@12345';

async function loginAsSeller(browser: Browser): Promise<Page> {
  const seller = await browser.newPage();
  await seller.goto('/entrar');
  await seller.locator('.field:has-text("E-mail") input').fill(SELLER_EMAIL);
  await seller.locator('.field:has-text("Senha") input').fill(SELLER_PASSWORD);
  await seller.getByRole('button', { name: 'Entrar', exact: true }).click();
  await expect(seller.getByLabel('Conta e ambientes')).toBeVisible();
  return seller;
}

test('fluxo de aceite: cadastro → contato → lead → venda', async ({ browser }) => {
  const suffix = Date.now().toString(36);
  const buyerName = `Comprador E2E ${suffix}`;
  const buyerEmail = `e2e-${suffix}@example.com`;
  const message = `Olá! Tenho interesse (E2E ${suffix}). Podemos conversar?`;

  // 1 — Cadastro de um comprador novo.
  const buyer = await browser.newPage();
  await test.step('cadastro', async () => {
    await buyer.goto('/cadastro');
    await buyer.locator('.field:has-text("Nome completo") input').fill(buyerName);
    await buyer.locator('.field:has-text("E-mail") input').fill(buyerEmail);
    await buyer.locator('.field:has-text("Senha") input').fill('E2e@12345');
    await buyer.locator('.field:has-text("Telefone (opcional)") input').fill('(11) 90000-1111');
    await buyer.locator('label.check input[type="checkbox"]').check();
    await buyer.getByRole('button', { name: 'Criar conta' }).click();
    await expect(buyer.getByLabel('Conta e ambientes')).toBeVisible();
    await expect(buyer).not.toHaveURL(/\/cadastro/);
  });

  // 2 — Contato: o comprador pede contato sobre um veículo da loja Demo Motors Rio.
  await test.step('contato', async () => {
    await buyer.goto('/explorar');
    await buyer.locator('.field:has-text("Loja anunciante") select').selectOption({ label: 'Demo Motors Rio' });
    // O filtro tem debounce de 400 ms e o grid mantém os dados antigos durante o refetch:
    // só clicar depois que a URL e a contagem confirmarem o filtro (10 veículos da Rio).
    await expect(buyer).toHaveURL(/storeId=/);
    await expect(buyer.locator('article.vcard')).toHaveCount(10);
    await buyer.locator('a.vcard-title').first().click();
    await expect(buyer).toHaveURL(/\/veiculo\//);
    await buyer.getByRole('button', { name: 'Solicitar contato' }).click();
    const dialog = buyer.getByRole('dialog', { name: 'Solicitar contato' });
    await expect(dialog).toBeVisible();
    await dialog.locator('.field:has-text("Mensagem") textarea').fill(message);
    await dialog.getByRole('button', { name: 'Enviar' }).click();
    await expect(buyer).toHaveURL(/\/conversas\//);
    // A mensagem aparece também na prévia da lista de conversas: restringir ao thread.
    await expect(buyer.locator('.msgs').getByText(message)).toBeVisible();
  });

  // 3 — Lead: o lojista vê o lead na lista e no pipeline (etapa "Novo lead").
  const seller = await loginAsSeller(browser);
  await test.step('lead', async () => {
    await seller.goto('/lojista/leads');
    await seller.getByLabel('Buscar leads').fill(buyerName);
    await expect(seller.getByText(buyerName).first()).toBeVisible();
    await seller.goto('/lojista/pipeline');
    await expect(seller.getByRole('listitem', { name: 'Novo lead' }).getByText(buyerName)).toBeVisible();
  });

  // 4 — Venda: o lojista move o lead para "Venda concluída" e confirma.
  await test.step('venda', async () => {
    const card = seller.locator('article.kcard', { hasText: buyerName });
    await card.getByLabel('Mover para…').selectOption('won');
    const dialog = seller.getByRole('dialog', { name: 'Concluir venda' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Confirmar venda' }).click();
    await expect(seller.getByRole('listitem', { name: 'Venda concluída' }).getByText(buyerName)).toBeVisible();
    await expect(seller.getByRole('listitem', { name: 'Novo lead' }).getByText(buyerName)).toHaveCount(0);
  });

  await buyer.close();
  await seller.close();
});

/**
 * Interface B1, fatia 1 — criar → ativar → arquivar projeto de pesquisa.
 *
 * O job e2e não define DATABASE_URL_APP, então as rotas `/research/*` reais
 * responderiam 503 (estado honesto pré-A-HOM). Para provar o fluxo da tela
 * sem workflow novo, a API research é simulada na rede do navegador com
 * estado próprio; login, sessão e casca do lojista são reais (seed DEMO).
 * A prova contra a API real pertence à trilha A-HOM/G-C.11.
 */
test('interface B1 fatia 1: criar → ativar → arquivar projeto (API research simulada)', async ({ browser }) => {
  const seller = await loginAsSeller(browser);
  const suffix = Date.now().toString(36);
  const name = `Projeto E2E ${suffix}`;
  let project: Record<string, unknown> | null = null;
  const now = new Date().toISOString();
  const base = {
    id: 'e2e-proj-1',
    storeId: 'e2e-store',
    name,
    description: null,
    createdBy: 'e2e-user',
    createdAt: now,
    updatedAt: now,
  };

  await seller.route(/\/api\/research\/projects(\/.*)?(\?.*)?$/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (request.method() === 'GET' && url.pathname.endsWith('/research/projects')) {
      const items = project ? [project] : [];
      return json(200, { total: items.length, page: 1, pageSize: 20, items });
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/research/projects')) {
      project = { ...base, status: 'draft' };
      return json(201, { project });
    }
    if (request.method() === 'GET') return json(200, { project });
    if (request.method() === 'PATCH') {
      const body = request.postDataJSON() as { status?: string };
      project = { ...base, status: body.status ?? 'draft' };
      return json(200, { project });
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/archive')) {
      project = { ...base, status: 'archived' };
      return json(200, { project });
    }
    return json(404, { error: { code: 'not_found', message: 'Não encontrado' } });
  });

  await seller.goto('/lojista/projetos');
  await expect(seller.getByRole('heading', { name: 'Projetos de pesquisa' })).toBeVisible();
  await expect(seller.getByText(/Seu papel permite cadastrar e editar projetos/i)).toBeVisible();
  await seller.getByRole('button', { name: 'Novo projeto' }).first().click();
  const create = seller.getByRole('dialog', { name: 'Novo projeto de pesquisa' });
  await create.locator('.field:has-text("Nome do projeto") input').fill(name);
  await create.getByRole('button', { name: 'Cadastrar projeto' }).click();

  await expect(seller).toHaveURL(/\/lojista\/projetos\/e2e-proj-1/);
  await expect(seller.locator('.badge', { hasText: 'Rascunho' })).toBeVisible();

  await seller.getByRole('button', { name: 'Ativar projeto' }).click();
  await seller.getByRole('dialog', { name: 'Ativar projeto' })
    .getByRole('button', { name: 'Confirmar' }).click();
  await expect(seller.locator('.badge', { hasText: 'Ativo' })).toBeVisible();

  await seller.getByRole('button', { name: 'Arquivar projeto' }).click();
  await seller.getByRole('dialog', { name: 'Arquivar projeto' })
    .getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(seller.locator('.badge', { hasText: 'Arquivado' })).toBeVisible();
  await expect(seller.getByText(/somente leitura/i)).toBeVisible();

  await seller.close();
});

/**
 * Interface B1, fatia 2 — cadastrar alvo pelo catálogo e ver na lista.
 * Mesma simulação declarada da fatia 1 (sem DATABASE_URL_APP no job e2e;
 * prova contra API real pertence à trilha A-HOM/G-C.11).
 */
test('interface B1 fatia 2: cadastrar alvo e listar (API research simulada)', async ({ browser }) => {
  const seller = await loginAsSeller(browser);
  const now = new Date().toISOString();
  const project = {
    id: 'e2e-proj-1', storeId: 'e2e-store', name: 'Projeto E2E alvos',
    description: null, status: 'active', createdBy: 'e2e-user',
    createdAt: now, updatedAt: now,
  };
  let target: Record<string, unknown> | null = null;
  await seller.route(/\/api\/radar\/catalog(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      brands: [{
        brand: 'Volkswagen', brandKey: 'volkswagen', category: 'car',
        models: [{ model: 'T-Cross', modelKey: 't-cross', listings: 10 }],
      }],
    }),
  }));
  await seller.route(/\/api\/research\/projects(\/.*)?(\?.*)?$/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/targets') && request.method() === 'GET') {
      const items = target ? [target] : [];
      return json(200, { total: items.length, page: 1, pageSize: 20, items });
    }
    if (url.pathname.endsWith('/targets') && request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      target = {
        id: 'e2e-alvo-1', storeId: 'e2e-store', projectId: project.id,
        brand: 'Volkswagen', model: 'T-Cross', extra: {},
        createdBy: 'e2e-user', createdAt: now, updatedAt: now, ...body,
      };
      return json(201, { target });
    }
    if (url.pathname.includes('/targets/') && request.method() === 'GET') {
      return json(200, { target });
    }
    if (request.method() === 'GET') return json(200, { project });
    return json(404, { error: { code: 'not_found', message: 'Não encontrado' } });
  });

  await seller.goto('/lojista/projetos/e2e-proj-1/alvos');
  await expect(seller.getByRole('heading', { name: /Alvos de Projeto E2E alvos/ })).toBeVisible();
  await seller.getByRole('link', { name: 'Novo alvo' }).click();
  await seller.getByLabel('Nome do alvo').fill('SUVs flex E2E');
  await seller.getByLabel('Marca', { exact: true }).selectOption('volkswagen');
  await seller.getByLabel('Modelo', { exact: true }).selectOption('t-cross');
  await seller.getByLabel('Cidade').fill('São Paulo');
  await seller.getByRole('button', { name: 'Cadastrar alvo' }).click();

  await expect(seller).toHaveURL(/\/alvos\/e2e-alvo-1/);
  await expect(seller.getByRole('heading', { name: 'SUVs flex E2E' })).toBeVisible();
  await seller.getByRole('link', { name: /Alvos do projeto/ }).click();
  await expect(seller.getByRole('link', { name: 'SUVs flex E2E' })).toBeVisible();
  await seller.close();
});

/**
 * Interface B1, fatia 3 — cadastrar agente com ferramenta do catálogo e
 * ativar. Mesma simulação declarada das fatias 1–2 (sem DATABASE_URL_APP
 * no job e2e; prova contra API real pertence à trilha A-HOM/G-C.11).
 */
test('interface B1 fatia 3: cadastrar agente do catálogo e ativar (API research simulada)', async ({ browser }) => {
  const seller = await loginAsSeller(browser);
  const now = new Date().toISOString();
  const project = {
    id: 'e2e-proj-1', storeId: 'e2e-store', name: 'Projeto E2E agentes',
    description: null, status: 'active', createdBy: 'e2e-user',
    createdAt: now, updatedAt: now,
  };
  const toolNames = [
    'radar.indicator', 'radar.compare', 'radar.deep_analysis', 'inventory.read',
    'leads.read', 'leads.classify', 'chat.assist_read', 'credits.read',
  ];
  let agent: Record<string, unknown> | null = null;
  await seller.route(/\/api\/research\/agent-tools(\?.*)?$/, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ items: toolNames.map((name) => ({ name, mode: 'catalog_only' })) }),
  }));
  await seller.route(/\/api\/research\/projects(\/.*)?(\?.*)?$/, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/agents') && request.method() === 'GET') {
      const items = agent ? [agent] : [];
      return json(200, { total: items.length, page: 1, pageSize: 20, items });
    }
    if (url.pathname.endsWith('/agents') && request.method() === 'POST') {
      const body = request.postDataJSON() as Record<string, unknown>;
      agent = {
        id: 'e2e-agente-1', storeId: 'e2e-store', projectId: project.id,
        type: 'research', status: 'draft',
        createdBy: 'e2e-user', createdAt: now, updatedAt: now, ...body,
      };
      return json(201, { agent });
    }
    if (url.pathname.endsWith('/resume') && request.method() === 'POST') {
      agent = { ...(agent as Record<string, unknown>), status: 'active' };
      return json(200, { agent });
    }
    if (url.pathname.includes('/agents/') && request.method() === 'GET') {
      return json(200, { agent });
    }
    if (request.method() === 'GET') return json(200, { project });
    return json(404, { error: { code: 'not_found', message: 'Não encontrado' } });
  });

  await seller.goto('/lojista/projetos/e2e-proj-1/agentes');
  await expect(seller.getByRole('heading', { name: /Agentes de pesquisa de Projeto E2E agentes/ })).toBeVisible();
  await expect(seller.getByText(/Somente catálogo — sem execução nesta etapa/).first()).toBeVisible();
  await seller.getByRole('link', { name: 'Novo agente de pesquisa' }).click();
  await seller.getByLabel('Objetivo').fill('Registrar intenção de acompanhar indicadores E2E');
  await seller.getByLabel('Indicadores do Radar').check();
  await seller.getByRole('button', { name: 'Cadastrar agente de pesquisa' }).click();

  await expect(seller).toHaveURL(/\/agentes\/e2e-agente-1/);
  await expect(seller.locator('.badge', { hasText: 'Rascunho' })).toBeVisible();
  await seller.getByRole('button', { name: 'Ativar agente' }).click();
  await seller.getByRole('dialog', { name: 'Ativar agente de pesquisa' })
    .getByRole('button', { name: 'Ativar', exact: true }).click();
  await expect(seller.locator('.badge', { hasText: 'Ativo' })).toBeVisible();
  await seller.close();
});

/**
 * Interface B1, fatia 4 — projeto → alvo → agente → pedido → anotação.
 * Mesma simulação declarada das fatias 1–3 (sem DATABASE_URL_APP no job
 * e2e; prova contra API real pertence à trilha A-HOM/G-C.11).
 */
test('interface B1 fatia 4: projeto → alvo → agente → pedido → anotação (API research simulada)', async ({ browser }) => {
  const seller = await loginAsSeller(browser);
  const now = new Date().toISOString();
  const project = {
    id: 'e2e-proj-4', storeId: 'e2e-store', name: 'Projeto E2E pedidos',
    description: null, status: 'active', createdBy: 'e2e-user',
    createdAt: now, updatedAt: now,
  };
  const target = {
    id: 'e2e-alvo-4', storeId: 'e2e-store', projectId: project.id, name: 'Compass E2E',
    category: 'car', brandKey: 'jeep', modelKey: 'compass', brand: 'Jeep', model: 'Compass',
    versionKey: null, modelYearMin: 2022, modelYearMax: null, priceMinCents: null,
    priceMaxCents: null, mileageMin: null, mileageMax: null, fuel: 'flex',
    transmission: 'automatic', state: 'SP', city: 'São Paulo', sellerType: null,
    features: [], enabled: true, extra: {}, createdBy: 'e2e-user',
    createdAt: now, updatedAt: now,
  };
  const agent = {
    id: 'e2e-agente-4', storeId: 'e2e-store', projectId: project.id, type: 'research',
    status: 'active', objective: 'Registrar intenção E2E', tools: ['radar.indicator'],
    limits: {}, createdBy: 'e2e-user', createdAt: now, updatedAt: now,
  };
  let request: Record<string, unknown> | null = null;
  const annotations: Record<string, unknown>[] = [];
  await seller.route(/\/api\/research\/projects(\/.*)?(\?.*)?$/, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/targets') && req.method() === 'GET') {
      return json(200, { total: 1, page: 1, pageSize: 100, items: [target] });
    }
    if (url.pathname.endsWith('/annotations') && req.method() === 'GET') {
      return json(200, { total: annotations.length, page: 1, pageSize: 20, items: annotations });
    }
    if (url.pathname.endsWith('/annotations') && req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>;
      const annotation = {
        id: 'e2e-nota-4', storeId: 'e2e-store', projectId: project.id, agentId: agent.id,
        requestId: 'e2e-pedido-4', source: 'manual', payload: { text: body.text },
        createdBy: 'e2e-user', createdAt: now, kind: body.kind,
      };
      annotations.unshift(annotation);
      return json(201, { annotation });
    }
    if (url.pathname.endsWith('/requests') && req.method() === 'GET') {
      const items = request ? [request] : [];
      return json(200, { total: items.length, page: 1, pageSize: 20, items });
    }
    if (url.pathname.endsWith('/requests') && req.method() === 'POST') {
      const body = req.postDataJSON() as Record<string, unknown>;
      request = {
        id: 'e2e-pedido-4', storeId: 'e2e-store', projectId: project.id, agentId: agent.id,
        status: 'requested', trigger: 'manual',
        targetSnapshot: [{
          targetId: target.id, name: target.name, enabled: true, category: 'car',
          brandKey: 'jeep', modelKey: 'compass', versionKey: null, modelYearMin: 2022,
          modelYearMax: null, priceMinCents: null, priceMaxCents: null, mileageMin: null,
          mileageMax: null, fuel: 'flex', transmission: 'automatic', state: 'SP',
          city: 'São Paulo', sellerType: null, features: [],
        }],
        requestedBy: 'e2e-user', createdAt: now, updatedAt: now, ...body,
      };
      return json(201, { request });
    }
    if (url.pathname.includes('/requests/') && req.method() === 'GET') {
      return json(200, { request });
    }
    if (url.pathname.includes('/agents/') && req.method() === 'GET') {
      return json(200, { agent });
    }
    if (req.method() === 'GET') return json(200, { project });
    return json(404, { error: { code: 'not_found', message: 'Não encontrado' } });
  });

  await seller.goto('/lojista/projetos/e2e-proj-4/agentes/e2e-agente-4/pedidos');
  await expect(seller.getByRole('heading', { name: /Pedidos de Projeto E2E pedidos/ })).toBeVisible();
  await seller.getByRole('link', { name: 'Novo pedido manual' }).click();
  await expect(seller.getByText(/nada é executado nesta etapa/i).first()).toBeVisible();
  await seller.getByLabel('Referência do passo 1').selectOption('target:e2e-alvo-4');
  await seller.getByRole('button', { name: 'Registrar pedido manual' }).click();

  await expect(seller).toHaveURL(/\/pedidos\/e2e-pedido-4/);
  await expect(seller.locator('.badge', { hasText: 'Registrado (aguardando)' })).toBeVisible();
  await expect(seller.getByText('Referência: Alvo: Compass E2E')).toBeVisible();
  await seller.getByLabel('Texto da nota').fill('Contexto E2E para revisão');
  await seller.getByRole('button', { name: 'Registrar anotação' }).click();
  await expect(seller.getByText('Contexto E2E para revisão')).toBeVisible();
  await seller.close();
});
