import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import type { CapturedFixture, LoadedConfig } from "./config.ts";
import { sha256File } from "./files.ts";
import { installFixture, type FixtureEntry } from "./fixtures.ts";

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
  copyFileSync(path, copy);
  for (const suffix of ["-wal", "-journal"]) if (hasContent(path + suffix)) copyFileSync(path + suffix, copy + suffix);
  return copy;
}

export function capturedSubject(loaded: LoadedConfig, captured: CapturedFixture): CapturedSubject {
  const path = resolve(loaded.directory, captured.path);
  const problems: string[] = [];
  const release = loaded.config.releases.find((r) => r.id === captured.release);
  if (!release) problems.push(`release ${captured.release} is not in the config`);
  const sidecars = Object.entries(captured.sidecars ?? {}).map(([name, source]) => [name, resolve(loaded.directory, source)] as const);
  let before = "";
  if (!existsSync(path)) {
    problems.push(`${captured.path} does not exist`);
  } else {
    before = fingerprint(path);
    if (captured.sha256 && sha256File(path) !== captured.sha256) problems.push(`${captured.path} does not match its pinned sha256`);
    const userVersion = readUserVersion(path);
    if (release && userVersion !== release.schemaVersion) {
      problems.push(`${captured.path} is at schema ${userVersion}, but ${release.id} writes schema ${release.schemaVersion}`);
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
      const staging = mkdtempSync(join(tmpdir(), "vanwinkle-captured-"));
      try {
        const source = new DatabaseSync(copySource(path, staging, database));
        try {
          await backup(source, join(directory, database));
        } finally {
          source.close();
        }
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
      for (const [name, sidecar] of sidecars) copyFileSync(sidecar, join(directory, name));
    },
    verifyUnchanged: () => (before && existsSync(path) && fingerprint(path) !== before ? [`${captured.path} changed during the run`] : []),
  };
}

function readUserVersion(path: string): number {
  const staging = mkdtempSync(join(tmpdir(), "vanwinkle-captured-"));
  try {
    const db = new DatabaseSync(copySource(path, staging, "copy.sqlite"));
    try {
      return Number((db.prepare("PRAGMA user_version").get() as { user_version: number | bigint }).user_version);
    } finally {
      db.close();
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
