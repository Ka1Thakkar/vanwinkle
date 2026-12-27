/** Choosing the moments of an upgrade where another process comes in between, for the two-copies and still-open checks. */
import type { CrashEvent } from "./crash/instrument.ts";
import { Replay, Unrecorded } from "./crash/writes.ts";
import { couldNotRun, fileNames, type CheckName, type Context } from "./context.ts";
import type { UpgradeSubject } from "./subjects.ts";

/** Evenly spaced picks, first and last included. */
export function spread<T>(items: readonly T[], count: number): T[] {
  if (count >= items.length) return [...items];
  if (count <= 0) return [];
  if (count === 1) return [items[Math.floor((items.length - 1) / 2)]!];
  return Array.from({ length: count }, (_, i) => items[Math.round((i * (items.length - 1)) / (count - 1))]!);
}

/** How long a stopped release waits for the other at least, before both go on. */
const PATIENCE_MS = 3_000;

/** The same, given how long an upgrade by itself takes. */
export const patienceFor = (upgradeMs: number) => Math.max(PATIENCE_MS, 3 * upgradeMs);

/** The moments of a recorded upgrade that led from `start` to `finish`. Throws `Unrecorded` when it was not all seen. */
export function readMeetings(context: Context, trace: string, start: string, finish: string): readonly CrashEvent[] {
  const replay = new Replay(context.scratch, context.loaded.database, trace, start, finish);
  replay.close();
  if (!replay.meetings.some(({ label }) => label.startsWith("before reading"))) throw new Unrecorded("vanwinkle did not see it lock a database");
  return replay.meetings;
}

/** The moments to test, with a message when `crash.maxPoints` leaves some out. */
export function chooseMeetings(context: Context, events: readonly CrashEvent[]): { readonly points: readonly CrashEvent[]; readonly reduced?: string } {
  const { sampleInTransaction: sample = 3, maxPoints: max } = context.loaded.config.crash ?? {};
  // Many moments are alike: reads with no write after them, and those where the lock is held.
  const alike = (held: boolean) => spread(events.filter(({ inTransaction, label }) => inTransaction && label.startsWith("while holding") === held), sample);
  const selected = [...events.filter(({ inTransaction }) => !inTransaction), ...alike(true), ...alike(false)].sort((a, b) => a.index - b.index);
  const only = context.only?.point;
  if (only !== undefined) return { points: selected.filter(({ index }) => index === only) };
  if (max === undefined || selected.length <= max) return { points: selected };
  return { points: spread(selected, max), reduced: `coverage reduced by crash.maxPoints: tested ${max} of ${selected.length} points` };
}

const UNSEEN = process.platform === "darwin"
  ? "macOS keeps the recorder out of its own programs (/bin/sh, /usr/bin/env, /usr/bin/python3) and anything they start, and out of hardened apps"
  : "the recorder cannot see into statically linked programs, or writes through a memory mapping";

/** Reports a check that could not see what the upgrade did. Rethrows other errors. */
export function unrecorded(context: Context, check: CheckName, fixture: UpgradeSubject, error: unknown): void {
  if (!(error instanceof Unrecorded)) throw error;
  couldNotRun(context, check, fixture, `${error.message}${error.file === undefined ? "" : `, starting with ${fileNames(context, [error.file], fixture.private)}`}; ${UNSEEN}`);
}
