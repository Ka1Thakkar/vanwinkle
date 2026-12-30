import type { CapturedFixture, CommandRuntime, Config, Invariant, NamedSeed, Release, Runtime, SqliteEngine } from "./config.ts";
import type { GitSource } from "./materialize.ts";
import type { MigrationFormat } from "./migrations.ts";
import type { DiscoverConfig } from "./releases.ts";
import type { SynthesisOptions } from "./synthesize.ts";

/** Lists the unknown options in a value found at `path`. */
type Check = (value: unknown, path: string) => string[];
/** Every option of T, so that adding one to the type and not here does not compile. */
type Options<T> = { readonly [Name in keyof T]-?: Check };

/** Names the user chose, or a value with no options of its own. */
const any: Check = () => [];

/** An object with these options. Class instances are left alone: they may hold more. */
function options<T>(known: Options<T>): Check {
  return (value, path) => {
    if (!isPlain(value)) return [];
    return Object.entries(value).flatMap(([name, inner]) => {
      const at = path ? `${path}.${name}` : name;
      if (Object.hasOwn(known, name)) return (known as Record<string, Check>)[name]!(inner, at);
      return [`${at} is not an option; ${suggest(name, Object.keys(known))}`];
    });
  };
}

const list = (check: Check): Check => (value, path) =>
  Array.isArray(value) ? value.flatMap((entry, index) => check(entry, `${path}[${index}]`)) : [];

const named = (check: Check): Check => (value, path) =>
  isPlain(value) ? Object.entries(value).flatMap(([name, entry]) => check(entry, `${path}["${name}"]`)) : [];

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const functions = options<Runtime>({ open: any, close: any, seed: any, use: any, probe: any, command: any });
const commands = options<CommandRuntime>({
  command: options<CommandRuntime["command"]>({ open: any, seed: any, probe: any, use: any, build: any, env: any }),
});

const config = options<Config>({
  subject: any,
  database: any,
  sidecars: any,
  releases: list(options<Release>({
    id: any, schemaVersion: any, module: any, directory: any, options: any, refusal: any, opensNewer: any, unreleased: any,
    source: options<GitSource>({ repo: any, commit: any, entry: any, alias: any, assets: any, include: any, nodePaths: any, patches: any }),
  })),
  target: any,
  runtime: (value, path) => (isPlain(value) && value.command !== undefined ? commands : functions)(value, path),
  sqlite: list(options<SqliteEngine>({ version: any, node: any, library: any, env: any })),
  migrations: options<MigrationFormat>({ name: any, version: any, table: any, volatile: any, folder: any, describe: any }),
  refusal: any,
  fixtures: options<NonNullable<Config["fixtures"]>>({
    dir: any, walPending: any, synthesize: options<SynthesisOptions>({ rows: any, wideIntegers: any }),
    seeds: list(options<NamedSeed>({ name: any, from: any })),
  }),
  captured: list(options<CapturedFixture>({ id: any, path: any, release: any, sha256: any, sidecars: any, private: any, changes: any })),
  schema: options<NonNullable<Config["schema"]>>({ compare: any, leftovers: any }),
  expect: options<NonNullable<Config["expect"]>>({
    volatile: any, changes: any, probe: any, empty: any,
    leftovers: named(options<{ reason: string; goneAfterMinutes: number }>({ reason: any, goneAfterMinutes: any })),
  }),
  normalizeProbe: any,
  probeMatch: any,
  invariants: list(options<Invariant>({ name: any, sql: any })),
  deterministic: options<{ now?: number }>({ now: any }),
  discover: options<DiscoverConfig>({
    sources: list(options<DiscoverConfig["sources"][number]>({ repo: any, ref: any, firstParent: any, tags: any })),
    tags: any, file: any, pattern: any, firstParent: any, out: any,
  }),
  cacheDir: any,
  timeoutMs: any,
  crash: options<NonNullable<Config["crash"]>>({
    sampleInTransaction: any, maxPoints: any, powerLoss: any, diskFull: any, twoCopies: any, stillOpen: any, oldAndNew: any, readOnly: any,
  }),
});

/**
 * What a config sets that vanwinkle does not know. A misspelt option would
 * otherwise turn a check off, or loosen one, without anyone noticing.
 */
export const unknownOptions = (value: unknown): string[] => config(value, "");

function suggest(name: string, known: readonly string[]): string {
  const [closest] = known
    .map((option) => ({ option, distance: editDistance(name.toLowerCase(), option.toLowerCase()) }))
    .filter(({ option, distance }) => distance <= Math.max(1, Math.floor(option.length / 3)))
    .sort((a, b) => a.distance - b.distance);
  return closest ? `did you mean ${closest.option}?` : `known here: ${known.join(", ")}`;
}

/** Letters to add, drop or replace to turn one word into the other. */
function editDistance(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (let i = 1; i <= from.length; i++) {
    const next = [i];
    for (let j = 1; j <= to.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (from[i - 1] === to[j - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row[to.length]!;
}
