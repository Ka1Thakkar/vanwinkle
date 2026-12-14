import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { limitCrashPoints, selectCrashPoints } from "../src/check.ts";
import { stableLabel, type CrashEvent } from "../src/crash/instrument.ts";

const events = (spec: string): CrashEvent[] =>
  [...spec].map((c, index) => ({ index, kind: c === "f" ? "fs" : "sql", label: `e${index}`, inTransaction: c === "t" }));
const indexes = (points: CrashEvent[]) => points.map((p) => p.index);

describe("crash point selection", () => {
  it("keeps every out-of-transaction and fs event, and samples each transaction", () => {
    // o = outside a transaction, t = inside, f = fs
    assert.deepEqual(indexes(selectCrashPoints(events("ottttttof"), 3)), [0, 1, 4, 6, 7, 8]);
  });

  it("can skip in-transaction points entirely", () => {
    assert.deepEqual(indexes(selectCrashPoints(events("otttof"), 0)), [0, 4, 5]);
  });

  it("treats fs events inside a transaction as always relevant", () => {
    assert.deepEqual(indexes(selectCrashPoints(events("ttftt"), 1)), [0, 2, 3]);
  });

  it("limits points by keeping file operations first and spreading the rest", () => {
    // 10 SQL points and 2 fs points, at most 5: both fs, then 3 SQL spread over the run.
    assert.deepEqual(indexes(limitCrashPoints(events("oooooofoooof"), 5)), [0, 5, 6, 10, 11]);
    assert.deepEqual(indexes(limitCrashPoints(events("ooo"), 5)), [0, 1, 2]);
    assert.deepEqual(indexes(limitCrashPoints(events("ffff"), 2)), [0, 3]);
  });

  it("makes labels with random names stable", () => {
    assert.equal(stableLabel("fs.renameSync /db.0b910542-5d07-4e37-b867-993aa9fbe754.tmp"), "fs.renameSync /db.<uuid>.tmp");
  });
});
