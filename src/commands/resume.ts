import { openDb } from "../store/db.ts";
import { renderResume } from "../sessions.ts";

/** `recall resume <id-or-prefix>` */
export function run(args: string[]): void {
  const prefix = args[0];
  if (!prefix) {
    console.error("Usage: recall resume <id-or-prefix>");
    process.exit(1);
  }

  const db = openDb();
  try {
    console.log(renderResume(db, prefix));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  } finally {
    db.close();
  }
}
