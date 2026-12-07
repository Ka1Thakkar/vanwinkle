import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig, releaseModule, type LoadedConfig, type Release } from "./config.ts";
import { Scratch, sha256File } from "./files.ts";
import { runChild } from "./runtime/node.ts";

export interface FixtureEntry {
  readonly id: string;
  readonly release: string;
  readonly schemaVersion: number;
  readonly file: string;
  readonly sha256: string;
  readonly kind: "seeded";
  readonly sqliteVersion: string;
  readonly createdAt: string;
}

export interface FixtureManifest {
  readonly subject: string;
  readonly fixtures: readonly FixtureEntry[];
}

export interface FixtureOptions {
  readonly configPath: string;
  /** Overrides `config.fixtures.dir`. */
  readonly fixturesDir?: string;
}

export function fixturesDirectory(loaded: LoadedConfig, override?: string): string {
  if (override) return resolve(override);
  if (!loaded.config.fixtures?.dir) throw new Error("Set fixtures.dir in the config or pass a fixtures directory");
  return resolve(loaded.directory, loaded.config.fixtures.dir);
}

/** The release that writes the fixture for each schema version: the first one to ship it. */
export function fixtureReleases(loaded: LoadedConfig): Release[] {
  const byVersion = new Map<number, Release>();
  for (const release of loaded.config.releases) if (!byVersion.has(release.schemaVersion)) byVersion.set(release.schemaVersion, release);
  return [...byVersion.values()];
}

export function readManifest(directory: string, subject: string): FixtureManifest {
  const path = join(directory, "manifest.json");
  if (!existsSync(path)) return { subject, fixtures: [] };
  return JSON.parse(readFileSync(path, "utf8")) as FixtureManifest;
}

/**
 * Captures a seeded fixture for every schema version that has none. Existing
 * fixtures are frozen: they are never regenerated or overwritten.
 */
export async function captureFixtures(options: FixtureOptions): Promise<FixtureManifest> {
  const loaded = await loadConfig(options.configPath);
  const directory = fixturesDirectory(loaded, options.fixturesDir);
  mkdirSync(directory, { recursive: true });
  const manifest = readManifest(directory, loaded.config.subject);
  const fixtures = [...manifest.fixtures];
  const scratch = new Scratch();
  try {
    for (const release of fixtureReleases(loaded)) {
      const id = `schema-${release.schemaVersion}`;
      if (fixtures.some((fixture) => fixture.id === id)) continue;
      const file = `${id}.sqlite`;
      if (existsSync(join(directory, file))) throw new Error(`${file} exists but is not in the manifest; refusing to overwrite it`);
      const work = scratch.directory("capture");
      const dbPath = join(work, loaded.database);
      const { result } = await runChild({ configPath: loaded.path, releaseId: release.id, modulePath: await releaseModule(loaded, release), dbPath, workDir: work, op: "seed" });
      if (result.status !== "ok") {
        throw new Error(`Capturing ${id} with ${release.id} failed: ${"message" in result ? result.message : result.status}`);
      }
      checkpoint(dbPath);
      const temporary = join(directory, `${file}.partial`);
      copyFileSync(dbPath, temporary);
      renameSync(temporary, join(directory, file));
      fixtures.push({
        id, release: release.id, schemaVersion: release.schemaVersion, file,
        sha256: sha256File(join(directory, file)), kind: "seeded",
        sqliteVersion: process.versions.sqlite ?? "unknown", createdAt: new Date().toISOString(),
      });
    }
  } finally {
    scratch.dispose();
  }
  fixtures.sort((a, b) => a.schemaVersion - b.schemaVersion);
  const next: FixtureManifest = { subject: loaded.config.subject, fixtures };
  if (JSON.stringify(next.fixtures) !== JSON.stringify(manifest.fixtures)) {
    writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(next, null, 2)}\n`);
  }
  return next;
}

/** Fold any WAL content into the main file so the fixture is one self-contained file. */
function checkpoint(dbPath: string): void {
  if (!existsSync(`${dbPath}-wal`)) return;
  const db = new DatabaseSync(dbPath);
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
}

/** Problems with the fixture set: tampered files, and schema versions without a fixture. */
export async function verifyFixtures(options: FixtureOptions): Promise<string[]> {
  const loaded = await loadConfig(options.configPath);
  const directory = fixturesDirectory(loaded, options.fixturesDir);
  const manifest = readManifest(directory, loaded.config.subject);
  const problems: string[] = [];
  for (const fixture of manifest.fixtures) {
    const path = join(directory, fixture.file);
    if (!existsSync(path)) problems.push(`${fixture.id}: ${fixture.file} is missing`);
    else if (sha256File(path) !== fixture.sha256) problems.push(`${fixture.id}: hash does not match the manifest (fixtures are frozen)`);
  }
  for (const release of fixtureReleases(loaded)) {
    if (!manifest.fixtures.some((fixture) => fixture.schemaVersion === release.schemaVersion)) {
      problems.push(`schema version ${release.schemaVersion} (${release.id}) has no fixture; run vanwinkle fixtures capture`);
    }
  }
  return problems;
}
