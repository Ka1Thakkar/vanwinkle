import { join } from "node:path";
import { setTimeout as setTimer } from "node:timers/promises";
import { isCommandRuntime, type Release } from "./config.ts";
import {
  acrossRuns, couldNotRun, describe, differencesBetween, fileChanges, fileNames, LOCKED, open, pointLabel, stateOr,
  type Context, type Finding,
} from "./context.ts";
import type { CrashEvent } from "./crash/instrument.ts";
import { Gate, recorderRejected, Unrecorded, type Recording } from "./crash/writes.ts";
import { Scratch } from "./files.ts";
import { chooseMeetings, patienceFor, readMeetings, unrecorded } from "./meetings.ts";
import { unexpectedLeftovers } from "./leftovers.ts";
import { Hold } from "./runtime/hold.ts";
import type { Problem } from "./problems.ts";
import { mapLimit, type ChildOutcome } from "./runtime/node.ts";
import { compareStates, differingColumns, healthProblems, type DatabaseState } from "./sqlite/inspect.ts";
import type { UpgradeSubject } from "./subjects.ts";

const CHECK = "still-open";

interface Snapshot {
  readonly directory: string;
  readonly state: DatabaseState;
}

/**
 * An old release that opened the database before the target upgraded it, and
 * writes to it afterwards, or at some moment of the upgrade. Nothing makes it look at the schema version again.
 * If it reports that its write worked, the write must be there when the target
 * opens the database, just as if it had been made before the upgrade.
 */
export async function checkStillOpen(context: Context, fixture: UpgradeSubject, release: Release, base: Snapshot, golden: Snapshot): Promise<void> {
  const { loaded, scratch } = context;
  const { target, config: { runtime } } = loaded;
  const add = (severity: Finding["severity"], message: string, point?: CrashEvent, problem?: Problem): void => {
    context.findings.push({ check: CHECK, severity, fixture: fixture.id, message, ...(problem ? { problem } : {}), ...(point ? { point: { index: point.index, label: pointLabel(context, point, fixture.private) } } : {}) });
  };
  const note = (message: string): void => { context.notes.push({ check: CHECK, fixture: fixture.id, message }); };
  const why = (outcome: ChildOutcome) => describe(outcome, fixture.private);

  // The same write without anything at the same time: first the old release, then a normal upgrade.
  const inOrder = async (): Promise<Snapshot | undefined> => {
    const directory = scratch.copy(base.directory, `${CHECK}-in-order`);
    const { hold, ended, failed } = await keepOpen(context, release, directory);
    if (failed) return void add("fail", `${release.id} cannot keep its own database open: ${why(failed)}`);
    hold.resume();
    const used = await ended;
    if (used.result.status !== "ok") return void add("fail", `${release.id} cannot write to its own database: ${why(used)}`);
    const upgraded = await open(context, target, directory);
    if (upgraded.result.status !== "ok") return void add("fail", `${target.id} cannot upgrade the database after ${release.id} wrote to it: ${why(upgraded)}`);
    const state = stateOr(context, directory, (problem) => add("fail", `after ${release.id} wrote and ${target.id} upgraded, ${problem}`));
    return state && { directory, state };
  };
  const expected = await inOrder();
  const again = expected && await inOrder();
  if (!expected || !again) return;
  // Random ids and times differ between two correct runs, so they say nothing here.
  const usual = acrossRuns(context);
  const unsteady = differingColumns(expected.state, again.state, usual);
  const options = { ...usual, volatile: [...usual.volatile, ...unsteady] };
  const [noise] = compareStates(expected.state, again.state, options);
  if (noise) return couldNotRun(context, CHECK, fixture, `two runs in a row do not give the same database: ${noise}`);
  if (unsteady.length) note(`not compared, because they differ on every run: ${unsteady.join(", ")}`);
  const writes = isCommandRuntime(runtime) || runtime.use !== undefined;
  if (!writes) note("no write was tested, because the config has no runtime.use");
  else if (!compareStates(golden.state, expected.state, options).length) add("warn", "the use step leaves nothing in the database that can be compared, so a lost write would not be noticed");


  /** What the two releases left. Used after every try, wherever the old one wrote. */
  const judge = async (directory: string, upgraded: ChildOutcome, used: ChildOutcome, point?: CrashEvent): Promise<void> => {
    for (const [id, outcome] of [[target.id, upgraded], [release.id, used]] as const) {
      if ("message" in outcome.result && outcome.result.message.includes("still running after")) add("fail", `with both ${release.id} and ${target.id} on the database, ${id} hangs: ${why(outcome)}`, point, "copy-hangs");
    }
    const { result } = upgraded;
    if (result.status !== "ok" && result.status !== "refused" && !LOCKED.test("message" in result ? result.message : "")) {
      add("warn", `while ${release.id} has the database open, ${target.id} fails, and not because it is locked: ${why(upgraded)}`, point, "copy-fails");
    }

    const reopened = await open(context, target, directory);
    const after = `after ${release.id} ${writes ? "wrote to" : "closed"} the database it still had open`;
    if (reopened.result.status !== "ok") return add("fail", `${after}, ${target.id} cannot open it: ${why(reopened)}${result.status === "ok" ? "" : ` (the upgrade had failed with ${why(upgraded)})`}`, point, "together-breaks");
    const state = stateOr(context, directory, (problem) => add("fail", `${after}, ${problem}`, point, "together-breaks"));
    if (!state) return;
    const now = { directory, state };
    const worked = used.result.status === "ok";
    const fromExpected = differencesBetween(context, expected, now, options);
    // One that reports an error may have written nothing or, if only closing failed, everything.
    const differences = worked || !fromExpected.length ? fromExpected : differencesBetween(context, golden, now, options);
    const known = healthProblems(expected.state);
    for (const problem of healthProblems(state).filter((found) => !known.includes(found))) add("fail", `${after}, ${problem}`, point);
    for (const difference of differences) {
      add(isLoss(difference) ? "fail" : "warn", !writes ? `${after}, it is not as a normal upgrade leaves it: ${difference}`
        : worked ? `${release.id} reported that its write worked, but the database is not as if it had written before the upgrade: ${difference}`
        : `${release.id} reported an error when it wrote, and the database is not as a normal upgrade leaves it: ${difference}`, point, worked && writes && isLoss(difference) && ROWS.test(difference) ? "write-lost" : undefined);
    }
    const { added } = fileChanges(context, expected.directory, directory);
    const litter = await unexpectedLeftovers(context, CHECK, fixture, directory, added, {
      added: () => fileChanges(context, expected.directory, directory).added,
      fail: (message, problem) => add("fail", `${after}, ${message}`, point, problem),
    });
    if (litter.length) add("warn", `files left behind ${after}: ${fileNames(context, litter, fixture.private)}`, point, "files-left");
  };

  if (context.only?.point === undefined) {
    // The write comes after the upgrade.
    const directory = scratch.copy(base.directory, CHECK);
    const { hold, ended, failed } = await keepOpen(context, release, directory);
    if (failed) return add("fail", `${release.id} cannot keep its own database open: ${why(failed)}`);
    let upgraded: ChildOutcome;
    try {
      upgraded = await open(context, target, directory);
      if (upgraded.result.status === "ok") {
        const reported = `${target.id} reported no error while ${release.id} had the database open, but`;
        const now = stateOr(context, directory, (problem) => add("fail", `${reported} ${problem}`));
        for (const difference of now ? compareStates(golden.state, now, options) : []) add("fail", `${reported} the upgrade is not complete: ${difference}`);
      }
    } finally {
      hold.resume();
      await Promise.allSettled([ended]);
    }
    await judge(directory, upgraded, await ended);
  }

  // The write comes somewhere in the middle of it.
  if (!writes) return;
  const { recorder } = context;
  if (!recorder) return note(`writes during the upgrade were not tested, only after it: ${context.noRecorder}`);
  const traces = new Scratch(); // never kept, and in the system's temporary directory
  try {
    const recording = (gate: number): Recording => ({ library: recorder, trace: join(traces.directory("trace"), "trace"), gate });
    let events: readonly CrashEvent[];
    let patience: number;
    try {
      const directory = scratch.copy(base.directory, "record");
      const { hold, ended, failed } = await keepOpen(context, release, directory);
      if (failed) return add("fail", `${release.id} cannot keep its own database open: ${why(failed)}`);
      try {
        const start = scratch.copy(directory, "record-start");
        const record = recording(Infinity);
        const started = performance.now();
        const outcome = await open(context, target, directory, { record });
        patience = patienceFor(performance.now() - started);
        if (outcome.result.status !== "ok") {
          if (recorderRejected(record, outcome.stderr)) throw new Unrecorded("a program it runs cannot load the recorder");
          return note(`writes during the upgrade were not tested, because ${target.id} cannot upgrade while ${release.id} has the database open`);
        }
        events = readMeetings(context, record.trace, start, directory);
      } finally {
        hold.resume();
        await Promise.allSettled([ended]);
      }
    } catch (error) {
      return unrecorded(context, CHECK, fixture, error);
    }

    const { points, reduced } = chooseMeetings(context, events);
    if (reduced) add("warn", reduced);
    let reached = 0;
    await mapLimit(points, context.jobs, async (point) => {
      const directory = scratch.copy(base.directory, `${CHECK}-${point.index}`);
      const { hold, ended, failed } = await keepOpen(context, release, directory);
      if (failed) return add("fail", `${release.id} cannot keep its own database open: ${why(failed)}`, point);
      const record = recording(point.index);
      const gate = new Gate(record.trace);
      let over = false;
      const upgrade = open(context, target, directory, { record, extraMs: patience }).finally(() => { over = true; });
      upgrade.catch(() => {}); // awaited below
      let met: boolean;
      try {
        while (!over && !gate.reached()) await setTimer(5);
        met = gate.reached();
        hold.resume();
        // It may wait for a lock that the target holds.
        const waiting = new AbortController();
        await Promise.race([ended, setTimer(patience, undefined, { signal: waiting.signal }).catch(() => undefined)]);
        waiting.abort();
      } finally {
        hold.resume();
        gate.resume();
        await Promise.allSettled([ended, upgrade]);
      }
      const upgraded = await upgrade;
      if (!met) return add("warn", `this point was not reached, so it was not tested; the upgrade may not be deterministic (${why(upgraded)})`, point);
      reached++;
      context.stats.crashPoints++;
      await judge(directory, upgraded, await ended, point);
    });
    if (points.length && !reached) add("fail", "no point was reached again after recording, so no write during the upgrade was tested");
  } finally {
    traces.dispose();
  }
}

/** A table with another number of rows. */
const ROWS = /: (\d+) rows → (\d+)$/;

/** Other values, or rows too many, are for the user to look at. Anything else is lost. */
function isLoss(difference: string): boolean {
  if (/: values changed in /.test(difference)) return false;
  const [, was, now] = ROWS.exec(difference) ?? [];
  return was === undefined || Number(now) < Number(was);
}

/** Starts a release that opens the database and waits. `failed` is how it ended if it never got there. */
async function keepOpen(context: Context, release: Release, directory: string): Promise<{ readonly hold: Hold; readonly ended: Promise<ChildOutcome>; readonly failed?: ChildOutcome }> {
  const hold = new Hold();
  const ended = open(context, release, directory, { op: "use", hold });
  const early = await Promise.race([ended, hold.ready.then(() => undefined)]);
  if (early?.result.status !== "ok") return { hold, ended, failed: early };
  return { hold, ended, failed: { ...early, result: { status: "error", message: "the use command ended without printing the line \"vanwinkle: ready\"" } } };
}
