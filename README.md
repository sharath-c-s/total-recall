# total-recall

Local-first, cross-agent memory tool. It indexes coding-agent session transcripts (Claude Code, Codex, opencode) into one SQLite database with FTS5 full-text search, and imports an existing claude-mem database so history carries over. It also finds a whole past session by topic, summarizes it, and gives you the command or the handoff to continue it.

See [PLAN.md](./PLAN.md) for the full design, architecture, and roadmap.

## Status

Working end to end.

- Capture adapters for Claude Code, Codex, and opencode tail each agent's native session store. They write normalized, redacted, deduped rows into one SQLite database with FTS5 search (`recall ingest`).
- `recall search` and `recall export` query the database. `recall import claude-mem` brings in an existing claude-mem database unchanged.
- `recall sessions`, `recall digest`, and `recall resume` find, summarize, and resume a whole past session.
- The MCP server (`recall mcp`) exposes `search`, `timeline`, and `get` to any MCP-speaking agent.
- `recall init` wires the MCP server (and an optional SessionStart hook) into each detected agent's config, and links the bundled skills. `--backfill` runs a full ingest backfill in the same step.
- `recall doctor` reports per-adapter health and flags a stalled ingest.

## Quick start

```bash
bun install
bun run bin/recall.ts import claude-mem
bun run bin/recall.ts ingest --backfill
bun run bin/recall.ts init --backfill
bun run bin/recall.ts search "bigquery column"
bun run bin/recall.ts sessions clearcover --limit 3
bun run bin/recall.ts digest <id-or-prefix>
bun run bin/recall.ts resume <id-or-prefix>
```

## Commands

| Command | What it does |
|---|---|
| `recall ingest [--agent A] [--backfill] [--since T] [--dry-run]` | Reads new transcript lines from each agent into the database. |
| `recall search "<q>" [--agent] [--project] [--type] [--since] [--limit] [--kind] [--min-importance]` | Ranked FTS hits across events and imported observations. |
| `recall sessions <term> [<term>...] [--agent A] [--days N] [--limit N]` | Ranked table of past sessions that contain every term. See "Find and continue a past session". |
| `recall digest <id-or-prefix>` | One session on one page: titles, dates, folders, branches, handoffs, edited files, git actions, your prompts, and the agent's last messages. |
| `recall resume <id-or-prefix>` | Prints one shell line that resumes the session. |
| `recall export --json\|--md [--out PATH] [--agent] [--project] [--since]` | Exports rows from the database. |
| `recall import claude-mem` | Imports an existing claude-mem database. |
| `recall enrich` | Opt-in jev classification of events (type and importance). Never runs during ingest. |
| `recall init [--agents a,b] [--no-hooks] [--backfill]` | Wires MCP, the SessionStart hook, and the skills. |
| `recall mcp` | Starts the stdio MCP server. |
| `recall doctor` | Row counts and per-adapter capture health. |

## Skills

The repo ships two Claude Code skills in `skills/`. `recall init` links each `skills/<name>/` folder into `~/.claude/skills/<name>` as a symlink, so an update to the repo updates the skill.

| Skill | Use it to |
|---|---|
| `/recall` | Search memory for a past fix, decision, API, or error. |
| `/find-session` | Find a past session by topic, read a short summary, and continue it. |

How `init` links a skill:

- A correct symlink stays as it is. A second `init` run changes nothing.
- A real folder or file at the target moves to `~/.claude/skills.total-recall.bak/<name>` (with a `.N` suffix if that name is taken). It never goes into the skills folder, because Claude Code loads every folder there as a skill.
- A symlink that points somewhere else is replaced, and `init` prints the old target.
- `TOTAL_RECALL_CLAUDE_SKILLS_DIR` overrides the skills folder.

## Find and continue a past session

Example: you worked on "clear cover" some days ago and want to continue.

1. `/find-session clear cover` runs `recall sessions` with spelling variants (`clearcover`, `clear cover`) and shows a table. Each row has the last active time, agent, title, folder, branch, prompt count, score, latest handoff, and session id.
2. You pick a row. The skill runs `recall digest` and gives a summary of not more than 6 bullets: the goal, what was done, the state at the end, where (folder, branch, PRs), and the latest handoff.
3. You pick how to continue:
   - Resume its latest handoff: `cd <folder> && claude`, then `/handoff-resume <name>`.
   - Make a new handoff from the old session. The skill writes it in the `/handoff` format from the transcript and the current git state of each repo.
   - Resume the session itself with the `recall resume` line. This loads the full old context, so a long session starts close to compaction.

How `recall sessions` ranks:

- A session must contain every term in a user or assistant event. Tool output does not count.
- Score = 10 × hits in the title + 3 × hits in your prompts + 1 × hits in the agent's text. Ties go to the most recent session.
- Claude titles come from the transcript: the last `/rename` title, else the last AI title. Other agents use the first prompt. Titles are read only for the top `limit × 3` rows by event score.
- The prompts column skips command and system noise (`<command-name>`, `<system-reminder>`, and similar), the same as the digest.
- Subagent transcripts (`/subagents/`) and claude-mem observer sessions are left out, because you cannot resume them.

How handoffs are linked to a session (handoff files do not store a session id):

- The session ran the `/handoff` symlink step `ln -s ... ~/.claude/handoffs/<name>.md`.
- Or the handoff name is the session's `/rename` title, with an optional `_N` suffix. Handoffs sort by that number, so `_10` comes after `_2`.
- Only handoffs whose file exists are shown. `TOTAL_RECALL_HANDOFFS_DIR` overrides `~/.claude/handoffs`.

Resume line per agent:

| Agent | Line |
|---|---|
| Claude Code | `cd '<cwd>' && claude --resume <id>` |
| Codex | `cd '<cwd>' && codex resume <id>` |
| opencode | `cd '<cwd>' && opencode --session <id>` |

The folder is the session's first known working directory, which is where the agent stores the session. When the database has no `cwd` for a Claude session, the command reads it from the transcript. When no folder is known, the line has no `cd` part.

## Known gaps

- Codex sessions cannot be found by `recall sessions` yet. The Codex adapter ingests only tool rows, not user or assistant text.
- Many Claude sessions have no `cwd` or `git_branch` in the database, because ingest reads them from the first record only. `sessions`, `digest`, and `resume` read them from the transcript at query time. Ingest does not fix the rows.
- SQLite `lower()` is ASCII-only, so hit counts for non-ASCII terms can differ slightly from a Unicode-aware match.

## Tests

`bun test` runs the whole suite. Every test that touches config or skills uses `/tmp` paths through these overrides, so a test run never writes to your real home folder: `TOTAL_RECALL_DB`, `TOTAL_RECALL_CLAUDE_CONFIG`, `TOTAL_RECALL_CLAUDE_SETTINGS`, `TOTAL_RECALL_CLAUDE_SKILLS_DIR`, `TOTAL_RECALL_CODEX_CONFIG`, `TOTAL_RECALL_OPENCODE_CONFIG`, `TOTAL_RECALL_HANDOFFS_DIR`, `CLAUDE_CODE_PROJECTS_DIR`.
