import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, verifyFixtures } from "../src/index.ts";

const configPath = join(import.meta.dirname, "subject/configs/good.config.ts");
const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "vanwinkle-fixtures-")); scratch.push(d); return d; };

describe("fixtures", () => {
  it("captures one frozen fixture per schema version, written by that release", async () => {
    const fixturesDir = fresh();
    const manifest = await captureFixtures({ configPath, fixturesDir });
    assert.deepEqual(manifest.fixtures.map((f) => [f.id, f.release, f.schemaVersion]), [
      ["schema-1", "r1", 1], ["schema-2", "r2", 2], ["schema-3", "r3", 3],
    ]);
    assert.deepEqual(await verifyFixtures({ configPath, fixturesDir }), []);
  });

  it("does not overwrite an existing fixture", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath, fixturesDir });
    const before = readFileSync(join(fixturesDir, "manifest.json"), "utf8");
    await captureFixtures({ configPath, fixturesDir });
    assert.equal(readFileSync(join(fixturesDir, "manifest.json"), "utf8"), before);
  });

  it("verify reports a tampered fixture and a schema version without one", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath, fixturesDir });
    appendFileSync(join(fixturesDir, "schema-1.sqlite"), "x");
    const manifestPath = join(fixturesDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.fixtures = manifest.fixtures.filter((f: { id: string }) => f.id !== "schema-2");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const problems = await verifyFixtures({ configPath, fixturesDir });
    assert.ok(problems.some((p) => /schema-1.*hash/i.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /schema version 2.*no fixture/i.test(p)), problems.join("\n"));
  });

  it("lets only one capture run at a time in a fixtures directory", async () => {
    const fixturesDir = fresh();
    const results = await Promise.allSettled([captureFixtures({ configPath, fixturesDir }), captureFixtures({ configPath, fixturesDir })]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.match(String(rejected.reason), /Another capture is running/);
    assert.deepEqual(await verifyFixtures({ configPath, fixturesDir }), []);
    await captureFixtures({ configPath, fixturesDir }); // the lock is released afterwards
  });

  it("never modifies fixtures while checking", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath, fixturesDir });
    await check({ configPath, fixturesDir, checks: ["upgrade", "retreat", "crash"] });
    assert.deepEqual(await verifyFixtures({ configPath, fixturesDir }), []);
  });
});
