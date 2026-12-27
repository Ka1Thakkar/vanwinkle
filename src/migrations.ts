/** A migrations folder at one commit. */
export interface MigrationTree {
  /** Paths relative to the folder, mapped to a hash of each file's contents. */
  readonly files: ReadonlyMap<string, string>;
  read(path: string): string | undefined;
}

/**
 * How a migration tool keeps its migrations, for tools that do not use
 * SQLite's `user_version`. `drizzle()` makes one; others can be written by hand.
 */
export interface MigrationFormat {
  readonly name: string;
  /**
   * A query that returns a database's schema version as one number. A
   * database without the table it reads is at version 0.
   */
  readonly version: string;
  /** The table where the tool records what it applied. Upgrades may change it, and it may differ from a fresh install's. */
  readonly table: string;
  /** Columns of it that differ between runs, like `expect.volatile`. */
  readonly volatile?: readonly string[];
  /** The folder that holds the migrations, relative to the repository root. Only `releases discover` needs it, to follow its history. */
  readonly folder?: string;
  /**
   * The schema version a folder defines, and a fingerprint that changes when
   * any migration's contents do. Undefined when it holds no migrations.
   * Goes with `folder`.
   */
  describe?(tree: MigrationTree): { readonly version: number; readonly fingerprint: string } | undefined;
}
