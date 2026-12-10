import { expect, test, type Page } from '@playwright/test';

/* Rich text and Mermaid diagrams in the wiki editor (ported from Arch). */

const source = (page: Page) => page.locator('.cm-content').innerText();

/** Opens the home page's editor with this Markdown, in Markdown mode. */
async function open(page: Page, markdown: string) {
  await page.goto('/wiki/group-1/edit/home');
  await expect(page.locator('.cm-editor')).toBeVisible();
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.insertText(markdown);
}
const toRich = async (page: Page) => {
  await page.locator('#wk-mode').getByRole('button', { name: 'Rich text' }).click();
  await expect(page.locator('.rich-ed')).toBeVisible();
};
/** The Markdown rich text wrote, once it has reached the source. */
const markdown = async (page: Page) => {
  await page.locator('#wk-mode').getByRole('button', { name: 'Markdown' }).click();
  await expect(page.locator('.cm-editor')).toBeVisible();
  return source(page);
};

test('Markdown is the default, and the choice of rich text is remembered', async ({ page }) => {
  await page.goto('/wiki/group-1/edit/home');
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator('#wk-mode button[aria-pressed="true"]')).toHaveText('Markdown');
  await toRich(page);
  await expect(page.locator('.rich-ed h1')).toHaveText('Engineering handbook');
  // Rich text has Write and Changes only.
  await expect(page.getByRole('button', { name: 'Split' })).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.rich-ed')).toBeVisible();
  await expect(page.locator('#wk-mode button[aria-pressed="true"]')).toHaveText('Rich text');
  // Opening rich text and leaving changes nothing.
  await expect(page.locator('#wk-status')).toHaveText('No changes');
});

test('rich text edits only the blocks you change', async ({ page }) => {
  await open(page, '# Title\n\n* starred   bullet\n\nA paragraph.\n');
  await toRich(page);
  await page.locator('.rich-ed p', { hasText: 'A paragraph.' }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' More **bold**');
  await expect.poll(() => markdown(page)).toContain('A paragraph. More **bold**');
  // The list that wasn't touched keeps its own style.
  expect(await source(page)).toContain('* starred   bullet');
});

test('callouts, tables, links and math in rich text', async ({ page }) => {
  await open(page, '> [!NOTE]\n> Freeze on Fridays.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nArea $`\\pi r^2`$ and [docs](https://example.com/docs).\n\n$$\na^2\n$$\n');
  await toRich(page);
  await expect(page.locator('.rich-ed .alert-note')).toContainText('Freeze on Fridays.');
  await expect(page.locator('.rich-ed .rich-math math')).toHaveCount(1);
  await expect(page.locator('.rich-ed .rich-math-block math')).toHaveCount(1);
  // The callout's kind is a menu.
  await page.locator('.rich-ed .alert-t select').selectOption('warning');
  // The table bar adds a row.
  await page.locator('.rich-ed td', { hasText: '2' }).click();
  await expect(page.locator('.rich-table-bar')).toBeVisible();
  await page.locator('.rich-table-bar [data-op="rowBelow"]').click();
  await page.keyboard.type('3');
  // The link popover.
  await page.locator('.rich-ed a', { hasText: 'docs' }).click();
  await expect(page.locator('.rich-link-pop')).toContainText('example.com/docs');
  const md = await markdown(page);
  expect(md).toContain('> [!WARNING]\n> Freeze on Fridays.');
  expect(md).toContain('| 3 |');
  expect(md).toContain('Area $`\\pi r^2`$');
  expect(md).toContain('$$\na^2\n$$');
});

test('diagram templates, live drawing and click to edit', async ({ page }) => {
  await open(page, 'Intro\n');
  await toRich(page);
  await page.locator('.rich-ed p').last().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/sequence');
  // The / list draws the highlighted template.
  await expect(page.locator('.rich-suggest-prev svg')).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press('Enter');
  // A new diagram opens with its code beside the drawing.
  const block = page.locator('.rich-ed .rich-mermaid');
  await expect(block).toHaveClass(/editing/);
  await expect(block.locator('.rich-dg-kind')).toHaveText('Sequence diagram · Mermaid');
  await expect(block.locator('.rich-diagram svg')).toBeVisible({ timeout: 15_000 });
  // A broken line is explained and the last good drawing stays.
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('\n  Orders->>Kafka retry');
  await expect(block.locator('.diagram-err')).toContainText('a message needs “:” before its text', { timeout: 15_000 });
  await expect(block.locator('.diagram[data-state="stale"]')).toBeVisible();
  for (let i = 0; i < '\n  Orders->>Kafka retry'.length; i++) await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  await expect(block).not.toHaveClass(/editing/);
  // Click a participant: the bar renames it in the code.
  await page.waitForTimeout(600);
  await block.locator('.rich-diagram text.actor', { hasText: 'Orders' }).first().click();
  const bar = page.locator('.dg-bar');
  await expect(bar).toBeVisible();
  await bar.locator('.dg-text').fill('Order service');
  await bar.getByRole('button', { name: 'OK' }).click();
  await expect.poll(() => markdown(page)).toContain('participant Orders as Order service');
});

test('the reader names the diagram and explains a broken one', async ({ page }) => {
  await open(page, '```mermaid\nflowchart LR\n  A --> B\n```\n\n```mermaid\nsequenceDiagram\n  A->>B hello\n```\n');
  const prev = page.locator('#wk-prev-md');
  await expect(prev.locator('.diagram svg').first()).toBeVisible({ timeout: 15_000 });
  await expect(prev.locator('.diagram .code-h').first()).toContainText('Flowchart');
  await expect(prev.locator('.diagram-err')).toContainText('Line 2: a message needs “:” before its text, like “A->>B: hello”', { timeout: 15_000 });
  await prev.locator('.diagram').first().getByRole('button', { name: 'Code' }).click();
  await expect(prev.locator('.diagram').first().locator('pre')).toBeVisible();
});
