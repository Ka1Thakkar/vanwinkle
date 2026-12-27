import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { releasePath, trackedDirectory } from "./cleanup.ts";
import { stableLabel } from "./crash/instrument.ts";
import { readState, type DatabaseState } from "./sqlite/inspect.ts";

/** Every temporary directory vanwinkle makes, so one call can remove them all. */
export class Scratch {
  readonly #directories: string[] = [];
  #disposed = false;

  /** With `keep`, directories go inside it and `dispose` leaves them for inspection. */
  readonly keep?: string;

  constructor(keep?: string) {
    this.keep = keep;
  }

  directory(label = "work"): string {
    if (this.#disposed) throw new Error("This run is over; no more working directories");
    const directory = this.keep ? mkdtempSync(join(this.keep, `${label}-`)) : trackedDirectory(join(tmpdir(), `vanwinkle-${label}-`));
    this.#directories.push(directory);
    return directory;
  }

  /** A private copy of a whole database directory (main file, journal, WAL, and app files). */
  copy(source: string, label = "copy"): string {
    const directory = this.directory(label);
    copyTree(source, directory);
    return directory;
  }

  /** Deletes one directory early. */
  remove(directory: string): void {
    releasePath(directory);
    const index = this.#directories.indexOf(directory);
    if (index >= 0) this.#directories.splice(index, 1);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.keep) return;
    for (const directory of this.#directories.splice(0)) releasePath(directory);
  }
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Reads something the app may have left without read permission, then puts its mode back. */
function readable<T>(path: string, mode: number, read: () => T): T {
  const directory = lstatSync(path).isDirectory();
  const needed = directory ? 0o500 : 0o400;
  if ((mode & needed) === needed) return read();
  chmodSync(path, mode | needed);
  try { return read(); } finally { chmodSync(path, mode); }
}

/** Copies the content of one directory into another, keeping modes. Links into the source point into the copy. */
function copyTree(source: string, destination: string, root = { source, destination }): void {
  const names = readable(source, lstatSync(source).mode & 0o777, () => readdirSync(source));
  for (const name of names) {
    const from = join(source, name);
    const to = join(destination, name);
    const stat = lstatSync(from);
    const mode = stat.mode & 0o777;
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(from);
      const inner = isAbsolute(target) ? relative(root.source, target) : "..";
      symlinkSync(inner === ".." || inner.startsWith(`..${sep}`) ? target : join(root.destination, inner), to);
    } else if (stat.isDirectory()) {
      mkdirSync(to);
      copyTree(from, to, root);
      chmodSync(to, mode);
    } else if (stat.isFile()) {
      readable(from, mode, () => copyFileSync(from, to, constants.COPYFILE_FICLONE));
      chmodSync(to, mode);
    }
  }
}

/**
 * Takes away write permission from the database and its journals, from every
 * directory, or from everything. Returns a function that gives it back.
 */
export function makeReadOnly(directory: string, database: string, what: "database" | "directories" | "everything"): () => void {
  const all = [{ name: "", path: directory, kind: "directory", mode: lstatSync(directory).mode & 0o777 } satisfies Entry, ...entries(directory)];
  const chosen = all.filter(({ name, kind }) => (kind === "directory" ? what !== "database"
    : kind === "file" && (what === "everything" || (what === "database" && name.replace(JOURNALS, "") === database))));
  for (const { path, mode } of chosen.toReversed()) chmodSync(path, mode & ~0o222);
  return () => {
    // The app may have deleted or replaced some of them.
    for (const { path, mode } of chosen) if (existsSync(path)) chmodSync(path, mode);
    // SQLite gives a new journal the mode of its database, so those are read-only too.
    const { mode } = all.find(({ name }) => name === database) ?? {};
    for (const suffix of mode === undefined ? [] : ["-wal", "-shm", "-journal"]) {
      const path = join(directory, database + suffix);
      if (existsSync(path)) chmodSync(path, mode!);
    }
  };
}

interface Entry {
  /** Relative to the directory, with `/` separators; directories end in `/`. */
  readonly name: string;
  readonly path: string;
  readonly kind: "file" | "directory" | "link" | "other";
  readonly mode: number;
  readonly empty?: boolean;
}

function entries(directory: string, prefix = ""): Entry[] {
  const names = readable(directory, lstatSync(directory).mode & 0o777, () => readdirSync(directory).sort());
  return names.flatMap((base): Entry[] => {
    const path = join(directory, base);
    const stat = lstatSync(path);
    const mode = stat.mode & 0o777;
    const name = `${prefix}${base}`;
    if (stat.isDirectory()) {
      const inside = entries(path, `${name}/`);
      return [{ name: `${name}/`, path, kind: "directory", mode, empty: inside.length === 0 }, ...inside];
    }
    return [{ name, path, kind: stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : "other", mode }];
  });
}

/** Hash of a directory: every name, kind, mode and content, at any depth. For deduplicating crash states. */
export function hashDirectory(directory: string): string {
  const hash = createHash("sha256");
  for (const { name, path, kind, mode } of entries(directory)) {
    hash.update(`${JSON.stringify(name)} ${kind} ${mode.toString(8)}\0`);
    if (kind === "file") hash.update(createHash("sha256").update(readable(path, mode, () => readFileSync(path))).digest());
    if (kind === "link") hash.update(`${readlinkSync(path)}\0`);
  }
  return hash.digest("hex");
}

/**
 * The first name whose kind or content differs between two directories.
 * `-shm` files are left out: SQLite writes them through shared memory, and
 * the first connection after a crash rebuilds them.
 */
export function firstDifferentFile(expected: string, actual: string): string | undefined {
  const list = (directory: string) => new Map(entries(directory).filter((entry) => !entry.name.endsWith("-shm")).map((entry) => [entry.name, entry]));
  const was = list(expected);
  const now = list(actual);
  for (const name of [...new Set([...was.keys(), ...now.keys()])].sort()) {
    const a = was.get(name);
    const b = now.get(name);
    if (!a || !b || a.kind !== b.kind) return name;
    if (a.kind === "file" && readable(a.path, a.mode, () => sha256File(a.path)) !== readable(b.path, b.mode, () => sha256File(b.path))) return name;
  }
  return undefined;
}

const JOURNALS = /-(wal|shm|journal)$/;

/** Files (and empty directories) an app left next to its database at any depth, ignoring SQLite's own journal files. */
export function appFiles(directory: string, ignore: ReadonlySet<string>): string[] {
  return entries(directory)
    .filter((entry) => (entry.kind !== "directory" || entry.empty) && !ignore.has(entry.name) && !JOURNALS.test(entry.name))
    .map((entry) => entry.name);
}

/** The names in `actual` that `expected` lacks. Random parts of names (UUIDs) count as equal. */
export function extraFiles(actual: readonly string[], expected: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const name of expected) left.set(stableLabel(name), (left.get(stableLabel(name)) ?? 0) + 1);
  return actual.filter((name) => {
    const key = stableLabel(name);
    const count = left.get(key) ?? 0;
    if (count) left.set(key, count - 1);
    return count === 0;
  });
}

export interface SidecarOptions {
  /** Sidecar names that are allowed to differ. */
  readonly ignore?: readonly string[];
  /** Generated values that count as equal (see `Config.deterministic`). */
  readonly generated?: RegExp;
  /** Whether a sidecar that `expected` lacks is fine. */
  readonly mayAppear?: boolean;
}

/** How the declared sidecar files differ between two database directories, as readable messages without content. */
export function compareSidecars(expected: string, actual: string, names: readonly string[], options: SidecarOptions = {}): string[] {
  const read = (directory: string, name: string): string | undefined => {
    const path = join(directory, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || (stat.isSymbolicLink() && !existsSync(path))) return undefined;
    if (!stat.isFile()) return `not a file ${stat.mode}`;
    const text = readable(path, stat.mode & 0o777, () => readFileSync(path)).toString("latin1");
    return options.generated ? text.replace(options.generated, "<generated>") : text;
  };
  return names.filter((name) => !options.ignore?.includes(name)).flatMap((name) => {
    const was = read(expected, name);
    const now = read(actual, name);
    if (was === now) return [];
    if (was === undefined) return options.mayAppear ? [] : [`sidecar ${name} appeared`];
    return [now === undefined ? `sidecar ${name} is gone` : `sidecar ${name} has different content`];
  });
}

/** SQLite could not read a database directory. */
export class UnreadableDatabase extends Error {}

/**
 * Reads a database directory's state without touching it: the directory is
 * copied first, so recovering a hot journal or creating `-shm` happens on the copy.
 */
export function stateOf(directory: string, database: string, version?: string): DatabaseState {
  if (!existsSync(join(directory, database))) throw new UnreadableDatabase(`${database} does not exist`);
  const temporary = new Scratch();
  const copy = temporary.copy(directory, "inspect");
  try {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const path = join(copy, database + suffix);
      if (existsSync(path)) chmodSync(path, 0o600);
    }
    return readState(join(copy, database), { readOnly: false, version });
  } catch (error) {
    throw new UnreadableDatabase((error as Error).message);
  } finally {
    temporary.dispose();
  }
}
