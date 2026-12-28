import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, type Finding, type CheckName } from "../src/index.ts";

const configs = join(import.meta.dirname, "subject/configs");
const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

const run = async (variant: string, checks?: CheckName[]): Promise<readonly Finding[]> => (await runReport(variant, checks)).findings;

async function runReport(variant: string, checks?: CheckName[]) {
  const fixturesDir = mkdtempSync(join(tmpdir(), `vanwinkle-${variant}-`));
  scratch.push(fixturesDir);
  const configPath = join(configs, `${variant}.config.ts`);
  await captureFixtures({ configPath, fixturesDir });
  return check({ configPath, fixturesDir, checks });
}

const failures = (findings: readonly Finding[], name?: CheckName) =>
  findings.filter((finding) => finding.severity === "fail" && (!name || finding.check === name));
const describeAll = (findings: readonly Finding[]) => findings.map((f) => `${f.severity} ${f.check} ${f.fixture}: ${f.message}`).join("\n");

describe("checks against the synthetic notes app", { concurrency: true }, () => {
  it("passes a correct app on every check", async () => {
    const findings = await run("good");
    assert.deepEqual(findings, [], describeAll(findings));
  });

  it("preservation catches a migration that loses a column's data", async () => {
    const findings = await run("droppinned", ["upgrade", "preservation"]);
    const failed = failures(findings, "preservation");
    assert.ok(failed.some((f) => f.fixture === "schema-2" && /notes\.pinned|notes/.test(f.message)), describeAll(findings));
    assert.equal(failures(findings, "upgrade").length, 0, describeAll(findings));
  });

  it("probeMatch subset lets newer releases show more, but not less", async () => {
    const exact = failures(await run("probegrows", ["preservation"]), "preservation");
    assert.ok(exact.some((f) => /probe output differs at \[0\]\.tag_id/.test(f.message)), describeAll(exact));
    const subset = await run("probesubset", ["preservation"]);
    assert.deepEqual(failures(subset), [], describeAll(subset));
    const loss = failures(await run("probesubsetloss", ["preservation"]), "preservation");
    assert.ok(loss.some((f) => /probe output differs at \[1\]\.pinned: r2 read 1, r3 read 0/.test(f.message)), describeAll(loss));
  });

  it("fresh-equivalence catches a fresh-install schema that differs from the upgraded one", async () => {
    const findings = await run("freshschema", ["fresh-equivalence"]);
    assert.ok(failures(findings, "fresh-equivalence").some((f) => /notes_pinned/.test(f.message)), describeAll(findings));
  });

  it("retreat catches an old release that opens a newer database", async () => {
    const findings = await run("norefuse", ["retreat"]);
    assert.ok(failures(findings, "retreat").some((f) => /r1|r2/.test(f.message)), describeAll(findings));
  });

  it("crash catches a non-transactional migration runner", async () => {
    const findings = await run("autocommit", ["crash"]);
    assert.ok(failures(findings, "crash").length > 0, describeAll(findings));
  });

  it("crash compares app-generated ids exactly only in deterministic mode", async () => {
    const random = await run("stamp", ["crash"]);
    assert.ok(failures(random, "crash").some((f) => /upgrades\.id/.test(f.message)), describeAll(random));
    const deterministic = await run("stampdeterministic", ["crash"]);
    assert.deepEqual(failures(deterministic), [], describeAll(deterministic));
  });

  it("crash fails when leftover files pile up with every interrupted upgrade", async () => {
    // The backup's temp file has a new random name each time, and nothing removes old ones.
    const findings = await run("backup", ["crash"]);
    const pileUp = failures(findings, "crash").filter((f) => /files pile up: 1 left behind after one crash .*, 2 after two/.test(f.message));
    assert.ok(pileUp.length > 0, describeAll(findings));
    assert.deepEqual(failures(findings).filter((f) => !pileUp.includes(f)), [], describeAll(findings));
    assert.ok(!findings.some((f) => /drifted|not reached/.test(f.message)), describeAll(findings));
  });

  it("accepts leftover files that the app removes later, after checking that it does", async () => {
    const report = await runReport("sweeps");
    assert.deepEqual(report.findings, [], describeAll(report.findings));
    const told = report.notes.filter((note) => /before-\*\.<uuid>\.tmp is left behind, and gone 61 minutes later \(another copy may be writing it\)/.test(note.message));
    // Once per fixture that has something to upgrade, not once per crash point.
    assert.deepEqual(told.map((note) => note.fixture), ["schema-1", "schema-2"]);
  });

  it("fails when leftover files are still there after the time the config gives", async () => {
    const findings = await run("sweepslate", ["crash"]);
    const still = failures(findings).filter((f) => /files left behind are still there when r3 opens the database 30 minutes later.*<uuid>\.tmp/.test(f.message));
    assert.ok(still.length > 0, describeAll(findings));
    assert.deepEqual(failures(findings).filter((f) => !still.includes(f)), [], describeAll(findings));
  });

  it("accepts leftover files for a reason alone, and says so", async () => {
    const report = await runReport("keepsleftovers", ["crash"]);
    assert.deepEqual(report.findings, [], describeAll(report.findings));
    assert.ok(report.notes.some((note) => /is left behind, as expected \(removed by hand\)/.test(note.message)), JSON.stringify(report.notes));
  });

  it("says when an expected leftover file never appears, but only after a full run", async () => {
    const unused = (notes: readonly { readonly message: string }[]) => notes.filter((note) => /no such file was left behind/.test(note.message)).length;
    assert.equal(unused((await runReport("noleftovers")).notes), 1);
    assert.equal(unused((await runReport("noleftovers", ["crash"])).notes), 0);
  });

  it("crash.maxPoints caps crash points, says so, and still catches an autocommit runner", async () => {
    const findings = await run("autocommitlimited", ["crash"]);
    const reduced = findings.filter((f) => f.severity === "warn" && /coverage reduced by crash.maxPoints: tested 4 of \d+/.test(f.message));
    assert.ok(reduced.length > 0, describeAll(findings));
    assert.ok(failures(findings, "crash").length > 0, describeAll(findings));
    for (const fixture of ["schema-1", "schema-2"]) {
      const points = new Set(findings.filter((f) => f.fixture === fixture && f.point).map((f) => f.point!.index));
      assert.ok(points.size <= 4, `${fixture}: ${[...points].join(",")}`);
    }
  });

  it("crash only warns about leftover files that do not grow", async () => {
    const findings = await run("backuponce", ["crash"]);
    assert.deepEqual(failures(findings), [], describeAll(findings));
    assert.ok(findings.some((f) => f.severity === "warn" && /files left behind after recovery: .*\.tmp/.test(f.message)), describeAll(findings));
  });
});
