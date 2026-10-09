import { openDb } from "../store/db.ts";
import { renderSessions } from "../sessions.ts";
import type { SessionsOptions } from "../sessions.ts";

const USAGE = "Usage: recall sessions <term> [<term>...] [--agent A] [--days N] [--limit N]";

/** `recall sessions <term>... [--agent] [--days] [--limit]` */
export function run(args: string[]): void {
  const terms: string[] = [];
  const opts: SessionsOptions = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--agent":
        opts.agent = args[++i];
        break;
      case "--days":
        opts.days = Number(args[++i]);
        break;
      case "--limit":
        opts.limit = Number(args[++i]);
        break;
      default:
        terms.push(arg);
    }
  }

  const usable = terms.filter((t) => t.trim());
  const badNumber = (n: number | undefined): boolean => n !== undefined && !(n > 0);
  if (usable.length === 0 || badNumber(opts.days) || badNumber(opts.limit)) {
    console.error(USAGE);
    process.exit(1);
  }

  const db = openDb();
  try {
    console.log(renderSessions(db, usable, opts));
  } finally {
    db.close();
  }
}
