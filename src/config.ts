import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { MigrationFormat } from "./migrations.ts";
import { unknownOptions } from "./options.ts";
import type { GitSource } from "./materialize.ts";
import type { DiscoverConfig } from "./releases.ts";
import type { SynthesisOptions } from "./synthesize.ts";

/** A shipped (or candidate) build of the subject. */
export interface Release {
  readonly id: string;
  /** The schema version this release writes. Several releases may share one. */
  readonly schemaVersion: number;
  /** Module that holds this release's database code, relative to the config file. */
  readonly module?: string;
  /** Take this release from a git commit instead (see `gitReleases`). Not together with `module`. */
  readonly source?: GitSource;
  /**
   * This release's files. With the command runtime, the directory its
   * commands run in, relative to the config file (default: the config file's
   * directory). For a release from git, its checkout. The node runtime sets it
   * to the directory that holds the module, and any `assets` beside it.
   */
  readonly directory?: string;
  /** Free-form data handed to the runtime, for example build options. */
  readonly options?: unknown;
  /** How this release refuses a database it is too old for. Overrides `Config.refusal`. */
  readonly refusal?: RegExp;
  /** Declare that this release may open newer databases (it is forward compatible). */
  readonly opensNewer?: boolean;
  /**
   * Nobody has a database from this release yet, so a schema version that only
   * it has needs no fixture. `gitReleases` sets it for a target that follows a ref.
   */
  readonly unreleased?: boolean;
}

/**
 * How vanwinkle drives a release's own code. Every function runs in a child
 * process that imported the release module, so the config file must be
 * importable on its own.
 */
export interface Runtime<Module = any, Handle = any> {
  open(module: Module, path: string, release: Release): Handle | Promise<Handle>;
  close(handle: Handle, release: Release): void | Promise<void>;
  /**
   * Writes representative data through the release's own API, for fixtures.
   * `name` is one of `fixtures.seeds`, or undefined for the plain fixture.
   */
  seed?(handle: Handle, release: Release, module: Module, name?: string): void | Promise<void>;
  /**
   * One write through the release's own API, for the `still-open` check, such
   * as adding a note. It runs on a database that already holds what `seed`
   * wrote, and may have been upgraded by a newer release in the meantime.
   */
  use?(handle: Handle, release: Release, module: Module): void | Promise<void>;
  /** An app-level read; old and new outputs must match after `normalizeProbe`. */
  probe?(handle: Handle, release: Release, module: Module): unknown;
  readonly command?: undefined;
}

/** A program and its arguments, started without a shell. */
export type Command = readonly string[] | ((release: Release) => readonly string[]);

/**
 * Drives releases through commands, for apps in any language. Each command
 * runs in the release's directory. `{db}` in an argument becomes the
 * database's path, `{release}` the release id, `{version}` its schema
 * version, `{directory}` the release's directory and `{config}` the config
 * file's; the same values are in the environment as `VANWINKLE_DB` and so on.
 *
 * Exit code 0 means it worked. Any other is a failure, unless the release
 * refused the database: its output matches `refusal`, or, when the config
 * has no `refusal`, it exits with code 64.
 */
export interface CommandRuntime {
  readonly command: {
    /** Opens the database as the app does on start, migrates it, and exits. */
    readonly open: Command;
    /**
     * Writes representative data, for fixtures. Runs after `open`. `{seed}` is
     * one of `fixtures.seeds`, or empty for the plain fixture.
     */
    readonly seed?: Command;
    /** Prints what the app reads as one JSON value on stdout; see `Runtime.probe`. Runs on a copy, after `open`. */
    readonly probe?: Command;
    /**
     * For the `still-open` check: opens the database as the app does, prints
     * the line `vanwinkle: ready`, waits for a line on stdin, writes something,
     * closes and exits. By then a newer release may have upgraded the database.
     */
    readonly use?: Command;
    /** Prepares a release from git once, such as `["npm", "ci"]`; the result is cached. */
    readonly build?: Command;
    readonly env?: Readonly<Record<string, string>>;
  };
}

/**
 * Another SQLite to test upgrades with, such as the oldest one your users
 * have. Give `node` with the node runtime, and `library` or `env` with commands.
 */
export interface SqliteEngine {
  /** Such as `3.32.2`. A run that turns out to use another version fails. */
  readonly version: string;
  /** Another Node (22.18 or later) or Electron program, which brings its own SQLite. Relative to the config file. */
  readonly node?: string;
  /**
   * A shared library, or SQLite's `sqlite3.c`, which is compiled once. The
   * commands must load SQLite as a shared library to use it. Relative to the
   * config file.
   */
  readonly library?: string;
  /** Extra environment, for example to choose the SQLite in your own way. */
  readonly env?: Readonly<Record<string, string>>;
}

export const namedSeeds = (config: Config): NamedSeed[] =>
  (config.fixtures?.seeds ?? []).map((seed) => (typeof seed === "string" ? { name: seed } : seed));

export const isCommandRuntime = (runtime: Runtime | CommandRuntime): runtime is CommandRuntime => runtime.command !== undefined;

/**
 * A database captured from a real install, such as a copy of your own
 * library. It stays where it is: vanwinkle opens it read-only, copies it with
 * SQLite's backup API, and checks afterwards that it did not change.
 */
export interface CapturedFixture {
  readonly id: string;
  /** Relative to the config file. */
  readonly path: string;
  /** The release this database belongs to. Its schema version must match the file's user_version. */
  readonly release: string;
  /** Pin the file's SHA-256, so a replaced or modified file is noticed. */
  readonly sha256?: string;
  /** Sidecar files to put next to the copy: file name mapped to a path relative to the config file. */
  readonly sidecars?: Readonly<Record<string, string>>;
  /** Keep data values out of reports: only counts, names and digests. Default true. */
  readonly private?: boolean;
  /** Intended changes for this database only, like `expect.changes`. */
  readonly changes?: Readonly<Record<string, string>>;
}

/** A second set of data for fixtures; see `Config.fixtures.seeds`. */
export interface NamedSeed {
  /** Lowercase letters, digits and dashes: it becomes part of the fixture's id and file name. */
  readonly name: string;
  /** The first schema version that can hold this data. Default: all of them. */
  readonly from?: number;
}

export interface Invariant {
  readonly name: string;
  /** A query that must return zero rows. */
  readonly sql: string;
}

export interface Config {
  readonly subject: string;
  /** File name of the database inside its directory. Default `app.sqlite`. */
  readonly database?: string;
  /**
   * Other files next to the database that are part of its state, such as a
   * device identity, by file name. Fixtures capture them when a release writes
   * them, every check starts with them in place, and losing or changing one
   * counts like losing data. If an upgrade changes one on purpose, name it in
   * `expect.changes`.
   */
  readonly sidecars?: readonly string[];
  /** Oldest first. */
  readonly releases: readonly Release[];
  /** Release id to upgrade to. Default: the last release. */
  readonly target?: string;
  /** How to drive the releases: functions that call a JavaScript module, or commands. */
  readonly runtime: Runtime | CommandRuntime;
  /** Other versions of SQLite to upgrade with, in the `sqlite-versions` check. */
  readonly sqlite?: readonly SqliteEngine[];
  /** For a migration tool that does not keep the schema version in `user_version`, such as `drizzle()`. */
  readonly migrations?: MigrationFormat;
  /** How releases refuse a newer database. */
  readonly refusal?: RegExp;
  readonly fixtures?: {
    readonly dir: string;
    /**
     * Also capture a `wal-pending` fixture for this many of the newest
     * schema versions: the release seeds the database and is killed before
     * it closes, so committed data still sits in the WAL, as on a phone
     * where the app was swiped away. Needs a release that uses WAL.
     */
    readonly walPending?: number;
    /**
     * Also capture a `synthesized` fixture per schema version: the release
     * creates an empty database, then every table gets `rows` rows (default
     * 7, so every value in the pool lands in every column) of awkward values
     * that satisfy the schema. Above 7, key columns run out of distinct
     * values and extra rows are dropped. The app might never
     * write such rows, so treat their findings as leads, not proof.
     */
    readonly synthesize?: boolean | SynthesisOptions;
    /**
     * Also capture a fixture per schema version for each of these names, which
     * `runtime.seed` gets as its last argument. It adds data without touching
     * the fixtures that are already frozen.
     */
    readonly seeds?: readonly (string | NamedSeed)[];
  };
  /** Databases captured from real installs, checked like fixtures. */
  readonly captured?: readonly CapturedFixture[];
  readonly schema?: {
    /** `exact` compares normalised CREATE statements; `structural` compares columns, indexes, keys, uniqueness and CHECKs. */
    readonly compare?: "exact" | "structural";
    /**
     * Tables a fresh install does not have, but an upgrade leaves on purpose,
     * such as an old table kept because it holds data. Mapped to a reason.
     */
    readonly leftovers?: Readonly<Record<string, string>>;
  };
  readonly expect?: {
    /** `table.column` or `table.*` values that legitimately differ between runs (timestamps, ids). */
    readonly volatile?: readonly string[];
    /** Intended data changes during an upgrade: `table`, `table.column` or a sidecar's name, mapped to a reason. */
    readonly changes?: Readonly<Record<string, string>>;
    /**
     * Releases whose probe output later ones no longer show, on purpose, by
     * release id and mapped to a reason. The data in their fixtures' tables is
     * still compared.
     */
    readonly probe?: Readonly<Record<string, string>>;
    /**
     * Files an interrupted upgrade leaves next to the database, on purpose, by
     * name. `*` stands for any part of a name, and random ids are written as
     * findings show them: `<uuid>`, `<hex>` and `<pid>`. Mapped to a reason, or
     * to how long the app keeps them: vanwinkle then opens the database again
     * with the clock that far ahead, and fails if they are still there. That
     * needs the node runtime.
     */
    readonly leftovers?: Readonly<Record<string, string | { readonly reason: string; readonly goneAfterMinutes: number }>>;
    /**
     * Tables that no fixture needs rows in, by name and mapped to a reason,
     * such as one the app never writes to. The others are listed after a run
     * when the upgrade changes them and they are empty.
     */
    readonly empty?: Readonly<Record<string, string>>;
  };
  readonly normalizeProbe?: (output: unknown, release: Release) => unknown;
  /**
   * `exact` (default): old and new probe outputs must be equal. `subset`:
   * everything the old release showed must still be there, and the new one
   * may show more (object keys it adds are ignored), so a probe can read
   * features as releases gain them.
   */
  readonly probeMatch?: "exact" | "subset";
  readonly invariants?: readonly Invariant[];
  /**
   * Tag the UUIDs a release generates (crypto.randomUUID) and freeze Date
   * (not SQLite's own datetime('now')) in release processes. Comparisons between runs that took
   * different routes (crash recovery, step-by-step upgrades) then treat any
   * generated id as equal to any other, and generated timestamps match. Turn
   * it on when the app generates ids or timestamps while upgrading. Fixtures
   * are captured without it.
   */
  readonly deterministic?: boolean | { readonly now?: number };
  /** How `vanwinkle releases discover` finds releases in git history. */
  readonly discover?: DiscoverConfig;
  /** Where built releases are cached. Default `$VANWINKLE_CACHE_DIR`, else `$XDG_CACHE_HOME/vanwinkle` or `~/.cache/vanwinkle`. */
  readonly cacheDir?: string;
  /** How long one release process may run, in milliseconds, before it counts as hung. Default 60 000. */
  readonly timeoutMs?: number;
  readonly crash?: {
    /**
     * In-transaction crash points sampled per transaction (they should all
     * roll back). Default 3. With commands: writes sampled per run of writes
     * to one file, besides the last one, which is always a crash point.
     */
    readonly sampleInTransaction?: number;
    /**
     * At most this many crash points per fixture. Off by default. When a
     * run has more, file operations and closes are kept first and the rest
     * are spread evenly, and a warning reports the reduced coverage. Meant
     * for apps that migrate in autocommit mode, where every statement is a
     * point.
     */
    readonly maxPoints?: number;
    /**
     * Run the `power-loss` check with the others: what is left when the power
     * goes, and writes that were not synced are lost. Off by default.
     */
    readonly powerLoss?: boolean;
    /**
     * Run the `disk-full` check with the others: what is left when the disk
     * fills up during the upgrade. Off by default.
     */
    readonly diskFull?: boolean;
    /**
     * Run the `two-copies` check with the others: two copies of the target
     * that upgrade the same database at once. Off by default.
     */
    readonly twoCopies?: boolean;
    /**
     * Run the `still-open` check with the others: an old release that has the
     * database open while the target upgrades it, and then writes to it with
     * `runtime.use`. Off by default.
     */
    readonly stillOpen?: boolean;
    /**
     * Run the `old-and-new` check with the others: an old release and the
     * target that open the same database at once. Off by default.
     */
    readonly oldAndNew?: boolean;
    /**
     * Run the `read-only` check with the others: an upgrade that may not
     * write to the database, its directory or both. Off by default.
     */
    readonly readOnly?: boolean;
  };
}

export function defineConfig(config: Config): Config {
  return config;
}

export interface LoadedConfig {
  readonly config: Config;
  readonly path: string;
  readonly directory: string;
  readonly database: string;
  readonly target: Release;
  /** The config's `expect`, with what its migration tool adds. */
  readonly expect: { readonly volatile: readonly string[]; readonly changes: Readonly<Record<string, string>> };
}

export async function loadConfig(path: string): Promise<LoadedConfig> {
  const absolute = resolve(path);
  const config = await importConfig(absolute);
  if (config.releases.length === 0) {
    throw new Error(config.discover
      ? `${path} has no releases yet; run vanwinkle releases discover`
      : `${path} must list at least one release`);
  }
  const commands = isCommandRuntime(config.runtime);
  if (commands) {
    if (config.deterministic) throw new Error("deterministic needs the node runtime; with commands, list generated columns in expect.volatile");
    if (config.fixtures?.walPending) throw new Error("fixtures.walPending needs the node runtime: vanwinkle cannot stop a command before it closes the database");
  }
  const ids = new Set<string>();
  let previous = -Infinity;
  for (const release of config.releases) {
    if (commands) {
      if (release.module) throw new Error(`Release ${release.id} has a module, but the command runtime runs commands; use directory or source`);
    } else {
      if (!release.module === !release.source) throw new Error(`Release ${release.id} needs exactly one of module and source`);
      if (release.source && !release.source.entry) throw new Error(`Release ${release.id} needs source.entry, the module with its database code`);
    }
    if (release.directory && (release.source || !commands)) throw new Error(`Release ${release.id}: directory is only for the command runtime, without source`);
    if (ids.has(release.id)) throw new Error(`Duplicate release id ${release.id}`);
    ids.add(release.id);
    if (!Number.isSafeInteger(release.schemaVersion) || release.schemaVersion < previous) {
      throw new Error(`Releases must be ordered oldest first by schemaVersion (at ${release.id})`);
    }
    previous = release.schemaVersion;
  }
  for (const id of Object.keys(config.expect?.probe ?? {})) if (!ids.has(id)) throw new Error(`expect.probe names ${id}, which is not in releases`);
  for (const [pattern, value] of Object.entries(config.expect?.leftovers ?? {})) {
    if (typeof value === "string") continue;
    if (commands) throw new Error(`expect.leftovers "${pattern}": goneAfterMinutes needs the node runtime, since vanwinkle cannot move a command's clock; give only a reason`);
    if (!Number.isFinite(value.goneAfterMinutes) || value.goneAfterMinutes <= 0) throw new Error(`expect.leftovers "${pattern}": goneAfterMinutes must be above 0, got ${value.goneAfterMinutes}`);
  }
  const whole = (name: string, value: number | undefined, least: number) => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < least)) throw new Error(`${name} must be a whole number of at least ${least}, got ${value}`);
  };
  whole("timeoutMs", config.timeoutMs, 1);
  whole("crash.maxPoints", config.crash?.maxPoints, 1);
  whole("crash.sampleInTransaction", config.crash?.sampleInTransaction, 0);
  whole("fixtures.walPending", config.fixtures?.walPending, 0);
  const seeds = new Set<string>();
  for (const { name, from } of namedSeeds(config)) {
    if (typeof name !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) throw new Error(`fixtures.seeds: a name has only lowercase letters, digits and dashes, got ${JSON.stringify(name)}`);
    if (name === "wal-pending" || name === "synthesized") throw new Error(`fixtures.seeds: ${name} is the name of another kind of fixture`);
    if (seeds.has(name)) throw new Error(`fixtures.seeds: ${name} is listed twice`);
    seeds.add(name);
    whole(`fixtures.seeds ${name}: from`, from, 0);
    if (from !== undefined && from > previous) throw new Error(`fixtures.seeds ${name}: no release has schema version ${from} or later`);
  }
  const versions = new Set<string>();
  for (const { version, node, library, env } of config.sqlite ?? []) {
    if (!/^3\.\d+\.\d+$/.test(version)) throw new Error(`sqlite: a version looks like 3.32.2, got ${version}`);
    if (versions.has(version)) throw new Error(`sqlite: ${version} is listed twice`);
    versions.add(version);
    if (commands ? node : library) throw new Error(`sqlite ${version}: ${commands ? "node is for the node runtime; with commands, use library or env" : "library is for commands; the node runtime needs another node"}`);
    if (!node && !library && !env) throw new Error(`sqlite ${version}: say how to run it, with ${commands ? "library or env" : "node"}`);
  }
  const target = config.target
    ? config.releases.find((release) => release.id === config.target)
    : config.releases.at(-1);
  if (!target) throw new Error(`Target release ${config.target} is not in releases`);
  return {
    config,
    path: absolute,
    directory: dirname(absolute),
    database: config.database ?? "app.sqlite",
    target,
    expect: {
      volatile: [...(config.expect?.volatile ?? []), ...(config.migrations?.volatile ?? [])],
      changes: { ...(config.migrations ? { [config.migrations.table]: `${config.migrations.name} records applied migrations there` } : {}), ...config.expect?.changes },
    },
  };
}

/** Imports a config file without requiring releases (for discovery). */
export async function importConfig(absolute: string): Promise<Config> {
  if (!existsSync(absolute)) {
    throw new Error(`There is no config file at ${absolute}. Name yours with --config, or start from the example at https://github.com/Ka1Thakkar/vanwinkle#usage`);
  }
  const imported = (await import(pathToFileURL(absolute).href)) as { default?: Config };
  const config = imported.default;
  const unknown = unknownOptions(config);
  if (unknown.length) throw new Error(`${absolute}:\n${unknown.map((line) => `  ${line}`).join("\n")}`);
  if (!config || !Array.isArray(config.releases)) {
    throw new Error(`${absolute} must export default defineConfig({ releases: [...], ... })`);
  }
  return config;
}

export function cacheDirectory({ config, directory }: LoadedConfig): string {
  if (config.cacheDir) return resolve(directory, config.cacheDir);
  return process.env.VANWINKLE_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "vanwinkle");
}

export interface PreparedRelease {
  /** The module with its database code; undefined with the command runtime. */
  readonly module?: string;
  readonly directory: string;
}

const prepared = new WeakMap<LoadedConfig, Map<string, Promise<PreparedRelease>>>();

/**
 * Makes a release ready to run, building it from git first when it has a
 * `source`. Builds are cached on disk and shared within a run, so call this
 * in the parent process, before starting release processes.
 */
export function prepareRelease(loaded: LoadedConfig, release: Release): Promise<PreparedRelease> {
  let cache = prepared.get(loaded);
  if (!cache) prepared.set(loaded, (cache = new Map()));
  let result = cache.get(release.id);
  if (!result) cache.set(release.id, (result = prepare(loaded, release)));
  return result;
}

async function prepare(loaded: LoadedConfig, release: Release): Promise<PreparedRelease> {
  const { runtime } = loaded.config;
  if (release.module) {
    const module = resolve(loaded.directory, release.module);
    if (!existsSync(module)) throw new Error(`Release ${release.id}: ${module} does not exist`);
    return { module, directory: dirname(module) };
  }
  if (!release.source) {
    const directory = resolve(loaded.directory, release.directory ?? ".");
    if (!existsSync(directory)) throw new Error(`Release ${release.id}: ${directory} does not exist`);
    return { directory };
  }
  // Imported lazily: release processes load this file too and never build.
  const { checkOut, materialize } = await import("./materialize.ts");
  const cache = cacheDirectory(loaded);
  if (isCommandRuntime(runtime)) return { directory: await checkOut(loaded.directory, release, runtime, cache) };
  const module = await materialize(release.source, loaded.directory, cache);
  return { module, directory: dirname(module) };
}

export function refusalFor(loaded: LoadedConfig, release: Release): RegExp | undefined {
  return release.refusal ?? loaded.config.refusal;
}
