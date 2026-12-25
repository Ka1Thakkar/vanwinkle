import { chmodSync, copyFileSync, existsSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { releasePath, trackedDirectory } from "./cleanup.ts";
import type { CapturedFixture, LoadedConfig } from "./config.ts";
import { sha256File } from "./files.ts";
import { installFixture, type FixtureEntry } from "./fixtures.ts";
import { schemaVersionOf } from "./sqlite/inspect.ts";

/** One database to upgrade: a frozen fixture or a captured real one. */
export interface UpgradeSubject {
  readonly id: string;
  /** The release the database belongs to. */
  readonly release: string;
  readonly schemaVersion: number;
  /** Keep data values out of findings. */
  readonly private: boolean;
  /** Extra tables or columns that may change, on top of `expect.changes`. */
  readonly changes: readonly string[];
  /** Puts the database (and its sidecars) into an empty directory. */
  install(directory: string, database: string): Promise<void>;
}

export function fixtureSubject(fixturesDir: string, fixture: FixtureEntry): UpgradeSubject {
  return {
    id: fixture.id,
    release: fixture.release,
    schemaVersion: fixture.schemaVersion,
    private: false,
    changes: [],
    install: async (directory, database) => installFixture(fixturesDir, fixture, directory, database),
  };
}

export interface CapturedSubject extends UpgradeSubject {
  /** Problems found before the run; the subject is skipped when there are any. */
  readonly problems: readonly string[];
  /** Problems found after the run: the source changed while vanwinkle ran. */
  verifyUnchanged(): string[];
}

const hasContent = (path: string) => existsSync(path) && statSync(path).size > 0;

/** Hashes of the database and any journal content, so "unchanged" covers WAL content too. */
function fingerprint(path: string): string {
  return ["", "-wal", "-journal"]
    .map((suffix) => (hasContent(path + suffix) ? `${suffix}:${sha256File(path + suffix)}` : `${suffix}:-`))
    .join(" ");
}

/**
 * Copies the database and any journal content into `directory` without
 * opening the original with SQLite. Even a read-only SQLite open can create
 * or update -wal and -shm files next to the source, so SQLite only ever sees
 * the copy, where it recovers the journal itself.
 */
function copySource(path: string, directory: string, database: string): string {
  const copy = join(directory, database);
  copyWritable(path, copy);
  for (const suffix of ["-wal", "-journal"]) if (hasContent(path + suffix)) copyWritable(path + suffix, copy + suffix);
  return copy;
}

/** The source may be read-only; the copy never is. */
function copyWritable(source: string, destination: string): void {
  copyFileSync(source, destination);
  chmodSync(destination, 0o600);
}

export function capturedSubject(loaded: LoadedConfig, captured: CapturedFixture): CapturedSubject {
  const named = resolve(loaded.directory, captured.path);
  // SQLite keeps the WAL and journal next to the real file, not next to a link to it.
  const path = existsSync(named) ? realpathSync(named) : named;
  const problems: string[] = [];
  const release = loaded.config.releases.find((r) => r.id === captured.release);
  if (!release) problems.push(`release ${captured.release} is not in the config`);
  const sidecars = Object.entries(captured.sidecars ?? {}).map(([name, source]) => [name, resolve(loaded.directory, source)] as const);
  const fingerprints = () => [fingerprint(path), ...sidecars.map(([, source]) => (existsSync(source) ? sha256File(source) : "-"))].join(" ");
  let before = "";
  if (!existsSync(path)) {
    problems.push(`${captured.path} does not exist`);
  } else {
    before = fingerprints();
    if (captured.sha256 && sha256File(path) !== captured.sha256) problems.push(`${captured.path} does not match its pinned sha256`);
    const version = readVersion(path, loaded.config.migrations?.version);
    if (release && version !== release.schemaVersion) {
      problems.push(`${captured.path} is at schema ${version}, but ${release.id} writes schema ${release.schemaVersion}`);
    }
    for (const [name, source] of sidecars) if (!existsSync(source)) problems.push(`sidecar ${name}: ${source} does not exist`);
  }
  return {
    id: captured.id,
    release: captured.release,
    schemaVersion: release?.schemaVersion ?? -1,
    private: captured.private ?? true,
    changes: Object.keys(captured.changes ?? {}),
    problems,
    async install(directory, database) {
      // Recover the copied journal into one self-contained file, as fixtures are.
      const staging = trackedDirectory(join(tmpdir(), "vanwinkle-captured-"));
      try {
        const source = new DatabaseSync(copySource(path, staging, database));
        try {
          await backup(source, join(directory, database));
        } finally {
          source.close();
        }
      } finally {
        releasePath(staging);
      }
      for (const [name, sidecar] of sidecars) copyWritable(sidecar, join(directory, name));
    },
    verifyUnchanged: () => {
      if (!before) return [];
      if (!existsSync(path)) return [`${captured.path} was deleted during the run`];
      return fingerprints() === before ? [] : [`${captured.path} or a file that belongs to it changed during the run`];
    },
  };
}

function readVersion(path: string, query?: string): number {
  const staging = trackedDirectory(join(tmpdir(), "vanwinkle-captured-"));
  try {
    const db = new DatabaseSync(copySource(path, staging, "copy.sqlite"));
    try {
      return schemaVersionOf(db, query);
    } finally {
      db.close();
    }
  } finally {
    releasePath(staging);
  }
}
