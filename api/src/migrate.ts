import { readdir, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createDb, withTx, type Db } from "./db.ts";

const dir = new URL("../migrations/", import.meta.url);

export async function migrate(db: Db): Promise<string[]> {
  return withTx(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('dibshub-migrate'))");
    await tx.query("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())");
    const done = new Set((await tx.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    const pending = (await readdir(dir)).filter((f) => f.endsWith(".sql") && !done.has(f)).sort();
    for (const name of pending) {
      await tx.query(await readFile(new URL(name, dir), "utf8"));
      await tx.query("INSERT INTO schema_migrations (name) VALUES ($1)", [name]);
    }
    return pending;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
  const db = createDb(process.env.DATABASE_URL);
  const applied = await migrate(db);
  console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date");
  await db.end();
}
