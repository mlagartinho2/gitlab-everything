# Reports: design notes

Status: proposed, not built.

## Problem

Reports across the group tree need many API calls and are slow. Accepted baseline: run once, cache, refresh only when the user asks.

## Weak spots of "cache until manual refresh"

- First run and every refresh are still slow; each browser and each person pays the full cost.
- Old data looks current unless the report shows "Data as of …".
- Rate limits: a big report run by several people can get HTTP 429. On self-managed GitLab the admins set the limits and can exempt a service account.
- In-memory cache is lost on reload; `localStorage` is ~5 MB. Use IndexedDB.
- Cached data stays on the device: clear it on disconnect or token change.
- A failed run should resume, not restart.

## Decided approach (layers)

### A. Fewer calls (always)

1. GraphQL where it replaces fan-out (group → projects → MRs/pipelines/issues in a few paginated queries; limits: 100 per page, complexity 250, 30 s timeout).
2. Group-level REST endpoints with `include_subgroups=true` instead of looping projects; `issues_statistics`.
3. Counts via `per_page=1` + `X-Total` (absent above 10,000).
4. `updated_after`, `simple=true`, keyset pagination.
5. GitLab's built-in analytics where the licence has them (Premium: contribution, productivity, MR, code review, issue, group value stream analytics; Ultimate: DORA API, Value Streams Dashboard, Insights, analytics dashboards). Confirm tiers on the instance.

### B. Browser cache done well (per-user, ad-hoc reports)

- TanStack Query persisted to IndexedDB, `staleTime: Infinity`, a Refresh button, an "as of" time.
- Optional: show cache then refresh in the background.
- Incremental refresh with `updated_after=lastRun`; periodic full rebuild because deletions aren't reported.
- Fetching: 6–10 parallel requests, honour `RateLimit-Remaining` / `Retry-After`, run in a Web Worker, render partial results with progress, Web Locks so one tab runs it.
- Rejected: Periodic Background Sync (Chromium-only, installed PWA, unreliable).

### C. Precompute (heavy, shared or trend reports)

- A "reports" project with a pipeline schedule; a script running as a **service account** (group access token) writes `report.json` as a job artifact (or commits it for history).
- Portal fetches one file via the job artifacts API; "Refresh now" triggers the pipeline and polls.
- Keeps the portal browser-only and gives history/trends.
- **Permission caveat:** a report built with a powerful token shows data to everyone who can read it. Restrict the project, aggregate only, or build per audience.

### Further options considered

Backend with shared cache (Redis); group webhooks or system hooks feeding a database (Premium / admin); ETL to a warehouse + Metabase/Grafana; gitlab-ci-pipelines-exporter for CI metrics; reading GitLab's database replica (last resort, schema changes between upgrades).

## Open questions

- Premium or Ultimate? Self-managed or Dedicated? Admin access for rate-limit exemptions?
- Which reports first, for whom, and over what scope?
