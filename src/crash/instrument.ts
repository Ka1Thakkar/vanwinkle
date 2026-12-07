/**
 * Stage A crash instrumentation. It runs inside the child process before the
 * release's code is imported, and turns every durable action that touches the
 * work directory into a numbered event:
 *
 * - each SQL action reported by SQLite's authorizer during `exec` (one or more per statement)
 * - each run of a prepared statement
 * - each mutating `node:fs` call on a path inside the work directory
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

  // node:fs: patch the shared module object, then sync the ESM named exports.
  const fsAny = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of MUTATING_FS) {
    const real = fsAny[name];
    if (typeof real !== "function") continue;
    fsAny[name] = function (this: unknown, ...args: unknown[]) {
      const touched = args.slice(0, name === "renameSync" || name === "copyFileSync" || name === "cpSync" ? 2 : 1);
      if (touched.some(inside)) event("fs", `fs.${name} ${touched.map((p) => String(p).slice(root.length - 1)).join(" → ")}`, false);
      return real.apply(this, args);
    };
  }
  const realOpenSync = fs.openSync;
  fsAny.openSync = function (this: unknown, ...args: unknown[]) {
    const flags = args[1];
    const writes = typeof flags === "number" ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0 : /[wa+]/.test(String(flags ?? "r"));
    if (writes && inside(args[0])) event("fs", `fs.openSync ${String(args[0]).slice(root.length - 1)} ${String(flags)}`, false);
    return (realOpenSync as (...a: unknown[]) => number).apply(this, args);
  };
  syncBuiltinESMExports();

  // node:sqlite: patch prototypes (swapping the exported class does not reach importers).
  const database = sqlite.DatabaseSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const statement = sqlite.StatementSync.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  const armed = new WeakMap<object, boolean>();
  const owners = new WeakMap<object, sqlite.DatabaseSync>();

  function arm(db: sqlite.DatabaseSync): boolean {
    let tracked = armed.get(db);
    if (tracked !== undefined) return tracked;
    let location: string | null = null;
    try { location = db.location(); } catch { location = null; }
    tracked = location !== null && location !== "" && inside(location);
    armed.set(db, tracked);
    if (tracked) {
      db.setAuthorizer((action: number, first: string | null, second: string | null) => {
        const name = ACTIONS[action];
        const subject = action === 26 ? second : first; // ALTER TABLE reports (schema, table)
        if (name) event("sql", `${name}${subject ? ` ${subject}` : ""}`, db.isTransaction);
        return sqlite.constants.SQLITE_OK;
      });
    }
    return tracked;
  }

  const realExec = database.exec!;
  database.exec = function (this: sqlite.DatabaseSync, ...args: unknown[]) {
    arm(this);
    return realExec.apply(this, args);
  };
  const realPrepare = database.prepare!;
  database.prepare = function (this: sqlite.DatabaseSync, ...args: unknown[]) {
    const tracked = arm(this);
    paused++; // authorizer callbacks at prepare time are reported when the statement runs
    try {
      const prepared = realPrepare.apply(this, args) as object;
      if (tracked) owners.set(prepared, this);
      return prepared;
    } finally {
      paused--;
    }
  };
  for (const method of ["run", "get", "all", "iterate"]) {
    const real = statement[method]!;
    statement[method] = function (this: sqlite.StatementSync, ...args: unknown[]) {
      const owner = owners.get(this);
      if (owner && !/^\s*(SELECT|WITH|PRAGMA\s+\w+\s*$)/i.test(this.sourceSQL)) {
        event("run", `run ${this.sourceSQL.replace(/\s+/g, " ").slice(0, 80)}`, owner.isTransaction);
      }
      paused++; // nested authorizer callbacks belong to this event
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

/** Labels must match between runs, so random names (UUIDs, long hex) become placeholders. */
export function stableLabel(label: string): string {
  return label
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<hex>");
}
