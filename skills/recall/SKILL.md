---
name: recall
description: Search cross-agent memory (total-recall) across past Claude Code, Codex, and opencode sessions, plus imported claude-mem history. Use when the user says "/recall", "search my memory", "did we", "how did we", "last time", "again", "already", or asks to recall a past fix, decision, API, endpoint, branch, or session. Not for searching the current repo's code (use code search for that).
---

# recall: search cross-agent memory

Search the total-recall store before starting non-trivial work, when a failure looks familiar, or when the user references past work. This is memory recall across every agent, not code search.

## How to search

1. Prefer the MCP tool `mcp__total-recall__search` with a SHORT query (two or three keywords, since each token is ANDed as a literal, so a full sentence usually returns nothing). Pass `agent`, `project`, `since`, or `limit` to narrow a noisy query.
2. Fallback when MCP is unavailable: the CLI `recall search "<query>" [--agent claude-code|codex|opencode] [--project <name>] [--since <epoch>] [--limit N]`.
3. Read the ranked hits. Each is tagged with its source table (`events` = a captured transcript line, `observations` = an imported summary) and source agent.
4. For the full, uncapped text of a hit, use `mcp__total-recall__get` with the hit's `id` and `table`.
5. To browse recent activity in time order rather than by relevance, use `mcp__total-recall__timeline`.

(The `get` and `timeline` operations are MCP-only, and the `recall` CLI covers `search`, `sessions`, `digest`, `resume`, plus `doctor`, `ingest`, `export`, `import`, and `init`.)

To find or continue a whole past session, use the find-session skill.

## When a search unexpectedly returns nothing

Run `recall doctor`. It reports row counts and per-adapter capture health and flags loudly when ingest has stalled. An empty result usually means either an over-long query (shorten it) or stalled capture (doctor will say so).

## Args

Treat any text passed to this skill as the search query. Run the search, then answer the user's question from the hits, citing the agent and time of the most relevant ones. Do not dump raw hits, synthesize.
