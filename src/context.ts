/** What the checks share: the run they belong to, running releases, and comparing what they leave. */
import { createHash } from "node:crypto";
import type { LoadedConfig, Release } from "./config.ts";
import { stableLabel, type CrashEvent } from "./crash/instrument.ts";
import { appFiles, compareSidecars, extraFiles, stateOf, UnreadableDatabase, type Scratch, type SidecarOptions } from "./files.ts";
import { GENERATED_UUID } from "./runtime/determinism.ts";
import type { Problem } from "./problems.ts";
import type { ChildOutcome } from "./runtime/node.ts";
import { runRelease, type RunOptions } from "./runtime/run.ts";
import type { Engine } from "./sqlite/engines.ts";
import { compareStates, type CompareOptions, type DatabaseState } from "./sqlite/inspect.ts";
import type { UpgradeSubject } from "./subjects.ts";

export const CHECKS = ["upgrade", "fresh-equivalence", "same-version", "preservation", "reopen", "path-independence", "retreat", "crash", "power-loss", "disk-full", "two-copies", "still-open", "old-and-new", "read-only", "sqlite-versions"] as const;
export type CheckName = (typeof CHECKS)[number];

export interface Finding {
  readonly check: CheckName | "fixtures";
  readonly severity: "fail" | "warn";
  /** Fixture id, or `target` for checks on the target alone. */
  readonly fixture: string;
  readonly message: string;
  /** What kind of problem it is, when it is a known one. */
  readonly problem?: Problem;
  /** For findings of the crash, power-loss, disk-full, two-copies, still-open, old-and-new and read-only checks: where. `waits` is the side that stops there, in the old-and-new check. */
  readonly point?: { readonly index: number; readonly waits?: string; readonly label: string };
}

/** What `explain` narrows a run to. */
export interface FindingTarget {
  readonly check: CheckName;
  readonly fixture: string;
  readonly point?: number;
  /** For the old-and-new check: `old-` or `new-` for the side that waits, and the old release's schema version. */
  readonly waits?: string;
}

export interface Untested {
  readonly check: CheckName;
  readonly fixture: string;
  readonly reason: string;
}

/** Something to know about a check that ran, such as what it left out. */
export interface Note {
  readonly check: CheckName;
  readonly fixture: string;
  readonly message: string;
}

export interface Context {
  readonly loaded: LoadedConfig;
  scratch: Scratch;
  readonly findings: Finding[];
  readonly enabled: ReadonlySet<CheckName>;
  readonly jobs: number;
  readonly only?: FindingTarget;
  /** Files that belong to the database, by name. */
  readonly sidecars: readonly string[];
  readonly untested: Untested[];
  readonly notes: Note[];
  /** Entries of `expect.leftovers` that a file matched. */
  readonly leftoversSeen: Set<string>;
  /** Processes that opened a database, whose ids may be in the names of files they left. */
  readonly processes: Set<string>;
  /** Other versions of SQLite, for the sqlite-versions check. */
  engines: readonly Engine[];
  /** Records what releases write, for the power-loss, disk-full, two-copies, still-open and old-and-new checks, and with commands for the crash check. Undefined when neither needs it. */
  readonly recorder?: string;
  /** Why there is no recorder, when a check wanted it. */
  readonly noRecorder?: string;
  /** Asked for by name, so not being able to run one is a failure. */
  readonly named: ReadonlySet<CheckName>;
  readonly stats: { crashPoints: number; distinctCrashStates: number; releaseRuns: number };
}

export function releaseById(loaded: LoadedConfig, id: string): Release {
  const release = loaded.config.releases.find((r) => r.id === id);
  if (!release) throw new Error(`Fixture written by unknown release ${id}`);
  return release;
}

export async function open(context: Context, release: Release, directory: string, options: RunOptions = {}): Promise<ChildOutcome> {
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
export const describe = (outcome: ChildOutcome, hidden = false) => {
  if (!("message" in outcome.result)) return outcome.result.status;
  const { status, message } = outcome.result;
  if (!hidden) return `${status}: ${message}`;
  return `${status} (message hidden: private data; digest ${createHash("sha256").update(message).digest("hex").slice(0, 12)})`;
};

export const state = (context: Context, directory: string) => stateOf(directory, context.loaded.database, context.loaded.config.migrations?.version);

/** The state after a step, or undefined with a report when SQLite cannot read what the step left. */
export function stateOr(context: Context, directory: string, unreadable: (why: string) => void): DatabaseState | undefined {
  try {
    return state(context, directory);
  } catch (error) {
    if (!(error instanceof UnreadableDatabase)) throw error;
    unreadable(`SQLite cannot read the database: ${error.message}`);
    return undefined;
  }
}

/** Every difference between two database directories: schema, data and the declared sidecar files. */
export function differencesBetween(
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
export function fileChanges(context: Context, expected: string, actual: string): { added: string[]; missing: string[] } {
  const ignore = new Set([context.loaded.database, ...context.sidecars]);
  const was = appFiles(expected, ignore);
  const now = appFiles(actual, ignore);
  return { added: extraFiles(now, was), missing: extraFiles(was, now) };
}

/**
 * File names for a finding. An app may name files after its data, so for
 * private subjects every name that is not from the config becomes a digest.
 */
export function fileNames(context: Context, names: readonly string[], hidden: boolean): string {
  return names.map((name) => hidden ? hideFile(context, name) : steadyName(context, name)).join(", ");
}

/** A file name without random ids and process ids, which would make the same finding read differently each time. */
export const steadyName = (context: Context, name: string) => stableLabel(name).replace(/\d+/g, (number) => (context.processes.has(number) ? "<pid>" : number));

export const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 8);

function hideFile(context: Context, path: string): string {
  const known = new Set([context.loaded.database, ...["-wal", "-shm", "-journal"].map((suffix) => context.loaded.database + suffix), ...context.sidecars, "(outside)", "(descriptor)", ""]);
  return path.split("/").map((part) => (known.has(part) ? part : `<file ${digest(steadyName(context, part))}>`)).join("/");
}

/** A crash point's label, without file names and quoted literals for private subjects. */
export function pointLabel(context: Context, point: CrashEvent, hidden: boolean): string {
  let label = point.label;
  for (const file of [...(point.files ?? [])].sort((a, b) => b.length - a.length)) label = label.replaceAll(file, () => fileNames(context, [file], hidden));
  return hidden ? redactPrivate(label) : label;
}

/** What SQLite says when another process has the lock. */
export const LOCKED = /\b(locked|busy)\b/i;

export const volatile = (context: Context) => context.loaded.expect.volatile;

/** For comparing two runs that took different routes: generated ids count as equal. */
export const acrossRuns = (context: Context) => ({
  volatile: volatile(context),
  generated: context.loaded.config.deterministic ? GENERATED_UUID : undefined,
});

/** Not a pass: a failure when the check was asked for by name. */
export function couldNotRun(context: Context, check: CheckName, fixture: UpgradeSubject, reason: string): void {
  if (context.named.has(check)) context.findings.push({ check, severity: "fail", fixture: fixture.id, message: `the ${check} check could not run: ${reason}` });
  else context.untested.push({ check, fixture: fixture.id, reason });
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
