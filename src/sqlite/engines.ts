import { existsSync, openSync, readSync, closeSync, symlinkSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compileLibrary } from "../compile.ts";
import { cacheDirectory, type LoadedConfig, type SqliteEngine } from "../config.ts";
import { Scratch } from "../files.ts";

/** How to run a release on another SQLite. */
export interface Engine {
  readonly version: string;
  /** The Node or Electron program to run it with. */
  readonly node?: string;
  readonly env: Readonly<Record<string, string>>;
}

// What the SQLite of phones, distributions and language runtimes commonly has.
const FEATURES = ["FTS3", "FTS3_PARENTHESIS", "FTS4", "FTS5", "RTREE", "JSON1", "COLUMN_METADATA", "DBSTAT_VTAB", "DESERIALIZE", "MATH_FUNCTIONS", "PREUPDATE_HOOK", "SESSION", "UNLOCK_NOTIFY"]
  .map((name) => `-DSQLITE_ENABLE_${name}`);

/** Makes an engine from the config ready. Links to its library go into `scratch`. */
export async function prepareEngine(loaded: LoadedConfig, engine: SqliteEngine, scratch: Scratch): Promise<Engine> {
  const { version, env = {} } = engine;
  const file = (path: string) => {
    const absolute = resolve(loaded.directory, path);
    if (!existsSync(absolute)) throw new Error(`${absolute} does not exist`);
    return absolute;
  };
  // Electron runs as plain Node with this; Node ignores it.
  if (engine.node) return { version, node: file(engine.node), env: { ELECTRON_RUN_AS_NODE: "1", ...env } };
  if (!engine.library) return { version, env };
  let library = file(engine.library);
  if (library.endsWith(".c")) {
    library = await compileLibrary({
      what: `compiling SQLite ${version}`, source: library, cacheDirectory: cacheDirectory(loaded), folder: "sqlite",
      flags: {
        darwin: [...FEATURES, "-Wl,-compatibility_version,9.0.0", "-Wl,-current_version,9.6.0"],
        linux: [...FEATURES, "-Wl,-soname,libsqlite3.so.0"],
      },
      libraries: { linux: ["-lm", "-ldl", "-lpthread"] },
    });
  }
  const darwin = process.platform === "darwin";
  const directory = scratch.directory("sqlite");
  for (const name of darwin ? ["libsqlite3.dylib", "libsqlite3.0.dylib"] : ["libsqlite3.so.0", "libsqlite3.so"]) symlinkSync(library, join(directory, name));
  const variable = darwin ? "DYLD_LIBRARY_PATH" : "LD_LIBRARY_PATH";
  const before = env[variable] ?? process.env[variable];
  return { version, env: { ...env, [variable]: [directory, ...(before ? [before] : [])].join(delimiter) } };
}

/**
 * The version of SQLite that last changed a database, which it writes into
 * the file's header (offset 96). Reads a copy, so that a WAL is included.
 */
export function writtenBy(directory: string, database: string): string | undefined {
  const scratch = new Scratch();
  try {
    const path = join(scratch.copy(directory, "header"), database);
    if (!existsSync(path)) return undefined;
    const db = new DatabaseSync(path);
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
    const header = Buffer.alloc(100);
    const fd = openSync(path, "r");
    try { if (readSync(fd, header, 0, 100, 0) < 100) return undefined; } finally { closeSync(fd); }
    const number = header.readUInt32BE(96);
    return `${Math.floor(number / 1_000_000)}.${Math.floor(number / 1000) % 1000}.${number % 1000}`;
  } catch {
    return undefined;
  } finally {
    scratch.dispose();
  }
}

/** Whether a program failed to start because its SQLite library does not fit it, rather than by itself. */
export function libraryRejected(text: string): boolean {
  return /symbol lookup error|undefined symbol|Symbol not found|incompatible library version|version `[^']*' not found/.test(text) && /sqlite/i.test(text);
}
