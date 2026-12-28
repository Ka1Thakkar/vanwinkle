/**
 * Tags the ids a release generates and freezes its clock. Two runs that take
 * different routes (a crash and recovery, or upgrading one release at a time)
 * generate different ids, so comparisons treat any tagged id as equal to any
 * other. Ids that were already in the database are still compared exactly.
 */
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

export interface DeterminismOptions {
  /** The frozen current time, in milliseconds. Default 2026-01-01T00:00:00Z. */
  readonly now?: number;
}

/** Version-4 UUIDs whose first group is 7e57ed00. Global, for String.replace. */
export const GENERATED_UUID = /7e57ed00-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;

export function installDeterminism(options: DeterminismOptions = {}): void {
  const real = crypto.randomUUID.bind(crypto);
  // Still unique (so temp file names never collide across runs) and still
  // valid version-4 UUIDs, so app-side validation accepts them.
  const randomUUID = () => `7e57ed00${real().slice(8)}` as `${string}-${string}-${string}-${string}-${string}`;
  crypto.randomUUID = randomUUID;
  if (globalThis.crypto) Object.defineProperty(globalThis.crypto, "randomUUID", { value: randomUUID, configurable: true });
  syncBuiltinESMExports();
  const now = options.now ?? Date.UTC(2026, 0, 1);
  setClock(() => now);
}

/** Moves the clock ahead of the real time, which files get theirs from. It keeps running. */
export function moveClock(ms: number): void {
  const real = Date.now.bind(Date);
  setClock(() => real() + ms);
}

/** Date.now(), new Date() and Date() all give this time; dates built from a value are untouched. */
function setClock(now: () => number): void {
  const RealDate = Date;
  RealDate.now = now;
  const patched = new Proxy(RealDate, {
    construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
    apply: () => new RealDate(now()).toString(),
  });
  Object.defineProperty(RealDate.prototype, "constructor", { value: patched, writable: true, configurable: true });
  globalThis.Date = patched;
}
