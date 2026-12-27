import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as setTimer } from "node:timers/promises";
import { cacheDirectory, isCommandRuntime, loadConfig, type LoadedConfig, type Release } from "./config.ts";
import type { CrashEvent } from "./crash/instrument.ts";
import { stableLabel } from "./crash/instrument.ts";
import { appFiles, compareSidecars, extraFiles, hashDirectory, makeReadOnly, Scratch, sha256File, stateOf, UnreadableDatabase, type SidecarOptions } from "./files.ts";
import { fixtureReleases, fixturesDirectory, readManifest, verifyFixtures } from "./fixtures.ts";
import { PowerLoss } from "./crash/power.ts";
import { firstRefused, Gate, recorderLibrary, recorderRejected, Replay, Unrecorded, type Recording } from "./crash/writes.ts";
import { capturedSubject, fixtureSubject, type UpgradeSubject } from "./subjects.ts";
import { plainValue } from "./plain.ts";
import { mapLimit, type ChildOutcome } from "./runtime/node.ts";
import { runRelease, type RunOptions } from "./runtime/run.ts";
import { GENERATED_UUID } from "./runtime/determinism.ts";
import { libraryRejected, prepareEngine, writtenBy, type Engine } from "./sqlite/engines.ts";
import { compareStates, healthProblems, missingFunction, registerStandIns, type CompareOptions, type DatabaseState } from "./sqlite/inspect.ts";

export const CHECKS = ["upgrade", "fresh-equivalence", "same-version", "preservation", "reopen", "path-independence", "retreat", "crash", "power-loss", "disk-full", "two-copies", "read-only", "sqlite-versions"] as const;
export type CheckName = (typeof CHECKS)[number];
/** Checks that run once per fixture; the others report on the target or on releases. */
export const PER_FIXTURE: readonly CheckName[] = ["upgrade", "fresh-equivalence", "preservation", "reopen", "path-independence", "crash", "power-loss", "disk-full", "two-copies", "read-only", "sqlite-versions"];
/** Checks on states an interrupted upgrade leaves, whose findings name the point. */
type Interruption = "crash" | "power-loss" | "disk-full" | "read-only";
const interrupts = (check: CheckName): check is Interruption => check === "crash" || check === "power-loss" || check === "disk-full" || check === "read-only";
/** Checks whose findings name a point of the upgrade. */
const hasPoints = (check: CheckName) => interrupts(check) || check === "two-copies";

export interface Finding {
  readonly check: CheckName | "fixtures";
  readonly severity: "fail" | "warn";
  /** Fixture id, or `target` for checks on the target alone. */
  readonly fixture: string;
  readonly message: string;
  /** For findings of the crash, power-loss, disk-full, two-copies and read-only checks: where. */
  readonly point?: { readonly index: number; readonly label: string };
}

/** A finding with its id, for `vanwinkle explain <id>`. */
export interface ReportedFinding extends Finding {
  /** `check/fixture`, plus `/point` for a crash point. */
  readonly id: string;
}

export function findingId(finding: Finding): string {
  return [finding.check, finding.fixture, ...(finding.point ? [finding.point.index] : [])].join("/");
}

/** What `explain` narrows a run to. */
export interface FindingTarget {
  readonly check: CheckName;
  readonly fixture: string;
  readonly point?: number;
}

export function parseFindingId(id: string): FindingTarget {
  const parts = id.split("/");
  const check = parts[0] as CheckName;
  if (!(CHECKS as readonly string[]).includes(check)) {
    throw new Error(`${id} is not a finding id from a check (expected check/fixture or crash/fixture/point)`);
  }
  const last = parts.at(-1)!;
  const point = hasPoints(check) && parts.length > 2 && /^\d+$/.test(last) ? Number(last) : undefined;
  const fixture = parts.slice(1, point === undefined ? undefined : -1).join("/");
  if (!fixture) throw new Error(`${id} names no fixture`);
  return { check, fixture, point };
}

export interface CheckReport {
  readonly subject: string;
  readonly target: string;
  readonly fixtures: readonly string[];
  /** The checks that ran. */
  readonly checks: readonly CheckName[];
  readonly findings: readonly ReportedFinding[];
  /** Checks that could not run, such as every check on a fixture the target failed to open. Not passes. */
  readonly untested: readonly Untested[];
  /** `crashPoints` counts the points where a crash really happened. */
  readonly stats: { crashPoints: number; distinctCrashStates: number; releaseRuns: number; durationMs: number };
  /** With `keep`: where the databases were kept, or null when they were private and deleted. */
  readonly kept?: string | null;
}

export interface Untested {
  readonly check: CheckName;
  readonly fixture: string;
  readonly reason: string;
}

const UNSEEN = process.platform === "darwin"
  ? "macOS keeps the recorder out of its own programs (/bin/sh, /usr/bin/env, /usr/bin/python3) and anything they start, and out of hardened apps"
  : "the recorder cannot see into statically linked programs, or writes through a memory mapping";
const NO_DATABASE = "no upgraded database to test";

export interface CheckOptions {
  readonly configPath: string;
  readonly fixturesDir?: string;
  readonly checks?: readonly CheckName[];
  readonly jobs?: number;
  /** Run only this fixture (and crash point), as `explain` does. */
  readonly only?: FindingTarget;
  /** Leave every working database in this directory instead of deleting them. */
  readonly keep?: string;
  /** With `keep`, also keep copies of private databases. Default false: they are deleted. */
  readonly keepPrivate?: boolean;
}

interface Context {
  readonly loaded: LoadedConfig;
  scratch: Scratch;
  readonly findings: Finding[];
  readonly enabled: ReadonlySet<CheckName>;
  readonly jobs: number;
  readonly only?: FindingTarget;
  /** Files that belong to the database, by name. */
  readonly sidecars: readonly string[];
  readonly untested: Untested[];
  /** Processes that opened a database, whose ids may be in the names of files they left. */
  readonly processes: Set<string>;
  /** Other versions of SQLite, for the sqlite-versions check. */
  engines: readonly Engine[];
  /** Records what releases write, for the power-loss, disk-full and two-copies checks, and with commands for the crash check. Undefined when neither needs it. */
  readonly recorder?: string;
  /** Asked for by name, so not being able to run one is a failure. */
  readonly named: ReadonlySet<CheckName>;
  readonly stats: { crashPoints: number; distinctCrashStates: number; releaseRuns: number };
}

export async function check(options: CheckOptions): Promise<CheckReport> {
  const started = performance.now();
  if (options.jobs !== undefined && (!Number.isInteger(options.jobs) || options.jobs < 1)) throw new Error(`jobs must be a whole number above 0, got ${options.jobs}`);
  const loaded = await loadConfig(options.configPath);
  const commands = isCommandRuntime(loaded.config.runtime);
  const directory = fixturesDirectory(loaded, options.fixturesDir);
  const named = new Set<CheckName>(options.only ? [options.only.check] : options.checks ?? []);
  const enabled = options.only || options.checks ? named : new Set(CHECKS.filter((name) =>
    (name !== "power-loss" || loaded.config.crash?.powerLoss) && (name !== "disk-full" || loaded.config.crash?.diskFull) && (name !== "two-copies" || loaded.config.crash?.twoCopies) &&
    (name !== "read-only" || loaded.config.crash?.readOnly) && (name !== "sqlite-versions" || loaded.config.sqlite?.length)));
  if (enabled.has("sqlite-versions") && !loaded.config.sqlite?.length) throw new Error("The sqlite-versions check needs sqlite in the config: the versions to test, and how to run them");
  let recorder: string | undefined;
  let noRecorder: string | undefined;
  const recorded = (["crash", "power-loss", "disk-full", "two-copies"] as const).filter((name) => enabled.has(name) && (commands || name !== "crash"));
  if (recorded.length) {
    try {
      recorder = await recorderLibrary(cacheDirectory(loaded));
    } catch (error) {
      noRecorder = (error as Error).message;
      // Left out with a reason when every check runs, but asking for one by name must not pass.
      const asked = recorded.find((name) => named.has(name));
      if (asked) throw new Error(`The ${asked} check cannot run: ${noRecorder}`);
    }
  }
  const context: Context = {
    loaded,
    scratch: new Scratch(),
    findings: [],
    enabled,
    engines: [],
    recorder,
    named,
    jobs: options.jobs ?? Math.max(2, availableParallelism() - 1),
    only: options.only,
    sidecars: [...new Set([...(loaded.config.sidecars ?? []), ...(loaded.config.captured ?? []).flatMap((entry) => Object.keys(entry.sidecars ?? {}))])],
    untested: [],
    processes: new Set(),
    stats: { crashPoints: 0, distinctCrashStates: 0, releaseRuns: 0 },
  };
  for (const problem of await verifyFixtures({ configPath: loaded.path, fixturesDir: directory })) {
    context.findings.push({ check: "fixtures", severity: "fail", fixture: "-", message: problem });
  }
  const fixtures: UpgradeSubject[] = readManifest(directory, loaded.config.subject).fixtures
    .filter((fixture) => fixture.schemaVersion <= loaded.target.schemaVersion)
    .map((fixture) => fixtureSubject(directory, fixture));
  const captured = (loaded.config.captured ?? []).map((entry) => capturedSubject(loaded, entry));
  for (const subject of captured) {
    for (const problem of subject.problems) context.findings.push({ check: "fixtures", severity: "fail", fixture: subject.id, message: problem });
  }
  const usable = [...fixtures, ...captured.filter((subject) => subject.problems.length === 0)];
  // Narrowed to one fixture when it is one; findings on the target alone need them all.
  const chosen = usable.filter((subject) => subject.id === options.only?.fixture);
  const subjects = chosen.length ? chosen : usable;
  // Private data is only ever kept on request.
  const keep = options.keep && (options.keepPrivate || !subjects.some((subject) => subject.private)) ? options.keep : undefined;
  if (keep) context.scratch = new Scratch(keep);
  const libraries = new Scratch();
  try {
    if (context.enabled.has("sqlite-versions")) context.engines = await usableEngines(context, libraries);
    const upgraded: { fixture: UpgradeSubject; golden: string }[] = [];
    for (const fixture of subjects) {
      let golden: string | undefined;
      try {
        golden = await checkFixture(context, fixture);
      } catch (error) {
        if (!(error instanceof UnreadableDatabase)) throw error;
        context.findings.push({ check: "fixtures", severity: "fail", fixture: fixture.id, message: `SQLite cannot read it: ${error.message}` });
      }
      if (golden) upgraded.push({ fixture, golden });
      for (const check of PER_FIXTURE) {
        if (check === "upgrade" || !context.enabled.has(check)) continue;
        const reason = noRecorder && recorded.some((name) => name === check) ? noRecorder : golden ? undefined : NO_DATABASE;
        if (reason) context.untested.push({ check, fixture: fixture.id, reason });
      }
    }
    // Only databases that actually went through migrations say anything about them.
    const migrated = upgraded.filter(({ fixture }) => fixture.schemaVersion < loaded.target.schemaVersion);
    if (context.enabled.has("fresh-equivalence") && migrated.length) await checkFreshEquivalence(context, migrated);
    // Retreat reports app messages too, so prefer a database that is not private.
    const shareable = upgraded.filter(({ fixture }) => !fixture.private);
    const newest = (shareable.filter(({ fixture }) => fixture.schemaVersion < loaded.target.schemaVersion).at(-1) ?? shareable.at(-1))?.golden;
    if (context.enabled.has("retreat")) {
      if (newest) await checkRetreat(context, newest);
      else context.untested.push({ check: "retreat", fixture: "target", reason: NO_DATABASE });
    }
    if (context.enabled.has("same-version")) await checkSameVersion(context);
  } finally {
    context.scratch.dispose();
    libraries.dispose();
    for (const subject of captured) {
      for (const problem of subject.verifyUnchanged()) context.findings.push({ check: "fixtures", severity: "fail", fixture: subject.id, message: problem });
    }
  }
  return {
    subject: loaded.config.subject,
    target: loaded.target.id,
    fixtures: subjects.map((subject) => subject.id),
    checks: CHECKS.filter((name) => context.enabled.has(name)),
    findings: context.findings.map((finding) => ({ id: findingId(finding), ...finding })),
    untested: context.untested,
    stats: { ...context.stats, durationMs: Math.round(performance.now() - started) },
    ...(options.keep ? { kept: keep ?? null } : {}),
  };
}

// ---------------------------------------------------------------------------

function releaseById(loaded: LoadedConfig, id: string): Release {
  const release = loaded.config.releases.find((r) => r.id === id);
  if (!release) throw new Error(`Fixture written by unknown release ${id}`);
  return release;
}

async function open(context: Context, release: Release, directory: string, options: RunOptions = {}): Promise<ChildOutcome> {
  context.stats.releaseRuns++;
  const outcome = await runRelease(context.loaded, release, directory, options);
  if (outcome.pid !== undefined) context.processes.add(String(outcome.pid));
  return outcome;
}

/**
 * An outcome for a finding. Its message comes from the app and may quote
 * data, so for private subjects only a digest is shown: identical errors
 * still group, and nothing of the text leaves the machine.
 */
const describe = (outcome: ChildOutcome, hidden = false) => {
  if (!("message" in outcome.result)) return outcome.result.status;
  const { status, message } = outcome.result;
  if (!hidden) return `${status}: ${message}`;
  return `${status} (message hidden: private data; digest ${createHash("sha256").update(message).digest("hex").slice(0, 12)})`;
};

const state = (context: Context, directory: string) => stateOf(directory, context.loaded.database, context.loaded.config.migrations?.version);

/** The state after a step, or undefined with a report when SQLite cannot read what the step left. */
function stateOr(context: Context, directory: string, unreadable: (why: string) => void): DatabaseState | undefined {
  try {
    return state(context, directory);
  } catch (error) {
    if (!(error instanceof UnreadableDatabase)) throw error;
    unreadable(`SQLite cannot read the database: ${error.message}`);
    return undefined;
  }
}

/** Every difference between two database directories: schema, data and the declared sidecar files. */
function differencesBetween(
  context: Context,
  expected: { readonly directory: string; readonly state: DatabaseState },
  actual: { readonly directory: string; readonly state: DatabaseState },
  options: CompareOptions & SidecarOptions = {},
): string[] {
  return [
    ...compareStates(expected.state, actual.state, options),
    ...compareSidecars(expected.directory, actual.directory, context.sidecars, { ...options, ignore: [...(options.ignore ?? []), ...(options.volatile ?? [])] }),
  ];
}

/** Undeclared files next to the database: those `actual` adds and those it lacks. */
function fileChanges(context: Context, expected: string, actual: string): { added: string[]; missing: string[] } {
  const ignore = new Set([context.loaded.database, ...context.sidecars]);
  const was = appFiles(expected, ignore);
  const now = appFiles(actual, ignore);
  return { added: extraFiles(now, was), missing: extraFiles(was, now) };
}

/**
 * File names for a finding. An app may name files after its data, so for
 * private subjects every name that is not from the config becomes a digest.
 */
function fileNames(context: Context, names: readonly string[], hidden: boolean): string {
  return names.map((name) => hidden ? hideFile(context, name) : withoutPid(context, name)).join(", ");
}

/** A process id in a file name, which would make the same finding read differently on every run. */
const withoutPid = (context: Context, name: string) => name.replace(/\d+/g, (number) => (context.processes.has(number) ? "<pid>" : number));

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

function hideFile(context: Context, path: string): string {
  const known = new Set([context.loaded.database, ...["-wal", "-shm", "-journal"].map((suffix) => context.loaded.database + suffix), ...context.sidecars, "(outside)", "(descriptor)", ""]);
  return path.split("/").map((part) => (known.has(part) ? part : `<file ${digest(stableLabel(withoutPid(context, part)))}>`)).join("/");
}

/** A crash point's label, without file names and quoted literals for private subjects. */
function pointLabel(context: Context, point: CrashEvent, hidden: boolean): string {
  let label = point.label;
  for (const file of [...(point.files ?? [])].sort((a, b) => b.length - a.length)) label = label.replaceAll(file, () => fileNames(context, [file], hidden));
  return hidden ? redactPrivate(label) : label;
}

const volatile = (context: Context) => context.loaded.expect.volatile;

/** For comparing two runs that took different routes: generated ids count as equal. */
const acrossRuns = (context: Context) => ({
  volatile: volatile(context),
  generated: context.loaded.config.deterministic ? GENERATED_UUID : undefined,
});

/** Upgrade one fixture to the target and run every per-fixture check. Returns the golden directory. */
async function checkFixture(context: Context, fixture: UpgradeSubject): Promise<string | undefined> {
  const { loaded, findings, enabled } = context;
  const target = loaded.target;
  const fixtureRelease = releaseById(loaded, fixture.release);
  const fail = (check: CheckName, message: string) => findings.push({ check, severity: "fail", fixture: fixture.id, message });
  const why = (outcome: ChildOutcome) => describe(outcome, fixture.private);

  const base = context.scratch.directory(fixture.id);
  await fixture.install(base, loaded.database);
  const before = state(context, base);

  const golden = context.scratch.copy(base, "golden");
  const upgraded = await open(context, target, golden, { probe: true });
  if (upgraded.result.status !== "ok") {
    fail("upgrade", `${target.id} failed on it: ${why(upgraded)}`);
    return undefined;
  }
  const after = stateOr(context, golden, (problem) => fail("upgrade", `after ${target.id} upgraded it, ${problem}`));
  if (!after) return undefined;
  const atBase = { directory: base, state: before };
  const atGolden = { directory: golden, state: after };

  if (enabled.has("upgrade")) {
    const warn = (message: string) => findings.push({ check: "upgrade", severity: "warn", fixture: fixture.id, message });
    if (upgraded.result.lingering) {
      warn(`${target.id} still had work running 5 s after ${isCommandRuntime(loaded.config.runtime) ? "its command ended" : "runtime.close"}, so it was cut off; what that work does is not tested`);
    }
    if (after.unchecked.length) warn(`integrity and invariants are only partly checked: the schema needs the app's own ${after.unchecked.join(", ")}`);
    if (after.version !== target.schemaVersion) {
      const { migrations } = loaded.config;
      fail("upgrade", migrations
        ? `${migrations.table} records schema version ${after.version} after upgrading, expected ${target.schemaVersion}; did ${migrations.name} skip a migration?`
        : `user_version is ${after.version} after upgrading, expected ${target.schemaVersion}`);
    }
    for (const problem of healthProblems(after)) fail("upgrade", problem);
    // An invariant the fixture already breaks says nothing about the upgrade, unless the upgrade makes it worse.
    const already = new Map(invariantResults(context, base).map((result) => [result.name, result]));
    for (const result of invariantResults(context, golden)) {
      const was = already.get(result.name);
      const rows = (count: number, example: Row | undefined) => `${count} rows${fixture.private || !example ? "" : `, e.g. ${short(example)}`}`;
      if (result.error) {
        fail("upgrade", `invariant "${result.name}" could not run: ${result.error}`);
        continue;
      }
      if (!result.rows.length) continue;
      const known = was?.rows ?? [];
      const added = newRows(known, result.rows);
      if (!added.length) warn(`invariant "${result.name}" fails for ${rows(result.rows.length, result.rows[0])}, but it already failed for ${known.length} rows before upgrading`);
      else if (!known.length) fail("upgrade", `invariant "${result.name}" fails for ${rows(added.length, added[0])}`);
      else fail("upgrade", `invariant "${result.name}" newly fails for ${rows(added.length, added[0])} (it failed for ${known.length} others before upgrading)`);
    }
  }

  if (enabled.has("preservation")) {
    const changes = [...Object.keys(loaded.expect.changes), ...fixture.changes];
    for (const difference of differencesBetween(context, atBase, atGolden, { schema: false, volatile: volatile(context), ignore: changes, mayAppear: true })) {
      fail("preservation", difference);
    }
    const { runtime } = loaded.config;
    const hiddenSince = loaded.config.expect?.probe ?? {};
    if (!(fixtureRelease.id in hiddenSince) && (isCommandRuntime(runtime) ? runtime.command.probe : runtime.probe)) {
      const original = await open(context, fixtureRelease, context.scratch.copy(base, "probe"), { probe: true });
      if (original.result.status !== "ok") fail("preservation", `${fixtureRelease.id} could not read its own fixture: ${why(original)}`);
      else {
        const normalize = (output: unknown, release: Release) =>
          loaded.config.normalizeProbe ? plainValue(loaded.config.normalizeProbe(output, release), "normalizeProbe") : output;
        const subset = loaded.config.probeMatch === "subset";
        // Schema names are the only probe keys known not to be data.
        const names = new Set([before, after].flatMap((s) => Object.entries(s.tables).flatMap(([table, info]) => [table, ...info.columns])));
        try {
          const was = normalize(original.result.probe, fixtureRelease);
          const now = normalize(upgraded.result.probe, target);
          const at = firstDifference(was, now, [], subset);
          if (at) fail("preservation", probeDifference(at, fixtureRelease.id, target.id, fixture.private ? names : undefined));
        } catch (error) {
          const { message } = error as Error;
          fail("preservation", `comparing probe outputs failed: ${fixture.private ? `(message hidden: private data; digest ${digest(message)})` : message}`);
        }
      }
    }
  }

  if (enabled.has("reopen")) {
    const again = context.scratch.copy(golden, "reopen");
    const reopened = await open(context, target, again);
    if (reopened.result.status !== "ok") fail("reopen", `${target.id} could not reopen its own upgrade: ${why(reopened)}`);
    else {
      const now = stateOr(context, again, (problem) => fail("reopen", `after reopening, ${problem}`));
      for (const difference of now ? differencesBetween(context, atGolden, { directory: again, state: now }, { volatile: volatile(context) }) : []) {
        fail("reopen", `reopening changed the database: ${difference}`);
      }
    }
  }

  if (enabled.has("path-independence")) {
    const steps = fixtureReleases(loaded).filter((r) => r.schemaVersion > fixture.schemaVersion && r.schemaVersion < target.schemaVersion);
    if (steps.length) {
      const stepwise = context.scratch.copy(base, "stepwise");
      let broken = false;
      for (const step of [...steps, target]) {
        const outcome = await open(context, step, stepwise);
        if (outcome.result.status !== "ok") {
          fail("path-independence", `stepping through ${step.id} failed: ${why(outcome)}`);
          broken = true;
          break;
        }
      }
      if (!broken) {
        const route = [fixture.release, ...steps.map((s) => s.id), target.id].join(" → ");
        const now = stateOr(context, stepwise, (problem) => fail("path-independence", `after ${route}, ${problem}`));
        for (const difference of now ? differencesBetween(context, atGolden, { directory: stepwise, state: now }, acrossRuns(context)) : []) {
          fail("path-independence", `${route} differs from ${fixture.release} → ${target.id}: ${difference}`);
        }
      }
    }
  }

  if (enabled.has("crash") && (context.recorder || !isCommandRuntime(loaded.config.runtime))) await checkInterruptions(context, "crash", fixture, fixtureRelease, atBase, atGolden);
  if (enabled.has("power-loss") && context.recorder) await checkInterruptions(context, "power-loss", fixture, fixtureRelease, atBase, atGolden);
  if (enabled.has("disk-full") && context.recorder) await checkInterruptions(context, "disk-full", fixture, fixtureRelease, atBase, atGolden);
  if (enabled.has("read-only")) {
    if (process.getuid?.() === 0) couldNotRun(context, "read-only", fixture, "vanwinkle runs as root, which may write to read-only files");
    else await checkInterruptions(context, "read-only", fixture, fixtureRelease, atBase, atGolden);
  }
  if (enabled.has("two-copies") && context.recorder) await checkTwoCopies(context, context.recorder, fixture, atBase, atGolden);
  if (enabled.has("sqlite-versions")) await checkSqliteVersions(context, fixture, base, atGolden);
  return golden;
}

/**
 * The configured SQLite versions that really run. A new database shows it:
 * SQLite writes its version into every file it changes. One that does not
 * run is a failure, because the config asks for it.
 */
async function usableEngines(context: Context, libraries: Scratch): Promise<Engine[]> {
  const { loaded } = context;
  const { target } = loaded;
  const results = await mapLimit(loaded.config.sqlite ?? [], context.jobs, async (configured): Promise<Engine | undefined> => {
    const fail = (message: string) => void context.findings.push({ check: "sqlite-versions", severity: "fail", fixture: "target", message });
    const { version } = configured;
    let engine: Engine;
    try {
      engine = await prepareEngine(loaded, configured, libraries);
    } catch (error) {
      return fail(`SQLite ${version} was not tested: ${(error as Error).message}`);
    }
    const fresh = context.scratch.directory(`sqlite-${version}`);
    const outcome = await open(context, target, fresh, { engine, probe: true });
    if (outcome.result.status !== "ok") {
      if (libraryRejected(outcome.stderr)) return fail(`SQLite ${version} was not tested: ${target.id} needs more than this library has: ${describe(outcome)}`);
      fail(`with SQLite ${version}, ${target.id} could not create a new database: ${describe(outcome)}`);
      return engine;
    }
    const used = writtenBy(fresh, loaded.database);
    if (used === version) return engine;
    return fail(`SQLite ${version} was not tested: ${used ? `${target.id} ran with ${used}. ${ANOTHER_SQLITE}` : `${target.id} left no database that shows which SQLite it ran with`}`);
  });
  return results.filter((engine) => engine !== undefined);
}

const ANOTHER_SQLITE = "Is the version right, and does the app load SQLite as a shared library instead of having its own?";

/** Upgrading with another SQLite must work, and give what the usual one gives. */
async function checkSqliteVersions(context: Context, fixture: UpgradeSubject, base: string, golden: { readonly directory: string; readonly state: DatabaseState }): Promise<void> {
  const { loaded } = context;
  const { target } = loaded;
  await mapLimit(context.engines, context.jobs, async (engine) => {
    const fail = (message: string) => context.findings.push({ check: "sqlite-versions", severity: "fail", fixture: fixture.id, message: `with SQLite ${engine.version}, ${message}` });
    const directory = context.scratch.copy(base, `sqlite-${engine.version}`);
    // The probe also shows whether the app can read with this version.
    const outcome = await open(context, target, directory, { engine, probe: true });
    if (outcome.result.status !== "ok") return void fail(`${target.id} failed on it: ${describe(outcome, fixture.private)}`);
    const now = stateOr(context, directory, (problem) => fail(`after ${target.id} upgraded it, ${problem}`));
    if (!now) return;
    const used = fixture.schemaVersion < target.schemaVersion ? writtenBy(directory, loaded.database) : engine.version;
    if (used !== engine.version) return void fail(`it was not tested: SQLite ${used} did the upgrade. ${ANOTHER_SQLITE}`);
    for (const difference of differencesBetween(context, golden, { directory, state: now }, acrossRuns(context))) fail(`the upgraded database is different: ${difference}`);
  });
}

type Row = Record<string, unknown>;

interface InvariantResult {
  readonly name: string;
  /** Rows the invariant's query returned: the rows that break it. */
  readonly rows: readonly Row[];
  readonly error?: string;
}

/** Rows in `after` that `before` lacks, compared on the columns both have (the upgrade may add some). */
function newRows(before: readonly Row[], after: readonly Row[]): Row[] {
  if (!before.length || !after.length) return [...after];
  const shared = Object.keys(before[0]!).filter((column) => Object.hasOwn(after[0]!, column));
  const key = (row: Row) => JSON.stringify(shared.map((column) => {
    const value = row[column];
    return [typeof value, value instanceof Uint8Array ? Buffer.from(value).toString("hex") : String(value)];
  }));
  const left = new Map<string, number>();
  for (const row of before) left.set(key(row), (left.get(key(row)) ?? 0) + 1);
  return after.filter((row) => {
    const count = left.get(key(row)) ?? 0;
    if (count) left.set(key(row), count - 1);
    return count === 0;
  });
}

/** A function the schema needs and this connection lacks, if any. */
function schemaFunction(db: DatabaseSync): string | undefined {
  try {
    db.prepare("PRAGMA quick_check").all();
    return undefined;
  } catch (error) {
    return missingFunction(error);
  }
}

function invariantResults(context: Context, directory: string): InvariantResult[] {
  const invariants = context.loaded.config.invariants ?? [];
  if (!invariants.length) return [];
  const copy = context.scratch.copy(directory, "invariants");
  const db = new DatabaseSync(join(copy, context.loaded.database));
  const read = (sql: string): Row[] => {
    const statement = db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all();
  };
  try {
    // An index or CHECK may name a function only the app has. It needs to exist, but an invariant that uses it cannot run.
    for (let missing, last; (missing = schemaFunction(db)) && missing !== last; last = missing) registerStandIns(db, [missing]);
    return invariants.map((invariant) => {
      try {
        return { name: invariant.name, rows: read(invariant.sql) };
      } catch (error) {
        return { name: invariant.name, rows: [], error: (error as Error).message };
      }
    });
  } finally {
    db.close();
  }
}

async function checkFreshEquivalence(context: Context, migrated: readonly { fixture: UpgradeSubject; golden: string }[]): Promise<void> {
  const { loaded } = context;
  const fresh = context.scratch.directory("fresh");
  const outcome = await open(context, loaded.target, fresh);
  const fail = (fixture: string, message: string) => context.findings.push({ check: "fresh-equivalence", severity: "fail", fixture, message });
  if (outcome.result.status !== "ok") return void fail("target", `${loaded.target.id} could not create a new database: ${describe(outcome)}`);
  if (!existsSync(join(fresh, loaded.database))) return void fail("target", `${loaded.target.id} did not create ${loaded.database}`);
  const schema = loaded.config.schema?.compare ?? "exact";
  const leftovers = loaded.config.schema?.leftovers ?? {};
  const freshState = state(context, fresh);
  for (const { fixture, golden } of migrated) {
    const upgraded = state(context, golden);
    const objects = Object.fromEntries(Object.entries(upgraded.objects).filter(([key, { table }]) => freshState.objects[key] || !(table in leftovers)));
    for (const difference of compareStates(freshState, { ...upgraded, objects }, { schema, data: false, ignore: loaded.config.migrations ? [loaded.config.migrations.table] : [] })) {
      fail(fixture.id, `the upgraded database differs from a fresh install: ${difference}`);
    }
  }
}

/**
 * Releases that declare the same schema version must create the same schema.
 * If a migration was edited after it shipped, databases written by the first
 * release say they are at that version but never get the edit.
 */
async function checkSameVersion(context: Context): Promise<void> {
  const { loaded } = context;
  const groups = new Map<number, Release[]>();
  for (const release of loaded.config.releases) {
    if (release.schemaVersion > loaded.target.schemaVersion) continue;
    groups.set(release.schemaVersion, [...(groups.get(release.schemaVersion) ?? []), release]);
  }
  const shared = [...groups.values()].filter((group) => group.length > 1);
  const schema = loaded.config.schema?.compare ?? "exact";
  await mapLimit(shared, context.jobs, async (group) => {
    const fresh = await mapLimit(group, context.jobs, async (release) => {
      const directory = context.scratch.directory("same-version");
      const outcome = await open(context, release, directory);
      return { release, directory, outcome };
    });
    const [first, ...rest] = fresh;
    const fixture = `schema-${first!.release.schemaVersion}`;
    const fail = (message: string) => context.findings.push({ check: "same-version", severity: "fail", fixture, message });
    for (const { release, outcome } of fresh) {
      if (outcome.result.status !== "ok") fail(`${release.id} could not create a new database: ${describe(outcome)}`);
    }
    if (first!.outcome.result.status !== "ok") return;
    const expected = state(context, first!.directory);
    for (const other of rest) {
      if (other.outcome.result.status !== "ok") continue;
      const differences = compareStates(expected, state(context, other.directory), { schema, data: false });
      if (differences.length) {
        fail(`${first!.release.id} and ${other.release.id} both create schema ${first!.release.schemaVersion}, but differently `
          + `(was a migration edited after it shipped?). Databases from ${first!.release.id} never get the change:\n    `
          + differences.join("\n    "));
      }
    }
  });
}

/** Every older release must refuse the upgraded database and leave it untouched. */
async function checkRetreat(context: Context, golden: string): Promise<void> {
  const { loaded } = context;
  const original = state(context, golden);
  const older = loaded.config.releases.filter((r) => r.schemaVersion < loaded.target.schemaVersion);
  const results = await mapLimit(older, context.jobs, async (release) => {
    const copy = context.scratch.copy(golden, "retreat");
    return { release, copy, outcome: await open(context, release, copy) };
  });
  for (const { release, copy, outcome } of results) {
    const add = (severity: Finding["severity"], message: string) =>
      context.findings.push({ check: "retreat", severity, fixture: "target", message: `${release.id}: ${message}` });
    const status = outcome.result.status;
    if (status === "ok" && !release.opensNewer) {
      add("fail", `opened a schema-${loaded.target.schemaVersion} database without refusing (it only knows schema ${release.schemaVersion})`);
    } else if (status === "error" || status === "crashed") {
      add("warn", `failed with an error that does not match the refusal pattern: ${describe(outcome)}`);
    }
    if (status !== "ok" || !release.opensNewer) {
      const now = stateOr(context, copy, (problem) => add("fail", `after it ran, ${problem}`));
      for (const difference of now ? differencesBetween(context, { directory: golden, state: original }, { directory: copy, state: now }) : []) {
        add("fail", `changed the newer database: ${difference}`);
      }
      const { added, missing } = fileChanges(context, golden, copy);
      if (missing.length) add("warn", `deleted files next to the newer database: ${missing.join(", ")}`);
      if (added.length) add("warn", `left files next to the newer database: ${added.join(", ")}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Crash: Stage A stops a Node release at logical crash points, Stage B replays what a command wrote.
// Power loss: Stage C replays only what was synced, and some of the rest.
// Full disk: the upgrade runs again, and from some point on every write that needs room fails.

/** Out-of-transaction events and fs/close events always; a sample of in-transaction ones. */
export function selectCrashPoints(events: readonly CrashEvent[], sample: number): CrashEvent[] {
  const chosen = new Set<number>();
  let run: CrashEvent[] = [];
  const flush = () => {
    if (!run.length) return;
    const picks = sample <= 0 ? [] : sample === 1 ? [0] : Array.from({ length: sample }, (_, i) => Math.round((i * (run.length - 1)) / (sample - 1)));
    for (const pick of picks) chosen.add(run[pick]!.index);
    run = [];
  };
  for (const event of events) {
    if (event.inTransaction && event.kind !== "fs") run.push(event);
    else { flush(); chosen.add(event.index); }
  }
  flush();
  return events.filter((event) => chosen.has(event.index));
}

/** Evenly spaced picks, first and last included. */
function spread<T>(items: readonly T[], count: number): T[] {
  if (count >= items.length) return [...items];
  if (count <= 0) return [];
  if (count === 1) return [items[Math.floor((items.length - 1) / 2)]!];
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!);
}

/** At most `max` points: file operations and closes first, then SQL points spread evenly. */
export function limitCrashPoints(points: readonly CrashEvent[], max: number): CrashEvent[] {
  if (points.length <= max) return [...points];
  const files = points.filter((point) => point.kind === "fs" || point.kind === "close");
  const sql = points.filter((point) => point.kind !== "fs" && point.kind !== "close");
  const kept = [...spread(files, max), ...spread(sql, Math.max(0, max - files.length))];
  return kept.sort((a, b) => a.index - b.index);
}

const READ_ONLY = [
  { what: "database", label: "only the database is read-only" },
  { what: "directories", label: "only its directory is read-only" },
  { what: "everything", label: "the database and its directory are read-only" },
] as const;

interface RecordedUpgrade {
  readonly events: readonly CrashEvent[];
  /**
   * A directory as a crash at this point leaves it, or why there is none.
   * Must be called in the order of the points. `event` is where a stopped
   * process really stopped, and `outcome` how it ended if it was not killed.
   */
  crash(point: CrashEvent, label: string): Promise<{ readonly directory: string; readonly event?: CrashEvent; readonly outcome?: ChildOutcome } | { readonly missed: ChildOutcome }>;
  close(): void;
}

/** Upgrades a copy of `start` once, noting every point where it can be interrupted. Throws `Unrecorded` when recorded writes were not all seen. */
async function recordUpgrade(context: Context, check: Interruption, start: string, label: string): Promise<RecordedUpgrade | { readonly failed: ChildOutcome }> {
  const { loaded, recorder } = context;
  const { target } = loaded;
  if (check === "read-only") {
    return {
      events: READ_ONLY.map(({ label: name }, index) => ({ index, kind: "fs", label: name, inTransaction: false })),
      crash: async ({ index }, name) => {
        const directory = context.scratch.copy(start, name);
        const restore = makeReadOnly(directory, loaded.database, READ_ONLY[index]!.what);
        try {
          return { directory, outcome: await open(context, target, directory) };
        } finally {
          restore();
        }
      },
      close: () => {},
    };
  }
  const directory = context.scratch.copy(start, label);
  if (recorder && (check !== "crash" || isCommandRuntime(loaded.config.runtime))) {
    const traces = new Scratch(); // never kept, and in the system's temporary directory
    try {
      const record = { library: recorder, trace: join(traces.directory("trace"), "trace"), ...(check === "disk-full" ? { room: Infinity } : {}) };
      const outcome = await open(context, target, directory, { record });
      if (outcome.result.status !== "ok") {
        if (recorderRejected(record, outcome.stderr)) throw new Unrecorded("a program it runs cannot load the recorder");
        return { failed: outcome };
      }
      if (check === "disk-full") {
        const replay = new Replay(context.scratch, loaded.database, record.trace, start, directory);
        replay.close();
        return { events: replay.growth, crash: (point, name) => fillDisk(context, recorder, start, point, name), close: () => {} };
      }
      const replay = new (check === "crash" ? Replay : PowerLoss)(context.scratch, loaded.database, record.trace, start, directory);
      return {
        events: replay.events,
        crash: async (point, name) => ({ directory: replay.stateAt(point, name) }),
        close: () => replay.close(),
      };
    } finally {
      traces.dispose(); // the replay keeps the file open
    }
  }
  const outcome = await open(context, target, directory, { crash: { mode: "record" } });
  if (outcome.result.status !== "ok" || !outcome.result.events) return { failed: outcome };
  return {
    events: outcome.result.events,
    crash: async (point, name) => {
      const crashed = context.scratch.copy(start, name);
      const killed = await open(context, target, crashed, { crash: { mode: "kill", at: point.index } });
      if (killed.result.status !== "killed" || killed.signal !== "SIGKILL") return { missed: killed };
      return { directory: crashed, event: killed.result.event };
    },
    close: () => {},
  };
}

/** Reports a check that could not see what the upgrade did. Rethrows other errors. */
function unrecorded(context: Context, check: CheckName, fixture: UpgradeSubject, error: unknown): void {
  if (!(error instanceof Unrecorded)) throw error;
  couldNotRun(context, check, fixture, `${error.message}${error.file === undefined ? "" : `, starting with ${fileNames(context, [error.file], fixture.private)}`}; ${UNSEEN}`);
}

/** Not a pass: a failure when the check was asked for by name. */
function couldNotRun(context: Context, check: CheckName, fixture: UpgradeSubject, reason: string): void {
  if (context.named.has(check)) context.findings.push({ check, severity: "fail", fixture: fixture.id, message: `the ${check} check could not run: ${reason}` });
  else context.untested.push({ check, fixture: fixture.id, reason });
}

/** Upgrades a copy of `start` on a disk that fills up at this point, and stays full. */
async function fillDisk(context: Context, library: string, start: string, point: CrashEvent, label: string): Promise<Awaited<ReturnType<RecordedUpgrade["crash"]>>> {
  const directory = context.scratch.copy(start, label);
  const traces = new Scratch();
  try {
    const record = { library, trace: join(traces.directory("trace"), "trace"), room: point.index };
    const outcome = await open(context, context.loaded.target, directory, { record });
    const event = firstRefused(record.trace, record.room);
    return event ? { directory, event, outcome } : { missed: outcome };
  } finally {
    traces.dispose();
  }
}

async function checkInterruptions(
  context: Context,
  check: Interruption,
  fixture: UpgradeSubject,
  fixtureRelease: Release,
  original: { readonly directory: string; readonly state: DatabaseState },
  golden: { readonly directory: string; readonly state: DatabaseState },
): Promise<void> {
  const { loaded, findings } = context;
  const target = loaded.target;
  const base = original.directory;
  const shownLabel = (point: CrashEvent) => pointLabel(context, point, fixture.private);
  const add = (severity: Finding["severity"], message: string, point?: CrashEvent): void => {
    findings.push({ check, severity, fixture: fixture.id, message, ...(point ? { point: { index: point.index, label: shownLabel(point) } } : {}) });
  };
  const why = (outcome: ChildOutcome) => describe(outcome, fixture.private);

  const after = { "crash": "after a crash", "power-loss": "after losing power", "disk-full": "after the disk filled up", "read-only": "after it was read-only for a while" }[check];
  const left = check === "disk-full" || check === "read-only" ? "interrupted" : "crashed";
  /** For checks where the release can notice, and end by itself. */
  const trouble = check === "read-only" ? "the database was read-only" : "the disk filled up";
  let record: Awaited<ReturnType<typeof recordUpgrade>>;
  try {
    record = await recordUpgrade(context, check, base, "record");
  } catch (error) {
    return unrecorded(context, check, fixture, error);
  }
  if ("failed" in record) return add("fail", `recording the upgrade failed: ${why(record.failed)}`);
  const { events, crash } = record;
  // A safety net (a recording has its own): an upgrade that changes the database without one recorded write was not seen at all.
  const writes = events.some((event) => event.kind === "write" || event.kind === "sql" || event.kind === "run" || event.files?.includes(`/${loaded.database}`));
  if (check === "crash" && !writes && compareStates(original.state, golden.state).length) {
    add("fail", "the upgrade changed the database, but vanwinkle saw no write, so it cannot crash it there (does another process or another SQLite library do the writing?)");
  }
  const selected = selectCrashPoints(events, loaded.config.crash?.sampleInTransaction ?? 3);
  const max = loaded.config.crash?.maxPoints;
  // explain names its point, so the limit never hides it.
  const points = context.only?.point !== undefined
    ? selected.filter((point) => point.index === context.only!.point)
    : max !== undefined ? limitCrashPoints(selected, max) : selected;
  if (points.length < selected.length && context.only?.point === undefined) {
    add("warn", `crash coverage reduced by crash.maxPoints: tested ${points.length} of ${selected.length} crash points`);
  }
  // What the old release sees when it opens its own fixture normally.
  const retreatBaseline = context.scratch.copy(base, "retreat-baseline");
  const baselineOutcome = await open(context, fixtureRelease, retreatBaseline);
  const baselineState = baselineOutcome.result.status === "ok" ? stateOr(context, retreatBaseline, () => undefined) : undefined;
  // Other files may be named after the process, or say how long a path is. What happens to the database must match exactly.
  const main = ["", "-journal", "-wal"].map((suffix) => `/${loaded.database}${suffix}`);
  const steady = (label: string) => label.split(/[\s,]+/).some((word) => main.includes(word)) ? label : label.replace(/\d+/g, "0");
  const seen = new Set<string>();
  let reached = 0;

  await mapLimit(points, context.jobs, async (point) => {
    const stopped = await crash(point, `${check}-${point.index}`);
    if ("missed" in stopped) {
      return add("warn", `crash point was not reached, so it was not tested; the upgrade may not be deterministic (${why(stopped.missed)})`, point);
    }
    const crashed = stopped.directory;
    reached++;
    context.stats.crashPoints++;
    if (stopped.event && steady(stopped.event.label) !== steady(point.label)) {
      add("warn", `crash point drifted: recorded "${shownLabel(point)}", ${check === "disk-full" ? "ran out of room at" : "killed at"} "${shownLabel(stopped.event)}"`, point);
    }
    if (stopped.outcome?.result.status === "ok") {
      // Failing is right. Going on is fine too, but only with a finished upgrade.
      const now = stateOr(context, crashed, (problem) => add("fail", `${trouble}, but ${target.id} reported no error; ${problem}`, point));
      for (const difference of now ? compareStates(golden.state, now, acrossRuns(context)) : []) {
        add("fail", `${trouble}, but ${target.id} reported no error, and the upgrade is not complete: ${difference}`, point);
      }
    } else if (stopped.outcome?.result.status === "crashed") {
      add("warn", `when ${trouble}, ${target.id} did not report an error but ended early: ${why(stopped.outcome)}`, point);
    }
    const key = hashDirectory(crashed);
    if (seen.has(key)) return;
    seen.add(key);
    context.stats.distinctCrashStates++;

    // Recovery: the target must finish the job and end up exactly where an uninterrupted upgrade does.
    const recovered = context.scratch.copy(crashed, "recover");
    const recovery = await open(context, target, recovered);
    if (recovery.result.status !== "ok") {
      add("fail", `${after}, ${target.id} cannot open the database: ${why(recovery)}`, point);
    } else {
      const now = stateOr(context, recovered, (problem) => add("fail", `${after} and reopen, ${problem}`, point));
      for (const difference of now ? differencesBetween(context, golden, { directory: recovered, state: now }, acrossRuns(context)) : []) {
        add("fail", `${after} and reopen, the database differs from an uninterrupted upgrade: ${difference}`, point);
      }
      const { added: litter, missing } = fileChanges(context, golden.directory, recovered);
      const shown = (names: readonly string[]) => fileNames(context, names, fixture.private);
      if (missing.length) add("warn", `files an uninterrupted upgrade leaves are missing after recovery: ${shown(missing)}`, point);
      if (litter.length) {
        const twice = check !== "power-loss" && await litterAfterSecond(context, check, crashed, point, golden.directory);
        if (twice && twice.length > litter.length) {
          add("fail", `files pile up: ${litter.length} left behind after one ${check === "crash" ? "crash" : check === "disk-full" ? "full disk" : "read-only try"} here and recovery, ${twice.length} after two (${shown(twice)}); every interrupted upgrade adds more`, point);
        } else {
          add("warn", `files left behind after recovery: ${shown(litter)}`, point);
        }
      }
    }

    // Retreat: the user goes back to the release they had. It must refuse cleanly or see its own data intact.
    const retreated = context.scratch.copy(crashed, "crash-retreat");
    const retreat = await open(context, fixtureRelease, retreated);
    if (retreat.result.status === "refused") {
      // A crash can leave a file SQLite cannot read. Refusing it is right, as long as it stays as it was.
      const crashedState = stateOr(context, crashed, () => undefined);
      const now = stateOr(context, retreated, (problem) => {
        if (crashedState) add("fail", `after ${fixtureRelease.id} refused the ${left} database, ${problem}`, point);
      });
      const was = { directory: crashed, state: crashedState! };
      const differences = crashedState && now ? differencesBetween(context, was, { directory: retreated, state: now })
        : [...(sha256File(join(crashed, loaded.database)) === sha256File(join(retreated, loaded.database)) ? [] : ["its bytes changed"]), ...compareSidecars(crashed, retreated, context.sidecars)];
      for (const difference of differences) add("fail", `${fixtureRelease.id} refused the ${left} database but changed it: ${difference}`, point);
    } else if (retreat.result.status === "ok") {
      const now = stateOr(context, retreated, (problem) => add("fail", `after ${fixtureRelease.id} opened the ${left} database, ${problem}`, point));
      if (baselineState && now) {
        // The upgrade got to a newer schema before it stopped. That schema is not this release's, but its own data has to be there.
        const newer = now.version > fixtureRelease.schemaVersion;
        if (newer && !fixtureRelease.opensNewer) add("fail", `${fixtureRelease.id} opened the ${left} database without refusing, though its schema is already newer`, point);
        const options = newer
          ? { ...acrossRuns(context), schema: false as const, ignore: [...Object.keys(loaded.expect.changes), ...fixture.changes], mayAppear: true }
          : { ...acrossRuns(context), ignore: loaded.config.migrations ? [loaded.config.migrations.table] : [] };
        for (const difference of differencesBetween(context, { directory: retreatBaseline, state: baselineState }, { directory: retreated, state: now }, options)) {
          add("fail", `${fixtureRelease.id} opened the ${left} database but sees different data: ${difference}`, point);
        }
      }
    } else {
      add("fail", `${fixtureRelease.id} cannot open the ${left} database: ${why(retreat)}`, point);
    }
  }).finally(record.close);
  if (points.length && !reached) add("fail", check === "disk-full" ? "the disk never filled up where it did when recording, so nothing was tested" : "no crash point was reached, so no crash was tested");
}

/** How long the first copy waits for the second at least, before both go on. */
const PATIENCE_MS = 3_000;
/** What SQLite says when another process has the lock. */
const LOCKED = /\b(locked|busy)\b/i;

/**
 * Two copies of the target that open the same database at once. The first
 * waits at one moment of its upgrade while the second runs, then goes on. So
 * at some points the second finds the database locked, and at others it
 * upgrades it under the first. Either may give up because it is locked, but
 * a copy that reports no error must leave a finished upgrade.
 */
async function checkTwoCopies(
  context: Context,
  library: string,
  fixture: UpgradeSubject,
  original: { readonly directory: string; readonly state: DatabaseState },
  golden: { readonly directory: string; readonly state: DatabaseState },
): Promise<void> {
  const check = "two-copies";
  const { loaded } = context;
  const { target } = loaded;
  const add = (severity: Finding["severity"], message: string, point?: CrashEvent): void => {
    context.findings.push({ check, severity, fixture: fixture.id, message, ...(point ? { point: { index: point.index, label: pointLabel(context, point, fixture.private) } } : {}) });
  };
  const traces = new Scratch();
  try {
    const recording = (gate: number) => ({ library, trace: join(traces.directory("trace"), "trace"), gate });
    let events: readonly CrashEvent[];
    const started = performance.now();
    let patience: number;
    try {
      const record = recording(Infinity);
      const directory = context.scratch.copy(original.directory, "record");
      const outcome = await open(context, target, directory, { record });
      patience = Math.max(PATIENCE_MS, 3 * (performance.now() - started));
      if (outcome.result.status !== "ok") {
        if (recorderRejected(record, outcome.stderr)) throw new Unrecorded("a program it runs cannot load the recorder");
        return add("fail", `recording the upgrade failed: ${describe(outcome, fixture.private)}`);
      }
      const replay = new Replay(context.scratch, loaded.database, record.trace, original.directory, directory);
      replay.close();
      events = replay.meetings;
      if (!events.some(({ label }) => label.startsWith("before reading"))) throw new Unrecorded("vanwinkle did not see it lock a database");
    } catch (error) {
      return unrecorded(context, check, fixture, error);
    }

    // Many moments are alike: reads with no write after them, and those where the lock is held.
    const sample = loaded.config.crash?.sampleInTransaction ?? 3;
    const alike = (held: boolean) => spread(events.filter(({ inTransaction, label }) => inTransaction && label.startsWith("while holding") === held), sample);
    const selected = [...events.filter(({ inTransaction }) => !inTransaction), ...alike(true), ...alike(false)].sort((a, b) => a.index - b.index);
    const max = loaded.config.crash?.maxPoints;
    const only = context.only?.point;
    const points = only !== undefined ? selected.filter(({ index }) => index === only) : max !== undefined ? spread(selected, max) : selected;
    if (only === undefined && points.length < selected.length) add("warn", `coverage reduced by crash.maxPoints: tested ${points.length} of ${selected.length} points`);

    let reached = 0;
    await mapLimit(points, context.jobs, async (point) => {
      const directory = context.scratch.copy(original.directory, `${check}-${point.index}`);
      const { first, second, early } = await meetAt(context, recording(point.index), directory, patience);
      if (!second) return add("warn", `this point was not reached, so it was not tested; the upgrade may not be deterministic (${describe(first, fixture.private)})`, point);
      reached++;
      context.stats.crashPoints++;
      const differences = (at: string, copy: string) => {
        const now = stateOr(context, at, (problem) => add("fail", `${copy}, but ${problem}`, point));
        return now ? compareStates(golden.state, now, acrossRuns(context)) : [];
      };
      const copies = [["the first copy", first], ["the second copy", second]] as const;
      for (const [copy, outcome] of copies) {
        const { result } = outcome;
        if (result.status === "ok" || result.status === "refused" || LOCKED.test("message" in result ? result.message : "")) continue;
        const stuck = "message" in result && result.message.startsWith("still running after");
        add(stuck ? "fail" : "warn", `when two copies upgrade at once, ${copy} fails, and not because the database is locked: ${describe(outcome, fixture.private)}`, point);
      }
      if (early) {
        for (const difference of differences(early, "the second copy reported no error")) {
          add("fail", `the second copy reported no error while the first was not done, and the upgrade is not complete: ${difference}`, point);
        }
      }
      const fine = copies.filter(([, outcome]) => outcome.result.status === "ok").map(([copy]) => copy);
      const wrong = fine.length ? differences(directory, "two copies upgraded at once") : [];
      for (const difference of wrong) add("fail", `two copies upgraded at once, ${fine.length === 2 ? "neither" : fine[0]} reported ${fine.length === 2 ? "an" : "no"} error, and the database differs from a normal upgrade: ${difference}`, point);

      const again = await open(context, target, directory);
      if (again.result.status !== "ok") return add("fail", `after two copies upgraded at once, ${target.id} cannot open the database: ${describe(again, fixture.private)}`, point);
      const now = stateOr(context, directory, (problem) => add("fail", `after two copies upgraded at once and reopen, ${problem}`, point));
      const { added, missing } = fileChanges(context, golden.directory, directory);
      for (const difference of now && !wrong.length ? differencesBetween(context, golden, { directory, state: now }, acrossRuns(context)) : []) {
        add("fail", `after two copies upgraded at once and reopen, the database differs from a normal upgrade: ${difference}`, point);
      }
      if (missing.length) add("warn", `files a normal upgrade leaves are missing after two at once: ${fileNames(context, missing, fixture.private)}`, point);
      if (added.length) add("warn", `files left behind after two copies upgraded at once: ${fileNames(context, added, fixture.private)}`, point);
    });
    if (points.length && !reached) add("fail", "no point was reached again after recording, so nothing was tested");
  } finally {
    traces.dispose();
  }
}

/**
 * Runs the target twice in `directory`. The first stops at `record.gate` until
 * the second is done, or for `patience` if that one waits for a lock. Without
 * `second`, the first never got there. `early` is a copy of the files from
 * when the second succeeded and the first still waited.
 */
async function meetAt(context: Context, record: Recording, directory: string, patience: number): Promise<{ readonly first: ChildOutcome; readonly second?: ChildOutcome; readonly early?: string }> {
  const { target } = context.loaded;
  const gate = new Gate(record.trace);
  let ended = false;
  const first = open(context, target, directory, { record, extraMs: patience }).finally(() => { ended = true; });
  first.catch(() => {}); // awaited below, after the second
  while (!ended && !gate.reached()) await setTimer(5);
  if (!gate.reached()) return { first: await first };
  const second = open(context, target, directory, { extraMs: patience });
  let early: string | undefined;
  try {
    const waiting = new AbortController();
    const done = await Promise.race([second, setTimer(patience, undefined, { signal: waiting.signal }).catch(() => undefined)]);
    waiting.abort();
    if (done?.result.status === "ok" && !ended) early = context.scratch.copy(directory, "early");
  } finally {
    gate.resume();
    await Promise.allSettled([first, second]);
  }
  return { first: await first, second: await second, early };
}

/**
 * Interrupts the target a second time at the same point (matched by label),
 * starting from the already crashed database, then recovers. Returns the
 * leftover files, or undefined when the point is not reached again.
 */
async function litterAfterSecond(context: Context, check: Interruption, crashed: string, point: CrashEvent, golden: string): Promise<string[] | undefined> {
  const { loaded } = context;
  let record: Awaited<ReturnType<typeof recordUpgrade>>;
  try {
    record = await recordUpgrade(context, check, crashed, "record-again");
  } catch (error) {
    if (error instanceof Unrecorded) return undefined;
    throw error;
  }
  if ("failed" in record) return undefined;
  const again = record.events.find((event) => event.label === point.label);
  const stopped = again && await record.crash(again, "crash-again");
  record.close();
  if (!stopped || "missed" in stopped) return undefined;
  const { directory } = stopped;
  if ((await open(context, loaded.target, directory)).result.status !== "ok") return undefined;
  return fileChanges(context, golden, directory).added;
}

/**
 * Hides quoted literals in a vanwinkle-made label (SQL action and table, or a
 * file path), for private subjects. App-provided messages are not redacted
 * this way: they are dropped entirely (see `describe`), because no heuristic
 * can tell a private value from an identifier in free text.
 */
export function redactPrivate(text: string): string {
  return text.replace(/'(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|`[^`]*`/g, (match) => `${match[0]}<hidden>${match[0]}`);
}

interface ProbeDifference {
  /** Object keys and array indexes down to the difference. */
  readonly path: readonly (string | number)[];
  readonly was: unknown;
  readonly now: unknown;
}

/** Where two probe outputs differ. With `names` (private data), values are hidden and so is every key not among them. */
function probeDifference({ path, was, now }: ProbeDifference, oldId: string, newId: string, names?: ReadonlySet<string>): string {
  const where = path.map((part) => (typeof part === "number" ? `[${part}]` : `.${!names || part === "length" || names.has(part) ? part : `<key ${digest(part)}>`}`)).join("");
  const at = `probe output differs at ${where || "the top level"}`;
  return names ? `${at} (values hidden: private data)` : `${at}: ${oldId} read ${short(was)}, ${newId} read ${short(now)}`;
}

/**
 * The first place `b` differs from `a`, both plain values (see `plainValue`).
 * With `subset`, keys only `b` has are ignored, so `b` may show more than `a`
 * but not less or different.
 */
function firstDifference(a: unknown, b: unknown, path: readonly (string | number)[], subset = false): ProbeDifference | undefined {
  if (isDeepStrictEqual(a, b)) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return { path: [...path, "length"], was: a.length, now: b.length };
    for (let i = 0; i < a.length; i++) {
      const found = firstDifference(a[i], b[i], [...path, i], subset);
      if (found) return found;
    }
    return undefined;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = subset ? Object.keys(a) : [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], [...path, key], subset);
      if (found) return found;
    }
    return undefined;
  }
  return { path, was: a, now: b };
}

function short(value: unknown): string {
  const text = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? String(value);
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}
