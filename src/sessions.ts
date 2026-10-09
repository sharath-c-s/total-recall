import type { Database, SQLQueryBindings } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";

export interface SessionsOptions {
  agent?: string;
  days?: number;
  limit?: number;
}

interface SessionRecord {
  id: number;
  agent: string;
  cwd: string | null;
  git_branch: string | null;
  source_path: string;
}

interface Candidate extends SessionRecord {
  last: number;
  prompts: number;
  score: number;
}

interface TitleInfo {
  title: string;
  /** Set only when a Claude `/rename` title exists; handoffs are named after it. */
  custom: string | null;
}

const DEFAULT_LIMIT = 8;
/** Titles need a transcript read, so only the best `limit * PRESELECT` rows by event score get one before the final ranking. */
const PRESELECT = 3;
const NOISE_TAGS = ["local-command", "command-name", "command-message", "system-reminder", "bash-", "task-notification"];
const NOISE = new RegExp(`^<(${NOISE_TAGS.join("|")})`);
/** SQL twin of NOISE, so the table's prompt count matches the digest's. */
const NOISE_SQL = `trim(e.text) != '' AND ${NOISE_TAGS.map((t) => `ltrim(e.text) NOT LIKE '<${t}%'`).join(" AND ")}`;
const HANDOFF_LINK = /\bln\s+-[a-z]*s[a-z]*\s+.*?\.claude\/handoffs\/([^\s/'"]+)\.md\b/g;
const GIT_ACTION = /\bgit (commit|push)\b|\bgh pr (create|edit)\b/;
const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const CODEX_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Native agent session id, derived from `sessions.source_path`. */
export function nativeId(agent: string, sourcePath: string): string {
  if (agent === "claude-code") return basename(sourcePath).replace(/\.jsonl$/, "");
  if (agent === "codex") return CODEX_ID.exec(sourcePath)?.[1] ?? basename(sourcePath).replace(/\.jsonl$/, "");
  return sourcePath.replace(/^opencode:/, "");
}

/** Event timestamps are epoch ms; tolerate epoch seconds like `formatHit` does. */
function toMs(ts: number): number {
  return ts > 2_000_000_000 ? ts : ts * 1000;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local `YYYY-MM-DD HH:MM`. */
export function formatWhen(ts: number | null | undefined): string {
  if (!ts) return "?";
  const d = new Date(toMs(ts));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function countHits(text: string, termsLower: string[]): number {
  const hay = text.toLowerCase();
  let n = 0;
  for (const t of termsLower) n += hay.split(t).length - 1;
  return n;
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Markdown table cell: pipes escaped, whitespace collapsed. */
function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function shQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

function handoffsDir(): string {
  return process.env.TOTAL_RECALL_HANDOFFS_DIR ?? join(homedir(), ".claude", "handoffs");
}

function tildify(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

// ---------------------------------------------------------------------------
// Claude transcript reads (streamed, only for rows we show; callers skip JSON.parse on lines that cannot matter)
// ---------------------------------------------------------------------------

/** Streams JSON lines of a file in chunks; `visit` returns true to stop. Unparseable lines are skipped, and with `needles` only lines containing one are parsed. */
function scanJsonl(path: string, visit: (record: Record<string, unknown>) => boolean | void, needles?: string[]): void {
  if (!existsSync(path)) return;
  const fd = openSync(path, "r");
  const decoder = new TextDecoder();
  const buf = new Uint8Array(1 << 16);
  let rest = "";
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      const done = n === 0;
      rest += decoder.decode(buf.subarray(0, n), { stream: !done });
      const lines = rest.split("\n");
      rest = done ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (!line.trim()) continue;
        if (needles && !needles.some((n) => line.includes(n))) continue;
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (visit(record) === true) return;
      }
      if (done) return;
    }
  } finally {
    closeSync(fd);
  }
}

/** First record carrying a `cwd`; the branch is taken from that record (never "HEAD"). */
function peekTranscriptMeta(path: string): { cwd: string | null; gitBranch: string | null } {
  let meta = { cwd: null as string | null, gitBranch: null as string | null };
  scanJsonl(path, (r) => {
    if (typeof r.cwd !== "string" || !r.cwd) return false;
    const branch = typeof r.gitBranch === "string" && r.gitBranch !== "HEAD" ? r.gitBranch : null;
    meta = { cwd: r.cwd, gitBranch: branch };
    return true;
  });
  return meta;
}

/** Last custom title, else last ai title, from a Claude transcript. */
function readClaudeTitles(path: string): { custom: string | null; ai: string | null } {
  let custom: string | null = null;
  let ai: string | null = null;
  scanJsonl(
    path,
    (r) => {
      if (r.type === "custom-title" && typeof r.customTitle === "string" && r.customTitle) custom = r.customTitle;
      else if (r.type === "ai-title" && typeof r.aiTitle === "string" && r.aiTitle) ai = r.aiTitle;
    },
    ['"custom-title"', '"ai-title"'],
  );
  return { custom, ai };
}

/** cwd and branch tallies over the whole transcript, for the digest. */
function tallyTranscript(path: string): { cwds: Map<string, number>; branches: Map<string, number> } {
  const cwds = new Map<string, number>();
  const branches = new Map<string, number>();
  scanJsonl(
    path,
    (r) => {
      if (r.type !== "user" && r.type !== "assistant") return;
      if (typeof r.cwd === "string" && r.cwd) cwds.set(r.cwd, (cwds.get(r.cwd) ?? 0) + 1);
      if (typeof r.gitBranch === "string" && r.gitBranch && r.gitBranch !== "HEAD") {
        branches.set(r.gitBranch, (branches.get(r.gitBranch) ?? 0) + 1);
      }
    },
    ['"cwd"'],
  );
  return { cwds, branches };
}

function topKeys(counts: Map<string, number>, n: number): string[] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
}

// ---------------------------------------------------------------------------
// Per-session derived fields
// ---------------------------------------------------------------------------

function firstPrompt(db: Database, sessionId: number): string {
  const hit = db
    .query(`SELECT e.text FROM events e WHERE e.session_id = ? AND e.role = 'user' AND e.text IS NOT NULL AND ${NOISE_SQL} ORDER BY e.ts, e.id LIMIT 1`)
    .get(sessionId) as { text: string } | null;
  return hit ? oneLine(hit.text, 60) : "(untitled)";
}

function titleOf(db: Database, s: SessionRecord): TitleInfo {
  if (s.agent === "claude-code") {
    const { custom, ai } = readClaudeTitles(s.source_path);
    const title = custom ?? ai;
    if (title) return { title, custom };
  }
  return { title: firstPrompt(db, s.id), custom: null };
}

/** Resolves cwd and branch, falling back to the transcript when ingest only stored NULL. */
function metaOf(s: SessionRecord): { cwd: string | null; gitBranch: string | null } {
  if (s.cwd || s.agent !== "claude-code") return { cwd: s.cwd, gitBranch: s.git_branch };
  const peek = peekTranscriptMeta(s.source_path);
  return { cwd: peek.cwd, gitBranch: s.git_branch ?? peek.gitBranch };
}

/** Handoff names this Claude session wrote via `ln -s`, plus those named after its `/rename` title; existing files only. */
export function handoffsOf(db: Database, s: SessionRecord, custom: string | null): string[] {
  if (s.agent !== "claude-code") return [];
  const dir = handoffsDir();
  const names: string[] = [];
  const rows = db
    .query("SELECT tool_input FROM events WHERE session_id = ? AND lower(tool) = 'bash' AND tool_input LIKE '%.claude/handoffs/%' ORDER BY ts, id")
    .all(s.id) as Array<{ tool_input: string }>;
  for (const row of rows) {
    for (const m of commandOf(row.tool_input).matchAll(HANDOFF_LINK)) names.push(m[1]);
  }
  if (custom && existsSync(dir)) {
    const root = custom.replace(/_\d+$/, "");
    const named = new RegExp(`^${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:_(\\d+))?\\.md$`);
    const found: Array<{ name: string; n: number }> = [];
    for (const f of readdirSync(dir)) {
      const m = named.exec(f);
      if (m) found.push({ name: f.slice(0, -3), n: Number(m[1] ?? 0) });
    }
    names.push(...found.sort((a, b) => a.n - b.n).map((h) => h.name));
  }
  return [...new Set(names)].filter((n) => existsSync(join(dir, `${n}.md`)));
}

function commandOf(toolInput: string): string {
  try {
    const parsed = JSON.parse(toolInput) as { command?: unknown };
    return typeof parsed.command === "string" ? parsed.command : toolInput;
  } catch {
    return toolInput;
  }
}

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

function findCandidates(db: Database, termsLower: string[], opts: SessionsOptions): Candidate[] {
  const sumParams: SQLQueryBindings[] = [];
  const sums = termsLower
    .map((t, i) => {
      const hits = (role: string): string => {
        sumParams.push(t, t);
        return `SUM(CASE WHEN e.role = '${role}' THEN (length(lower(e.text)) - length(replace(lower(e.text), ?, ''))) / length(?) ELSE 0 END)`;
      };
      return `${hits("user")} AS u${i}, ${hits("assistant")} AS a${i}`;
    })
    .join(", ");
  const having = termsLower.map((_, i) => `(u${i} + a${i}) > 0`);
  // Subagent and claude-mem observer transcripts are ingested as sessions but cannot be resumed.
  const whereParams: SQLQueryBindings[] = [];
  let where = "WHERE s.source_path NOT LIKE '%/subagents/%' AND s.source_path NOT LIKE '%observer-sessions%'";
  if (opts.agent) {
    where += " AND s.agent = ?";
    whereParams.push(opts.agent);
  }
  const havingParams: SQLQueryBindings[] = [];
  if (opts.days) {
    having.push("MAX(e.ts) >= ?");
    havingParams.push(Date.now() - opts.days * 86_400_000);
  }
  // Placeholders appear in SQL order: SELECT sums, WHERE, HAVING.
  const params = [...sumParams, ...whereParams, ...havingParams];
  const rows = db
    .query(
      `SELECT s.id, s.agent, s.cwd, s.git_branch, s.source_path,
              MAX(e.ts) AS last, SUM(CASE WHEN e.role = 'user' AND ${NOISE_SQL} THEN 1 ELSE 0 END) AS prompts, ${sums}
       FROM sessions s JOIN events e ON e.session_id = s.id
       ${where}
       GROUP BY s.id
       HAVING ${having.join(" AND ")}`,
    )
    .all(...params) as Array<Record<string, number | string | null>>;
  return rows.map((r) => {
    let score = 0;
    termsLower.forEach((_, i) => {
      score += 3 * Number(r[`u${i}`]) + Number(r[`a${i}`]);
    });
    return { ...(r as unknown as SessionRecord), last: Number(r.last), prompts: Number(r.prompts), score };
  });
}

/** Markdown table of sessions whose user/assistant text contains every term, best first. */
export function renderSessions(db: Database, terms: string[], opts: SessionsOptions = {}): string {
  const limit = opts.limit && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT;
  const termsLower = terms.map((t) => t.toLowerCase());
  const byEvents = findCandidates(db, termsLower, opts).sort((a, b) => b.score - a.score || b.last - a.last);
  if (byEvents.length === 0) return `No session mentions all of: ${terms.join(", ")}`;

  const ranked = byEvents.slice(0, limit * PRESELECT).map((c) => {
    const info = titleOf(db, c);
    return { c, info, score: c.score + 10 * countHits(info.title, termsLower) };
  });
  ranked.sort((a, b) => b.score - a.score || b.c.last - a.c.last);

  const lines = [
    "| # | last active | agent | title | folder | branch | prompts | score | handoff | id |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  ranked.slice(0, limit).forEach(({ c, info, score }, i) => {
    const meta = metaOf(c);
    const handoff = handoffsOf(db, c, info.custom).slice(-1)[0] ?? "-";
    const cells = [
      String(i + 1),
      formatWhen(c.last),
      c.agent,
      info.title,
      meta.cwd ? tildify(meta.cwd) : "?",
      meta.gitBranch ?? "-",
      String(c.prompts),
      String(score),
      handoff,
      nativeId(c.agent, c.source_path),
    ].map(cell);
    lines.push(`| ${cells.join(" | ")} |`);
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// resolve / resume / digest
// ---------------------------------------------------------------------------

/** Finds the one session whose native id starts with `prefix`; throws on 0 or >1 matches. */
export function resolveSession(db: Database, prefix: string): SessionRecord {
  const all = db.query("SELECT id, agent, cwd, git_branch, source_path FROM sessions").all() as SessionRecord[];
  const matches = all.filter((s) => nativeId(s.agent, s.source_path).startsWith(prefix));
  if (matches.length !== 1) {
    throw new Error(`${matches.length} sessions match id prefix '${prefix}'${matches.length ? "; give more characters" : ""}`);
  }
  return matches[0];
}

const RESUME_CMD: Record<string, (id: string) => string> = {
  "claude-code": (id) => `claude --resume ${id}`,
  codex: (id) => `codex resume ${id}`,
  opencode: (id) => `opencode --session ${id}`,
};

function resumeLine(s: SessionRecord, cwd: string | null): string {
  const build = RESUME_CMD[s.agent];
  if (!build) throw new Error(`no resume command for agent '${s.agent}'`);
  const cmd = build(nativeId(s.agent, s.source_path));
  return cwd ? `cd ${shQuote(cwd)} && ${cmd}` : cmd;
}

/** One shell line that resumes the session identified by `prefix`. */
export function renderResume(db: Database, prefix: string): string {
  const s = resolveSession(db, prefix);
  return resumeLine(s, metaOf(s).cwd);
}

function eventRows(db: Database, sessionId: number, role: string): Array<{ ts: number; text: string }> {
  return db
    .query("SELECT ts, text FROM events WHERE session_id = ? AND role = ? AND text IS NOT NULL AND trim(text) != '' ORDER BY ts, id")
    .all(sessionId, role) as Array<{ ts: number; text: string }>;
}

function editedFiles(db: Database, sessionId: number): Array<[string, number]> {
  const marks = EDIT_TOOLS.map(() => "?").join(", ");
  const rows = db
    .query(`SELECT tool_input FROM events WHERE session_id = ? AND tool IN (${marks}) AND tool_input IS NOT NULL`)
    .all(sessionId, ...EDIT_TOOLS) as Array<{ tool_input: string }>;
  const counts = new Map<string, number>();
  for (const r of rows) {
    try {
      const path = (JSON.parse(r.tool_input) as { file_path?: unknown }).file_path;
      if (typeof path === "string" && path) counts.set(path, (counts.get(path) ?? 0) + 1);
    } catch {
      // Truncated or non-JSON tool_input: nothing to attribute.
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15);
}

function gitActions(db: Database, sessionId: number): string[] {
  const rows = db
    .query("SELECT tool_input FROM events WHERE session_id = ? AND lower(tool) = 'bash' AND tool_input IS NOT NULL ORDER BY ts, id")
    .all(sessionId) as Array<{ tool_input: string }>;
  return rows
    .map((r) => commandOf(r.tool_input))
    .filter((cmd) => GIT_ACTION.test(cmd))
    .map((cmd) => (cmd.split("\n").find((l) => GIT_ACTION.test(l)) ?? cmd).slice(0, 140))
    .slice(-8);
}

/** Orientation digest of one session: titles, dates, edits, git actions, prompts, last replies. */
export function renderDigest(db: Database, prefix: string): string {
  const s = resolveSession(db, prefix);
  const info = titleOf(db, s);
  const meta = metaOf(s);
  const prompts = eventRows(db, s.id, "user").filter((p) => !NOISE.test(p.text.trim()));
  const replies = eventRows(db, s.id, "assistant");
  const span = db.query("SELECT MIN(ts) AS first, MAX(ts) AS last FROM events WHERE session_id = ?").get(s.id) as {
    first: number | null;
    last: number | null;
  };

  let folders = meta.cwd ? [meta.cwd] : [];
  let branches = meta.gitBranch ? [meta.gitBranch] : [];
  if (s.agent === "claude-code") {
    const tally = tallyTranscript(s.source_path);
    if (tally.cwds.size) folders = topKeys(tally.cwds, 3);
    if (tally.branches.size) branches = topKeys(tally.branches, 4);
  }
  const handoffs = handoffsOf(db, s, info.custom);

  const out = [
    `# ${info.title}`,
    `- id: ${nativeId(s.agent, s.source_path)}`,
    `- agent: ${s.agent}`,
    `- active: ${formatWhen(span.first)} to ${formatWhen(span.last)}, ${prompts.length} prompts`,
    `- folders: ${folders.join(", ") || "-"}`,
    `- branches: ${branches.join(", ") || "-"}`,
    `- handoffs: ${handoffs.join(", ") || "none"}`,
    `- resume: ${resumeLine(s, meta.cwd)}`,
    "",
    "## Files edited (most edits first)",
    ...editedFiles(db, s.id).map(([path, n]) => `- ${path} (${n})`),
    "",
    "## Git actions (last 8)",
    ...gitActions(db, s.id).map((cmd) => `- \`${cmd}\``),
    "",
    "## Your prompts",
  ];
  const shown =
    prompts.length <= 35
      ? prompts.map(formatPrompt)
      : [
          ...prompts.slice(0, 5).map(formatPrompt),
          `- ... ${prompts.length - 35} prompts skipped ...`,
          ...prompts.slice(-30).map(formatPrompt),
        ];
  out.push(...shown, "", "## Claude's last messages");
  for (const r of replies.slice(-2)) out.push("", r.text.trim().slice(0, 1500));
  return out.join("\n");
}

function formatPrompt(p: { ts: number; text: string }): string {
  return `- ${formatWhen(p.ts)} ${oneLine(p.text, 220)}`;
}
