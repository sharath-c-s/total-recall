import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentHash, insertEvent, insertSession, openDb } from "../src/store/db.ts";
import { renderDigest, renderResume, renderSessions } from "../src/sessions.ts";

const ROOT = "/tmp/total-recall-test-sessions";
const DB_PATH = `${ROOT}/recall.sqlite`;
const TRANSCRIPTS = `${ROOT}/projects`;
const HANDOFFS = `${ROOT}/handoffs`;

let db: Database;
let seq = 0;

type Role = "user" | "assistant" | "tool";

function addSession(agent: string, sourcePath: string, cwd: string | null = null, branch: string | null = null): number {
  return insertSession(db, { agent: agent as "claude-code", project: null, cwd, gitBranch: branch, startedAt: null, endedAt: null, sourcePath });
}

function addEvent(sessionId: number, agent: string, ts: number, role: Role, text: string | null, tool: string | null = null, toolInput: string | null = null): void {
  insertEvent(db, {
    sessionId,
    agent: agent as "claude-code",
    project: null,
    ts,
    role,
    tool,
    text,
    toolInput,
    toolOutput: null,
    toolOutputBytes: null,
    contentHash: contentHash(String(seq++), role, text, toolInput),
  });
}

function writeTranscript(name: string, records: Array<Record<string, unknown>>): string {
  mkdirSync(TRANSCRIPTS, { recursive: true });
  const path = join(TRANSCRIPTS, `${name}.jsonl`);
  writeFileSync(path, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return path;
}

const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

beforeEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(HANDOFFS, { recursive: true });
  process.env.TOTAL_RECALL_HANDOFFS_DIR = HANDOFFS;
  db = openDb(DB_PATH);
});

afterEach(() => {
  db.close();
  delete process.env.TOTAL_RECALL_HANDOFFS_DIR;
  rmSync(ROOT, { recursive: true, force: true });
});

function titleOf(output: string, row: number): string {
  return output.split("\n")[row + 2].split("|")[4].trim();
}

describe("renderSessions", () => {
  test("requires every term, in user or assistant text only", () => {
    const both = addSession("codex", "/x/rollout-2026-01-01T00-00-00-11111111-1111-1111-1111-111111111111.jsonl");
    addEvent(both, "codex", NOW, "user", "alpha work");
    addEvent(both, "codex", NOW, "assistant", "beta done");
    const onlyOne = addSession("codex", "/x/rollout-2026-01-01T00-00-00-22222222-2222-2222-2222-222222222222.jsonl");
    addEvent(onlyOne, "codex", NOW, "user", "alpha only");
    const toolOnly = addSession("codex", "/x/rollout-2026-01-01T00-00-00-33333333-3333-3333-3333-333333333333.jsonl");
    addEvent(toolOnly, "codex", NOW, "user", "alpha too");
    addEvent(toolOnly, "codex", NOW, "tool", null, "bash", '{"command":"echo beta"}');

    const out = renderSessions(db, ["alpha", "beta"]);
    expect(out).toContain("11111111-1111-1111-1111-111111111111");
    expect(out).not.toContain("22222222");
    expect(out).not.toContain("33333333");
  });

  test("skips subagent and observer transcripts, and counts prompts without noise", () => {
    const main = addSession("claude-code", "/p/-repo/aaaaaaaa-0000-0000-0000-000000000000.jsonl");
    addEvent(main, "claude-code", NOW, "user", "gamma task");
    addEvent(main, "claude-code", NOW, "user", "<command-name>/clear</command-name>");
    const sub = addSession("claude-code", "/p/-repo/aaaaaaaa-0000-0000-0000-000000000000/subagents/agent-1.jsonl");
    addEvent(sub, "claude-code", NOW, "user", "gamma subtask");
    const observer = addSession("claude-code", "/p/-Users-me--claude-mem-observer-sessions/bbbbbbbb.jsonl");
    addEvent(observer, "claude-code", NOW, "user", "gamma observed");

    const out = renderSessions(db, ["gamma"]);
    expect(out).toContain("aaaaaaaa-0000-0000-0000-000000000000");
    expect(out).not.toContain("agent-1");
    expect(out).not.toContain("bbbbbbbb");
    expect(out.split("\n")[2].split("|")[7].trim()).toBe("1");
  });

  test("empty result message", () => {
    expect(renderSessions(db, ["nothing", "here"])).toBe("No session mentions all of: nothing, here");
  });

  test("ranks title hit above prompt hit above assistant hit, then recency", () => {
    const titled = writeTranscript("aaaaaaaa-0000-0000-0000-000000000001", [
      { type: "ai-title", aiTitle: "old title" },
      { type: "custom-title", customTitle: "widget_rename" },
    ]);
    const s1 = addSession("claude-code", titled);
    addEvent(s1, "claude-code", NOW - 3 * DAY, "assistant", "widget");
    const s2 = addSession("codex", "/x/rollout-2026-01-01T00-00-00-44444444-4444-4444-4444-444444444444.jsonl");
    addEvent(s2, "codex", NOW - 2 * DAY - HOUR, "user", "start here");
    addEvent(s2, "codex", NOW - 2 * DAY, "user", "widget please");
    const s3 = addSession("codex", "/x/rollout-2026-01-01T00-00-00-55555555-5555-5555-5555-555555555555.jsonl");
    addEvent(s3, "codex", NOW - 1 * DAY - HOUR, "user", "begin");
    addEvent(s3, "codex", NOW - 1 * DAY, "assistant", "the widget is ready");

    const out = renderSessions(db, ["widget"]);
    expect(titleOf(out, 0)).toBe("widget_rename");
    const ids = out.split("\n").slice(2).map((l) => l.split("|")[10].trim());
    expect(ids).toEqual(["aaaaaaaa-0000-0000-0000-000000000001", "44444444-4444-4444-4444-444444444444", "55555555-5555-5555-5555-555555555555"]);
  });

  test("--agent and --days filters", () => {
    const old = addSession("codex", "/x/rollout-2026-01-01T00-00-00-66666666-6666-6666-6666-666666666666.jsonl");
    addEvent(old, "codex", NOW - 30 * DAY, "user", "gadget");
    const fresh = addSession("opencode", "opencode:ses_fresh1");
    addEvent(fresh, "opencode", NOW - HOUR, "user", "gadget");

    expect(renderSessions(db, ["gadget"], { days: 7 })).not.toContain("66666666");
    expect(renderSessions(db, ["gadget"], { days: 7 })).toContain("ses_fresh1");
    expect(renderSessions(db, ["gadget"], { agent: "codex" })).toContain("66666666");
    expect(renderSessions(db, ["gadget"], { agent: "codex" })).not.toContain("ses_fresh1");
  });

  test("--agent and --days together bind to the right placeholders", () => {
    const hit = addSession("codex", "/x/rollout-2026-01-01T00-00-00-88888888-8888-8888-8888-888888888888.jsonl");
    addEvent(hit, "codex", NOW - HOUR, "user", "sprocket");
    const stale = addSession("codex", "/x/rollout-2026-01-01T00-00-00-99999999-9999-9999-9999-999999999999.jsonl");
    addEvent(stale, "codex", NOW - 30 * DAY, "user", "sprocket");
    const other = addSession("opencode", "opencode:ses_other1");
    addEvent(other, "opencode", NOW - HOUR, "user", "sprocket");

    const out = renderSessions(db, ["sprocket"], { agent: "codex", days: 7 });
    expect(out).toContain("88888888");
    expect(out).not.toContain("99999999");
    expect(out).not.toContain("ses_other1");
  });

  test("table cells escape pipes and collapse whitespace", () => {
    const path = writeTranscript("ffffffff-0000-0000-0000-000000000006", [{ type: "custom-title", customTitle: "a|b\n  c" }]);
    const s = addSession("claude-code", path, "/p");
    addEvent(s, "claude-code", NOW, "user", "cellword");
    expect(renderSessions(db, ["cellword"]).split("\n")[2]).toContain("| a\\|b c |");
  });

  test("falls back to the transcript for cwd and branch when sessions.cwd is NULL", () => {
    const path = writeTranscript("bbbbbbbb-0000-0000-0000-000000000002", [
      { type: "file-history-snapshot" },
      { type: "user", cwd: "/fake/proj", gitBranch: "feat/x", timestamp: "2026-01-01T00:00:00Z" },
    ]);
    const s = addSession("claude-code", path);
    addEvent(s, "claude-code", NOW, "user", "gizmo");
    const row = renderSessions(db, ["gizmo"]).split("\n")[2];
    expect(row).toContain("| /fake/proj |");
    expect(row).toContain("| feat/x |");
  });

  test("detects handoffs from ln -s, keeps only existing files, shows the last", () => {
    writeFileSync(join(HANDOFFS, "first_one.md"), "x");
    writeFileSync(join(HANDOFFS, "second_one.md"), "x");
    const path = writeTranscript("cccccccc-0000-0000-0000-000000000003", [{ type: "user", cwd: "/p" }]);
    const s = addSession("claude-code", path, "/p");
    addEvent(s, "claude-code", NOW, "user", "doohickey");
    for (const name of ["first_one", "second_one", "ghost_one"]) {
      addEvent(s, "claude-code", NOW, "tool", null, "Bash", JSON.stringify({ command: `ln -s /vault/${name}.md ~/.claude/handoffs/${name}.md` }));
    }
    expect(renderSessions(db, ["doohickey"]).split("\n")[2]).toContain("| second_one |");
    expect(renderDigest(db, "cccccccc")).toContain("- handoffs: first_one, second_one");
  });
});

describe("handoff matching", () => {
  const sessionTitled = (custom: string, id: string): void => {
    const path = writeTranscript(id, [{ type: "custom-title", customTitle: custom }]);
    const s = addSession("claude-code", path, "/p");
    addEvent(s, "claude-code", NOW, "user", "handoffword");
  };

  test("title root matches exactly, and orders by numeric suffix", () => {
    for (const f of ["foo", "foo_2", "foo_10", "foobar"]) writeFileSync(join(HANDOFFS, `${f}.md`), "x");
    sessionTitled("foo_2", "11111111-0000-0000-0000-000000000007");
    const out = renderDigest(db, "11111111-0000");
    expect(out).toContain("- handoffs: foo, foo_2, foo_10\n");
    expect(renderSessions(db, ["handoffword"]).split("\n")[2]).toContain("| foo_10 |");
  });

  test("two ln -s in one command yield both handoffs", () => {
    writeFileSync(join(HANDOFFS, "one.md"), "x");
    writeFileSync(join(HANDOFFS, "two.md"), "x");
    const path = writeTranscript("22222222-0000-0000-0000-000000000008", [{ type: "user", cwd: "/p" }]);
    const s = addSession("claude-code", path, "/p");
    addEvent(s, "claude-code", NOW, "user", "x");
    addEvent(s, "claude-code", NOW, "tool", null, "Bash", JSON.stringify({ command: "ln -s /v/one.md ~/.claude/handoffs/one.md && ln -s /v/two.md ~/.claude/handoffs/two.md" }));
    expect(renderDigest(db, "22222222-0000")).toContain("- handoffs: one, two\n");
  });
});

describe("resume and digest", () => {
  test("resume line per agent, and without cwd", () => {
    const cc = addSession("claude-code", `${TRANSCRIPTS}/dddddddd-0000-0000-0000-000000000004.jsonl`, "/w/cc");
    const cx = addSession("codex", "/x/rollout-2026-01-01T00-00-00-77777777-7777-7777-7777-777777777777.jsonl", "/w/cx");
    const oc = addSession("opencode", "opencode:ses_abc123", "/w/oc");
    const none = addSession("opencode", "opencode:ses_nocwd");
    expect([cc, cx, oc, none].every((n) => n > 0)).toBe(true);

    expect(renderResume(db, "dddddddd")).toBe("cd '/w/cc' && claude --resume dddddddd-0000-0000-0000-000000000004");
    expect(renderResume(db, "77777777")).toBe("cd '/w/cx' && codex resume 77777777-7777-7777-7777-777777777777");
    expect(renderResume(db, "ses_abc")).toBe("cd '/w/oc' && opencode --session ses_abc123");
    expect(renderResume(db, "ses_nocwd")).toBe("opencode --session ses_nocwd");
  });

  test("resume line single-quotes a cwd with a space and a quote", () => {
    addSession("opencode", "opencode:ses_quote", "/w/it's here");
    expect(renderResume(db, "ses_quote")).toBe("cd '/w/it'\\''s here' && opencode --session ses_quote");
  });

  test("unknown agent has no resume command", () => {
    addSession("mystery", "mystery:abc");
    expect(() => renderResume(db, "mystery:abc")).toThrow("no resume command");
  });

  test("git actions show the first matching line of a multi-line command", () => {
    const s = addSession("opencode", "opencode:ses_git", "/w/g");
    addEvent(s, "opencode", NOW, "user", "hi");
    addEvent(s, "opencode", NOW, "tool", null, "Bash", JSON.stringify({ command: "cd x && export A=1\ngit push origin HEAD" }));
    expect(renderDigest(db, "ses_git")).toContain("- `git push origin HEAD`");
  });

  test("prefix with 0 or >1 matches throws", () => {
    addSession("opencode", "opencode:ses_same1");
    addSession("opencode", "opencode:ses_same2");
    expect(() => renderResume(db, "ses_same")).toThrow("2 sessions match");
    expect(() => renderResume(db, "zzz")).toThrow("0 sessions match");
    expect(() => renderDigest(db, "ses_same")).toThrow("2 sessions match");
  });

  test("digest has every section, skips noise prompts, truncates", () => {
    const s = addSession("opencode", "opencode:ses_digest", "/w/d");
    addEvent(s, "opencode", NOW - 5 * HOUR, "user", "<system-reminder>ignore me</system-reminder>");
    addEvent(s, "opencode", NOW - 4 * HOUR, "user", `real   prompt ${"x".repeat(400)}`);
    addEvent(s, "opencode", NOW - 3 * HOUR, "tool", null, "Edit", JSON.stringify({ file_path: "/w/d/a.ts" }));
    addEvent(s, "opencode", NOW - 3 * HOUR, "tool", null, "Write", JSON.stringify({ file_path: "/w/d/a.ts" }));
    addEvent(s, "opencode", NOW - 3 * HOUR, "tool", null, "Edit", JSON.stringify({ file_path: "/w/d/b.ts" }));
    addEvent(s, "opencode", NOW - 2 * HOUR, "tool", null, "Bash", JSON.stringify({ command: "git commit -m 'msg'\nsecond line" }));
    addEvent(s, "opencode", NOW - 2 * HOUR, "tool", null, "Bash", JSON.stringify({ command: "ls" }));
    addEvent(s, "opencode", NOW - HOUR, "assistant", "first reply");
    addEvent(s, "opencode", NOW - HOUR + 1, "assistant", "second reply");
    addEvent(s, "opencode", NOW - HOUR + 2, "assistant", "z".repeat(2000));

    const out = renderDigest(db, "ses_digest");
    for (const h of ["## Files edited (most edits first)", "## Git actions (last 8)", "## Your prompts", "## Claude's last messages"]) {
      expect(out).toContain(h);
    }
    expect(out).toContain("- /w/d/a.ts (2)");
    expect(out.indexOf("a.ts (2)")).toBeLessThan(out.indexOf("b.ts (1)"));
    expect(out).toContain("- `git commit -m 'msg'`");
    expect(out).not.toContain("`ls`");
    expect(out).not.toContain("ignore me");
    expect(out).toContain(`real prompt ${"x".repeat(206)}`);
    expect(out).not.toContain("x".repeat(221));
    expect(out).toContain("- resume: cd '/w/d' && opencode --session ses_digest");
    expect(out).not.toContain("first reply");
    expect(out).toContain("second reply");
    expect(out).toContain("z".repeat(1500));
    expect(out).not.toContain("z".repeat(1501));
    expect(out.split("\n")[0]).toBe(`# real prompt ${"x".repeat(48)}`);
  });

  test("digest shows first 5 and last 30 prompts with a skipped line when over 35", () => {
    const s = addSession("opencode", "opencode:ses_many", "/w/m");
    for (let i = 1; i <= 40; i++) addEvent(s, "opencode", NOW - (41 - i) * HOUR, "user", `prompt number ${i}`);
    const out = renderDigest(db, "ses_many");
    expect(out).toContain("- ... 5 prompts skipped ...");
    expect(out).toContain("prompt number 5\n");
    expect(out).not.toContain("prompt number 6\n");
    expect(out).toContain("prompt number 11\n");
    expect(out).not.toContain("prompt number 10\n");
    expect(out).toContain("prompt number 40");
  });

  test("claude title comes from the transcript, custom beating ai", () => {
    const path = writeTranscript("eeeeeeee-0000-0000-0000-000000000005", [
      { type: "ai-title", aiTitle: "first ai" },
      { type: "ai-title", aiTitle: "last ai" },
      { type: "user", cwd: "/c1", gitBranch: "main" },
      { type: "user", cwd: "/c1", gitBranch: "HEAD" },
      { type: "assistant", cwd: "/c2", gitBranch: "dev" },
    ]);
    const s = addSession("claude-code", path);
    addEvent(s, "claude-code", NOW, "user", "hello");
    let out = renderDigest(db, "eeeeeeee");
    expect(out.split("\n")[0]).toBe("# last ai");
    expect(out).toContain("- folders: /c1, /c2");
    expect(out).toContain("- branches: main, dev");
    expect(out).toContain("- resume: cd '/c1' && claude --resume eeeeeeee-0000-0000-0000-000000000005");
    writeFileSync(path, `${JSON.stringify({ type: "custom-title", customTitle: "named" })}\n${JSON.stringify({ type: "ai-title", aiTitle: "later ai" })}\n`);
    out = renderDigest(db, "eeeeeeee");
    expect(out.split("\n")[0]).toBe("# named");
    expect(existsSync(path)).toBe(true);
  });
});
