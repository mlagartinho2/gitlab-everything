# Wiki assistant ("talk to the wiki"): design notes

Status: proposed, not built.

## Constraints

- The internal AI gateway (OpenAI-compatible) **cannot be called from the browser**, so the assistant needs a server-side service. The portal itself stays a static site.
- Models on the gateway: chat (gpt5.4, Qwen3.6-27B for cheaper answers), embeddings (qwen-embedding-8B), reranker (qwen-reranker-8B). Wiki content stays inside the organisation.
- Agent runtime under consideration: **GitHub Copilot SDK** with BYOK.

## Architecture

```
Portal (browser) ──SSE──▶ Assistant service (Node + Copilot SDK)
                            ├─ model calls ─▶ AI gateway (BYOK: type "openai", baseUrl, bearerTokenProvider/apiKeyCommand)
                            └─ MCP ─▶ Wiki MCP server
                                        ├─ GitLab API, as the user (list_pages, get_page, search via scope=wiki_blobs)
                                        └─ vector index + gateway embeddings/reranker (search_wiki)
```

- nginx forwards `/assistant` to the service; separate container.
- Wiki tools live in an **MCP server**, not as SDK-specific tools, so they can be reused by the in-house coding agent, Copilot in VS Code and other agents, and the agent framework can be swapped.

## Copilot SDK notes

- Runs in a server process (TypeScript, Python, .NET, Go, Java, Rust); custom tools via `defineTool`; streaming via `assistant.message_delta` / `session.idle`.
- BYOK bypasses Copilot sign-in, usage billed by the provider, so no Copilot seats needed.
- Docs: https://docs.github.com/en/copilot/how-tos/copilot-sdk/getting-started and https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/byok

To verify before committing to it:
1. How to disable the runtime's built-in file and shell tools; allow only the wiki tools. Run in a locked-down container regardless.
2. Network behaviour in BYOK mode (telemetry, update checks, calls to GitHub) and licence terms.
3. Concurrency model: runtime per user or per session, memory per session, multi-tenant server mode.

Alternatives: own agent loop from the in-house coding-agent project, Spring AI, OpenAI Agents SDK, Vercel AI SDK. The MCP server is the same in every case.

## Retrieval

1. Ask about the current page: send the open page (and linked pages). No index.
2. Agent with tools over the GitLab API. Quality depends on GitLab search (advanced search helps).
3. RAG: CI job clones each wiki, chunks by headings, embeds with qwen-embedding-8B (truncate to ~1,024 dims, quantise; ~10,000 chunks ≈ 10 MB), hybrid keyword + vector search, rerank with qwen-reranker-8B, answer from top 5–10 chunks with section links. Large wikis: pgvector or Qdrant. Incremental re-embedding by content hash, triggered by the wiki-page webhook.

## Rules

- **Permissions:** tools call GitLab with the user's own token (sent per request, kept in memory per session; GitLab OAuth later). Filter index hits to wikis the user can list.
- Answer only from retrieved passages, always cite, say when the wiki doesn't cover something.
- Prompt injection: wiki pages are untrusted. Read-only by default; any write is a proposed diff the user approves in the editor's Changes view.

## Features

Side panel inside the full-screen reader (no dialog) with scope: this page / this wiki / all wikis in scope. Suggest an edit (opens in Changes view), draft a new page, find stale or contradictory pages, log unanswered questions as documentation gaps.

## Phases

1. Assistant service with Copilot SDK + BYOK, built-in tools off; "ask about this page".
2. Wiki MCP server with GitLab tools acting as the user.
3. CI-built index, hybrid search + rerank, permission filtering, citations; evaluate on 30–50 real questions with known answers.
4. Write actions via approved diffs.

## Open questions

- Number and size of wikis.
- How the assistant service authenticates users (token pass-through vs GitLab OAuth).
- Where it is hosted and who operates it.
