import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { useConnection } from '../api/connection';
import { useWikiLists, wikiSpacesIn, type WikiListState } from '../api/hooks';
import { useNames } from '../components/names';
import { Empty, Icon, SearchBox } from '../components/ui';
import { ago } from '../lib/format';
import type { ViewProps } from './ScopePage';

/** Pages shown per wiki before "Show all". */
const PER_WIKI = 25;
/** Wikis whose lists load straight away; the rest load as they scroll into view. */
const FIRST = 8;

const status = (e: unknown) => (e as { status?: number } | null)?.status;
/** A group wiki that answers 403/404 is not available (needs Premium, or turned off); it is left out. */
const unavailable = (w: WikiListState) => w.space.type === 'group' && [403, 404].includes(status(w.error) ?? 0);

/**
 * Every wiki in scope with its pages. The wiki list comes from the group tree; each wiki's page list
 * (slow on large wikis) loads only when its row scrolls into view, a few at a time. Pages open in the
 * full-screen wiki workspace.
 */
export function WikiDirectory({ tree, scope }: ViewProps) {
  const { rel } = useNames();
  const c = useConnection();
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const spaces = useMemo(() => wikiSpacesIn(tree, scope), [tree, scope]);
  const [seen, setSeen] = useState<Set<string>>(() => new Set(spaces.slice(0, FIRST).map((s) => s.key)));
  const [loadAll, setLoadAll] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const wanted = useMemo(() => (loadAll ? new Set(spaces.map((s) => s.key)) : seen), [loadAll, spaces, seen]);
  const lists = useWikiLists(spaces, wanted);
  const body = useRef<HTMLTableSectionElement>(null);

  // Load a wiki's page list when its row comes near the screen.
  useEffect(() => {
    const el = body.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((entries) => {
      const keys = entries.filter((e) => e.isIntersecting).map((e) => (e.target as HTMLElement).dataset.wiki!);
      if (keys.length) setSeen((s) => (keys.every((k) => s.has(k)) ? s : new Set([...s, ...keys])));
    }, { rootMargin: '400px 0px' });
    el.querySelectorAll('tr[data-wiki]').forEach((tr) => io.observe(tr));
    return () => io.disconnect();
  }, [spaces, q]);

  const ql = q.trim().toLowerCase();
  const shown = lists.filter((w) => !unavailable(w));
  const groupErr = lists.length - shown.length;
  const loaded = shown.filter((w) => w.pages);
  const notLoaded = shown.length - loaded.length;
  const total = loaded.reduce((n, w) => n + w.pages!.length, 0);
  const own = shown.find((w) => w.space.type === scope.type && w.space.id === scope.id && !w.error);
  const defaultSpace = (own || shown.find((w) => w.pages && !w.error) || shown[0])?.space;
  const rows = shown.map((w) => ({
    w,
    pages: (w.pages ?? []).filter((p) => !ql || p.title.toLowerCase().includes(ql) || p.slug.toLowerCase().includes(ql) || w.space.path.toLowerCase().includes(ql))
      .sort((a, b) => Number(b.slug === 'home') - Number(a.slug === 'home') || a.slug.localeCompare(b.slug)),
  })).filter((r) => !ql || r.pages.length);

  const note = (w: WikiListState) => {
    if (w.error) return <span className="faint">could not load: {(w.error as Error).message}</span>;
    if (!w.pages) return <span className="faint">{wanted.has(w.space.key) ? 'Loading pages…' : 'Not loaded yet'}</span>;
    return <span className="faint">{w.pages.length} page{w.pages.length === 1 ? '' : 's'}{w.storedAt != null ? ` · list from ${ago(new Date(w.storedAt).toISOString())}, updating…` : ''}</span>;
  };
  return (
    <>
      <div className="toolbar">
        <SearchBox value={q} onChange={setQ} placeholder="Filter pages" />
        {defaultSpace && <button className="btn primary" onClick={() => navigate(`/wiki/${defaultSpace.key}/new`)}><Icon name="plus" />New page</button>}
        <span className="count" id="wk-dir-count">{total} page{total === 1 ? '' : 's'} in {loaded.length} of {shown.length} wikis loaded · pages open full screen</span>
      </div>
      {groupErr > 0 && c.mode === 'live' && <p className="muted" style={{ margin: '-4px 0 14px', fontSize: 13 }}>Group wikis were not available for {groupErr} group{groupErr === 1 ? '' : 's'}. They need GitLab Premium or Ultimate, or the wiki is turned off.</p>}
      {ql && notLoaded > 0 && (
        <p className="muted" id="wk-dir-unloaded" style={{ margin: '-4px 0 14px', fontSize: 13 }}>
          The filter covers loaded wikis only; {notLoaded} wiki{notLoaded === 1 ? ' is' : 's are'} not loaded yet.{' '}
          <button className="btn sm" onClick={() => setLoadAll(true)}>Load and search all wikis</button>
        </p>
      )}
      <div className="panel">
        {!shown.length ? <Empty title="No wikis here">None of the projects in this scope has a wiki turned on.</Empty>
          : !rows.length ? <Empty title="No pages match">Clear the filter to see every page.</Empty> : (
            <div className="tbl-wrap">
              <table className="tbl">
                <thead><tr><th>Page</th><th>Path</th></tr></thead>
                <tbody ref={body}>
                  {rows.map(({ w, pages }) => {
                    const s = w.space;
                    const all = expanded.has(s.key);
                    const visible = all ? pages : pages.slice(0, PER_WIKI);
                    return [
                      <tr key={s.key} className="grp" data-wiki={s.key}><td colSpan={2}><div className="grp-h">
                        <Icon name={s.type === 'group' ? 'group' : 'repo'} /><span>{rel(s.path)}</span>
                        {s.type === 'group' && <span className="tag">group wiki</span>}
                        {note(w)}
                        {w.pages && !w.pages.length && !w.error
                          ? <button className="btn sm" onClick={() => navigate(`/wiki/${s.key}/new`)}>Create the first page</button>
                          : <button className="btn sm" onClick={() => navigate(`/wiki/${s.key}`)}>Open wiki</button>}
                      </div></td></tr>,
                      ...visible.map((p) => (
                        <tr key={s.key + p.slug} className="click" onClick={() => navigate(`/wiki/${s.key}/page/${p.slug}`)}>
                          <td><div className="ttl"><Icon name="book" />{p.title}</div></td><td className="mono muted">{p.slug}</td>
                        </tr>
                      )),
                      ...(pages.length > visible.length ? [
                        <tr key={s.key + '|more'}><td colSpan={2}><button className="btn sm ghost" onClick={() => setExpanded((x) => new Set([...x, s.key]))}>Show all {pages.length} pages</button></td></tr>,
                      ] : []),
                    ];
                  })}
                </tbody>
              </table>
            </div>
          )}
      </div>
    </>
  );
}
