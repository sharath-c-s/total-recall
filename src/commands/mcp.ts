import { openDb } from "../store/db.ts";
import { startHttpServer, startStdioServer } from "../mcp/server.ts";

const DEFAULT_HTTP_PORT = 18990;

/**
 * `recall mcp`: starts the MCP server (search/timeline/get) on stdio, for Claude Code,
 * Codex, and opencode. `recall mcp --http [--port N] [--host H]` serves the same tools
 * over streamable HTTP at `http://H:N/mcp` instead (default 127.0.0.1:18990), so one
 * process can serve every session.
 */
export async function run(args: string[]): Promise<void> {
  const http = args.includes("--http");
  const port = Number(optionValue(args, "--port") ?? DEFAULT_HTTP_PORT);
  const host = optionValue(args, "--host") ?? "127.0.0.1";
  if (http && (!Number.isInteger(port) || port <= 0 || port > 65535)) {
    throw new Error(`--port must be an integer from 1 to 65535, got ${optionValue(args, "--port")}`);
  }

  const db = openDb();
  if (!http) {
    try {
      await startStdioServer(db);
    } finally {
      db.close();
    }
    return;
  }

  const server = startHttpServer(db, { host, port });
  console.error(`recall mcp: serving http://${host}:${server.port}/mcp`);
  await new Promise<void>((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => resolve());
  });
  server.stop(true);
  db.close();
}

function optionValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}
