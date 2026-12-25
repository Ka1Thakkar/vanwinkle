import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { tokenize } from "./sqlite/sql.ts";

/**
 * Fills a database that a release just created with rows built from its
 * schema alone: every column from a pool of awkward values (NULL, empty, 0,
 * -1, the largest integers, unicode, long text, `{}`), tables in foreign-key
 * order, with foreign keys enforced so every row is valid for the schema.
 *
 * The rows are schema-valid, not necessarily app-valid: the app might never
 * write them. They widen coverage next to seeded fixtures; they do not
 * replace them.
 */
export interface SynthesisResult {
  /** Rows added per table. */
  readonly rows: Readonly<Record<string, number>>;
  /** Tables that got no rows, with the reason. */
  readonly skipped: Readonly<Record<string, string>>;
}

interface Column {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly hasDefault: boolean;
  readonly primaryKey: boolean;
}

interface ForeignKey {
  readonly table: string;
  readonly from: string;
  /** Null when the key references the parent's primary key implicitly. */
  readonly to: string | null;
}

interface Table {
  readonly name: string;
  readonly columns: readonly Column[];
  /** Primary key and unique-index columns: their values must differ between rows. */
  readonly keys: ReadonlySet<string>;
  /** Values the schema's own CHECKs and insert triggers suggest, per column (see `hintsFor`). */
  readonly hints: ReadonlyMap<string, readonly SQLInputValue[]>;
  readonly foreignKeys: readonly ForeignKey[];
}

const LONG_TEXT = "synthesized long text ".repeat(100);
// Seven values each: rows step through a pool two at a time, which visits every value before repeating.
// Integers stay within what JavaScript reads without BigInt by default, crossing 32 bits; `wideIntegers`
// swaps in values past 2^53 and SQLite's extremes.
const POOLS: Record<"integer" | "text" | "real" | "blob" | "numeric", readonly SQLInputValue[]> = {
  integer: [1, 0, -1, 2147483648, -2147483649, 1000, 42],
  text: ["synthesized", "", "ünïcödé ✓ 🙂 'single' \"double\"", LONG_TEXT, "{}", "[]", "0"],
  real: [1.5, 0, -1.25, 1e308, -0.0001, 3.14159, 2],
  blob: [
    new Uint8Array([0, 1, 2, 255]), new Uint8Array(0), new Uint8Array(256).fill(7), new Uint8Array([123, 125]),
    new Uint8Array([0]), new Uint8Array([255, 254]), new Uint8Array(16).fill(1),
  ],
  numeric: [1, 0, -1, 1.5, 2147483648, 100, 7],
};
const WIDE: Partial<Record<keyof typeof POOLS, readonly SQLInputValue[]>> = {
  integer: [1, 0, -1, 9007199254740993n, 9223372036854775807n, -9223372036854775808n, 42],
  numeric: [1, 0, -1, 1.5, 9007199254740993n, 100, 7],
};

export interface SynthesisOptions {
  /** Rows per table. Default 7: every pool value lands in every column once. Above 7, key columns repeat. */
  readonly rows?: number;
  /** Integers past 2^53 and up to SQLite's limits, which JavaScript code cannot read as numbers. */
  readonly wideIntegers?: boolean;
}

/**
 * For INTEGER PRIMARY KEY (the rowid): past 2^53 but not the extremes. A
 * rowid of 2^63-1 leaves an AUTOINCREMENT table unable to insert ever again
 * (SQLITE_FULL), a state no real app reaches.
 */
const ROWIDS: readonly SQLInputValue[] = [1, 0, -1, 2147483648, 1000, -2147483649, 42];
const WIDE_ROWIDS: readonly SQLInputValue[] = [1, 0, -1, 9007199254740993n, 1000, -9007199254740993n, 42];

/** SQLite's column affinity rules (https://sqlite.org/datatype3.html#determination_of_column_affinity). */
function affinity(type: string): keyof typeof POOLS {
  const t = type.toUpperCase();
  if (t.includes("INT")) return "integer";
  if (t.includes("CHAR") || t.includes("CLOB") || t.includes("TEXT")) return "text";
  if (t.includes("BLOB") || t === "") return "blob";
  if (t.includes("REAL") || t.includes("FLOA") || t.includes("DOUB")) return "real";
  return "numeric";
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

function tables(db: DatabaseSync): Table[] {
  // Ordinary tables only: virtual tables and their shadow tables are filled by the app's triggers, if at all.
  const list = db.prepare("SELECT name, type FROM pragma_table_list WHERE schema = 'main'").all() as { name: string; type: string }[];
  return list
    .filter((entry) => entry.type === "table" && !entry.name.startsWith("sqlite_"))
    .map((entry) => {
      const columns = (db.prepare(`SELECT name, type, "notnull" AS required, dflt_value AS dflt, pk, hidden FROM pragma_table_xinfo(?)`).all(entry.name) as {
        name: string; type: string; required: number; dflt: string | null; pk: number; hidden: number;
      }[])
        .filter((column) => column.hidden === 0) // generated columns cannot be written
        .map((column) => ({ name: column.name, type: column.type, notNull: column.required === 1, hasDefault: column.dflt !== null, primaryKey: column.pk > 0 }));
      const foreignKeys = (db.prepare(`SELECT "table", "from", "to" FROM pragma_foreign_key_list(?)`).all(entry.name) as unknown as ForeignKey[]);
      const unique = db.prepare(`SELECT info.name FROM pragma_index_list(?) AS list, pragma_index_info(list.name) AS info WHERE list."unique" = 1`).all(entry.name) as { name: string }[];
      const keys = new Set([...columns.filter((column) => column.primaryKey).map((column) => column.name), ...unique.map((column) => column.name)]);
      // The table's CHECKs and the conditions of triggers that guard its inserts.
      const sources = (db.prepare(`SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND type IN ('table', 'trigger') AND sql IS NOT NULL`).all(entry.name) as { sql: string }[]).map((row) => row.sql);
      const hints = new Map(columns.flatMap((column) => {
        const values = hintsFor(sources, column.name);
        return values.length ? [[column.name, values] as const] : [];
      }));
      return { name: entry.name, columns, foreignKeys, keys, hints };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The values a row may use for one column, in pool order; NULL second when
 * allowed. Key columns keep the seven-value pool, which rows step through
 * without repeating.
 */
function poolFor(column: Column, key: boolean, wide: boolean): readonly SQLInputValue[] {
  if (column.primaryKey && column.type.toUpperCase() === "INTEGER") return wide ? WIDE_ROWIDS : ROWIDS;
  const kind = affinity(column.type);
  const pool = (wide && WIDE[kind]) || POOLS[kind];
  return column.notNull || key ? pool : [pool[0]!, null, ...pool.slice(1)];
}

// ---------------------------------------------------------------------------
// Hints: values that common CHECK and trigger patterns accept. Generic pools
// rarely satisfy an enum or a format, so the schema says what to try.

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LITERAL = String.raw`'(?:[^']|'')*'|-?\d+(?:\.\d+)?`;

function literal(text: string): SQLInputValue {
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  return text.includes(".") ? Number(text) : Number.isSafeInteger(Number(text)) ? Number(text) : BigInt(text);
}

/** The values of an `IN (...)` list, without NULL. Empty when anything in it is not a literal. */
function listValues(list: string): SQLInputValue[] {
  const values: SQLInputValue[] = [];
  const tokens = tokenize(list);
  for (let i = 0; i < tokens.length; i++) {
    const sign = tokens[i]!.text === "-" ? tokens[i++]!.text : "";
    const token = tokens[i];
    if (!token || (tokens[i + 1] && tokens[i + 1]!.text !== ",")) return [];
    if (token.kind === "string" || (token.kind === "number" && /^\d+(\.\d+)?$/.test(token.text))) values.push(literal(sign + token.text));
    else if (token.text.toUpperCase() !== "NULL") return [];
    i++; // the comma
  }
  return values;
}

/** Seven distinct strings matching a GLOB pattern (classes like [0-9a-f], `?`, `*`). None for a class that never closes. */
function globValues(pattern: string): string[] {
  const parts: string[][] = [];
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) return [];
      const body = pattern.slice(i + 1, end);
      const set: string[] = [];
      for (let j = 0; j < body.length; j++) {
        if (body[j + 1] === "-" && j + 2 < body.length) {
          for (let c = body.charCodeAt(j); c <= body.charCodeAt(j + 2); c++) set.push(String.fromCharCode(c));
          j += 2;
        } else set.push(body[j]!);
      }
      parts.push(set);
      i = end;
    } else if (char === "?") parts.push(["a", "b", "c", "d", "e", "f", "g"]);
    else if (char === "*") parts.push(["x"]);
    else parts.push([char]);
  }
  return Array.from({ length: 7 }, (_, row) => parts.map((set, position) => set[(row + position * 5) % set.length]!).join(""));
}

/** Seven distinct strings of exactly `length` characters (UUID-shaped at 36). */
function lengthValues(length: number): string[] {
  if (length === 36) return globValues("[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]");
  const hex = "0123456789abcdef";
  return Array.from({ length: 7 }, (_, row) => Array.from({ length }, (_, i) => hex[(row + i * 5) % 16]).join(""));
}

/**
 * Values that common constraint shapes on `column` accept, from CHECKs and
 * trigger conditions: `IN (...)` lists, `= literal`, `length(...) = N` or
 * `BETWEEN a AND b`, and `GLOB` patterns. Empty when none apply.
 */
export function hintsFor(sources: readonly string[], column: string): SQLInputValue[] {
  const name = String.raw`(?:\bNEW\.)?(?:"${escape(column)}"|\b${escape(column)}\b)`;
  const values: SQLInputValue[] = [];
  for (const sql of sources) {
    for (const match of sql.matchAll(new RegExp(String.raw`(?<!NOT\s)${name}\s+IN\s*\(((?:'[^']*'|[^'()])*)\)`, "gi"))) {
      values.push(...listValues(match[1]!));
    }
    for (const match of sql.matchAll(new RegExp(String.raw`${name}\s*==?\s*(${LITERAL})`, "gi"))) values.push(literal(match[1]!));
    const length = String.raw`length\(\s*(?:trim\(\s*)?${name}\s*\)?\s*\)`;
    for (const match of sql.matchAll(new RegExp(String.raw`${length}\s*==?\s*(\d+)`, "gi"))) values.push(...lengthValues(Number(match[1])));
    for (const match of sql.matchAll(new RegExp(String.raw`${length}\s+BETWEEN\s+(\d+)\s+AND\s+(\d+)`, "gi"))) {
      values.push(...lengthValues(Math.max(Number(match[1]), Math.min(Number(match[2]), 12))));
    }
    for (const match of sql.matchAll(new RegExp(String.raw`${name}\s+(?:NOT\s+)?GLOB\s+'([^']*)'`, "gi"))) values.push(...globValues(match[1]!.replace(/\s+/g, "")));
    for (const match of sql.matchAll(new RegExp(String.raw`${name}\s+LIKE\s+'([^']*)'`, "gi"))) {
      values.push(...Array.from({ length: 7 }, (_, row) => match[1]!.replaceAll("%", `example.org/synthesized-${row}`).replaceAll("_", "a")));
    }
  }
  return [...new Map(values.map((value) => [typeof value === "bigint" ? `${value}n` : JSON.stringify(value), value])).values()];
}

export function synthesizeRows(path: string, options: SynthesisOptions = {}, leave: readonly string[] = []): SynthesisResult {
  const rowsPerTable = options.rows ?? 7;
  const db = new DatabaseSync(path);
  const rows: Record<string, number> = {};
  const skipped: Record<string, string> = {};
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const pending = tables(db).filter((table) => !leave.includes(table.name));
    const done = new Set<string>();
    // Parents first. A table waits while a NOT NULL key's parent has no rows yet; cycles resolve through nullable keys.
    let progress = true;
    while (pending.length && progress) {
      progress = false;
      for (const table of [...pending]) {
        const waiting = table.foreignKeys.filter((key) =>
          key.table !== table.name && !done.has(key.table) && pending.some((other) => other.name === key.table)
          && table.columns.find((column) => column.name === key.from)?.notNull);
        if (waiting.length) continue;
        const result = fillTable(db, table, rowsPerTable, options.wideIntegers ?? false);
        const existing = Number((db.prepare(`SELECT count(*) AS n FROM ${quote(table.name)}`).get() as { n: number }).n);
        if (result.added) rows[table.name] = result.added;
        // A table the release already filled on open (a singleton, say) is not empty.
        else if (!existing) skipped[table.name] = result.reason;
        done.add(table.name);
        pending.splice(pending.indexOf(table), 1);
        progress = true;
      }
    }
    for (const table of pending) skipped[table.name] = "a required foreign key points into a cycle of required keys";
  } finally {
    db.close();
  }
  return { rows, skipped };
}

function fillTable(db: DatabaseSync, table: Table, count: number, wide: boolean): { added: number; reason: string } {
  let added = 0;
  let reason = "";
  const parentValues = new Map<string, SQLInputValue[]>();
  for (const key of table.foreignKeys) {
    if (key.table === table.name) continue;
    const column = key.to ?? primaryKeyOf(db, key.table);
    let values: SQLInputValue[] = [];
    if (column) {
      const statement = db.prepare(`SELECT ${quote(column)} AS v FROM ${quote(key.table)} WHERE ${quote(column)} IS NOT NULL ORDER BY ${quote(column)} LIMIT 50`);
      statement.setReadBigInts(true); // the pool writes integers past 2^53
      values = (statement.all() as { v: SQLInputValue }[]).map((row) => row.v);
    }
    parentValues.set(key.from, values);
  }
  for (let row = 0; row < count; row++) {
    // Retries move the other columns to their next pool values, keeping key columns at this row's own,
    // distinct value, and NULL different combinations of nullable columns (for "exactly one of" CHECKs).
    // The last two attempts leave out defaulted columns, then nullable ones too.
    let inserted = false;
    const attempts = 10;
    const nullable = table.columns.filter((column) => !column.notNull && !table.keys.has(column.name)).map((column) => column.name);
    for (let attempt = 0; attempt < attempts && !inserted; attempt++) {
      const omitDefaults = attempt >= attempts - 2;
      const omitNullable = attempt === attempts - 1;
      const nulled = new Set(nullable.filter((_, i) => attempt > 0 && attempt < attempts - 2 && ((attempt >> (i % 3)) & 1) === 1));
      const values = new Map<string, SQLInputValue>();
      for (const column of table.columns) {
        const key = table.keys.has(column.name);
        if (!key && omitDefaults && column.hasDefault) continue;
        if (!key && omitNullable && !column.notNull) continue;
        if (nulled.has(column.name)) {
          values.set(column.name, null);
          continue;
        }
        const parents = parentValues.get(column.name);
        if (parents) {
          // Each key column starts at its own parent, so two keys into one table can differ.
          const shift = table.foreignKeys.findIndex((key) => key.from === column.name);
          if (parents.length) values.set(column.name, parents[(row + attempt + shift) % parents.length]!);
          else if (!column.notNull) values.set(column.name, null);
          else return { added, reason: `no rows in the table its key ${column.name} references` };
          continue;
        }
        const pool = table.hints.get(column.name) ?? poolFor(column, key, wide);
        // Key columns step through their pool two values per row, so up to seven rows never repeat one.
        values.set(column.name, pool[(row * 2 + (key ? 0 : attempt * 3) + offset(table.name, column.name)) % pool.length]!);
      }
      for (const key of table.foreignKeys.filter((key) => key.table === table.name)) {
        // A self-reference points at the row itself, which exists by the time SQLite checks it.
        const target = key.to ?? table.columns.find((column) => column.primaryKey)?.name;
        if (target && values.has(target)) values.set(key.from, values.get(target)!);
        else if (!table.columns.find((column) => column.name === key.from)?.notNull) values.set(key.from, null);
      }
      const names = [...values.keys()];
      const sql = names.length
        ? `INSERT INTO ${quote(table.name)} (${names.map(quote).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`
        : `INSERT INTO ${quote(table.name)} DEFAULT VALUES`;
      try {
        db.prepare(sql).run(...values.values());
        inserted = true;
        added++;
      } catch (error) {
        reason = (error as Error).message;
      }
    }
  }
  return { added, reason: added ? "" : `every attempt failed: ${reason}` };
}

/** Spreads columns over the pool so one row does not get the same pool slot in every column. */
function offset(table: string, column: string): number {
  let hash = 0;
  for (const char of `${table}.${column}`) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 7;
}

function primaryKeyOf(db: DatabaseSync, table: string): string | undefined {
  const columns = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(table) as { name: string }[];
  return columns.length === 1 ? columns[0]!.name : undefined;
}
