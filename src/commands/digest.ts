import { openDb } from "../store/db.ts";
import { renderDigest } from "../sessions.ts";

/** `recall digest <id-or-prefix>` */
export function run(args: string[]): void {
  const prefix = args[0];
  if (!prefix) {
    console.error("Usage: recall digest <id-or-prefix>");
    process.exit(1);
  }

  const db = openDb();
  try {
    console.log(renderDigest(db, prefix));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  } finally {
    db.close();
  }
}
