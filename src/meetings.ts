/** Choosing the moments of an upgrade where another process comes in between, and stopping there, for the two-copies, still-open and old-and-new checks. */
import { setTimeout as setTimer } from "node:timers/promises";
import type { Release } from "./config.ts";
import type { CrashEvent } from "./crash/instrument.ts";
import { Gate, Replay, Unrecorded, type Recording } from "./crash/writes.ts";
import { couldNotRun, fileNames, open, type CheckName, type Context } from "./context.ts";
import type { ChildOutcome } from "./runtime/node.ts";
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

export const reducedTo = (tested: number, total: number) => `coverage reduced by crash.maxPoints: tested ${tested} of ${total} points`;

/** The moments to test, at most `max` of the `total` there are, with a message when that leaves some out. */
export function chooseMeetings(
  context: Context, events: readonly CrashEvent[], max = context.loaded.config.crash?.maxPoints,
): { readonly points: readonly CrashEvent[]; readonly total: number; readonly reduced?: string } {
  const { sampleInTransaction: sample = 3 } = context.loaded.config.crash ?? {};
  // Many moments are alike: reads with no write after them, and those where the lock is held.
  const alike = (held: boolean) => spread(events.filter(({ inTransaction, label }) => inTransaction && label.startsWith("while holding") === held), sample);
  const selected = [...events.filter(({ inTransaction }) => !inTransaction), ...alike(true), ...alike(false)].sort((a, b) => a.index - b.index);
  const only = context.only?.point;
  if (only !== undefined) return { points: selected.filter(({ index }) => index === only), total: selected.length };
  if (max === undefined || selected.length <= max) return { points: selected, total: selected.length };
  return { points: spread(selected, max), total: selected.length, reduced: reducedTo(max, selected.length) };
}

/**
 * Runs two releases in `directory` at once. The first stops at `record.gate`
 * until the second is done, or for `patience` if that one waits for a lock.
 * Without `second`, the first never got there. `early` is a copy of the files
 * from when the second succeeded and the first still waited.
 */
export async function meetAt(
  context: Context, waits: Release, comes: Release, record: Recording, directory: string, patience: number,
): Promise<{ readonly first: ChildOutcome; readonly second?: ChildOutcome; readonly early?: string }> {
  const gate = new Gate(record.trace);
  let ended = false;
  const first = open(context, waits, directory, { record, extraMs: patience }).finally(() => { ended = true; });
  first.catch(() => {}); // awaited below, after the second
  while (!ended && !gate.reached()) await setTimer(5);
  if (!gate.reached()) return { first: await first };
  const second = open(context, comes, directory, { extraMs: patience });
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

const UNSEEN = process.platform === "darwin"
  ? "macOS keeps the recorder out of its own programs (/bin/sh, /usr/bin/env, /usr/bin/python3) and anything they start, and out of hardened apps"
  : "the recorder cannot see into statically linked programs, or writes through a memory mapping";

/** Reports a check that could not see what the upgrade did. Rethrows other errors. */
export function unrecorded(context: Context, check: CheckName, fixture: UpgradeSubject, error: unknown): void {
  if (!(error instanceof Unrecorded)) throw error;
  couldNotRun(context, check, fixture, `${error.message}${error.file === undefined ? "" : `, starting with ${fileNames(context, [error.file], fixture.private)}`}; ${UNSEEN}`);
}
