import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readState, type DatabaseState } from "./sqlite/inspect.ts";

/** Every temporary directory vanwinkle makes, so one call can remove them all. */
export class Scratch {
  readonly #directories: string[] = [];

  /** With `keep`, directories go inside it and `dispose` leaves them for inspection. */
  readonly keep?: string;

  constructor(keep?: string) {
    this.keep = keep;
  }

  directory(label = "work"): string {
    const directory = mkdtempSync(join(this.keep ?? tmpdir(), `${this.keep ? "" : "vanwinkle-"}${label}-`));
    this.#directories.push(directory);
    return directory;
  }

  /** A private copy of a whole database directory (main file, journal, WAL, and app files). */
  copy(source: string, label = "copy"): string {
    const directory = this.directory(label);
    cpSync(source, directory, { recursive: true });
    return directory;
  }

  dispose(): void {
    if (this.keep) return;
    for (const directory of this.#directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  }
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Hash of every file's name and bytes in a directory, for deduplicating crash states. */
export function hashDirectory(directory: string): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (!statSync(path).isFile()) continue;
    hash.update(name).update("\0").update(readFileSync(path)).update("\0");
  }
  return hash.digest("hex");
}

const SIDECARS = /-(wal|shm|journal)$/;

/** Files an app left next to its database, ignoring SQLite's own journal files. */
export function appFiles(directory: string, database: string): string[] {
  return readdirSync(directory).filter((name) => name !== database && !SIDECARS.test(name)).sort();
}

/**
 * Reads a database directory's state without touching it: the directory is
 * copied first, so recovering a hot journal or creating `-shm` happens on the copy.
 */
export function stateOf(scratch: Scratch, directory: string, database: string): DatabaseState {
  const copy = scratch.copy(directory, "inspect");
  try {
    return readState(join(copy, database), { readOnly: false });
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
