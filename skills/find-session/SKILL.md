---
name: find-session
description: Find a past session by topic across Claude Code, Codex, and opencode (total-recall), summarize it, and continue it. Use when the user says "/find-session", "find the session where", "last time I worked on X", "which session", "resume that session", "continue where I left off", or "handoff from an old session".
---

# Find Session

Find a past session by topic. Show a short summary so the user can confirm it is the correct session. Then give the user a way to continue: resume the session, resume its handoff, or make a new handoff from its transcript.

Argument: the topic words, for example `/find-session clear cover`. With no argument, ask for the topic.

Commands: `recall sessions`, `recall digest`, `recall resume`. If `recall` is not on PATH, use `bun run <repo>/bin/recall.ts` in its place, where `<repo>` is the total-recall checkout. The commands read the total-recall index only and never write to it.

## Step 1: Search

1. Run `recall sessions <terms...>`. Every term must appear in the user or assistant text of the session. Titles count most, then the user's prompts, then the assistant's text. Tool output does not count. Codex sessions in the index hold only tool rows today (the codex adapter does not ingest user or assistant text), so this command cannot find them yet.
2. If the result is empty or weak, try spelling variants in parallel: joined and split words (`clearcover`, `clear cover`), the ticket key, the repo name, and the branch name. Use one term for a broad search.
3. Use `--days N` when the user says "last week" or similar. Use `--limit N` for more rows. Use `--agent claude-code|codex|opencode` to narrow to one agent.
4. If no session matches, run `recall search "<terms>"` to find loose mentions in captured text.

Merge the tables from the variant searches. Remove the row of the current session, because it matches its own search words. Show not more than 8 rows.

## Step 2: Pick and summarize

1. If one row is clearly the best match, use it. Otherwise ask with `AskUserQuestion`: up to 4 options, label `<title> (<last active date>)`, description `<folder>, <prompts> prompts`.
2. Run `recall digest <id>`. Do not paste the digest output to the user.
3. Write a summary of not more than 6 bullets:
   - Goal: what the user wanted.
   - Done: what the session finished (commits, PRs, files).
   - State at end: the last thing in progress, and what was open or failing.
   - Where: folder, branch, PR numbers.
   - Handoffs: the latest handoff name, if there is one.
4. If the digest is not enough to answer one of these bullets, use `recall search` or the MCP `get` tool for that fact only. For a Claude session, `jq` on `~/.claude/projects/*/<id>.jsonl` also works. Do not read the full transcript.

## Step 3: Continue

Ask the user with `AskUserQuestion`. Give only the options that apply. Put the recommended option first.

| Option | When to offer | What to do |
|---|---|---|
| Resume its latest handoff | A Claude session has a handoff and its date is the same as or later than the session's last activity | Print `cd <folder> && claude` and then `/handoff-resume <name>` |
| Make a new handoff from this session | Always. Recommend it when the session has more than 40 prompts, or when the latest handoff is older than the session's last activity | See "Make a handoff" below |
| Resume the session itself | Always | Run `recall resume <id>` and print its line. Tell the user that this loads the full old context, so a long session starts close to compaction |

This session cannot change into another session. The user runs the printed commands in a new terminal.

## Make a handoff

Follow `~/.claude/commands/handoff.md` in `quick` mode, with these changes:

1. The source is the old session, not this conversation. Use the digest and targeted reads of the old transcript.
2. Session name:
   - If the old session has a `/rename` title, use that title.
   - If a handoff with that name already exists, add the next `_N` suffix.
   - Otherwise use a short snake_case name from the topic.
3. Set `parent_session` to the latest handoff of the session, or `none`.
4. Get the git state of each repo now, not from the transcript: `git -C <repo> rev-parse --abbrev-ref HEAD`, `git -C <repo> rev-parse HEAD`, and `git -C <repo> status --short`. The repos are the folders in the digest. Report a repo that does not exist any more.
5. Write the "State at end" and the open items from Step 2 into the handoff's next-steps section. Mark each item that you inferred from the transcript, and that the session did not state, as `(inferred)`.
6. Do steps 14 to 17 of `handoff.md`: vault file, symlink in `~/.claude/handoffs/`, board entry, `INDEX.md` line.

Then print `cd <folder> && claude` and `/handoff-resume <name>`.
