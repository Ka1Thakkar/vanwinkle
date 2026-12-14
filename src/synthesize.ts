import { DatabaseSync, type SQLInputValue } from "node:sqlite";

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
  readonly foreignKeys: readonly ForeignKey[];
}

const LONG_TEXT = "synthesized long text ".repeat(100);
// Seven values each: rows step through a pool two at a time, which visits every value before repeating.
const POOLS: Record<"integer" | "text" | "real" | "blob" | "numeric", readonly SQLInputValue[]> = {
  integer: [1, 0, -1, 9007199254740993n, 9223372036854775807n, -9223372036854775808n, 42],
  text: ["synthesized", "", "ünïcödé ✓ 🙂 'single' \"double\"", LONG_TEXT, "{}", "[]", "0"],
  real: [1.5, 0, -1.25, 1e308, -0.0001, 3.14159, 2],
  blob: [
    new Uint8Array([0, 1, 2, 255]), new Uint8Array(0), new Uint8Array(256).fill(7), new Uint8Array([123, 125]),
    new Uint8Array([0]), new Uint8Array([255, 254]), new Uint8Array(16).fill(1),
  ],
  numeric: [1, 0, -1, 1.5, 9007199254740993n, 100, 7],
};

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
      return { name: entry.name, columns, foreignKeys, keys };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The values a row may use for one column, in pool order; NULL second when
 * allowed. Key columns keep the seven-value pool, which rows step through
 * without repeating.
 */
function poolFor(column: Column, key: boolean): readonly SQLInputValue[] {
  const pool = POOLS[affinity(column.type)];
  return column.notNull || key ? pool : [pool[0]!, null, ...pool.slice(1)];
}

/** Seven rows by default: every pool value lands in every column once. */
export function synthesizeRows(path: string, rowsPerTable = 7): SynthesisResult {
  const db = new DatabaseSync(path);
  const rows: Record<string, number> = {};
  const skipped: Record<string, string> = {};
  try {
    db.exec("PRAGMA foreign_keys = ON");
    const pending = tables(db);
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
        const result = fillTable(db, table, rowsPerTable);
        if (result.added) rows[table.name] = result.added;
        else skipped[table.name] = result.reason;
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

function fillTable(db: DatabaseSync, table: Table, count: number): { added: number; reason: string } {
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
    // distinct value. The last two attempts leave out defaulted columns, then nullable ones too.
    let inserted = false;
    const attempts = 7;
    for (let attempt = 0; attempt < attempts && !inserted; attempt++) {
      const omitDefaults = attempt >= attempts - 2;
      const omitNullable = attempt === attempts - 1;
      const values = new Map<string, SQLInputValue>();
      for (const column of table.columns) {
        const key = table.keys.has(column.name);
        if (!key && omitDefaults && column.hasDefault) continue;
        if (!key && omitNullable && !column.notNull) continue;
        const parents = parentValues.get(column.name);
        if (parents) {
          if (parents.length) values.set(column.name, parents[(row + attempt) % parents.length]!);
          else if (!column.notNull) values.set(column.name, null);
          else return { added, reason: `no rows in the table its key ${column.name} references` };
          continue;
        }
        const pool = poolFor(column, key);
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
