import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { captureFixtures, check, verifyFixtures } from "../src/index.ts";

const config = (name: string) => join(import.meta.dirname, `subject/configs/${name}.config.ts`);
const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "vanwinkle-wal-")); scratch.push(d); return d; };

const notes = (path: string) => {
  const db = new DatabaseSync(path);
  try { return Number((db.prepare("SELECT count(*) AS n FROM notes").get() as { n: number }).n); } finally { db.close(); }
};

describe("wal-pending fixtures", () => {
  it("freeze committed data that is still only in the WAL", async () => {
    const fixturesDir = fresh();
    const manifest = await captureFixtures({ configPath: config("walpending"), fixturesDir });
    assert.deepEqual(manifest.fixtures.map((f) => f.id), [
      "schema-1", "schema-2", "schema-2-wal-pending", "schema-3", "schema-3-wal-pending",
    ]);
    const fixture = manifest.fixtures.find((f) => f.id === "schema-3-wal-pending")!;
    assert.equal(fixture.variant, "wal-pending");
    assert.equal(fixture.wal?.file, "schema-3-wal-pending.wal");

    // The main file alone has the schema but not the seeded rows; with the WAL it has both.
    const alone = join(fresh(), "alone.sqlite");
    copyFileSync(join(fixturesDir, fixture.file), alone);
    assert.equal(notes(alone), 0);
    const paired = join(fresh(), "paired.sqlite");
    copyFileSync(join(fixturesDir, fixture.file), paired);
    copyFileSync(join(fixturesDir, fixture.wal!.file), `${paired}-wal`);
    assert.equal(notes(paired), 3);

    assert.deepEqual(await verifyFixtures({ configPath: config("walpending"), fixturesDir }), []);
  });

  it("are checked like any fixture and stay frozen", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath: config("walpending"), fixturesDir });
    const wal = readFileSync(join(fixturesDir, "schema-2-wal-pending.wal"));
    const report = await check({ configPath: config("walpending"), fixturesDir });
    assert.ok(report.fixtures.includes("schema-2-wal-pending"));
    assert.deepEqual(report.findings.filter((f) => f.severity === "fail"), []);
    assert.deepEqual(readFileSync(join(fixturesDir, "schema-2-wal-pending.wal")), wal);
    assert.deepEqual(await verifyFixtures({ configPath: config("walpending"), fixturesDir }), []);
  });

  it("catch an app that deletes a 'stale' WAL, which clean fixtures cannot", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath: config("clearstalewal"), fixturesDir });
    const report = await check({ configPath: config("clearstalewal"), fixturesDir, checks: ["upgrade", "preservation"] });
    const failing = new Set(report.findings.filter((f) => f.severity === "fail").map((f) => `${f.check} ${f.fixture}`));
    assert.ok(failing.has("preservation schema-2-wal-pending"), [...failing].join("\n"));
    assert.ok(![...failing].some((entry) => /schema-\d$/.test(entry)), [...failing].join("\n"));
  });

  it("are refused for a release that does not use WAL, and reported missing", async () => {
    const fixturesDir = fresh();
    await assert.rejects(captureFixtures({ configPath: config("nowal"), fixturesDir }), /left no WAL content behind/);
    const problems = await verifyFixtures({ configPath: config("nowal"), fixturesDir });
    assert.ok(problems.some((p) => /schema version 3 .*has no wal-pending fixture/.test(p)), problems.join("\n"));
  });
});
