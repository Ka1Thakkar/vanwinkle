import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatJUnit, jsonReport, type CheckReport } from "../src/index.ts";

const report = (findings: CheckReport["findings"]): CheckReport => ({
  subject: "notes",
  target: "r3",
  fixtures: ["schema-1", "schema-2"],
  checks: ["upgrade", "retreat", "crash"],
  findings,
  untested: [],
  stats: { crashPoints: 4, distinctCrashStates: 3, releaseRuns: 20, durationMs: 1500 },
});

const failure = {
  id: "crash/schema-1/2", check: "crash", severity: "fail", fixture: "schema-1",
  message: `differs: "a" < 'b' & \u0007bell`, point: { index: 2, label: "run INSERT notes" },
} as const;
const warning = { id: "crash/schema-2/1", check: "crash", severity: "warn", fixture: "schema-2", message: "files left behind after recovery: x.tmp", point: { index: 1, label: "fs.rename" } } as const;

describe("reports", () => {
  it("JUnit has a case per fixture and check, escapes text, and lists warnings separately", () => {
    const xml = formatJUnit(report([failure, warning]));
    assert.match(xml, /<testsuites name="vanwinkle notes → r3" tests="5" failures="1" time="1.500">/);
    assert.match(xml, /<testcase classname="vanwinkle.upgrade" name="schema-2" \/>/);
    assert.match(xml, /<testcase classname="vanwinkle.retreat" name="target" \/>/);
    assert.match(xml, /differs: &quot;a&quot; &lt; 'b' &amp; bell/);
    assert.ok(!xml.includes("\u0007"));
    assert.match(xml, /repro: vanwinkle explain crash\/schema-1\/2/);
    assert.match(xml, /<system-out>warning: files left behind/);
  });

  it("strict turns warnings into failures in JUnit and JSON", () => {
    assert.match(formatJUnit(report([warning]), { strict: true }), /failures="1"[^]*<failure message="files left behind after recovery: x.tmp" type="warn">/);
    assert.equal(jsonReport(report([warning])).passed, true);
    assert.equal(jsonReport(report([warning]), { strict: true }).passed, false);
    assert.deepEqual(jsonReport(report([failure, warning])).summary, { failures: 1, warnings: 1 });
    assert.equal(jsonReport(report([])).formatVersion, 1);
  });
});
