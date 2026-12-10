import { describe, expect, it } from 'vitest';
import { checkMarkdown } from './checks';
import { lineDiff } from './diff';
import { resolveWiki } from './paths';
import { applyPageChange, buildPageTree, flattenVisible } from './tree';
import { applyTableOp, stepCell, tableAt, tableText, tsvToTable } from './tables';

const doc = (s: string) => { const l = s.split('\n'); return { get: (n: number) => l[n], last: l.length - 1 }; };

describe('tables', () => {
  const d = doc('intro\n| a | b |\n| --- | --- |\n| 1 | 2 |\nafter');
  it('finds the table around a line', () => {
    const t = tableAt(d.get, d.last, 3)!;
    expect([t.s, t.e, t.ncol, t.rows]).toEqual([1, 3, 2, [['a', 'b'], ['1', '2']]]);
    expect(tableAt(d.get, d.last, 0)).toBeNull();
  });
  it('adds columns, aligns and formats', () => {
    const t = tableAt(d.get, d.last, 3)!;
    expect(applyTableOp(t, 'colRight', 1, 0)).toEqual({ row: 1, col: 1 });
    applyTableOp(t, 'align', 1, 2, 'right');
    expect(tableText(t).lines).toEqual(['| a   |     |   b |', '| --- | --- | --: |', '| 1   |     |   2 |']);
  });
  it('refuses to delete the header row', () => {
    expect(typeof applyTableOp(tableAt(d.get, d.last, 1)!, 'delRow', 0, 0)).toBe('string');
  });
  it('adds a row when tabbing past the last cell', () => {
    const t = tableAt(d.get, d.last, 3)!;
    expect(stepCell(t, 1, 1, 1)).toEqual({ row: 2, col: 0 });
    expect(t.rows.length).toBe(3);
  });
  it('converts spreadsheet cells', () => {
    expect(tsvToTable('a\tb\n1\t2')).toBe('| a   | b   |\n| --- | --- |\n| 1   | 2   |');
  });
});

describe('checks', () => {
  it('flags broken links, missing alt text, heading jumps and open code blocks', () => {
    const out = checkMarkdown('# A\n### C\n[x](nope)\n![](a.png)\n```\ncode', { slugs: new Set(['home']) });
    expect(out.map((c) => c.severity + ':' + c.line)).toEqual(['warning:1', 'warning:2', 'warning:3', 'error:4']);
  });
  it('does not report missing pages while the page list is loading', () => {
    expect(checkMarkdown('[x](nope)', { slugs: null })).toEqual([]);
  });
});

describe('diff', () => {
  it('shows added and removed lines', () => {
    const d2 = lineDiff('a\nb\nc', 'a\nB\nc\nd');
    expect(d2.filter((x) => x.t !== ' ').map((x) => x.t + x.text)).toEqual(['+B', '-b', '+d']);
  });
});

describe('resolveWiki', () => {
  it('resolves relative links inside nested pages', () => {
    const ctx = { slugs: new Set(['runbooks/db', 'runbooks/cache', 'home']), curSlug: 'runbooks/db' };
    expect(resolveWiki(ctx, 'cache')).toMatchObject({ slug: 'runbooks/cache', exists: true });
    expect(resolveWiki(ctx, '/home#setup')).toMatchObject({ slug: 'home', anchor: 'setup', exists: true });
  });
  it('takes links as written while the page list is loading', () => {
    expect(resolveWiki({ slugs: null, curSlug: 'runbooks/db' }, './cache.md#top')).toEqual({ slug: 'cache', anchor: 'top', exists: null });
  });
});

describe('applyPageChange', () => {
  const pages = [{ slug: 'home', title: 'Home', format: 'markdown' }, { slug: 'old', title: 'Old', format: 'markdown' }];
  it('removes a deleted page', () => {
    expect(applyPageChange(pages, { removed: 'old' }).map((p) => p.slug)).toEqual(['home']);
  });
  it('replaces a renamed page and keeps only page metadata', () => {
    const added = { slug: 'new', title: 'New', format: 'markdown', content: 'body' };
    expect(applyPageChange(pages, { removed: 'old', added })).toEqual([pages[0], { slug: 'new', title: 'New', format: 'markdown' }]);
  });
  it('does not duplicate a page saved under the same slug', () => {
    expect(applyPageChange(pages, { removed: 'home', added: { slug: 'home', title: 'Home 2', format: 'markdown' } })).toHaveLength(2);
  });
});

describe('flattenVisible', () => {
  const m = (slug: string, title = slug) => ({ slug, title, format: 'markdown' });
  const root = buildPageTree([m('home', 'Home'), m('runbooks/db', 'Database'), m('runbooks/cache', 'Cache'), m('guides/setup', 'Setup')]);
  const rows = (o: { open?: string[]; current?: string; q?: string }) =>
    flattenVisible(root, { open: new Set(o.open), current: o.current ?? '', q: o.q ?? '' }).map((r) => '  '.repeat(r.depth) + r.node.path);
  it('lists home first and keeps folders closed', () => {
    expect(rows({})).toEqual(['home', 'guides', 'runbooks']);
  });
  it('opens folders that are open or hold the current page', () => {
    expect(rows({ open: ['guides'], current: 'runbooks/db' })).toEqual(['home', 'guides', '  guides/setup', 'runbooks', '  runbooks/cache', '  runbooks/db']);
  });
  it('filters by title or path and keeps the folders above a match', () => {
    expect(rows({ q: 'data' })).toEqual(['runbooks', '  runbooks/db']);
    expect(rows({ q: 'guides' })).toEqual(['guides', '  guides/setup']);
  });
});
