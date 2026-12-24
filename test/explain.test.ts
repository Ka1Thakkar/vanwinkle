import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, parseFindingId } from "../src/index.ts";

const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
const fresh = (label: string) => { const d = mkdtempSync(join(tmpdir(), `vanwinkle-${label}-`)); scratch.push(d); return d; };

describe("explain", () => {
  it("parses finding ids", () => {
    assert.deepEqual(parseFindingId("crash/schema-1/3"), { check: "crash", fixture: "schema-1", point: 3 });
    assert.deepEqual(parseFindingId("preservation/schema-2-wal-pending"), { check: "preservation", fixture: "schema-2-wal-pending", point: undefined });
    assert.deepEqual(parseFindingId("upgrade/my/library"), { check: "upgrade", fixture: "my/library", point: undefined });
    assert.throws(() => parseFindingId("fixtures/-"), /not a finding id/);
    assert.throws(() => parseFindingId("crash"), /names no fixture/);
  });

  it("re-runs one crash point of one fixture and keeps its databases", async () => {
    const configPath = join(import.meta.dirname, "subject/configs/backup.config.ts");
    const fixturesDir = fresh("explain-fixtures");
    await captureFixtures({ configPath, fixturesDir });
    const full = await check({ configPath, fixturesDir, checks: ["crash"] });
    const finding = full.findings.find((f) => f.severity === "fail" && f.fixture === "schema-2")!;
    assert.equal(finding.id, `crash/schema-2/${finding.point!.index}`);

    const keep = fresh("explain-keep");
    const again = await check({ configPath, fixturesDir, only: parseFindingId(finding.id), keep });
    assert.deepEqual(again.fixtures, ["schema-2"]);
    assert.equal(again.stats.crashPoints, 1);
    assert.ok(again.findings.some((f) => f.id === finding.id), JSON.stringify(again.findings));
    assert.equal(again.kept, keep);
    const steps = readdirSync(keep);
    for (const step of ["golden", "crash-", "recover", "crash-again"]) assert.ok(steps.some((name) => name.startsWith(step)), steps.join(", "));
  });
});
