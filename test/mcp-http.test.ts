import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, insertEvent, insertSession, contentHash } from "../src/store/db.ts";

// `recall mcp --http` must serve the same tools as stdio, to several clients, from one
// process. Spawns the real server (as the LaunchAgent does) and talks plain HTTP to it.

const dir = mkdtempSync(join(tmpdir(), "tr-mcp-http-"));
const dbPath = join(dir, "recall.db");
const port = 20000 + Math.floor(Math.random() * 20000);
const endpoint = `http://127.0.0.1:${port}/mcp`;
let proc: ReturnType<typeof Bun.spawn> | null = null;

afterAll(() => {
  proc?.kill();
  rmSync(dir, { recursive: true, force: true });
});

function seed(): void {
  const db = openDb(dbPath);
  const sessionId = insertSession(db, {
    agent: "claude-code",
    project: "proj",
    cwd: null,
    gitBranch: null,
    startedAt: Date.now(),
    endedAt: null,
    sourcePath: "test-source",
  });
  insertEvent(db, {
    sessionId,
    agent: "claude-code",
    project: "proj",
    ts: Date.now(),
    role: "assistant",
    tool: null,
    text: "the zzzhttpterm marker for the mcp http test",
    toolInput: null,
    toolOutput: null,
    toolOutputBytes: 0,
    contentHash: contentHash("zzzhttpterm-mcp-test"),
  });
  db.close();
}

async function rpc(body: unknown): Promise<Response> {
  return fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
  });
}

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      return;
    } catch {
      await Bun.sleep(100);
    }
  }
  throw new Error("recall mcp --http did not start");
}

test("recall mcp --http serves initialize and search to independent clients", async () => {
  seed();
  proc = Bun.spawn(["bun", "bin/recall.ts", "mcp", "--http", "--port", String(port)], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, TOTAL_RECALL_DB: dbPath },
    stdout: "pipe",
    stderr: "pipe",
  });
  await waitForServer();

  const init = await rpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
  });
  expect(init.status).toBe(200);
  expect(((await init.json()) as { result: { serverInfo: unknown } }).result.serverInfo).toBeDefined();

  // Two clients at once, no session header: stateless serving answers both.
  const call = (id: number) =>
    rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "search", arguments: { query: "zzzhttpterm" } } });
  const responses = await Promise.all([call(2), call(3)]);
  for (const response of responses) {
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: { structuredContent: { hits: unknown[] } } };
    expect(body.result.structuredContent.hits.length).toBeGreaterThan(0);
  }

  expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);
});
