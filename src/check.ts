import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { loadConfig, releaseModule, type LoadedConfig, type Release } from "./config.ts";
import type { CrashEvent } from "./crash/instrument.ts";
import { appFiles, hashDirectory, Scratch, stateOf } from "./files.ts";
import { fixtureReleases, fixturesDirectory, readManifest, verifyFixtures } from "./fixtures.ts";
import { capturedSubject, fixtureSubject, type UpgradeSubject } from "./subjects.ts";
import { runChild, mapLimit, type ChildOutcome } from "./runtime/node.ts";
import { GENERATED_UUID } from "./runtime/determinism.ts";
import type { ChildJob } from "./runtime/protocol.ts";
import { compareStates, healthProblems, type DatabaseState } from "./sqlite/inspect.ts";

export const CHECKS = ["upgrade", "fresh-equivalence", "same-version", "preservation", "reopen", "path-independence", "retreat", "crash"] as const;
export type CheckName = (typeof CHECKS)[number];

export interface Finding {
  readonly check: CheckName | "fixtures";
  readonly severity: "fail" | "warn";
  /** Fixture id, or `target` for checks on the target alone. */
  readonly fixture: string;
  readonly message: string;
  /** For crash findings: the crash point. */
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
  const point = check === "crash" && parts.length > 2 && /^\d+$/.test(last) ? Number(last) : undefined;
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
  readonly stats: { crashPoints: number; distinctCrashStates: number; releaseRuns: number; durationMs: number };
  /** With `keep`: where the databases were kept, or null when they were private and deleted. */
  readonly kept?: string | null;
}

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
  readonly stats: { crashPoints: number; distinctCrashStates: number; releaseRuns: number };
}

export async function check(options: CheckOptions): Promise<CheckReport> {
  const started = performance.now();
  const loaded = await loadConfig(options.configPath);
  const directory = fixturesDirectory(loaded, options.fixturesDir);
  const context: Context = {
    loaded,
    scratch: new Scratch(),
    findings: [],
    enabled: new Set(options.only ? [options.only.check] : options.checks ?? CHECKS),
    jobs: options.jobs ?? Math.max(2, availableParallelism() - 1),
    only: options.only,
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
  const named = usable.filter((subject) => subject.id === options.only?.fixture);
  const subjects = named.length ? named : usable;
  // Private data is only ever kept on request.
  const keep = options.keep && (options.keepPrivate || !subjects.some((subject) => subject.private)) ? options.keep : undefined;
  if (keep) context.scratch = new Scratch(keep);
  try {
    const upgraded: { fixture: UpgradeSubject; golden: string }[] = [];
    for (const fixture of subjects) {
      const golden = await checkFixture(context, fixture);
      if (golden) upgraded.push({ fixture, golden });
    }
    // Only databases that actually went through migrations say anything about them.
    const migrated = upgraded.filter(({ fixture }) => fixture.schemaVersion < loaded.target.schemaVersion);
    if (context.enabled.has("fresh-equivalence") && migrated.length) await checkFreshEquivalence(context, migrated);
    // Retreat reports app messages too, so prefer a database that is not private.
    const shareable = upgraded.filter(({ fixture }) => !fixture.private);
    const newest = (shareable.filter(({ fixture }) => fixture.schemaVersion < loaded.target.schemaVersion).at(-1) ?? shareable.at(-1))?.golden;
    if (context.enabled.has("retreat") && newest) await checkRetreat(context, newest);
    if (context.enabled.has("same-version")) await checkSameVersion(context);
  } finally {
    context.scratch.dispose();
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

async function open(context: Context, release: Release, directory: string, extra: Partial<ChildJob> = {}): Promise<ChildOutcome> {
  context.stats.releaseRuns++;
  return runChild({
    configPath: context.loaded.path,
    releaseId: release.id,
    modulePath: await releaseModule(context.loaded, release),
    dbPath: join(directory, context.loaded.database),
    workDir: directory,
    op: "open",
    ...extra,
  });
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

const state = (context: Context, directory: string) => stateOf(context.scratch, directory, context.loaded.database);

const volatile = (context: Context) => context.loaded.config.expect?.volatile ?? [];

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
  const after = state(context, golden);

  if (enabled.has("upgrade")) {
    if (after.pragmas.userVersion !== target.schemaVersion) {
      fail("upgrade", `user_version is ${after.pragmas.userVersion} after upgrading, expected ${target.schemaVersion}`);
    }
    for (const problem of healthProblems(after)) fail("upgrade", problem);
    // An invariant the fixture already breaks says nothing about the upgrade, unless the upgrade makes it worse.
    const already = new Map(invariantResults(context, base).map((result) => [result.name, result]));
    for (const result of invariantResults(context, golden)) {
      const was = already.get(result.name);
      const shown = result.error ?? `fails for ${result.rows} rows${fixture.private || !result.example ? "" : `, e.g. ${result.example}`}`;
      if (result.error) fail("upgrade", `invariant "${result.name}" could not run: ${result.error}`);
      else if (!result.rows) continue;
      else if (was && !was.error && result.rows <= was.rows) {
        findings.push({ check: "upgrade", severity: "warn", fixture: fixture.id, message: `invariant "${result.name}" ${shown}, but it already failed for ${was.rows} rows before upgrading` });
      } else fail("upgrade", `invariant "${result.name}" ${shown}`);
    }
  }

  if (enabled.has("preservation")) {
    const changes = [...Object.keys(loaded.config.expect?.changes ?? {}), ...fixture.changes];
    for (const difference of compareStates(before, after, { schema: false, volatile: volatile(context), ignore: changes })) {
      fail("preservation", difference);
    }
    if (loaded.config.runtime.probe) {
      const original = await open(context, fixtureRelease, context.scratch.copy(base, "probe"), { probe: true });
      const normalize = loaded.config.normalizeProbe ?? ((output: unknown) => output);
      const was = original.result.status === "ok" ? normalize(original.result.probe, fixtureRelease) : undefined;
      const now = upgraded.result.status === "ok" ? normalize(upgraded.result.probe, target) : undefined;
      if (original.result.status !== "ok") fail("preservation", `${fixtureRelease.id} could not read its own fixture: ${why(original)}`);
      else {
        const subset = loaded.config.probeMatch === "subset";
        if (firstDifference(was, now, "", subset)) fail("preservation", probeDifference(fixtureRelease.id, was, target.id, now, fixture.private, subset));
      }
    }
  }

  if (enabled.has("reopen")) {
    const again = context.scratch.copy(golden, "reopen");
    const reopened = await open(context, target, again);
    if (reopened.result.status !== "ok") fail("reopen", `${target.id} could not reopen its own upgrade: ${why(reopened)}`);
    else for (const difference of compareStates(after, state(context, again), { volatile: volatile(context) })) {
      fail("reopen", `reopening changed the database: ${difference}`);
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
        for (const difference of compareStates(after, state(context, stepwise), acrossRuns(context))) {
          fail("path-independence", `${route} differs from ${fixture.release} → ${target.id}: ${difference}`);
        }
      }
    }
  }

  if (enabled.has("crash")) await checkCrashes(context, fixture, fixtureRelease, base, golden, after);
  return golden;
}

interface InvariantResult {
  readonly name: string;
  /** Rows the invariant's query returned: the rows that break it. */
  readonly rows: number;
  readonly example?: string;
  readonly error?: string;
}

function invariantResults(context: Context, directory: string): InvariantResult[] {
  const invariants = context.loaded.config.invariants ?? [];
  if (!invariants.length) return [];
  const copy = context.scratch.copy(directory, "invariants");
  const db = new DatabaseSync(join(copy, context.loaded.database));
  try {
    return invariants.map((invariant) => {
      try {
        const statement = db.prepare(invariant.sql);
        statement.setReadBigInts(true);
        const rows = statement.all();
        return { name: invariant.name, rows: rows.length, example: rows.length ? short(rows[0]) : undefined };
      } catch (error) {
        return { name: invariant.name, rows: 0, error: (error as Error).message };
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
  const freshState = state(context, fresh);
  for (const { fixture, golden } of migrated) {
    for (const difference of compareStates(freshState, state(context, golden), { schema, data: false })) {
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
      for (const difference of compareStates(original, state(context, copy), {})) add("fail", `changed the newer database: ${difference}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Crash: Stage A logical crash points.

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

async function checkCrashes(
  context: Context,
  fixture: UpgradeSubject,
  fixtureRelease: Release,
  base: string,
  golden: string,
  goldenState: DatabaseState,
): Promise<void> {
  const { loaded, findings } = context;
  const target = loaded.target;
  const add = (severity: Finding["severity"], message: string, point?: CrashEvent): void => {
    const label = point && (fixture.private ? redactPrivate(point.label) : point.label);
    findings.push({ check: "crash", severity, fixture: fixture.id, message, point: point && { index: point.index, label: label! } });
  };
  const why = (outcome: ChildOutcome) => describe(outcome, fixture.private);

  const record = await open(context, target, context.scratch.copy(base, "record"), { crash: { mode: "record" } });
  if (record.result.status !== "ok" || !record.result.events) return add("fail", `recording the upgrade failed: ${why(record)}`);
  const selected = selectCrashPoints(record.result.events, loaded.config.crash?.sampleInTransaction ?? 3);
  const max = loaded.config.crash?.maxPoints;
  // explain names its point, so the limit never hides it.
  const points = context.only?.point !== undefined
    ? selected.filter((point) => point.index === context.only!.point)
    : max !== undefined ? limitCrashPoints(selected, max) : selected;
  if (points.length < selected.length && context.only?.point === undefined) {
    add("warn", `crash coverage reduced by crash.maxPoints: tested ${points.length} of ${selected.length} crash points`);
  }
  context.stats.crashPoints += points.length;

  // What the old release sees when it opens its own fixture normally.
  const retreatBaseline = context.scratch.copy(base, "retreat-baseline");
  const baselineOutcome = await open(context, fixtureRelease, retreatBaseline);
  const baselineState = baselineOutcome.result.status === "ok" ? state(context, retreatBaseline) : undefined;
  const goldenFiles = appFiles(golden, loaded.database);
  const seen = new Set<string>();

  await mapLimit(points, context.jobs, async (point) => {
    const crashed = context.scratch.copy(base, `crash-${point.index}`);
    const killed = await open(context, target, crashed, { crash: { mode: "kill", at: point.index } });
    if (killed.result.status !== "killed" || killed.signal !== "SIGKILL") {
      return add("warn", `crash point was not reached; the upgrade may not be deterministic (${why(killed)})`, point);
    }
    if (killed.result.event.label !== point.label) {
      const shown = (label: string) => (fixture.private ? redactPrivate(label) : label);
      add("warn", `crash point drifted: recorded "${shown(point.label)}", killed at "${shown(killed.result.event.label)}"`, point);
    }
    const key = hashDirectory(crashed);
    if (seen.has(key)) return;
    seen.add(key);
    context.stats.distinctCrashStates++;
    const crashedState = state(context, crashed);

    // Recovery: the target must finish the job and end up exactly where an uninterrupted upgrade does.
    const recovered = context.scratch.copy(crashed, "recover");
    const recovery = await open(context, target, recovered);
    if (recovery.result.status !== "ok") {
      add("fail", `after a crash, ${target.id} cannot open the database: ${why(recovery)}`, point);
    } else {
      for (const difference of compareStates(goldenState, state(context, recovered), acrossRuns(context))) {
        add("fail", `after a crash and reopen, the database differs from an uninterrupted upgrade: ${difference}`, point);
      }
      const litter = appFiles(recovered, loaded.database).filter((name) => !goldenFiles.includes(name));
      if (litter.length) {
        const shown = (names: readonly string[]) => (fixture.private ? names.map(redactPrivate) : names).join(", ");
        const twice = await litterAfterSecondCrash(context, crashed, point, goldenFiles);
        if (twice && twice.length > litter.length) {
          add("fail", `files pile up: ${litter.length} left behind after one crash here and recovery, ${twice.length} after two (${shown(twice)}); every interrupted upgrade adds more`, point);
        } else {
          add("warn", `files left behind after recovery: ${shown(litter)}`, point);
        }
      }
    }

    // Retreat: the user goes back to the release they had. It must refuse cleanly or see its own data intact.
    const retreated = context.scratch.copy(crashed, "crash-retreat");
    const retreat = await open(context, fixtureRelease, retreated);
    const now = () => state(context, retreated);
    if (retreat.result.status === "refused") {
      for (const difference of compareStates(crashedState, now(), {})) {
        add("fail", `${fixtureRelease.id} refused the crashed database but changed it: ${difference}`, point);
      }
    } else if (retreat.result.status === "ok") {
      if (baselineState) {
        for (const difference of compareStates(baselineState, now(), acrossRuns(context))) {
          add("fail", `${fixtureRelease.id} opened the crashed database but sees different data: ${difference}`, point);
        }
      }
    } else {
      add("fail", `${fixtureRelease.id} cannot open the crashed database: ${why(retreat)}`, point);
    }
  });
}

/**
 * Crashes the target a second time at the same point (matched by label),
 * starting from the already crashed database, then recovers. Returns the
 * leftover files, or undefined when the point is not reached again.
 */
async function litterAfterSecondCrash(context: Context, crashed: string, point: CrashEvent, goldenFiles: readonly string[]): Promise<string[] | undefined> {
  const { loaded } = context;
  const record = await open(context, loaded.target, context.scratch.copy(crashed, "record-again"), { crash: { mode: "record" } });
  if (record.result.status !== "ok" || !record.result.events) return undefined;
  const again = record.result.events.find((event) => event.label === point.label);
  if (!again) return undefined;
  const directory = context.scratch.copy(crashed, "crash-again");
  const killed = await open(context, loaded.target, directory, { crash: { mode: "kill", at: again.index } });
  if (killed.result.status !== "killed") return undefined;
  if ((await open(context, loaded.target, directory)).result.status !== "ok") return undefined;
  return appFiles(directory, loaded.database).filter((name) => !goldenFiles.includes(name));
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

/** Where two probe outputs first differ, with the values unless the data is private. */
function probeDifference(oldId: string, was: unknown, newId: string, now: unknown, hidden: boolean, subset: boolean): string {
  const at = firstDifference(was, now, "", subset);
  const where = at ? ` at ${at.path || "the top level"}` : "";
  if (hidden) return `probe output differs${where} (values hidden: private data)`;
  return at
    ? `probe output differs${where}: ${oldId} read ${short(at.was)}, ${newId} read ${short(at.now)}`
    : `probe output differs: ${oldId} read ${short(was)}, ${newId} read ${short(now)}`;
}

/**
 * The first place `b` differs from `a`. With `subset`, keys only `b` has are
 * ignored, so `b` may show more than `a` but not less or different.
 */
function firstDifference(a: unknown, b: unknown, path: string, subset = false): { path: string; was: unknown; now: unknown } | undefined {
  if (isDeepStrictEqual(a, b)) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return { path: `${path}.length`, was: a.length, now: b.length };
    for (let i = 0; i < a.length; i++) {
      const found = firstDifference(a[i], b[i], `${path}[${i}]`, subset);
      if (found) return found;
    }
    return undefined;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const keys = subset ? Object.keys(a) : [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      const found = firstDifference((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], `${path}.${key}`, subset);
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
