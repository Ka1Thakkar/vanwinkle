import { isCommandRuntime, type Release } from "./config.ts";
import {
  acrossRuns, couldNotRun, describe, differencesBetween, fileChanges, fileNames, LOCKED, open, stateOr,
  type Context, type Finding,
} from "./context.ts";
import { Hold } from "./runtime/hold.ts";
import type { ChildOutcome } from "./runtime/node.ts";
import { compareStates, differingColumns, healthProblems, type DatabaseState } from "./sqlite/inspect.ts";
import type { UpgradeSubject } from "./subjects.ts";

const CHECK = "still-open";

interface Snapshot {
  readonly directory: string;
  readonly state: DatabaseState;
}

/**
 * An old release that opened the database before the target upgraded it, and
 * writes to it afterwards. Nothing makes it look at the schema version again.
 * If it reports that its write worked, the write must be there when the target
 * opens the database, just as if it had been made before the upgrade.
 */
export async function checkStillOpen(context: Context, fixture: UpgradeSubject, release: Release, base: Snapshot, golden: Snapshot): Promise<void> {
  const { loaded, scratch } = context;
  const { target, config: { runtime } } = loaded;
  const add = (severity: Finding["severity"], message: string): void => {
    context.findings.push({ check: CHECK, severity, fixture: fixture.id, message });
  };
  const note = (message: string) => context.notes.push({ check: CHECK, fixture: fixture.id, message });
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

  const directory = scratch.copy(base.directory, CHECK);
  const { hold, ended, failed } = await keepOpen(context, release, directory);
  if (failed) return add("fail", `${release.id} cannot keep its own database open: ${why(failed)}`);
  let upgraded: ChildOutcome;
  try {
    upgraded = await open(context, target, directory);
    if (upgraded.result.status === "ok") {
      const now = stateOr(context, directory, (problem) => add("fail", `${target.id} reported no error while ${release.id} had the database open, but ${problem}`));
      for (const difference of now ? compareStates(golden.state, now, options) : []) {
        add("fail", `${target.id} reported no error while ${release.id} had the database open, but the upgrade is not complete: ${difference}`);
      }
    }
  } finally {
    hold.resume();
    await Promise.allSettled([ended]);
  }
  const used = await ended;

  for (const [id, outcome] of [[target.id, upgraded], [release.id, used]] as const) {
    if ("message" in outcome.result && outcome.result.message.includes("still running after")) add("fail", `with both ${release.id} and ${target.id} on the database, ${id} hangs: ${why(outcome)}`);
  }
  const { result } = upgraded;
  if (result.status !== "ok" && result.status !== "refused" && !LOCKED.test("message" in result ? result.message : "")) {
    add("warn", `while ${release.id} has the database open, ${target.id} fails, and not because it is locked: ${why(upgraded)}`);
  }

  const reopened = await open(context, target, directory);
  const after = `after ${release.id} ${writes ? "wrote to" : "closed"} the database it still had open`;
  if (reopened.result.status !== "ok") return add("fail", `${after}, ${target.id} cannot open it: ${why(reopened)}`);
  const state = stateOr(context, directory, (problem) => add("fail", `${after}, ${problem}`));
  if (!state) return;
  const now = { directory, state };
  const worked = used.result.status === "ok";
  const fromExpected = differencesBetween(context, expected, now, options);
  // One that reports an error may have written nothing or, if only closing failed, everything.
  const differences = worked || !fromExpected.length ? fromExpected : differencesBetween(context, golden, now, options);
  const known = healthProblems(expected.state);
  for (const problem of healthProblems(state).filter((found) => !known.includes(found))) add("fail", `${after}, ${problem}`);
  for (const difference of differences) {
    add(isLoss(difference) ? "fail" : "warn", !writes ? `${after}, it is not as a normal upgrade leaves it: ${difference}`
      : worked ? `${release.id} reported that its write worked, but the database is not as if it had written before the upgrade: ${difference}`
      : `${release.id} reported an error when it wrote, and the database is not as a normal upgrade leaves it: ${difference}`);
  }
  const { added } = fileChanges(context, expected.directory, directory);
  if (added.length) add("warn", `files left behind ${after}: ${fileNames(context, added, fixture.private)}`);
}

/** Other values, or rows too many, are for the user to look at. Anything else is lost. */
function isLoss(difference: string): boolean {
  if (/: values changed in /.test(difference)) return false;
  const [, was, now] = /: (\d+) rows → (\d+)$/.exec(difference) ?? [];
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
