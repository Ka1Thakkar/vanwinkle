import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const cli = join(import.meta.dirname, "../src/cli.ts");
const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

/** An app repo outside vanwinkle's own tree, so `"vanwinkle"` cannot resolve as a package self-reference. */
function appRepo(bugs: Record<string, boolean>): string {
  const directory = mkdtempSync(join(tmpdir(), "vanwinkle-cli-"));
  scratch.push(directory);
  copyFileSync(join(import.meta.dirname, "subject/app.mjs"), join(directory, "app.mjs"));
  writeFileSync(join(directory, "vanwinkle.config.ts"), `import { defineConfig } from "vanwinkle";

export default defineConfig({
  subject: "notes",
  database: "notes.sqlite",
  releases: [1, 2, 3].map((version) => ({ id: \`r\${version}\`, schemaVersion: version, module: "./app.mjs", options: { ...${JSON.stringify(bugs)}, version } })),
  refusal: /newer than this build/,
  fixtures: { dir: "./fixtures" },
  runtime: {
    open: (app: any, path: string, release: any) => app.makeApp(release.options).open(path),
    close: (handle: any) => handle.close(),
    seed: (handle: any) => handle.db.exec("INSERT INTO notes (id, body) VALUES (1, 'alpha'), (2, 'beta')"),
  },
});
`);
  return directory;
}

const run = (directory: string, ...args: string[]) =>
  spawnSync(process.execPath, [cli, ...args], { cwd: directory, encoding: "utf8" });

describe("cli", () => {
  it("loads a config that imports vanwinkle by name and writes every report format in one run", () => {
    const directory = appRepo({});
    execFileSync(process.execPath, [cli, "fixtures", "capture"], { cwd: directory });
    const summary = join(directory, "summary.md");
    writeFileSync(summary, "earlier step\n");
    const result = run(directory, "check", "--checks", "upgrade,retreat", "--json", "report.json", "--junit", "junit.xml", "--summary", summary);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /✓ every check passed/);
    assert.equal(JSON.parse(readFileSync(join(directory, "report.json"), "utf8")).passed, true);
    assert.match(readFileSync(join(directory, "junit.xml"), "utf8"), /<testsuites name="vanwinkle notes → r3" tests="\d+" failures="0"/);
    assert.match(readFileSync(summary, "utf8"), /^earlier step\n## vanwinkle: ✅ passed/);
  });

  it("keeps the databases of each distinct failure for upload", () => {
    const directory = appRepo({ backup: true });
    execFileSync(process.execPath, [cli, "fixtures", "capture"], { cwd: directory });
    const result = run(directory, "check", "--checks", "crash", "--format", "json", "--keep-failures", "failures", "--keep-limit", "1");
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.passed, false);
    const failures = join(directory, "failures");
    const index = readFileSync(join(failures, "index.txt"), "utf8").trim().split("\n");
    assert.match(index[0]!, /^crash\/schema-\d\/\d+ {2}reproduced {2}crash__schema-\d__\d+\/$/);
    const kept = join(failures, index[0]!.split("  ")[2]!);
    assert.ok(existsSync(kept) && readdirSync(kept).some((step) => step.startsWith("golden")), readdirSync(kept).join(", "));
    if (index.length > 1) assert.match(index[1]!, /more failures not kept: raise --keep-limit/);
  });

  it("keeps databases of warnings that fail a strict run, and prints a command that finds one again", () => {
    const directory = appRepo({ backupOnce: true });
    execFileSync(process.execPath, [cli, "fixtures", "capture"], { cwd: directory });
    const result = run(directory, "check", "--checks", "crash", "--strict", "--keep-failures", "failures", "--keep-limit", "1", "--summary", "summary.md", "--config", "vanwinkle.config.ts");
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /^0 failures, \d+ warnings? \(warnings fail too, with strict\)$/m);
    assert.match(readFileSync(join(directory, "failures/index.txt"), "utf8"), /^crash\/schema-\d\/\d+ {2}reproduced {2}/);
    assert.match(readFileSync(join(directory, "summary.md"), "utf8"), /The databases of 1 failure[^\n]*`crash__schema-\d__\d+`/);
    const command = /repro: (.*)$/m.exec(result.stdout)![1]!;
    assert.match(command, /^node \S+cli\.ts explain crash\/\S+ --config vanwinkle\.config\.ts$/);
    const again = spawnSync("/bin/sh", ["-c", command], { cwd: directory, encoding: "utf8" });
    assert.match(again.stdout, /^Reproduced crash\//m, again.stderr);
  });

  it("stops at a misspelt option instead of quietly leaving its check out", () => {
    const directory = appRepo({});
    const config = join(directory, "vanwinkle.config.ts");
    const good = readFileSync(config, "utf8");
    const stopped = (from: string, to: string, ...messages: RegExp[]) => {
      assert.ok(good.includes(from), from);
      writeFileSync(config, good.replace(from, to));
      const result = run(directory, "check");
      assert.equal(result.status, 2, result.stdout);
      assert.equal(result.stdout, "");
      for (const message of messages) assert.match(result.stderr, message);
    };
    stopped("  fixtures: {", "  crash: { twoCopys: true, maxPoint: 5 }, expects: {},\n  fixtures: {",
      /crash\.twoCopys is not an option; did you mean twoCopies\?/, /crash\.maxPoint is not an option; did you mean maxPoints\?/, /expects is not an option; did you mean expect\?/);
    stopped("releases:", "relases:", /relases is not an option; did you mean releases\?/);
    stopped("schemaVersion: version,", "schemaVersion: version, opensNewr: true,", /releases\[0\]\.opensNewr is not an option; did you mean opensNewer\?/);
    stopped("  fixtures: {", '  expect: { leftovers: { "*.tmp": { reason: "kept", goneAfter: 5 } } },\n  fixtures: {', /expect\.leftovers\["\*\.tmp"\]\.goneAfter is not an option; known here: reason, goneAfterMinutes/);
    stopped("    close:", "    prob: () => 1,\n    close:", /runtime\.prob is not an option; did you mean probe\?/);
  });

  it("takes any name where the names are the user's own", () => {
    const directory = appRepo({});
    const config = join(directory, "vanwinkle.config.ts");
    writeFileSync(config, readFileSync(config, "utf8").replace("  fixtures: {", `  expect: { changes: { anything: "why" }, probe: { r1: "why" }, leftovers: { "a*": "why" } },
  schema: { leftovers: { old_table: "why" } },
  discover: { sources: [{ repo: ".", ref: "HEAD" }], pattern: /v(\\d+)/ },
  fixtures: {`));
    const result = run(directory, "fixtures", "capture");
    assert.equal(result.status, 0, result.stderr);
  });

  it("says what is missing: the config, or a release's module", () => {
    const directory = appRepo({});
    const none = run(directory, "check", "--config", "other.config.ts");
    assert.equal(none.status, 2);
    assert.match(none.stderr, /There is no config file at .*other\.config\.ts\. Name yours with --config/);
    execFileSync(process.execPath, [cli, "fixtures", "capture"], { cwd: directory });
    rmSync(join(directory, "app.mjs"));
    const result = run(directory, "check");
    assert.equal(result.status, 2, result.stdout);
    assert.match(result.stderr, /^vanwinkle: Release r\d: .*app\.mjs does not exist$/m);
  });
});
