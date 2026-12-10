# Large wikis: design notes

Status: section 1 built; sections 2 and 3 proposed, not built.

## Problem

Wikis with many pages take up to ~50 s to open.

## Cause

- `GET /projects/:id/wikis` (and `/groups/:id/wikis`) ignores `page`/`per_page` and returns every page in one response, built by reading the wiki's Git repository through Gitaly. GitLab issue: https://gitlab.com/gitlab-org/gitlab/-/issues/371859 (open at last check).
- The portal makes it worse:
  - `WikiWorkspace` renders nothing until `useWikiSpace` (the full list) has resolved, even for a direct page link.
  - `useWikiSpaces` (wiki directory) fetches the list of up to 65 wikis at once.
- Good already: the list is requested without `with_content`.

First check: browser Network tab, confirm the time is spent in `GET …/wikis`.

## Plan

### 1. Portal fixes (no infrastructure)

- Done: render the requested page as soon as `GET …/wikis/:slug` returns; fill the page tree when the list arrives. Editor suggestions and link checks work without the list; wiki writes patch the cached list instead of waiting for a reload.
- Done: persist each wiki's page list in IndexedDB (titles and slugs only, per user, cleared when the connection changes); show it instantly and revalidate in the background. A page that no longer exists shows a clean 404.
- Done: directory fetches a wiki's list only when it is scrolled into view (or on *Load and search all wikis*), at most 4 at a time.
- Done: the page tree draws only the rows in view above 300 rows.

### 2. Prebuilt wiki index (very large wikis)

- A scheduled CI job (service account) clones `<project>.wiki.git` and writes `index.json`: slugs, titles, folders, last change and author, headings, backlinks, broken links, a full-text search index.
- Rebuild on change: a project webhook (wiki page events) calls the pipeline trigger URL.
- Portal loads the index; page content still comes from the API.
- Same permission caveat as reports: store the index where only the wiki's readers can access it, or keep it to titles.
- This index also feeds the wiki assistant (`wiki-assistant.md`).

### 3. GitLab server (admins)

- Check Gitaly timings and wiki repository size (uploads live in the same repo).
- Keep GitLab current; pagination depends on Gitaly work.
- Advanced search (Elasticsearch/OpenSearch, Premium) makes `scope=wiki_blobs` search fast.
- Split very large wikis by topic.

Rejected: GraphQL (no wiki list as far as known), isomorphic-git in the browser (needs the nginx proxy; heavy), client-side paging (API ignores it).
