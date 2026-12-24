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
});
