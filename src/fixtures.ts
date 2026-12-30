import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig, namedSeeds, type LoadedConfig, type Release } from "./config.ts";
import { releasePath, trackPath } from "./cleanup.ts";
import { Scratch, sha256File, stateOf } from "./files.ts";
import { runRelease } from "./runtime/run.ts";
import { compareStates, readState } from "./sqlite/inspect.ts";
import { synthesizeRows, type SynthesisResult } from "./synthesize.ts";

export interface FixtureEntry {
  readonly id: string;
  readonly release: string;
  readonly schemaVersion: number;
  readonly file: string;
  readonly sha256: string;
  /** `seeded` by the release's own code, or `synthesized` from its schema alone. */
  readonly kind: "seeded" | "synthesized";
  /** For synthesized fixtures: rows added per table, and tables left empty with the reason. */
  readonly synthesized?: SynthesisResult;
  /**
   * `wal-pending`: the release was killed before it closed the database, so
   * committed data is still in `wal` and was never checkpointed into `file`.
   */
  readonly variant?: "wal-pending";
  /** Which of `fixtures.seeds` it holds. */
  readonly seed?: string;
  /** The WAL, installed as `<database>-wal`. Stored under another name so SQLite never pairs it with `file` in place. */
  readonly wal?: { readonly file: string; readonly sha256: string };
  /** Sidecar files captured with the database (see `Config.sidecars`). */
  readonly sidecars?: readonly { readonly name: string; readonly file: string; readonly sha256: string }[];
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
  for (const release of loaded.config.releases) if (!release.unreleased && !byVersion.has(release.schemaVersion)) byVersion.set(release.schemaVersion, release);
  return [...byVersion.values()];
}

interface WantedFixture {
  readonly id: string;
  readonly release: Release;
  readonly variant?: "wal-pending" | "synthesized";
  readonly seed?: string;
}

/** Every fixture the config asks for: one per schema version and named seed, plus `wal-pending` ones for the newest. */
function wantedFixtures(loaded: LoadedConfig): WantedFixture[] {
  const releases = fixtureReleases(loaded);
  const walPending = Math.max(0, loaded.config.fixtures?.walPending ?? 0);
  const synthesize = loaded.config.fixtures?.synthesize;
  return [
    ...releases.map((release) => ({ id: `schema-${release.schemaVersion}`, release })),
    ...namedSeeds(loaded.config).flatMap(({ name, from = 0 }) => releases.filter((release) => release.schemaVersion >= from)
      .map((release) => ({ id: `schema-${release.schemaVersion}-${name}`, release, seed: name }))),
    ...(synthesize ? releases : [])
      .map((release) => ({ id: `schema-${release.schemaVersion}-synthesized`, release, variant: "synthesized" as const })),
    ...releases.slice(Math.max(0, releases.length - walPending))
      .map((release) => ({ id: `schema-${release.schemaVersion}-wal-pending`, release, variant: "wal-pending" as const })),
  ];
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
  // One capture at a time per fixtures directory.
  const lock = join(directory, ".capture.lock");
  try {
    closeSync(openSync(lock, "wx"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Another capture is running in ${directory} (or one crashed: remove ${lock})`);
    throw error;
  }
  trackPath(lock);
  try {
    return await captureLocked(loaded, directory);
  } finally {
    releasePath(lock);
  }
}

async function captureLocked(loaded: LoadedConfig, directory: string): Promise<FixtureManifest> {
  const manifest = readManifest(directory, loaded.config.subject);
  const fixtures = [...manifest.fixtures];
  const order = (fixture: FixtureEntry) => (fixture.kind === "synthesized" ? 3 : fixture.variant ? 2 : fixture.seed ? 1 : 0);
  const next = (): FixtureManifest => ({
    subject: loaded.config.subject,
    fixtures: fixtures.sort((a, b) => a.schemaVersion - b.schemaVersion || order(a) - order(b)),
  });
  // Files of the fixture being captured. They only count once the manifest lists them, so a failure removes them.
  const frozen: string[] = [];
  const publish = (source: string, destination: string) => { freeze(source, destination); frozen.push(destination); };
  const scratch = new Scratch();
  try {
    for (const { id, release, variant, seed } of wantedFixtures(loaded)) {
      if (fixtures.some((fixture) => fixture.id === id)) continue;
      const file = `${id}.sqlite`;
      if (existsSync(join(directory, file))) throw new Error(`${file} exists but is not in the manifest; refusing to overwrite it`);
      const work = scratch.directory("capture");
      const dbPath = join(work, loaded.database);
      const abandon = variant === "wal-pending";
      const synthetic = variant === "synthesized";
      // A synthesized fixture starts from the empty database the release creates on first open.
      const { result } = await runRelease(loaded, release, work, { op: synthetic ? "open" : "seed", seed, abandon });
      if (result.status !== "ok") {
        const hint = seed ? `. If that release cannot hold this data yet, set the first schema version that can: { name: "${seed}", from: … }` : "";
        throw new Error(`Capturing ${id} with ${release.id} failed: ${"message" in result ? result.message : result.status}${hint}`);
      }
      if (abandon) {
        const problem = walPendingProblem(scratch, dbPath);
        if (problem) throw new Error(`Capturing ${id} with ${release.id}: ${problem}`);
      } else {
        checkpoint(dbPath);
      }
      if (!existsSync(dbPath)) throw new Error(`Capturing ${id}: ${release.id} did not create ${loaded.database} when opened`);
      const { version } = stateOf(work, loaded.database, loaded.config.migrations?.version);
      if (version !== release.schemaVersion) {
        throw new Error(`Capturing ${id}: ${release.id} created a database at schema version ${version}, but the config says it writes ${release.schemaVersion}`);
      }
      const plain = seed && fixtures.find((fixture) => fixture.id === `schema-${release.schemaVersion}`);
      if (plain && sameData(scratch, loaded, join(directory, plain.file), dbPath)) {
        throw new Error(`Capturing ${id}: it has the same data as ${plain.id}. The seed has to write something else when it gets the name "${seed}"; for versions that cannot hold it, set from`);
      }
      let synthesized: SynthesisResult | undefined;
      if (synthetic) {
        const options = loaded.config.fixtures?.synthesize;
        synthesized = synthesizeRows(dbPath, typeof options === "object" ? options : {}, loaded.config.migrations ? [loaded.config.migrations.table] : []);
        checkpoint(dbPath);
      }
      const sidecars = [];
      for (const name of loaded.config.sidecars ?? []) {
        if (!existsSync(join(work, name))) continue;
        const sidecarFile = `${id}.sidecar.${name}`;
        if (existsSync(join(directory, sidecarFile))) throw new Error(`${sidecarFile} exists but is not in the manifest; refusing to overwrite it`);
        publish(join(work, name), join(directory, sidecarFile));
        sidecars.push({ name, file: sidecarFile, sha256: sha256File(join(directory, sidecarFile)) });
      }
      let wal: FixtureEntry["wal"];
      if (abandon) {
        const walFile = `${id}.wal`;
        if (existsSync(join(directory, walFile))) throw new Error(`${walFile} exists but is not in the manifest; refusing to overwrite it`);
        publish(`${dbPath}-wal`, join(directory, walFile));
        wal = { file: walFile, sha256: sha256File(join(directory, walFile)) };
      }
      publish(dbPath, join(directory, file));
      fixtures.push({
        id, release: release.id, schemaVersion: release.schemaVersion, file,
        sha256: sha256File(join(directory, file)), kind: synthetic ? "synthesized" : "seeded",
        ...(variant === "wal-pending" ? { variant } : {}),
        ...(seed ? { seed } : {}),
        ...(synthesized ? { synthesized } : {}),
        ...(wal ? { wal } : {}),
        ...(sidecars.length ? { sidecars } : {}),
        sqliteVersion: process.versions.sqlite ?? "unknown", createdAt: new Date().toISOString(),
      });
      // After each fixture, so one that fails later does not undo the ones before it.
      const temporary = join(directory, `manifest.json.partial-${process.pid}`);
      writeFileSync(temporary, `${JSON.stringify(next(), null, 2)}\n`);
      renameSync(temporary, join(directory, "manifest.json"));
      frozen.length = 0;
    }
  } finally {
    for (const path of frozen) rmSync(path, { force: true });
    scratch.dispose();
  }
  return next();
}

/** Publishes a copy at `destination` without ever replacing an existing file. */
function freeze(source: string, destination: string): void {
  const temporary = `${destination}.partial-${process.pid}-${randomUUID()}`;
  copyFileSync(source, temporary);
  try {
    linkSync(temporary, destination); // fails if destination exists, unlike rename
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${destination} appeared during capture; refusing to overwrite it`);
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Puts a fixture's database and sidecars into an empty directory. */
export function installFixture(fixturesDir: string, fixture: FixtureEntry, directory: string, database: string): void {
  // Fixtures may be read-only on disk; the working copy never is.
  const copy = (file: string, name: string) => {
    copyFileSync(join(fixturesDir, file), join(directory, name));
    chmodSync(join(directory, name), statSync(join(fixturesDir, file)).mode & 0o777 | 0o600);
  };
  copy(fixture.file, database);
  if (fixture.wal) copy(fixture.wal.file, `${database}-wal`);
  for (const sidecar of fixture.sidecars ?? []) copy(sidecar.file, sidecar.name);
}

/** Fold any WAL content into the main file so the fixture is one self-contained file. */
function checkpoint(dbPath: string): void {
  if (!existsSync(`${dbPath}-wal`)) return;
  const db = new DatabaseSync(dbPath);
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); }
}

/**
 * Why an abandoned database is no use as a `wal-pending` fixture: no WAL, or
 * nothing in it that the main file lacks. Both reads happen on copies.
 */
function walPendingProblem(scratch: Scratch, dbPath: string): string | undefined {
  const wal = `${dbPath}-wal`;
  if (!existsSync(wal) || statSync(wal).size === 0) {
    return "the release left no WAL content behind; wal-pending fixtures need a release that uses journal_mode=WAL";
  }
  const read = (withWal: boolean) => {
    const copy = join(scratch.directory("wal-pending"), "copy.sqlite");
    copyFileSync(dbPath, copy);
    if (withWal) copyFileSync(wal, `${copy}-wal`);
    return readState(copy, { readOnly: false });
  };
  if (!compareStates(read(false), read(true), {}).length) {
    return "everything the seed wrote was already checkpointed into the main file, so nothing is pending in the WAL";
  }
  return undefined;
}

/** Reads a copy of the frozen file, because opening one can leave WAL files next to it. */
function sameData(scratch: Scratch, loaded: LoadedConfig, frozen: string, dbPath: string): boolean {
  const copy = join(scratch.directory("plain"), "copy.sqlite");
  copyFileSync(frozen, copy);
  return !compareStates(readState(copy), readState(dbPath), { volatile: loaded.expect.volatile }).length;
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
    if (fixture.wal) {
      const walPath = join(directory, fixture.wal.file);
      if (!existsSync(walPath)) problems.push(`${fixture.id}: ${fixture.wal.file} is missing`);
      else if (sha256File(walPath) !== fixture.wal.sha256) problems.push(`${fixture.id}: its WAL does not match the manifest (fixtures are frozen)`);
    }
    for (const sidecar of fixture.sidecars ?? []) {
      const sidecarPath = join(directory, sidecar.file);
      if (!existsSync(sidecarPath)) problems.push(`${fixture.id}: sidecar ${sidecar.file} is missing`);
      else if (sha256File(sidecarPath) !== sidecar.sha256) problems.push(`${fixture.id}: sidecar ${sidecar.name} does not match the manifest (fixtures are frozen)`);
    }
  }
  for (const { id, release, variant, seed } of wantedFixtures(loaded)) {
    if (!manifest.fixtures.some((fixture) => fixture.id === id)) {
      problems.push(`schema version ${release.schemaVersion} (${release.id}) has no ${variant ?? seed ? `${variant ?? seed} ` : ""}fixture; run vanwinkle fixtures capture`);
    }
  }
  return problems;
}
