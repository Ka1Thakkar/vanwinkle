import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** A shipped (or candidate) build of the subject. */
export interface Release {
  readonly id: string;
  /** The schema version this release writes. Several releases may share one. */
  readonly schemaVersion: number;
  /** Module that holds this release's database code, relative to the config file. */
  readonly module: string;
  /** Free-form data handed to the runtime, for example build options. */
  readonly options?: unknown;
  /** How this release refuses a database it is too old for. Overrides `Config.refusal`. */
  readonly refusal?: RegExp;
  /** Declare that this release may open newer databases (it is forward compatible). */
  readonly opensNewer?: boolean;
}

/**
 * How vanwinkle drives a release's own code. Every function runs in a child
 * process that imported the release module, so the config file must be
 * importable on its own.
 */
export interface Runtime<Module = any, Handle = any> {
  open(module: Module, path: string, release: Release): Handle | Promise<Handle>;
  close(handle: Handle, release: Release): void | Promise<void>;
  /** Writes representative data through the release's own API, for fixtures. */
  seed?(handle: Handle, release: Release, module: Module): void | Promise<void>;
  /** An app-level read; old and new outputs must match after `normalizeProbe`. */
  probe?(handle: Handle, release: Release, module: Module): unknown;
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
  /** Oldest first. */
  readonly releases: readonly Release[];
  /** Release id to upgrade to. Default: the last release. */
  readonly target?: string;
  readonly runtime: Runtime;
  /** How releases refuse a newer database. */
  readonly refusal?: RegExp;
  readonly fixtures?: { readonly dir: string };
  readonly schema?: {
    /** `exact` compares normalised CREATE statements; `structural` compares columns, indexes and foreign keys. */
    readonly compare?: "exact" | "structural";
  };
  readonly expect?: {
    /** `table.column` or `table.*` values that legitimately differ between runs (timestamps, ids). */
    readonly volatile?: readonly string[];
    /** Intended data changes during an upgrade: `table` or `table.column` mapped to a reason. */
    readonly changes?: Readonly<Record<string, string>>;
  };
  readonly normalizeProbe?: (output: unknown, release: Release) => unknown;
  readonly invariants?: readonly Invariant[];
  readonly crash?: {
    /** In-transaction crash points sampled per transaction (they should all roll back). Default 3. */
    readonly sampleInTransaction?: number;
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
}

export async function loadConfig(path: string): Promise<LoadedConfig> {
  const absolute = resolve(path);
  const imported = (await import(pathToFileURL(absolute).href)) as { default?: Config };
  const config = imported.default;
  if (!config || !Array.isArray(config.releases) || config.releases.length === 0) {
    throw new Error(`${path} must export default defineConfig({ releases: [...], ... })`);
  }
  const ids = new Set<string>();
  let previous = -Infinity;
  for (const release of config.releases) {
    if (ids.has(release.id)) throw new Error(`Duplicate release id ${release.id}`);
    ids.add(release.id);
    if (!Number.isSafeInteger(release.schemaVersion) || release.schemaVersion < previous) {
      throw new Error(`Releases must be ordered oldest first by schemaVersion (at ${release.id})`);
    }
    previous = release.schemaVersion;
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
  };
}

export function releaseModulePath(loaded: LoadedConfig, release: Release): string {
  return isAbsolute(release.module) ? release.module : resolve(loaded.directory, release.module);
}

export function refusalFor(loaded: LoadedConfig, release: Release): RegExp | undefined {
  return release.refusal ?? loaded.config.refusal;
}
