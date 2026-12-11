# GitLab Everything

A web portal over the GitLab REST API for one top-level group and all its nested subgroups: overview, projects, merge requests, issues, pipelines, repository, members, activity, search, an API explorer, and a full-screen wiki reader and editor.

`docs/SPEC.md` is the full specification (architecture, source layout, views, wiki, Markdown contract, endpoints, security, testing, how to extend). Read the relevant section before changing a feature, and update it in the same change.

## Ground rules (decided, don't change without asking)

- **Browser only.** No backend: the user pastes a GitLab personal access token on the Connection page and the browser calls `/api/v4` (and `/api/graphql` where one query replaces many REST calls, with a REST fallback) directly. Anything that needs a server (the AI gateway, shared caches, indexes) is a separate service; see `docs/design/`.
- **Own components, no UI library.** Styling is `src/styles/app.css` with design tokens; reuse the existing classes (`panel`, `tbl`, `tag`, `btn`, `tb`, `seg`).
- **No modal dialogs for the wiki.** Reading and editing use the full screen (`/wiki/:space/...`). Confirmations go in inline banners.
- **Only what the GitLab API provides.** No invented features such as wiki page history.
- **Demo mode must keep working.** `src/api/mock/router.ts` mimics `/api/v4` response shapes; every new endpoint the UI calls needs a mock route, and every GraphQL query one in `src/api/mock/graphql.ts`, so the app and the tests run without a GitLab.

## Commands

```bash
npm install
npm run dev          # Vite dev server; demo data needs no token
npm run lint         # ESLint 10 + typescript-eslint + react-hooks 7 (React Compiler rules)
npm run typecheck    # TypeScript 7 (package alias `typescript-7`)
npm test             # Vitest (jsdom)
npm run build        # typecheck + vite build
npm run e2e          # Playwright; first time: npx playwright install chromium
```

Before calling work done: `npm run lint && npm test && npm run build`, and `npm run e2e` for anything user-visible.

## Stack

React 19, TypeScript strict, Vite 8, React Router 8 (declarative `BrowserRouter`; import from `react-router`, never `react-router-dom`), TanStack Query 5, CodeMirror 6 for the wiki editor, highlight.js, KaTeX, Mermaid (lazy), DOMPurify. Node 22.22+ (22, 24 and 26 LTS; 25 also works, with harmless `EBADENGINE` warnings from jsdom and Vitest on install).

Two TypeScript versions on purpose: TS 7 type-checks; TS 6 (`typescript`) stays only because typescript-eslint doesn't support TS 7 yet. Don't "fix" this by removing one.

## Where things live

- `src/api/` – `client.ts` (fetch, pagination, errors, `graphql()`), `graphql.ts` (queries and their mapping to REST shapes), `hooks.ts` (all data access as TanStack Query hooks), `connection.ts` (base URL, token, demo/live), `types.ts`, `mock/` (demo data and router).
- `src/layout/` – shell, top bar, group tree (the scope selector).
- `src/views/` – one file per portal view; `registry.ts` decides which views exist for groups vs projects.
- `src/wiki/` – `WikiWorkspace` (routes), `Reader`, `Editor`, `editor/` (CodeMirror setup, commands, completions).
- `src/lib/markdown/` – own escape-first GitLab-Flavored-Markdown renderer with `data-line` source mapping; `sanitize.ts` for GitLab's HTML.
- `src/lib/wiki/` – pure helpers (tree, paths, tables, checks, diff, templates) with unit tests.
- `e2e/` – Playwright specs against the demo data.

## Code conventions

- Data access only through hooks in `api/hooks.ts`; writes through `useWrite()`, which invalidates the cache.
- Pure logic goes in `lib/` with a unit test.
- React Compiler lint rules are enforced: no `ref.current` reads or writes during render (update "latest" refs in `useLayoutEffect`), no synchronous `setState` in effect bodies (derive during render or adjust state while rendering), no `Date.now()`/`Math.random()` in render.
- Markdown is escaped before rendering; GitLab HTML always goes through DOMPurify. Never render untrusted HTML any other way.
- User-facing text: sentence case, active voice, plain words.
- E2E gotcha: CodeMirror ignores Enter for a moment after the completion list opens; use the `accept()` helper in `e2e/wiki.spec.ts`.

## GitLab facts that shape the code

- Target is GitLab Enterprise Edition (tier, Premium or Ultimate, and self-managed vs Dedicated still to confirm). Group wikis and group-wide wiki search need Premium or above.
- `GET /projects/:id/wikis` (and the group equivalent) is **not paginated** and is slow on large wikis (up to ~50 s seen). Don't add code that waits on it before showing a page; see `docs/design/wiki-performance.md`.
- Wiki page history isn't in the REST API.

## Planned work

Designs agreed in earlier discussions, with open questions, are in `docs/design/`:

- `reports.md` – heavy multi-call reports: cached until refreshed, or precomputed by a scheduled CI pipeline.
- `wiki-performance.md` – making very large wikis open fast.
- `wiki-assistant.md` – "talk to the wiki" via a small assistant service (Copilot SDK, BYOK to the internal AI gateway) and a wiki MCP server.

General backlog: `docs/SPEC.md` §16.
