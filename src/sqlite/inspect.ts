import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Everything vanwinkle compares about one database, read without changing it. */
export interface DatabaseState {
  readonly pragmas: { readonly userVersion: number; readonly applicationId: number };
  /** The schema version: `user_version`, or what the `version` query of `readState` returned. */
  readonly version: number;
  /** Normalised `sqlite_schema` rows, keyed by `type name`. */
  readonly objects: Readonly<Record<string, ObjectInfo>>;
  /** Without virtual tables, and without the storage of full-text indexes (see `indexStorage`). */
  readonly tables: Readonly<Record<string, TableInfo>>;
  readonly integrity: string;
  readonly foreignKeyViolations: number;
  /** AUTOINCREMENT counters by table: the highest id ever handed out. */
  readonly sequences: Readonly<Record<string, bigint>>;
  /** What could not be fully checked because it needs a function or collation the app registers. */
  readonly unchecked: readonly string[];
}

export interface ObjectInfo {
  readonly type: string;
  readonly name: string;
  readonly table: string;
  readonly sql: string | null;
  /** Columns, index columns, and foreign keys: comparable across CREATE formatting. */
  readonly structure: string;
}

export interface TableInfo {
  readonly columns: readonly string[];
  readonly rows: number;
  /** Serialised values per column, so callers can compare any subset of columns. */
  readonly cells: Readonly<Record<string, readonly string[]>>;
}

export interface CompareOptions {
  /** `exact` (default) compares normalised SQL text; `structural` compares columns, indexes, keys, uniqueness and CHECKs. */
  readonly schema?: "exact" | "structural" | false;
  readonly data?: boolean;
  readonly volatile?: readonly string[];
  /** Tables (`t`) or columns (`t.c`) that are allowed to differ. */
  readonly ignore?: readonly string[];
  /**
   * Values the app generated during a run (see `Config.deterministic`). Two
   * runs generate different ones, so each state numbers its generated values
   * in a canonical order and those numbers are compared: different values
   * match, but references between them must line up.
   */
  readonly generated?: RegExp;
}

export { normalizeSql } from "./sql.ts";
import { definitions, normalizeSql } from "./sql.ts";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function serialize(value: unknown): string {
  if (value === null) return "n";
  if (typeof value === "bigint") return `i${value}`;
  if (typeof value === "number") return `r${value}`;
  if (typeof value === "string") return `s${JSON.stringify(value)}`;
  if (value instanceof Uint8Array) return `b${Buffer.from(value).toString("hex")}`;
  return `?${String(value)}`;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

/**
 * Reads a database's schema and data. Read-only by default. Pass
 * `readOnly: false` only for a private copy, so SQLite can roll back a hot journal.
 *
 * A schema may use functions the app registers (an index on `norm(body)`).
 * They get stand-ins here, enough to read every table; what depends on their
 * results is listed in `unchecked`.
 */
export function readState(path: string, options: { readonly readOnly?: boolean; readonly version?: string } = {}): DatabaseState {
  const functions: string[] = [];
  for (;;) {
    const db = new DatabaseSync(path, { readOnly: options.readOnly ?? true });
    try {
      registerStandIns(db, functions);
      return readOpen(db, functions, options.version);
    } catch (error) {
      const missing = missingFunction(error);
      if (!missing || functions.includes(missing)) throw error;
      functions.push(missing);
    } finally {
      db.close();
    }
  }
}

export const missingFunction = (error: unknown) =>
  /(?:unknown function|no such function): (\w+)/.exec((error as Error).message)?.[1];

/** Functions that return NULL, so a schema that names them can be read. */
export function registerStandIns(db: DatabaseSync, functions: readonly string[]): void {
  for (const name of functions) db.function(name, { varargs: true, deterministic: true }, () => null);
}

function readOpen(db: DatabaseSync, functions: readonly string[], version?: string): DatabaseState {
  const unchecked = functions.map((name) => `function ${name}()`);
  /** Runs a check that needs every collation the schema names; undefined when the app's own is missing. */
  const withCollations = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      const missing = /no such collation sequence: (\S+)/.exec((error as Error).message)?.[1];
      if (!missing) throw error;
      if (!unchecked.includes(`collation ${missing}`)) unchecked.push(`collation ${missing}`);
      return undefined;
    }
  };
  const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
  const pragmas = {
    userVersion: Number(one("PRAGMA user_version").user_version),
    applicationId: Number(one("PRAGMA application_id").application_id),
  };
  const rows = db.prepare(
    "SELECT type, name, tbl_name AS tbl, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name",
  ).all() as { type: string; name: string; tbl: string; sql: string | null }[];
  const objects: Record<string, ObjectInfo> = {};
  const tables: Record<string, TableInfo> = {};
  const storage = indexStorage(rows);
  for (const row of rows) {
    objects[`${row.type} ${row.name}`] = {
      type: row.type,
      name: row.name,
      table: row.tbl,
      sql: normalizeSql(row.sql),
      structure: structureOf(db, row.type, row.name, row.sql),
    };
    if (row.type === "table" && !/^CREATE VIRTUAL/i.test(row.sql ?? "") && !storage.has(row.name)) tables[row.name] = readTable(db, row.name);
  }
  // quick_check skips comparing index content with the table, which a stand-in function would fail.
  const pragma = functions.length ? "quick_check" : "integrity_check";
  const integrity = withCollations(() => (db.prepare(`PRAGMA ${pragma}`).all() as Record<string, string>[]).map((r) => r[pragma]).join("; ")) ?? "ok";
  const foreignKeyViolations = withCollations(() => db.prepare("PRAGMA foreign_key_check").all().length) ?? 0;
  const sequences: Record<string, bigint> = {};
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_sequence'").get()) {
    const statement = db.prepare("SELECT name, max(seq) AS seq FROM sqlite_sequence GROUP BY name");
    statement.setReadBigInts(true);
    for (const { name, seq } of statement.all() as { name: string; seq: bigint | null }[]) sequences[name] = BigInt(seq ?? 0);
  }
  return { pragmas, version: schemaVersionOf(db, version), objects, tables, integrity, foreignKeyViolations, sequences, unchecked };
}

/**
 * The tables where full-text indexes keep their terms. How many rows those
 * take depends on when the index was last merged or rebuilt, not on what is in
 * it. The indexed text, and one row per document, are in other tables, which
 * are compared. An index with `content=''` has no other copy, so it is too.
 */
function indexStorage(rows: readonly { type: string; name: string; sql: string | null }[]): Set<string> {
  const names = new Set<string>();
  for (const { type, name, sql } of rows) {
    const module = type === "table" ? /^CREATE\s+VIRTUAL\s+TABLE\b.*?\bUSING\s+["'`[]?(fts[345])\b/is.exec(sql ?? "")?.[1]?.toLowerCase() : undefined;
    if (!module || /\bcontent\s*=\s*(''|"")/i.test(sql!)) continue;
    for (const part of module === "fts5" ? ["data", "idx"] : ["segments", "segdir", "stat"]) names.add(`${name}_${part}`);
  }
  return names;
}

/** A database's schema version: `user_version`, or what a `MigrationFormat.version` query returns. */
export function schemaVersionOf(db: DatabaseSync, query = "PRAGMA user_version"): number {
  let row: Record<string, unknown> | undefined;
  try {
    row = db.prepare(query).get();
  } catch (error) {
    if (/^no such table/.test((error as Error).message)) return 0;
    throw error;
  }
  return Number(row && Object.values(row)[0]) || 0;
}

function structureOf(db: DatabaseSync, type: string, name: string, sql: string | null): string {
  if (type === "table") {
    const columns = db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid`).all(name);
    const keys = db.prepare(`SELECT "table" AS ref, "from" AS col, "to" AS target, on_update, on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq`).all(name);
    // Constraint indexes have no SQL of their own, so UNIQUE and the primary key's order only show here.
    const unique = (db.prepare("SELECT name, origin FROM pragma_index_list(?) WHERE origin IN ('u', 'pk')").all(name) as { name: string; origin: string }[])
      .map((index) => JSON.stringify([index.origin, db.prepare("SELECT name, desc, coll FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno").all(index.name)]))
      .sort();
    const options = db.prepare("SELECT wr, strict FROM pragma_table_list WHERE schema = 'main' AND name = ?").get(name);
    const { checks, extras, autoincrement } = definitions(sql);
    return JSON.stringify({ columns, keys, unique, options, checks, extras, autoincrement });
  }
  if (type === "index") {
    const { items, tail } = definitions(sql);
    const columns = (db.prepare("SELECT seqno, name, desc, coll, key FROM pragma_index_xinfo(?) ORDER BY seqno").all(name) as { seqno: number; name: string | null; key: number }[])
      .map((column) => ({ ...column, expression: column.key && column.name === null ? items[column.seqno] : undefined }));
    const unique = /^CREATE\s+UNIQUE/i.test(sql ?? "");
    return JSON.stringify({ columns, unique, where: tail });
  }
  return normalizeSql(sql) ?? "";
}

function readTable(db: DatabaseSync, table: string): TableInfo {
  const columns = (db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table) as { name: string }[])
    .map((c) => c.name);
  const statement = db.prepare(`SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)}`);
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  const cells: Record<string, string[]> = Object.fromEntries(columns.map((c) => [c, []]));
  let count = 0;
  for (const row of statement.iterate() as Iterable<unknown[]>) {
    count++;
    columns.forEach((column, index) => cells[column]!.push(serialize(row[index])));
  }
  return { columns, rows: count, cells };
}

/**
 * Digest of a table over a subset of columns, independent of row order and of
 * the columns left out. Rows are compared as a multiset.
 */
export function tableDigest(table: TableInfo, columns: readonly string[]): string {
  const rows: string[] = [];
  for (let i = 0; i < table.rows; i++) rows.push(columns.map((c) => table.cells[c]?.[i] ?? "<missing>").join("\u0000"));
  rows.sort();
  return sha(rows.join("\u0001"));
}

/**
 * Replaces generated values with `<generated#n>`. The same value gets the
 * same number everywhere, so references between generated rows survive the
 * renaming. Numbers do not depend on row order: in passes, a row whose
 * content is unique once known numbers are filled in numbers its unknown
 * values (tables by name, compared columns in order). Only rows that are
 * still indistinguishable are numbered in sorted order at the end.
 */
function canonicalize(state: DatabaseState, generated: RegExp, compared: (table: string, column: string) => boolean): Record<string, TableInfo> {
  const numbers = new Map<string, string>();
  const names = Object.keys(state.tables).sort();
  const columnsOf = (name: string) => state.tables[name]!.columns.filter((column) => compared(name, column));
  const render = (value: string, assign: boolean) =>
    value.replace(generated, (match) => {
      const key = match.toLowerCase();
      if (assign && !numbers.has(key)) numbers.set(key, `<generated#${numbers.size + 1}>`);
      return numbers.get(key) ?? "<generated>";
    });
  const key = (name: string, i: number) => columnsOf(name).map((c) => render(state.tables[name]!.cells[c]![i]!, false)).join("\u0000");
  const pending = new Map(names.map((name) => [name, new Set(
    Array.from({ length: state.tables[name]!.rows }, (_, i) => i)
      .filter((i) => columnsOf(name).some((c) => new RegExp(generated.source, generated.flags.replace("g", "")).test(state.tables[name]!.cells[c]![i]!))),
  )]));
  const settle = (name: string, i: number) => {
    for (const column of columnsOf(name)) render(state.tables[name]!.cells[column]![i]!, true);
    pending.get(name)!.delete(i);
  };
  for (let progress = true; progress;) {
    progress = false;
    for (const name of names) {
      const rows = pending.get(name)!;
      if (!rows.size) continue;
      const all = Array.from({ length: state.tables[name]!.rows }, (_, i) => key(name, i));
      const counts = new Map<string, number>();
      for (const k of all) counts.set(k, (counts.get(k) ?? 0) + 1);
      for (const i of [...rows].sort((x, y) => (all[x]! < all[y]! ? -1 : all[x]! > all[y]! ? 1 : 0))) {
        if (counts.get(all[i]!) === 1) { settle(name, i); progress = true; }
      }
    }
  }
  for (const name of names) {
    const rows = [...pending.get(name)!].sort((x, y) => { const a = key(name, x); const b = key(name, y); return a < b ? -1 : a > b ? 1 : 0; });
    for (const i of rows) settle(name, i);
  }
  const tables: Record<string, TableInfo> = {};
  for (const name of names) {
    const table = state.tables[name]!;
    const cells: Record<string, string[]> = Object.fromEntries(table.columns.map((c) => [c, [...table.cells[c]!]]));
    for (const column of columnsOf(name)) cells[column] = table.cells[column]!.map((value) => render(value, true));
    tables[name] = { ...table, cells };
  }
  return tables;
}

const matches = (patterns: readonly string[] | undefined, table: string, column?: string) =>
  (patterns ?? []).some((p) => p === table || p === `${table}.*` || (column !== undefined && p === `${table}.${column}`));

/** Differences from `expected` to `actual`, as readable messages. Empty means equal. */
export function compareStates(expected: DatabaseState, actual: DatabaseState, options: CompareOptions = {}): string[] {
  const schema = options.schema ?? "exact";
  const differences: string[] = [];
  if (schema) {
    if (expected.pragmas.userVersion !== actual.pragmas.userVersion) {
      differences.push(`user_version ${expected.pragmas.userVersion} → ${actual.pragmas.userVersion}`);
    }
    if (expected.pragmas.applicationId !== actual.pragmas.applicationId) {
      differences.push(`application_id ${expected.pragmas.applicationId} → ${actual.pragmas.applicationId}`);
    }
    for (const key of new Set([...Object.keys(expected.objects), ...Object.keys(actual.objects)])) {
      const a = expected.objects[key];
      const b = actual.objects[key];
      if (a && matches(options.ignore, a.table)) continue;
      if (!a) differences.push(`unexpected ${key}`);
      else if (!b) differences.push(`missing ${key}`);
      else if (schema === "exact" ? a.sql !== b.sql : a.structure !== b.structure) {
        differences.push(`${key} differs:\n    expected ${a.sql}\n    actual   ${b.sql}`);
      }
    }
  }
  if (options.data ?? true) {
    const compared = (table: string, column: string) => !matches(options.volatile, table, column) && !matches(options.ignore, table, column);
    const g = options.generated;
    const expectedTables = g ? canonicalize(expected, g, compared) : expected.tables;
    const actualTables = g ? canonicalize(actual, g, compared) : actual.tables;
    for (const [name, a] of Object.entries(expectedTables)) {
      if (matches(options.ignore, name)) continue;
      const b = actualTables[name];
      if (!b) {
        if (!schema) differences.push(`table ${name} is gone`);
        continue;
      }
      const columns = a.columns.filter((c) => !matches(options.volatile, name, c) && !matches(options.ignore, name, c));
      const gone = columns.filter((c) => !b.columns.includes(c));
      if (gone.length) differences.push(`${gone.map((c) => `${name}.${c}`).join(", ")} no longer exist`);
      if (a.rows !== b.rows) {
        differences.push(`${name}: ${a.rows} rows → ${b.rows}`);
        continue;
      }
      const kept = columns.filter((c) => b.columns.includes(c));
      if (tableDigest(a, kept) !== tableDigest(b, kept)) {
        const changed = kept.filter((c) => tableDigest(a, [c]) !== tableDigest(b, [c]));
        differences.push(`${name}: values changed in ${changed.map((c) => `${name}.${c}`).join(", ") || "rows"}`);
      }
    }
    for (const [name, was] of Object.entries(expected.sequences)) {
      const now = actual.sequences[name] ?? 0n;
      if (now >= was || !actual.tables[name] || [name, "sqlite_sequence"].some((table) => matches(options.ignore, table) || matches(options.volatile, table))) continue;
      differences.push(`${name}: its AUTOINCREMENT counter went back from ${was} to ${now}, so ids of deleted rows can be used again`);
    }
  }
  return differences;
}

/** Columns (`t.c`) whose values differ between two states, in tables with the same number of rows. */
export function differingColumns(a: DatabaseState, b: DatabaseState, options: Pick<CompareOptions, "volatile" | "generated"> = {}): string[] {
  const { generated } = options;
  const compared = (table: string, column: string) => !matches(options.volatile, table, column);
  const [was, now] = [a, b].map((state) => (generated ? canonicalize(state, generated, compared) : state.tables)) as [DatabaseState["tables"], DatabaseState["tables"]];
  return Object.entries(was).flatMap(([name, table]) => {
    const other = now[name];
    if (!other || other.rows !== table.rows) return [];
    return table.columns.filter((column) => compared(name, column) && other.columns.includes(column) && tableDigest(table, [column]) !== tableDigest(other, [column])).map((column) => `${name}.${column}`);
  });
}

export function healthProblems(state: DatabaseState): string[] {
  const problems: string[] = [];
  if (state.integrity !== "ok") problems.push(`integrity_check: ${state.integrity}`);
  if (state.foreignKeyViolations) problems.push(`${state.foreignKeyViolations} foreign key violations`);
  return problems;
}
