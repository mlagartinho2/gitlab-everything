import { expect, test, type Page } from '@playwright/test';

const source = (page: Page) => page.locator('.cm-content').innerText();
/** Waits for the suggestion list, then accepts the first item (the editor ignores keys for a moment after it opens). */
async function accept(page: Page, contains?: string) {
  const list = page.locator('.cm-tooltip-autocomplete');
  if (contains) await expect(list).toContainText(contains); else await expect(list.locator('li').first()).toBeVisible();
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
}

test('read, edit and save a wiki page', async ({ page }) => {
  await page.goto('/g/1/wiki');
  await page.locator('tr.click', { hasText: 'Engineering handbook' }).first().click();
  await expect(page.locator('h1.pt')).toHaveText('Engineering handbook');
  const box = await page.locator('.wk').boundingBox();
  expect(box?.width).toBe(page.viewportSize()?.width);

  await page.locator('#wk-tree .pl', { hasText: 'On-call rotation' }).click();
  await expect(page.locator('#wk-md table tr')).toHaveCount(4);

  await page.locator('#wk-tree .pl', { hasText: 'Engineering handbook' }).click();
  await page.locator('#wk-md a.wl', { hasText: 'Release process' }).click();
  await expect(page.locator('h1.pt')).toHaveText('Release process');

  await page.getByRole('button', { name: /^Edit/ }).click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('#wk-edit')).toHaveClass(/v-split/);
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');

  // Slash menu and table editing
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/tab');
  await accept(page, 'Table');
  for (const cell of ['Owner', 'Due', 'Status', 'Ana']) {
    await page.keyboard.type(cell);
    await page.keyboard.press('Tab');
  }
  await expect.poll(() => source(page)).toContain('| Ana');
  await expect(page.locator('#wk-tctx')).toBeVisible();
  await page.locator('[data-top="colRight"]').click();
  await expect.poll(async () => (await source(page)).split('\n').find((l) => l.includes('| Owner'))?.split('|').length).toBe(6);

  // Page links, mentions and formatting
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Read the [[on-c');
  await accept(page, 'On-call rotation');
  await page.keyboard.type(' and ping @');
  await accept(page);
  await page.keyboard.type('about ');
  await page.keyboard.press('ControlOrMeta+b');
  await page.keyboard.type('freezes');
  await expect.poll(() => source(page)).toContain('[On-call rotation](on-call-rotation) and ping @');
  await expect.poll(() => source(page)).toContain('**freezes**');

  // Task lists continue on Enter
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('- [ ] first task');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second task');
  await expect.poll(() => source(page)).toContain('- [ ] second task');

  // Diagram, math and code in the preview
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/flow');
  await accept(page, 'Flowchart');
  await expect(page.locator('#wk-prev-md .mermaid-box svg')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Energy is $`E=mc^2`$.');
  await expect(page.locator('#wk-prev-md math')).toHaveCount(1);

  // Find and replace
  await page.keyboard.press('ControlOrMeta+f');
  await page.locator('.cm-search input[name=search]').fill('task');
  await page.locator('.cm-search input[name=replace]').fill('item');
  await page.locator('.cm-search button[name=replaceAll]').click();
  await expect.poll(() => source(page)).toContain('- [ ] second item');
  await page.keyboard.press('Escape');

  // Review changes, then save
  await page.locator('.seg button', { hasText: 'Changes' }).click();
  await expect(page.locator('.diff .add').first()).toBeVisible();
  await expect(page.locator('#wk-status')).toContainText('draft kept');
  await page.locator('#wk-save').click();
  await expect(page.locator('#wk-md')).toContainText('freezes');
  await expect(page.locator('#wk-md input.task')).toHaveCount(2);

  // Ticking a task in the reader saves the page
  await page.locator('#wk-md input.task').first().click();
  await expect(page.locator('.toast')).toContainText('saved');
  await expect(page.locator('#wk-md li.task.done')).toHaveCount(1);
});

test('create from a template, then delete', async ({ page }) => {
  await page.goto('/wiki/group-1/new');
  await page.locator('.tpl', { hasText: 'Runbook' }).click();
  await page.locator('#wk-title').fill('runbooks/Database failover');
  await expect(page.locator('#wk-slugline')).toContainText('runbooks/Database-failover');
  await page.locator('#wk-save').click();
  await expect(page.locator('h1.pt')).toHaveText('Database failover');
  await expect(page.locator('#wk-md nav.toc a')).toHaveCount(5);
  await expect(page.locator('#wk-md .alert-important')).toHaveCount(1);
  await expect(page.locator('#wk-tree .pnode.dir')).toHaveCount(1);

  await page.locator('#wk-del').click();
  await page.locator('#wk-del').click();
  await expect(page.locator('.toast')).toContainText('Deleted');
  await expect(page.locator('#wk-tree .pnode.dir')).toHaveCount(0);
});

test('warns before leaving with unsaved changes', async ({ page }) => {
  await page.goto('/wiki/group-1/edit/home');
  await page.locator('.cm-content').click();
  await page.keyboard.type('typed ');
  await page.getByRole('button', { name: 'Close editor' }).click();
  await expect(page.locator('#wk-banner')).toContainText('unsaved changes');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.locator('h1.pt')).toHaveText('Engineering handbook');
});

test('offers to restore a draft kept in the browser', async ({ page }) => {
  await page.goto('/wiki/group-1/edit/home');
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n\nDraft line kept across reloads');
  await expect(page.locator('#wk-status')).toContainText('draft kept');
  await page.reload();
  await expect(page.locator('#wk-banner')).toContainText('unsaved draft');
  await page.getByRole('button', { name: 'Restore draft' }).click();
  await expect(page.locator('#wk-banner')).toHaveCount(0);
  expect(await source(page)).toContain('Draft line kept across reloads');
  await expect(page.locator('#wk-status')).toContainText('Unsaved changes');
});

/** Makes the demo page list slow (like a large wiki on a real GitLab) and adds generated pages. */
async function slowWikiList(page: Page, listDelayMs = 8000, extraPages = 2000, persistLists = false) {
  await page.addInitScript((s) => localStorage.setItem('gle-demo-wiki', JSON.stringify(s)), { listDelayMs, extraPages, persistLists });
}

test('opens a page before the page list arrives', async ({ page }) => {
  await slowWikiList(page);
  await page.goto('/wiki/group-1/page/release-process');
  await expect(page.locator('h1.pt')).toHaveText('Release process', { timeout: 4000 });
  await expect(page.locator('#wk-tree-loading')).toBeVisible();

  // Links are not marked as missing while the list is unknown, and they still open.
  await page.goto('/wiki/group-1/page/home');
  await expect(page.locator('h1.pt')).toHaveText('Engineering handbook', { timeout: 4000 });
  await expect(page.locator('#wk-md a.wl.broken')).toHaveCount(0);
  await page.locator('#wk-md a.wl', { hasText: 'On-call rotation' }).click();
  await expect(page.locator('h1.pt')).toHaveText('On-call rotation', { timeout: 4000 });

  // Then the tree fills in, including the generated pages.
  await expect(page.locator('#wk-tree .pl', { hasText: 'Release process' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#wk-tree-loading')).toHaveCount(0);
  await expect(page.locator('#wk-tree .pnode.dir', { hasText: 'library' })).toBeVisible();
});

test('opens the start page of a wiki without waiting for the list', async ({ page }) => {
  await slowWikiList(page);
  await page.goto('/wiki/group-1');
  await expect(page).toHaveURL(/\/wiki\/group-1\/page\/home$/);
  await expect(page.locator('h1.pt')).toHaveText('Engineering handbook', { timeout: 4000 });
});

test('the editor opens and suggests pages once the list arrives', async ({ page }) => {
  await slowWikiList(page, 5000, 0);
  await page.goto('/wiki/group-1/edit/home');
  await expect(page.locator('.cm-editor')).toBeVisible({ timeout: 4000 });
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n[[');
  await expect(page.locator('.cm-tooltip-autocomplete')).toContainText('Loading pages');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(5500);
  await page.keyboard.type('Rel');
  await expect(page.locator('.cm-tooltip-autocomplete')).toContainText('Release process');
});

test('shows the page list from the last visit at once, then updates it', async ({ page }) => {
  await slowWikiList(page, 4000, 300, true);
  await page.goto('/wiki/group-1/page/home');
  await expect(page.locator('#wk-tree-loading')).toBeVisible();
  await expect(page.locator('#wk-tree .pl', { hasText: 'Release process' })).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(300); // the list is written to IndexedDB after it arrives

  await page.reload();
  await expect(page.locator('#wk-tree .pl', { hasText: 'Release process' })).toBeVisible({ timeout: 2000 });
  await expect(page.locator('#wk-tree-stored')).toContainText('Page list from');
  await expect(page.locator('#wk-tree-loading')).toHaveCount(0);
  await expect(page.locator('#wk-tree-stored')).toHaveCount(0, { timeout: 10_000 });
});

test('the wiki directory loads page lists as wikis scroll into view', async ({ page }) => {
  await slowWikiList(page, 1500, 600);
  await page.goto('/g/1/wiki');
  await expect(page.locator('tr.click', { hasText: 'Engineering handbook' }).first()).toBeVisible({ timeout: 8000 });
  await expect(page.locator('tr.grp', { hasText: 'Not loaded yet' }).first()).toBeAttached();

  // A large wiki shows its first pages, then all of them on request.
  await expect(page.getByRole('button', { name: 'Show all 604 pages' })).toBeVisible();
  await page.getByRole('button', { name: 'Show all 604 pages' }).click();
  await expect(page.locator('tr.click', { hasText: 'area 6 topic 100' })).toBeVisible();

  // Filtering says which wikis are not loaded yet, and can load them all.
  await page.getByPlaceholder('Filter pages').fill('runbook');
  await expect(page.locator('#wk-dir-unloaded')).toBeVisible();
  await page.getByRole('button', { name: 'Load and search all wikis' }).click();
  await expect(page.locator('#wk-dir-unloaded')).toHaveCount(0, { timeout: 20_000 });
});

test('the page list of a large wiki draws only the rows in view', async ({ page }) => {
  await slowWikiList(page, 0, 2000);
  await page.goto('/wiki/group-1/page/home');
  await expect(page.locator('#wk-tree .pl', { hasText: 'Release process' })).toBeVisible();
  await page.locator('#wk-pq').fill('topic');
  await expect(page.locator('#wk-tree [data-rows]')).toBeAttached();
  expect(Number(await page.locator('#wk-tree [data-rows]').getAttribute('data-rows'))).toBeGreaterThan(2000);
  expect(await page.locator('#wk-tree .pnode').count()).toBeLessThan(200);
  // Folders and pages sort by name, so area 9 comes last.
  await page.locator('.wk-nav').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(page.locator('#wk-tree .pl', { hasText: 'area 9 topic 99' })).toBeVisible();
});
