/**
 * Stage A crash instrumentation. It runs inside the child process before the
 * release's code is imported, and turns every durable action that touches the
 * work directory into a numbered event:
 *
 * - each statement that writes, just before it runs: `exec` scripts are run
 *   one statement at a time, and prepared statements on every run
 *   (callbacks while SQLite compiles one statement are one crash point:
 *   nothing reaches disk until it runs)
 * - each mutating `node:fs` call on a path inside the work directory (sync,
 *   callback and promise forms), and writes, syncs and truncates through
 *   descriptors and file handles opened there; a write stream gets one point
 *   when it opens
 * - each close of a database connection
 *
 * In "record" mode the events are collected. In "kill" mode the process
 * SIGKILLs itself just before event N, leaving the files exactly as a crash
 * would.
 */
import fs from "node:fs";
import { resolve, sep } from "node:path";
import sqlite from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { pragmaWrite, splitStatements, statementLabel } from "../sqlite/sql.ts";

export interface CrashEvent {
  readonly index: number;
  readonly kind: "sql" | "run" | "fs" | "close";
  readonly label: string;
  /** True when an explicit transaction was open, so a crash here should roll back. */
  readonly inTransaction: boolean;
}

export type CrashMode = { readonly mode: "record" } | { readonly mode: "kill"; readonly at: number };

// SQLite authorizer action codes that change the database or its connection state.
// Reads (20), SELECT (21), functions (31) and recursive CTEs (33) are not events.
const ACTIONS: Record<number, string> = {
  1: "CREATE INDEX", 2: "CREATE TABLE", 3: "CREATE TEMP INDEX", 4: "CREATE TEMP TABLE",
  5: "CREATE TEMP TRIGGER", 6: "CREATE TEMP VIEW", 7: "CREATE TRIGGER", 8: "CREATE VIEW",
  9: "DELETE", 10: "DROP INDEX", 11: "DROP TABLE", 12: "DROP TEMP INDEX", 13: "DROP TEMP TABLE",
  14: "DROP TEMP TRIGGER", 15: "DROP TEMP VIEW", 16: "DROP TRIGGER", 17: "DROP VIEW",
  18: "INSERT", 19: "PRAGMA", 22: "TRANSACTION", 23: "UPDATE", 24: "ATTACH", 25: "DETACH",
  26: "ALTER TABLE", 27: "REINDEX", 28: "ANALYZE", 29: "CREATE VTABLE", 30: "DROP VTABLE", 32: "SAVEPOINT",
};

const MUTATING_FS = [
  "writeFileSync", "appendFileSync", "renameSync", "rmSync", "unlinkSync", "copyFileSync",
  "cpSync", "truncateSync", "chmodSync", "mkdirSync", "rmdirSync", "symlinkSync", "linkSync",
] as const;

export function installCrashInstrumentation(
  workDir: string,
  mode: CrashMode,
  onKill: (event: CrashEvent) => void,
): () => CrashEvent[] {
  // Both spellings: on macOS the temp dir is a symlink (/var → /private/var), and
  // SQLite reports the resolved path while app code uses the one it was given.
  const roots = [...new Set([resolve(workDir), fs.realpathSync(workDir)])].map((root) => root + sep);
  const root = roots[0]!;
  const inside = (path: unknown) => {
    if (typeof path !== "string" && !(path instanceof URL) && !Buffer.isBuffer(path)) return false;
    const text = resolve(path instanceof URL ? path.pathname : String(path));
    return roots.some((candidate) => text.startsWith(candidate));
  };
  const events: CrashEvent[] = [];
  let paused = 0;

  function event(kind: CrashEvent["kind"], rawLabel: string, inTransaction: boolean): void {
    if (paused) return;
    const label = stableLabel(rawLabel);
    const next: CrashEvent = { index: events.length, kind, label, inTransaction };
    if (mode.mode === "kill" && next.index === mode.at) {
      paused++;
      onKill(next);
      process.kill(process.pid, "SIGKILL");
    }
    events.push(next);
  }

  // node:fs: patch the shared module objects (fs and fs.promises), then sync
  // the ESM named exports. The event fires when the call starts, before the
  // operation, for the sync, callback and promise forms alike.
  const fsAny = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => unknown>;
  const twoPaths = new Set(["rename", "copyFile", "cp", "symlink", "link"]);
  const relative = (path: unknown) => String(path instanceof URL ? path.pathname : path).slice(root.length - 1);
  const opensForWrite = (flags: unknown) =>
    typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0 : /[wa+]/.test(String(flags ?? "r"));
  function wrap(target: Record<string, (...args: unknown[]) => unknown>, name: string, base: string, prefix: string): void {
    const real = target[name];
    if (typeof real !== "function") return;
    target[name] = function (this: unknown, ...args: unknown[]) {
      const touched = args.slice(0, twoPaths.has(base) ? 2 : 1);
      if (touched.some(inside)) event("fs", `${prefix}${base} ${touched.map(relative).join(" → ")}`, false);
      return real.apply(this, args);
    };
  }
  for (const base of MUTATING_FS.map((name) => name.replace(/Sync$/, ""))) {
    wrap(fsAny, `${base}Sync`, base, "fs.");
    wrap(fsAny, base, base, "fs.");
    wrap(promises, base, base, "fs.promises.");
  }
  // Opening for write; writes through descriptors opened here count too.
  const descriptors = new Set<number>();
  const realOpenSync = fs.openSync;
  fsAny.openSync = function (this: unknown, ...args: unknown[]) {
    const tracked = opensForWrite(args[1]) && inside(args[0]);
    if (tracked) event("fs", `fs.open ${relative(args[0])} ${String(args[1])}`, false);
    const fd = (realOpenSync as (...a: unknown[]) => number).apply(this, args);
    if (tracked) descriptors.add(fd);
    return fd;
  };
  // Descriptor operations, sync and callback forms, for descriptors opened here.
  for (const name of ["write", "writev", "fsync", "fdatasync", "ftruncate"]) {
    for (const form of [`${name}Sync`, name]) {
      const real = fsAny[form];
      if (typeof real !== "function") continue;
      fsAny[form] = function (this: unknown, ...args: unknown[]) {
        if (descriptors.has(args[0] as number)) event("fs", `fs.${name} (descriptor)`, false);
        return real.apply(this, args);
      };
    }
  }
  for (const form of ["closeSync", "close"]) {
    const real = fsAny[form]!;
    fsAny[form] = function (this: unknown, ...args: unknown[]) {
      descriptors.delete(args[0] as number);
      return real.apply(this, args);
    };
  }
  // Callback open: track the descriptor it hands back.
  const realOpen = fsAny.open!;
  fsAny.open = function (this: unknown, ...args: unknown[]) {
    const callback = args.at(-1);
    const flags = typeof args[1] === "function" ? undefined : args[1];
    const tracked = opensForWrite(flags) && inside(args[0]);
    if (tracked) event("fs", `fs.open ${relative(args[0])} ${String(flags)}`, false);
    if (tracked && typeof callback === "function") {
      args[args.length - 1] = (error: unknown, fd: number) => {
        if (!error) descriptors.add(fd);
        (callback as (e: unknown, fd: number) => void)(error, fd);
      };
    }
    return realOpen.apply(this, args);
  };
  // Promise open: crash points on the handle's writes, syncs and truncates.
  const realPromisesOpen = promises.open!;
  promises.open = async function (this: unknown, ...args: unknown[]) {
    const tracked = opensForWrite(args[1]) && inside(args[0]);
    if (tracked) event("fs", `fs.promises.open ${relative(args[0])} ${String(args[1])}`, false);
    const handle = (await realPromisesOpen.apply(this, args)) as Record<string, (...a: unknown[]) => unknown>;
    if (tracked) {
      for (const method of ["write", "writev", "writeFile", "appendFile", "truncate", "sync", "datasync"]) {
        const real = handle[method];
        if (typeof real !== "function") continue;
        handle[method] = function (this: unknown, ...methodArgs: unknown[]) {
          event("fs", `filehandle.${method} (descriptor)`, false);
          return real.apply(this, methodArgs);
        };
      }
    }
    return handle;
  };
  // Coarse: one point when a write stream opens, not per write.
  const realCreateWriteStream = fsAny.createWriteStream!;
  fsAny.createWriteStream = function (this: unknown, ...args: unknown[]) {
    if (inside(args[0])) event("fs", `fs.createWriteStream ${relative(args[0])}`, false);
    return realCreateWriteStream.apply(this, args);
  };
  syncBuiltinESMExports();

  // node:sqlite: patch prototypes (swapping the exported class does not reach importers).
  const database = sqlite.DatabaseSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const statement = sqlite.StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const armed = new WeakMap<object, boolean>();
  const owners = new WeakMap<object, sqlite.DatabaseSync>();
  /** What compiling a statement reported: whether it writes, and a label. */
  const writes = new WeakMap<object, string | null>();
  let compiling: string[] | null = null;

  function arm(db: sqlite.DatabaseSync): boolean {
    let tracked = armed.get(db);
    if (tracked !== undefined) return tracked;
    let location: string | null = null;
    try { location = db.location(); } catch { location = null; }
    tracked = location !== null && location !== "" && inside(location);
    armed.set(db, tracked);
    if (tracked) {
      db.setAuthorizer((action: number, first: string | null, second: string | null) => {
        // PRAGMA reports (name, value): only a pragma with a value writes.
        const name = action === 19 && second === null ? undefined : ACTIONS[action];
        const subject = action === 26 ? second : first; // ALTER TABLE reports (schema, table)
        if (name && compiling) compiling.push(`${name}${subject ? ` ${subject}` : ""}`);
        return sqlite.constants.SQLITE_OK;
      });
    }
    return tracked;
  }

  /** Compiles `sql` once to learn whether it writes; null for a read-only statement. */
  function classify(db: sqlite.DatabaseSync, sql: string): string | null {
    const pragma = pragmaWrite(sql);
    if (pragma !== undefined) return pragma; // never compile a pragma early: some act at compile time
    const seen: string[] = [];
    compiling = seen;
    try {
      realPrepare.call(db, sql);
    } catch {
      return statementLabel(sql); // let the real run report the error; count it as a write
    } finally {
      compiling = null;
    }
    return labelOf(seen);
  }

  const realExec = database.exec!;
  const realPrepare = database.prepare!;
  database.exec = function (this: sqlite.DatabaseSync, ...args: unknown[]) {
    if (!arm(this) || paused || typeof args[0] !== "string") return realExec.apply(this, args);
    let statements: string[];
    try {
      statements = splitStatements(args[0]);
    } catch {
      event("sql", "exec (unsplittable script)", this.isTransaction);
      return realExec.apply(this, args);
    }
    for (const sql of statements) {
      const label = classify(this, sql);
      if (label !== null) event("sql", label, this.isTransaction);
      paused++;
      try { realExec.call(this, sql); } finally { paused--; }
    }
    return undefined;
  };
  database.prepare = function (this: sqlite.DatabaseSync, ...args: unknown[]) {
    const tracked = arm(this);
    const pragma = typeof args[0] === "string" ? pragmaWrite(args[0]) : undefined;
    // A pragma can take effect while it compiles, so its crash point comes first.
    if (tracked && pragma) event("run", `run ${pragma}`, this.isTransaction);
    const seen: string[] = [];
    if (tracked && !paused) compiling = seen;
    try {
      const prepared = realPrepare.apply(this, args) as object;
      if (tracked) {
        owners.set(prepared, this);
        writes.set(prepared, pragma === undefined ? labelOf(seen) : pragma);
      }
      return prepared;
    } finally {
      compiling = null;
    }
  };
  for (const method of ["run", "get", "all", "iterate"]) {
    const real = statement[method]!;
    statement[method] = function (this: sqlite.StatementSync, ...args: unknown[]) {
      const owner = owners.get(this);
      const label = writes.get(this);
      if (owner && label) event("run", `run ${label}`, owner.isTransaction);
      paused++;
      try { return real.apply(this, args); } finally { paused--; }
    };
  }
  const realClose = database.close!;
  database.close = function (this: sqlite.DatabaseSync, ...args: unknown[]) {
    if (armed.get(this)) event("close", "close database", false);
    return realClose.apply(this, args);
  };

  return () => events;
}

/** The most telling action of a statement: SQLite's own schema-table writes come first, so skip them. */
function labelOf(actions: readonly string[]): string | null {
  if (!actions.length) return null;
  return actions.find((action) => !/ sqlite_(temp_)?master$| sqlite_schema$/.test(action)) ?? actions[0]!;
}

/** Labels must match between runs, so random names (UUIDs, long hex) become placeholders. */
export function stableLabel(label: string): string {
  return label
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>");
}
