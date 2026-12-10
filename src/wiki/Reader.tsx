import { useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router';
import { enc, request } from '../api/client';
import { useConnection } from '../api/connection';
import { spaceKey, useGet, useWrite, type Tree, type WikiSpace } from '../api/hooks';
import type { WikiPage } from '../api/types';
import { Icon, Segmented, Skeleton } from '../components/ui';
import { useNames } from '../components/names';
import { ago, countWords, readingMinutes } from '../lib/format';
import { findAnchor, mdRender } from '../lib/markdown/render';
import { sanitizeGitLabHtml } from '../lib/markdown/sanitize';
import { buildPageTree, flattenVisible, type TreeRow } from '../lib/wiki/tree';
import { useCopy, useToast } from '../state/toast';
import { MarkdownView } from './MarkdownView';
import { useWikiPrefs, wikiPrefs } from './prefs';
import { gitlabRenderOptions, pageUrl, portalPath, renderContext } from './WikiWorkspace';

/** State of the page list, which loads separately and can take long (see `useWikiSpace`). */
export interface PageListState {
  error: unknown;
  retry: () => void;
  /** Set while the list shown is the one stored from an earlier visit: when it was saved (ms). */
  storedAt?: number;
}

export function Reader({ tree, space, list }: { tree: Tree; space: WikiSpace; list: PageListState }) {
  const slug = useParams()['*'] || '';
  const { hash } = useLocation();
  const navigate = useNavigate();
  const prefs = useWikiPrefs();
  const c = useConnection();
  const { rel } = useNames();
  const page = useGet<WikiPage>(slug ? `${space.base}/${enc(slug)}` : null);
  const writeApi = useWrite();
  const toast = useToast();
  const copy = useCopy();
  const scroller = useRef<HTMLDivElement>(null);
  const md = useRef<HTMLDivElement>(null);
  const [pq, setPq] = useState('');
  const [armed, setArmed] = useState(false);
  // GitLab's rendering, remembered with the source it was made from so a stale one is never shown.
  const [gitlabRender, setGitlabRender] = useState<{ source: string; html: string } | null>(null);
  const [active, setActive] = useState<string | null>(null);
  // On phones the page list starts closed; on larger screens it follows the saved preference.
  const [narrowNav, setNarrowNav] = useState(false);
  const narrow = window.innerWidth <= 860;
  const navOpen = narrow ? narrowNav : prefs.navOpen;

  const rendered = useMemo(() => (page.data ? mdRender(page.data.content, renderContext(tree, space, page.data.slug, true)) : null), [page.data, tree, space]);
  const useGitLab = c.mode === 'live' && prefs.renderer === 'gitlab';
  const gitlabHtml = useGitLab && page.data && gitlabRender?.source === page.data.content ? gitlabRender.html : null;
  useEffect(() => {
    if (!useGitLab || !page.data) return;
    const source = page.data.content;
    let off = false;
    const body: Record<string, unknown> = { text: page.data.content, gfm: true };
    if (space.type === 'project') body.project = tree.projMap.get(space.id)?.path_with_namespace;
    request<{ html: string }>('POST', '/markdown', body).then((r) => {
      if (off) return;
      if (r.status < 300) setGitlabRender({ source, html: sanitizeGitLabHtml(r.data.html, gitlabRenderOptions(space)) });
      else toast('GitLab could not render this page; showing the portal rendering.', true);
    });
    return () => { off = true; };
  }, [useGitLab, page.data, space, tree, toast]);

  // Jump to #anchor from the URL, otherwise start at the top. Runs per page, not per rendering:
  // the page renders again when the page list arrives, and that must not move the reader.
  const ready = !!rendered;
  useEffect(() => {
    if (!ready || !scroller.current) return;
    const a = decodeURIComponent(hash.slice(1));
    const t = a && md.current ? findAnchor(md.current, a) : null;
    if (t) t.scrollIntoView({ block: 'start' }); else scroller.current.scrollTop = 0;
  }, [ready, page.data, hash]);

  // "On this page": highlight the section being read.
  useEffect(() => {
    const sc = scroller.current;
    if (!sc) return;
    const onScroll = () => requestAnimationFrame(() => {
      const hs = [...sc.querySelectorAll<HTMLElement>('.md h1[id],.md h2[id],.md h3[id]')];
      const top = sc.getBoundingClientRect().top;
      let cur: string | null = null;
      for (const h of hs) { if (h.getBoundingClientRect().top - top < 100) cur = h.id.replace(/^(wkh-|user-content-)/, ''); else break; }
      setActive(cur);
    });
    sc.addEventListener('scroll', onScroll);
    onScroll();
    return () => sc.removeEventListener('scroll', onScroll);
  }, [rendered]);

  // E opens the editor.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'e' || e.metaKey || e.ctrlKey || e.altKey || !page.data) return;
      if (/INPUT|TEXTAREA|SELECT/.test((document.activeElement as HTMLElement)?.tagName) || document.querySelector('.drawer')) return;
      e.preventDefault();
      navigate(pageUrl(space, page.data.slug, 'edit'));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [page.data, space, navigate]);

  const toggleTask = async (line: number, _checked: boolean, input: HTMLInputElement) => {
    const pg = page.data!;
    const lines = pg.content.replace(/\r\n?/g, '\n').split('\n');
    const before = lines[line];
    if (before == null) return;
    lines[line] = before.replace(/\[( |x|X)\]/, (_m, ch) => (ch === ' ' ? '[x]' : '[ ]'));
    input.disabled = true;
    const top = scroller.current?.scrollTop;
    try {
      await writeApi('PUT', `${space.base}/${enc(pg.slug)}`, { content: lines.join('\n') });
      toast(input.checked ? 'Task marked done and saved' : 'Task reopened and saved');
      requestAnimationFrame(() => { if (scroller.current && top != null) scroller.current.scrollTop = top; });
    } catch (e) {
      input.checked = !input.checked;
      input.disabled = false;
      toast((e as Error).message, true);
    }
  };
  const del = async () => {
    if (!armed) { setArmed(true); setTimeout(() => setArmed(false), 5000); return; }
    const title = page.data?.title || slug;
    try {
      await writeApi('DELETE', `${space.base}/${enc(slug)}`, undefined, { space: space.key, removed: slug });
      toast(`Deleted “${title}”`);
      navigate(`/wiki/${space.key}`, { replace: true });
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const goWiki = (s: string, anchor: string) => {
    // Without the page list, open the link and let the page itself say if it does not exist.
    if (!space.pages || space.pages.some((p) => p.slug === s)) navigate(pageUrl(space, s) + (anchor ? '#' + anchor : ''));
    else navigate(`/wiki/${space.key}/new?title=${encodeURIComponent(s.replace(/-/g, ' '))}`);
  };
  const setNav = (v: boolean) => (narrow ? setNarrowNav(v) : wikiPrefs.set({ navOpen: v }));

  const spaces = useMemo(() => [
    ...tree.groups.map((g) => ({ key: spaceKey('group', g.id), label: `${rel(g.full_path)} (group wiki)` })),
    ...tree.projects.filter((p) => p.wiki_enabled !== false).map((p) => ({ key: spaceKey('project', p.id), label: rel(p.path_with_namespace) })),
  ], [tree, rel]);
  // A wiki opened without its page list goes to "home"; when that page is missing, offer the wiki's first page.
  const startPage = slug === 'home' && space.pages && !space.pages.some((p) => p.slug === 'home') ? space.pages[0] : undefined;
  const parts = slug.split('/');
  const words = page.data ? countWords(page.data.content) : 0;
  const hs = rendered?.headings.filter((h) => h.level <= 3) || [];
  const minLevel = Math.min(...hs.map((h) => h.level), 3);

  return (
    <>
      <header className="wk-bar">
        <button className="btn ghost" onClick={() => navigate(portalPath(space))}><Icon name="back" />Portal</button>
        <button className="icon-btn" onClick={() => setNav(!navOpen)} aria-label="Show or hide the page list" title="Page list"><Icon name="outline" /></button>
        <select className="sel" id="wk-space" aria-label="Wiki" value={space.key} onChange={(e) => navigate(`/wiki/${e.target.value}`)}>
          {spaces.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        <div className="wk-crumbs" id="wk-crumbs">
          <span>{rel(space.path)}</span>
          {parts.slice(0, -1).map((p) => <span key={p}><span className="faint">/</span><span>{p}</span></span>)}
          {page.data && <><span className="faint">/</span><b>{page.data.title}</b></>}
        </div>
        <div className="wk-acts">
          {c.mode === 'live' && <Segmented value={prefs.renderer} onChange={(v) => wikiPrefs.set({ renderer: v })} options={[['portal', 'Portal'], ['gitlab', 'GitLab']]} label="Renderer" />}
          <button className="tb" aria-pressed={prefs.wide} onClick={() => wikiPrefs.set({ wide: !prefs.wide })} title={prefs.wide ? 'Narrow the text column' : 'Use the full width'} aria-label="Toggle full width"><Icon name="expand" /></button>
          <button className="btn" onClick={() => navigate(`/wiki/${space.key}/new`)}><Icon name="plus" />New page</button>
          {page.data && <button className={`btn danger${armed ? ' armed' : ''}`} id="wk-del" onClick={del}><Icon name="trash" />{armed ? 'Confirm delete' : 'Delete'}</button>}
          {page.data && c.mode === 'live' && <a className="btn" href={`${space.web}/-/wikis/${page.data.slug}`} target="_blank" rel="noopener noreferrer"><Icon name="ext" />Open in GitLab</a>}
          {page.data && <button className="btn primary" id="wk-editbtn" onClick={() => navigate(pageUrl(space, page.data!.slug, 'edit'))}><Icon name="pencil" />Edit <kbd style={{ background: 'none', borderColor: 'currentColor', opacity: 0.7 }}>E</kbd></button>}
        </div>
      </header>
      <div className={`wk-read${navOpen ? '' : ' nonav'}`} id="wk-read">
        <aside className="wk-nav" aria-label="Pages">
          <label className="search"><Icon name="search" /><input id="wk-pq" value={pq} onChange={(e) => setPq(e.target.value)} placeholder="Filter pages" autoComplete="off" /></label>
          <PageTree space={space} list={list} current={slug} q={pq} onOpen={(s) => { if (window.innerWidth <= 860) setNav(false); navigate(pageUrl(space, s)); }} />
        </aside>
        <main className="wk-article" id="wk-scroll" ref={scroller}>
          <article className={`wk-doc${prefs.wide ? ' wide' : ''}`} id="wk-doc">
            {!slug ? (
              <div className="wk-empty">
                <div className="eyebrow"><Icon name="book" /> {rel(space.path)}</div>
                <h2 style={{ marginTop: 10 }}>This wiki has no pages yet</h2>
                <p>Start with a Home page. It becomes the wiki's landing page.</p>
                <button className="btn primary" onClick={() => navigate(`/wiki/${space.key}/new?title=Home`)}><Icon name="plus" />Create the Home page</button>
              </div>
            ) : page.error ? (
              <div className="wk-empty">
                <h2>This page could not open</h2><p>{(page.error as Error).message}</p>
                {(page.error as { status?: number }).status === 404 && startPage && <button className="btn" id="wk-start" onClick={() => navigate(pageUrl(space, startPage.slug), { replace: true })}><Icon name="book" />Open “{startPage.title}”</button>}
                {(page.error as { status?: number }).status === 404 && <button className="btn primary" onClick={() => navigate(`/wiki/${space.key}/new?title=${encodeURIComponent(slug.replace(/-/g, ' '))}`)}><Icon name="plus" />Create “{slug}”</button>}
              </div>
            ) : !page.data || !rendered ? <Skeleton /> : (
              <>
                <div className="eyebrow"><Icon name={space.type === 'group' ? 'group' : 'repo'} /> {rel(space.path)} <span className="faint">{space.type === 'group' ? 'group wiki · ' : ''}{page.data.format || 'markdown'}</span></div>
                <h1 className="pt">{page.data.title}</h1>
                <div className="wk-meta"><span>{page.data.slug}</span><span>{words.toLocaleString('en')} words</span><span>{readingMinutes(words)} min read</span><span>{rendered.headings.length} section{rendered.headings.length === 1 ? '' : 's'}</span></div>
                {page.data.format && page.data.format !== 'markdown'
                  ? <pre>{page.data.content}</pre>
                  : <MarkdownView id="wk-md" ref={md} html={gitlabHtml ?? rendered.html} onTask={gitlabHtml ? undefined : toggleTask} onWikiLink={goWiki}
                      onSectionLink={(a) => copy(c.mode === 'live' ? `${space.web}/-/wikis/${slug}#${a}` : `${slug}#${a}`, 'Link to this section copied')} />}
              </>
            )}
          </article>
        </main>
        <aside className="wk-toc" aria-label="On this page">
          {hs.length > 0 && <h4>On this page</h4>}
          {hs.map((h) => (
            <a key={h.id} href="#" className={active === h.id ? 'on' : ''} style={{ paddingLeft: (h.level - minLevel) * 12 + 10 }}
              onClick={(e) => { e.preventDefault(); if (md.current) findAnchor(md.current, h.id)?.scrollIntoView({ block: 'start' }); }}>{h.text}</a>
          ))}
        </aside>
      </div>
    </>
  );
}

/** Row height of the page list in px (button height plus the gap); used to draw only the rows in view. */
const ROW = 27;
/** Above this many rows the page list draws only the rows in view (plus a margin). */
const VIRTUAL_FROM = 300;

function PageTree({ space, list, current, q, onOpen }: { space: WikiSpace; list: PageListState; current: string; q: string; onOpen: (slug: string) => void }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const root = useMemo(() => buildPageTree(space.pages ?? []), [space.pages]);
  const fq = useDeferredValue(q);
  const rows = useMemo(() => flattenVisible(root, { open, current, q: fq }), [root, open, current, fq]);
  const virtual = rows.length > VIRTUAL_FROM;
  const box = useRef<HTMLDivElement>(null);
  const [win, setWin] = useState({ from: 0, to: 120 });
  // Large lists: follow the page list's scroll position and draw only the rows in view.
  useEffect(() => {
    const el = box.current;
    const nav = el?.closest<HTMLElement>('.wk-nav');
    if (!virtual || !el || !nav) return;
    const update = () => {
      const top = nav.scrollTop - (el.getBoundingClientRect().top - nav.getBoundingClientRect().top + nav.scrollTop);
      const from = Math.max(0, Math.floor(top / ROW) - 30);
      const to = from + Math.ceil(nav.clientHeight / ROW) + 60;
      setWin((w) => (w.from === from && w.to === to ? w : { from, to }));
    };
    const frame = requestAnimationFrame(update);
    nav.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => { cancelAnimationFrame(frame); nav.removeEventListener('scroll', update); window.removeEventListener('resize', update); };
  }, [virtual]);

  if (!space.pages) {
    return (
      <div className="ptree" id="wk-tree" aria-busy={!list.error}>
        {list.error
          ? <p className="faint" style={{ margin: 6 }}>The page list could not load: {(list.error as Error).message} <button className="btn sm" onClick={list.retry}>Retry</button></p>
          : <p className="faint" id="wk-tree-loading" style={{ margin: 6 }}>Loading pages… Large wikis can take a while; the page opens without waiting.</p>}
      </div>
    );
  }
  const row = ({ node: c, depth, open: isOpen }: TreeRow, style?: CSSProperties) => {
    const label = c.page ? c.page.title : c.name;
    const toggle = () => setOpen((s) => { const x = new Set(s); if (x.has(c.path)) x.delete(c.path); else x.add(c.path); return x; });
    return (
      <div key={c.path} className={`pnode${c.page ? '' : ' dir'}`} style={{ paddingLeft: depth * 14, ...style }} aria-current={c.page?.slug === current ? 'page' : undefined}>
        {c.children.size ? <button className="tw" onClick={toggle} aria-expanded={isOpen} aria-label={`Expand ${label}`}><Icon name="chev" /></button> : <span className="tw blank" />}
        {c.page
          ? <button className="pl" onClick={() => onOpen(c.page!.slug)}><Icon name="book" /><span>{label}</span></button>
          : <button className="pl" onClick={toggle}><Icon name="group" /><span>{label}</span></button>}
      </div>
    );
  };
  return (
    <div className="ptree" id="wk-tree" ref={box}>
      {list.storedAt != null && <p className="faint" id="wk-tree-stored" style={{ margin: 6, fontSize: 12 }}>Page list from {ago(new Date(list.storedAt).toISOString())}, updating…</p>}
      {!rows.length ? <p className="faint" style={{ margin: 6 }}>{space.pages.length ? 'No pages match.' : 'No pages yet.'}</p>
        : !virtual ? rows.map((r) => row(r))
          : (
            <div style={{ position: 'relative', height: rows.length * ROW }} data-rows={rows.length}>
              {rows.slice(win.from, win.to).map((r, i) => row(r, { position: 'absolute', top: (win.from + i) * ROW, left: 0, right: 0 }))}
            </div>
          )}
    </div>
  );
}
