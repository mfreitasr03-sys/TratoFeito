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
