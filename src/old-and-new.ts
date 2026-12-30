import { join } from "node:path";
import type { Release } from "./config.ts";
import {
  acrossRuns, couldNotRun, describe, differencesBetween, fileChanges, fileNames, LOCKED, open, pointLabel, stateOr,
  type Context, type Finding,
} from "./context.ts";
import type { CrashEvent } from "./crash/instrument.ts";
import { recorderRejected, Unrecorded, type Recording } from "./crash/writes.ts";
import { Scratch } from "./files.ts";
import { fixtureReleases } from "./fixtures.ts";
import { undeclared, unexpectedLeftovers } from "./leftovers.ts";
import { chooseMeetings, meetAt, patienceFor, readMeetings, reducedTo, unrecorded } from "./meetings.ts";
import type { Problem } from "./problems.ts";
import { mapLimit, type ChildOutcome } from "./runtime/node.ts";
import { healthProblems, type DatabaseState } from "./sqlite/inspect.ts";
import type { UpgradeSubject } from "./subjects.ts";

const CHECK = "old-and-new";

interface Snapshot {
  readonly directory: string;
  readonly state: DatabaseState;
}

/** One release stops partway through opening the database, and the other opens it meanwhile. */
interface Meeting {
  readonly old: Release;
  readonly waits: Release;
  readonly comes: Release;
  /** For finding ids: which side waits, and the old release's schema version. */
  readonly id: string;
  readonly points: readonly CrashEvent[];
  readonly total: number;
  readonly patience: number;
}

/**
 * An old release and the target that open the same database at once. What they
 * leave must be what one of them after the other would leave, whichever was
 * first.
 */
export async function checkOldAndNew(context: Context, library: string, fixture: UpgradeSubject, made: Release, base: Snapshot, golden: Snapshot): Promise<void> {
  const { loaded: { target, config }, scratch } = context;
  const hidden = fixture.private;
  const add = (severity: Finding["severity"], message: string, at?: { readonly point: CrashEvent; readonly meeting: Meeting }, problem?: Problem): void => {
    const point = at && { index: at.point.index, waits: at.meeting.id, label: `${pointLabel(context, at.point, hidden)} (${at.meeting.waits.id} waits)` };
    context.findings.push({ check: CHECK, severity, fixture: fixture.id, message, ...(problem ? { problem } : {}), ...(point ? { point } : {}) });
  };
  const olds = oldReleases(context, fixture, made);
  if (!olds.length) return void context.notes.push({ check: CHECK, fixture: fixture.id, message: "nothing to test, because the database already has the target's schema version" });

  const traces = new Scratch(); // never kept, and in the system's temporary directory
  try {
    const recording = (gate: number): Recording => ({ library, trace: join(traces.directory("trace"), "trace"), gate });
    /** The moments of one release opening the database by itself, or undefined with a report when it cannot. */
    const record = async (release: Release): Promise<{ readonly events: readonly CrashEvent[]; readonly patience: number } | undefined> => {
      const directory = scratch.copy(base.directory, `${CHECK}-record`);
      const recorded = recording(Infinity);
      const started = performance.now();
      const outcome = await open(context, release, directory, { record: recorded });
      const patience = patienceFor(performance.now() - started);
      if (outcome.result.status !== "ok") {
        if (recorderRejected(recorded, outcome.stderr)) throw new Unrecorded("a program it runs cannot load the recorder");
        return void add("fail", `${release.id} cannot open the database by itself, so nothing was tested with it: ${describe(outcome, hidden)}`);
      }
      return { events: readMeetings(context, recorded.trace, base.directory, directory), patience };
    };

    const meetings: Meeting[] = [];
    const inOrder = new Map<Release, { readonly results: readonly Snapshot[]; readonly late: ChildOutcome }>();
    try {
      const { only } = context;
      const wanted = olds.flatMap((old) => [
        { old, waits: old, comes: target, id: `old-${old.schemaVersion}` },
        { old, waits: target, comes: old, id: `new-${old.schemaVersion}` },
      ]).filter(({ id }) => only?.waits === undefined || only.waits === id);
      const events = new Map<Release, Awaited<ReturnType<typeof record>>>();
      for (const release of new Set(wanted.flatMap(({ waits, comes }) => [waits, comes]))) {
        const recorded = await record(release);
        if (recorded) events.set(release, recorded);
      }
      // Each check gets `crash.maxPoints` per fixture, however many pairs there are.
      const max = config.crash?.maxPoints === undefined ? undefined : Math.max(1, Math.floor(config.crash.maxPoints / wanted.length));
      for (const pair of wanted) {
        const [first, second] = [events.get(pair.waits), events.get(pair.comes)];
        if (first && second) meetings.push({ ...pair, ...chooseMeetings(context, first.events, max), patience: Math.max(first.patience, second.patience) });
      }
    } catch (error) {
      return unrecorded(context, CHECK, fixture, error);
    }
    const tested = meetings.reduce((sum, { points }) => sum + points.length, 0);
    const total = meetings.reduce((sum, meeting) => sum + meeting.total, 0);
    if (context.only?.point === undefined && tested < total) add("warn", reducedTo(tested, total));

    for (const old of new Set(meetings.map((meeting) => meeting.old))) {
      const directory = scratch.copy(base.directory, `${CHECK}-in-order`);
      const first = await open(context, old, directory);
      const upgraded = await open(context, target, directory);
      const failed = [[old, first], [target, upgraded]].find(([, outcome]) => (outcome as ChildOutcome).result.status !== "ok") as [Release, ChildOutcome] | undefined;
      if (failed) {
        add("fail", `${old.id} and then ${target.id} opened the database, and ${failed[0].id} fails: ${describe(failed[1], hidden)}`);
        continue;
      }
      const state = stateOr(context, directory, (problem) => add("fail", `after ${old.id} and then ${target.id} opened the database, ${problem}`));
      if (!state) continue;
      // What an old release does to a newer database is for the retreat check, and for opensNewer to allow.
      const newer = scratch.copy(golden.directory, `${CHECK}-newer`);
      const late = await open(context, old, newer);
      const reopened = await open(context, target, newer);
      const after = reopened.result.status === "ok" ? stateOr(context, newer, () => {}) : undefined;
      inOrder.set(old, { late, results: [golden, { directory, state }, ...(after ? [{ directory: newer, state: after }] : [])] });
    }

    let reached = 0;
    const all = meetings.flatMap((meeting) => meeting.points.map((point) => ({ meeting, point }))).filter(({ meeting }) => inOrder.has(meeting.old));
    await mapLimit(all, context.jobs, async (at) => {
      const { meeting, point } = at;
      const { old, waits, comes } = meeting;
      const directory = scratch.copy(base.directory, `${CHECK}-${meeting.id}-${point.index}`);
      const { first, second, early } = await meetAt(context, waits, comes, recording(point.index), directory, meeting.patience);
      if (!second) return add("warn", `this point was not reached, so it was not tested; ${waits.id} may not be deterministic (${describe(first, hidden)})`, at);
      reached++;
      context.stats.crashPoints++;
      const { late, results } = inOrder.get(old)!;
      const [ofOld, ofTarget] = waits === old ? [first, second] : [second, first];
      const both = `${old.id} and ${target.id} opened the database at once`;

      const lateMessage = describe(late, hidden);
      for (const [release, outcome] of [[old, ofOld], [target, ofTarget]] as const) {
        const { result } = outcome;
        if (result.status === "ok" || result.status === "refused") continue;
        const stuck = "message" in result && result.message.startsWith("still running after");
        if (!stuck && LOCKED.test("message" in result ? result.message : "")) continue;
        if (!stuck && release === old) {
          // Nobody can fix a release that has shipped, so this is only good to know. How it fails on a newer database is for the retreat check.
          const message = `${old.id} can fail when ${target.id} opens the database at the same time: ${describe(outcome, hidden)}`;
          if (describe(outcome, hidden) !== lateMessage && !context.notes.some((note) => note.check === CHECK && note.fixture === fixture.id && note.message === message)) context.notes.push({ check: CHECK, fixture: fixture.id, message });
          continue;
        }
        add(stuck ? "fail" : "warn", `${both}, and ${release.id} ${stuck ? "hangs" : "fails, and not because the database is locked"}: ${describe(outcome, hidden)}`, at, stuck ? "copy-hangs" : "copy-fails");
      }
      // Copied while the old release still waited, so nothing it does later is in it.
      if (early && comes === target) {
        const reported = `${target.id} reported no error while ${old.id} was not done, but`;
        const now = stateOr(context, early, (problem) => add("fail", `${reported} ${problem}`, at, "together-wrong"));
        for (const difference of now ? closest(context, results, { directory: early, state: now }).differences : []) {
          if (!isExtra(difference)) add("fail", `${reported} the upgrade is not complete: ${difference}`, at, "together-wrong");
        }
      }

      const again = await open(context, target, directory);
      if (again.result.status !== "ok") return add("fail", `after ${both}, ${target.id} cannot open it: ${describe(again, hidden)}`, at, "together-breaks");
      const state = stateOr(context, directory, (problem) => add("fail", `after ${both}, ${problem}`, at, "together-breaks"));
      if (!state) return;
      const { expected, differences } = closest(context, results, { directory, state });
      const known = healthProblems(expected.state);
      for (const problem of healthProblems(state).filter((found) => !known.includes(found))) add("fail", `after ${both}, ${problem}`, at, "together-wrong");
      for (const difference of differences) {
        add(isExtra(difference) ? "warn" : "fail", `${both}, and the database is not as if one had come after the other: ${difference}`, at, "together-wrong");
      }
      const changes = () => fileChanges(context, expected.directory, directory);
      const litter = await unexpectedLeftovers(context, CHECK, fixture, directory, changes().added, {
        added: () => changes().added,
        fail: (message, problem) => add("fail", `after ${both}, ${message}`, at, problem),
      });
      if (litter.length) add("warn", `files left behind after ${both}: ${fileNames(context, litter, hidden)}`, at, "files-left");
    });
    if (all.length && !reached) add("fail", "no point was reached again after recording, so nothing was tested");
  } finally {
    traces.dispose();
  }
}

/** The release that made the fixture, and the newest one before the target: the one most users still have. */
function oldReleases({ loaded }: Context, fixture: UpgradeSubject, made: Release): Release[] {
  const { schemaVersion } = loaded.target;
  if (fixture.schemaVersion >= schemaVersion) return [];
  const newest = fixtureReleases(loaded).filter((release) => release.schemaVersion > fixture.schemaVersion && release.schemaVersion < schemaVersion)
    .sort((a, b) => a.schemaVersion - b.schemaVersion).at(-1);
  return newest ? [made, newest] : [made];
}

/** The result of taking turns that a database is most like, with the files next to it, and how it still differs. */
function closest(context: Context, results: readonly Snapshot[], actual: Snapshot): { readonly expected: Snapshot; readonly differences: readonly string[] } {
  return results.map((expected) => ({
    expected,
    differences: differencesBetween(context, expected, actual, acrossRuns(context)),
    files: undeclared(context, fileChanges(context, expected.directory, actual.directory).added).length,
  })).reduce((best, one) => ((one.differences.length - best.differences.length || one.files - best.files) < 0 ? one : best));
}

/** Something is there that should not be, but nothing is missing. */
function isExtra(difference: string): boolean {
  const [, was, now] = /: (\d+) rows → (\d+)$/.exec(difference) ?? [];
  return was === undefined ? difference.startsWith("unexpected ") : Number(now) > Number(was);
}
