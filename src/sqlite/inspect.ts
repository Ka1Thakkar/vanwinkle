import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/** Everything vanwinkle compares about one database, read without changing it. */
export interface DatabaseState {
  readonly pragmas: { readonly userVersion: number; readonly applicationId: number };
  /** Normalised `sqlite_schema` rows, keyed by `type name`. */
  readonly objects: Readonly<Record<string, ObjectInfo>>;
  readonly tables: Readonly<Record<string, TableInfo>>;
  readonly integrity: string;
  readonly foreignKeyViolations: number;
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
  /** Per-column digests, so callers can compare any subset of columns. */
  readonly rowKeys: readonly string[];
  readonly cells: Readonly<Record<string, readonly string[]>>;
}

export interface CompareOptions {
  /** `exact` (default) compares normalised SQL text; `structural` compares columns, indexes, keys. */
  readonly schema?: "exact" | "structural" | false;
  readonly data?: boolean;
  readonly volatile?: readonly string[];
  /** Tables (`t`) or columns (`t.c`) that are allowed to differ. */
  readonly ignore?: readonly string[];
  /**
   * Values the app generated during a run (see `Config.deterministic`). Any
   * match counts as equal to any other, since two runs generate different ones.
   */
  readonly generated?: RegExp;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function normalizeSql(sql: string | null): string | null {
  if (sql === null) return null;
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .replace(/;$/, "")
    .trim();
}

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
 */
export function readState(path: string, options: { readonly readOnly?: boolean } = {}): DatabaseState {
  const db = new DatabaseSync(path, { readOnly: options.readOnly ?? true });
  try {
    const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
    const pragmas = {
      userVersion: Number(one("PRAGMA user_version").user_version),
      applicationId: Number(one("PRAGMA application_id").application_id),
    };
    const rows = db.prepare(
      "SELECT type, name, tbl_name AS tbl, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
    ).all() as { type: string; name: string; tbl: string; sql: string | null }[];
    const objects: Record<string, ObjectInfo> = {};
    const tables: Record<string, TableInfo> = {};
    for (const row of rows) {
      objects[`${row.type} ${row.name}`] = {
        type: row.type,
        name: row.name,
        table: row.tbl,
        sql: normalizeSql(row.sql),
        structure: structureOf(db, row.type, row.name, row.sql),
      };
      if (row.type === "table" && !/^CREATE VIRTUAL/i.test(row.sql ?? "")) tables[row.name] = readTable(db, row.name);
    }
    const integrity = (db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[])
      .map((r) => r.integrity_check).join("; ");
    const foreignKeyViolations = db.prepare("PRAGMA foreign_key_check").all().length;
    return { pragmas, objects, tables, integrity, foreignKeyViolations };
  } finally {
    db.close();
  }
}

function structureOf(db: DatabaseSync, type: string, name: string, sql: string | null): string {
  if (type === "table") {
    const columns = db.prepare(`SELECT name, type, "notnull" AS nn, dflt_value AS dflt, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid`).all(name);
    const keys = db.prepare(`SELECT "table" AS ref, "from" AS col, "to" AS target, on_update, on_delete FROM pragma_foreign_key_list(?) ORDER BY id, seq`).all(name);
    const checks = /\bCHECK\b/i.test(sql ?? "") ? "has-check" : "";
    return JSON.stringify({ columns, keys, checks });
  }
  if (type === "index") {
    const columns = db.prepare("SELECT name, desc, coll, key FROM pragma_index_xinfo(?) ORDER BY seqno").all(name);
    const where = /\bWHERE\b(.*)$/is.exec(sql ?? "")?.[1];
    const unique = /^CREATE\s+UNIQUE/i.test(sql ?? "");
    return JSON.stringify({ columns, unique, where: normalizeSql(where ?? null) });
  }
  return normalizeSql(sql) ?? "";
}

function readTable(db: DatabaseSync, table: string): TableInfo {
  const columns = (db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").all(table) as { name: string }[])
    .map((c) => c.name);
  const statement = db.prepare(
    `SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)} ORDER BY ${columns.map((_, i) => i + 1).join(", ")}`,
  );
  statement.setReadBigInts(true);
  statement.setReturnArrays(true);
  const cells: Record<string, string[]> = Object.fromEntries(columns.map((c) => [c, []]));
  const rowKeys: string[] = [];
  let count = 0;
  for (const row of statement.iterate() as Iterable<unknown[]>) {
    count++;
    rowKeys.push(sha(row.map(serialize).join("\u0000")));
    columns.forEach((column, index) => cells[column]!.push(serialize(row[index])));
  }
  return { columns, rows: count, rowKeys, cells };
}

/**
 * Digest of a table over a subset of columns, independent of row order and of
 * the columns left out. Rows are compared as a multiset.
 */
export function tableDigest(table: TableInfo, columns: readonly string[], generated?: RegExp): string {
  const rows: string[] = [];
  const cell = (c: string, i: number) => {
    const value = table.cells[c]?.[i] ?? "<missing>";
    return generated ? value.replace(generated, "<generated>") : value;
  };
  for (let i = 0; i < table.rows; i++) rows.push(columns.map((c) => cell(c, i)).join("\u0000"));
  rows.sort();
  return sha(rows.join("\u0001"));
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
    for (const [name, a] of Object.entries(expected.tables)) {
      if (matches(options.ignore, name)) continue;
      const b = actual.tables[name];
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
      const g = options.generated;
      if (tableDigest(a, kept, g) !== tableDigest(b, kept, g)) {
        const changed = kept.filter((c) => tableDigest(a, [c], g) !== tableDigest(b, [c], g));
        differences.push(`${name}: values changed in ${changed.map((c) => `${name}.${c}`).join(", ") || "rows"}`);
      }
    }
  }
  return differences;
}

export function healthProblems(state: DatabaseState): string[] {
  const problems: string[] = [];
  if (state.integrity !== "ok") problems.push(`integrity_check: ${state.integrity}`);
  if (state.foreignKeyViolations) problems.push(`${state.foreignKeyViolations} foreign key violations`);
  return problems;
}
