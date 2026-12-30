/** Tables that an upgrade changes while no fixture has a row in them, so that nothing shows whether their data survives. */
import type { Context } from "./context.ts";
import type { DatabaseState } from "./sqlite/inspect.ts";

export interface EmptyTable {
  readonly table: string;
  /** The schema versions whose fixtures have the table without rows, although the upgrade changes it. */
  readonly schemaVersions: readonly number[];
}

/** One fixture, before and after a normal upgrade. */
export interface UpgradedState {
  readonly schemaVersion: number;
  readonly before: DatabaseState;
  readonly after: DatabaseState;
}

/** The tables that are built differently afterwards, or gone. A change to the values alone cannot be seen without rows. */
const changedTables = ({ before, after }: UpgradedState) =>
  Object.entries(before.tables).filter(([name]) => before.objects[`table ${name}`]?.sql !== after.objects[`table ${name}`]?.sql);

/** Rows in one fixture are enough for its schema version. Tables in `expect.empty` are left out, and noted when that is out of date. */
export function emptyTables(context: Context, upgraded: readonly UpgradedState[]): EmptyTable[] {
  const { config } = context.loaded;
  const versions = new Map<string, Set<number>>();
  for (const one of upgraded) {
    for (const [table, { rows }] of changedTables(one)) {
      if (rows || table === config.migrations?.table) continue;
      if (upgraded.some(({ schemaVersion, before }) => schemaVersion === one.schemaVersion && before.tables[table]?.rows)) continue;
      versions.set(table, (versions.get(table) ?? new Set()).add(one.schemaVersion));
    }
  }
  for (const table of Object.keys(config.expect?.empty ?? {})) {
    if (versions.delete(table)) continue;
    context.notes.push({ check: "upgrade", fixture: "target", message: `expect.empty names ${table}, but there is no such table that the upgrade changes and that has no rows` });
  }
  return [...versions].map(([table, found]) => ({ table, schemaVersions: [...found].sort((a, b) => a - b) }))
    .sort((a, b) => a.schemaVersions[0]! - b.schemaVersions[0]! || (a.table < b.table ? -1 : 1));
}
