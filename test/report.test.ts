import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatJUnit, formatMarkdown, formatReport, jsonReport, type CheckReport } from "../src/index.ts";
import { reproFor } from "../src/repro.ts";

const report = (findings: CheckReport["findings"], untested: CheckReport["untested"] = []): CheckReport => ({
  subject: "notes",
  target: "r3",
  fixtures: ["schema-1", "schema-2"],
  checks: ["upgrade", "retreat", "crash"],
  findings,
  untested,
  notes: [],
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

  it("JUnit marks checks skipped on a fixture the upgrade failed on", () => {
    const broken = { id: "upgrade/schema-2", check: "upgrade", severity: "fail", fixture: "schema-2", message: "r3 failed on it: boom" } as const;
    const xml = formatJUnit(report([broken], [{ check: "crash", fixture: "schema-2", reason: "no upgraded database to test" }]));
    assert.match(xml, /name="schema-2">\n      <skipped message="could not run: no upgraded database to test" \/>/);
    assert.match(xml, /classname="vanwinkle.upgrade" name="schema-2">\n      <failure/);
  });

  it("Markdown summary has a matrix, failures with repro, folded warnings, and inert text", () => {
    const broken = { id: "upgrade/schema-2", check: "upgrade", severity: "fail", fixture: "schema-2", message: "r3 failed on it: <script>|x|" } as const;
    const text = formatMarkdown(report([failure, warning, broken], [{ check: "crash", fixture: "schema-2", reason: "no upgraded database to test" }]));
    assert.match(text, /^## vanwinkle: ❌ failed · 2 failures, 1 warning\n/);
    assert.match(text, /\| fixture \| upgrade \| crash \|\n\|---\|:-:\|:-:\|/);
    assert.match(text, /\| schema-1 \| ✅ \| ❌ \|/);
    assert.match(text, /\| schema-2 \| ❌ \| – \|/);
    assert.match(text, /retreat \(target\) ✅/);
    assert.match(text, /repro: `vanwinkle explain crash\/schema-1\/2`/);
    assert.match(text, /<details><summary>Warnings<\/summary>[^]*files left behind/);
    assert.ok(!text.includes("<script>") && !text.includes("|x|"), text);
    assert.match(formatMarkdown(report([warning]), { strict: true }), /❌ failed · 0 failures, 1 warning \(warnings fail too, with strict\)/);
    assert.match(formatMarkdown(report([broken], [{ check: "retreat", fixture: "target", reason: "no upgraded database to test" }])), /retreat \(target\) –/);
    assert.match(text, /– not run: no upgraded database to test\./);
    assert.match(formatMarkdown(report([])), /✅ passed · 0 failures, 0 warnings/);
  });

  it("with strict, shows warnings as what failed the run, with a repro command", () => {
    const text = formatMarkdown(report([warning]), { strict: true });
    assert.match(text, /\| schema-2 \| ✅ \| ❌ \|/);
    assert.match(text, /### Failures\n\n- \*\*crash · schema-2\*\*[^\n]*files left behind[^\n]*repro: `vanwinkle explain crash\/schema-2\/1`/);
    assert.ok(!text.includes("<details>"), text);
    assert.match(formatReport(report([warning]), { strict: true }), /✗ warn {2}crash[^]*repro: vanwinkle explain crash\/schema-2\/1/);
    assert.ok(!formatReport(report([warning])).includes("repro:"));
  });

  it("says once how to get vanwinkle, and where the databases are", () => {
    const repro = { setup: "git clone it", command: (id: string) => `node it explain ${id}` };
    const text = formatMarkdown(report([failure]), { repro, kept: { directories: ["crash__schema-1__2"], artifact: "reports" } });
    assert.match(text, /repro: `node it explain crash\/schema-1\/2`/);
    assert.match(text, /```sh\ngit clone it\n```/);
    assert.match(text, /databases of 1 failure[^\n]*`reports` artifact, under `failures\/`: `crash__schema-1__2`/);
    const passed = formatMarkdown(report([warning]), { repro, kept: { directories: [] } });
    assert.ok(!passed.includes("git clone") && !passed.includes("databases of"), passed);
  });
});

describe("repro commands", () => {
  const options = { config: "tests/up grades/vanwinkle.config.mjs", fixtures: undefined };

  it("fetch the version the Action ran, for readers who do not have it", () => {
    const script = "/home/runner/work/_actions/someone/vanwinkle/v9.9/src/cli.ts";
    const workspace = "/home/runner/work/app/app";
    const { setup, command } = reproFor({ script, cwd: workspace, workspace, options });
    assert.equal(setup, "git clone https://github.com/someone/vanwinkle.git ../vanwinkle\ngit -C ../vanwinkle checkout v9.9\nnpm ci --omit=dev --prefix ../vanwinkle");
    assert.equal(command("crash/schema-1/2"), "node ../vanwinkle/src/cli.ts explain crash/schema-1/2 --config 'tests/up grades/vanwinkle.config.mjs'");
    const nested = reproFor({ script, cwd: `${workspace}/packages/db`, workspace, options: {} });
    assert.match(nested.setup!, /\ncd packages\/db$/);
    assert.equal(nested.command("upgrade/a"), "node ../../../vanwinkle/src/cli.ts explain upgrade/a");
  });

  it("start vanwinkle the way it was started", () => {
    const from = (script: string) => reproFor({ script, cwd: "/home/me/app", options: { fixtures: "f" } });
    assert.equal(from("/home/me/vanwinkle/src/cli.ts").command("upgrade/a"), "node ../vanwinkle/src/cli.ts explain upgrade/a --fixtures f");
    assert.equal(from("/home/me/app/node_modules/.bin/vanwinkle").command("upgrade/it's"), "vanwinkle explain 'upgrade/it'\\''s' --fixtures f");
    assert.equal(from("/v/src/cli.ts").setup, undefined);
  });
});
