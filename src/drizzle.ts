import { createHash } from "node:crypto";
import type { MigrationFormat, MigrationTree } from "./migrations.ts";

export interface DrizzleOptions {
  /** The migrations folder (`out` in drizzle.config.ts), relative to the repository root. Default `drizzle`. */
  readonly folder?: string;
  /** `migrationsTable`, if the app sets one. Default `__drizzle_migrations`. */
  readonly table?: string;
}

/**
 * Drizzle's migrations. The schema version is the number of migrations:
 * applied ones in a database (Drizzle never sets `user_version`), and listed
 * ones in the folder. Reads both layouts: `meta/_journal.json` next to
 * `0000_name.sql` files, and v1's `<timestamp>_<name>/migration.sql` folders.
 */
export function drizzle(options: DrizzleOptions = {}): MigrationFormat {
  const table = options.table ?? "__drizzle_migrations";
  return {
    name: "Drizzle",
    folder: (options.folder ?? "drizzle").replace(/^\.\//, "").replace(/\/+$/, ""),
    table,
    version: `SELECT count(*) FROM "${table.replaceAll('"', '""')}"`,
    // v1 records the wall-clock time each migration ran.
    volatile: [`${table}.applied_at`],
    describe(tree) {
      const files = journalFiles(tree) ?? folderFiles(tree);
      if (!files?.length) return undefined;
      // Contents only: `drizzle-kit up` moves every file without changing a migration.
      const contents = files.map((path) => tree.files.get(path) ?? "missing");
      return { version: files.length, fingerprint: createHash("sha256").update(contents.join("\n")).digest("hex") };
    },
  };
}

function journalFiles(tree: MigrationTree): string[] | undefined {
  if (!tree.files.has("meta/_journal.json")) return undefined;
  try {
    const { entries } = JSON.parse(tree.read("meta/_journal.json") ?? "") as { entries: { tag: string }[] };
    return entries.map((entry) => `${entry.tag}.sql`);
  } catch {
    return undefined; // a commit with a broken journal, such as a bad merge, shipped nothing
  }
}

const folderFiles = (tree: MigrationTree): string[] =>
  [...tree.files.keys()].filter((path) => /^[^/]+\/migration\.sql$/.test(path)).sort();
