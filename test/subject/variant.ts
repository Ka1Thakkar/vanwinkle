import { defineConfig, type Config, type Runtime } from "../../src/index.ts";

interface AppOptions {
  readonly transactional?: boolean;
  readonly refuseNewer?: boolean;
  readonly backup?: boolean;
  readonly backupOnce?: boolean;
  readonly sweepAfter?: number;
  readonly dropPinned?: boolean;
  readonly doubleIds?: boolean;
  readonly freshSchema?: boolean;
  readonly stamp?: boolean;
  readonly clearStaleWal?: boolean;
}

interface Handle {
  readonly db: import("node:sqlite").DatabaseSync;
  readonly schemaVersion: number;
  close(): void;
}

/** The synthetic notes app at three schema versions, with one bug switched on. */
export function variant(bugs: AppOptions = {}, overrides: Partial<Config> = {}): Config & { runtime: Runtime } {
  return defineConfig({
    subject: "notes",
    database: "notes.sqlite",
    releases: [1, 2, 3].map((version) => ({
      id: `r${version}`,
      schemaVersion: version,
      module: "../app.mjs",
      options: { ...bugs, version },
    })),
    refusal: /newer than this build/,
    runtime: {
      open: (app, path, release) => app.makeApp(release.options).open(path) as Handle,
      close: (handle: Handle) => handle.close(),
      seed(handle: Handle, release) {
        const { db } = handle;
        db.exec("INSERT INTO notes (id, body) VALUES (1, 'alpha'), (2, 'beta'), (3, 'gamma')");
        if (release.schemaVersion >= 2) db.exec("UPDATE notes SET pinned = 1 WHERE id = 2");
        if (release.schemaVersion >= 3) {
          db.exec("INSERT INTO tags (id, name) VALUES (1, 'work')");
          db.exec("UPDATE notes SET tag_id = 1 WHERE id = 3");
        }
      },
      probe: (handle: Handle) => {
        const statement = handle.db.prepare("SELECT id, body FROM notes ORDER BY id");
        statement.setReadBigInts(true);
        return statement.all();
      },
    },
    invariants: [{ name: "note bodies are never empty", sql: "SELECT id FROM notes WHERE trim(body) = ''" }],
    ...overrides,
  }) as Config & { runtime: Runtime };
}
