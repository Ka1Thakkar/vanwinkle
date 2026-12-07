import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { captureFixtures, check } from "../src/index.ts";
import { sha256File } from "../src/files.ts";

// A "real" database captured outside the fixtures directory: the synthetic
// app's schema-2 database with notes nobody seeded.
const subject = join(import.meta.dirname, "subject");
let root: string;
let realDb: string;

function writeConfig(name: string, bugs: string, captured: string, extra = ""): string {
  const path = join(root, `${name}.config.ts`);
  writeFileSync(path, `import { variant } from ${JSON.stringify(join(subject, "variant.ts"))};
const base = variant(${bugs});
export default {
  ...base,
  releases: base.releases.map((release) => ({ ...release, module: ${JSON.stringify(join(subject, "app.mjs"))} })),
  fixtures: { dir: "./fixtures-${name}" },
  captured: ${captured},
  ${extra}
};
`);
  return path;
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), "vanwinkle-captured-"));
  const seed = writeConfig("seed", "{}", "[]");
  await captureFixtures({ configPath: seed });
  realDb = join(root, "real.sqlite");
  copyFileSync(join(root, "fixtures-seed", "schema-2.sqlite"), realDb);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(realDb);
  db.exec("INSERT INTO notes (id, body, pinned) VALUES (10, 'secret diary entry', 1)");
  db.close();
});

after(() => rmSync(root, { recursive: true, force: true }));

describe("captured fixtures", () => {
  it("are checked like fixtures and never modified", async () => {
    const hash = sha256File(realDb);
    const configPath = writeConfig("good", "{}", `[{ id: "real", path: "./real.sqlite", release: "r2", sha256: "${hash}" }]`);
    await captureFixtures({ configPath });
    const report = await check({ configPath, checks: ["upgrade", "preservation", "reopen", "path-independence", "crash"] });
    assert.ok(report.fixtures.includes("real"), report.fixtures.join(","));
    assert.deepEqual(report.findings.filter((f) => f.severity === "fail"), []);
    assert.equal(sha256File(realDb), hash);
    const { readdirSync } = await import("node:fs");
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith("real.sqlite")), ["real.sqlite"], "no -wal or -shm created next to the source");
  });

  it("keep private values out of findings", async () => {
    // A probe that reads the column migration 3 loses.
    const probe = `runtime: { ...base.runtime, probe: (h) => h.db.prepare("SELECT id, body, pinned FROM notes ORDER BY id").all() },`;
    const configPath = writeConfig("leak", "{ dropPinned: true }", `[{ id: "real", path: "./real.sqlite", release: "r2" }]`, probe);
    await captureFixtures({ configPath });
    const report = await check({ configPath, checks: ["preservation"] });
    const real = report.findings.filter((f) => f.fixture === "real");
    assert.ok(real.some((f) => /notes\.pinned/.test(f.message)), JSON.stringify(real));
    assert.ok(real.some((f) => /probe output differs at \[1\]\.pinned \(values hidden/.test(f.message)), JSON.stringify(real));
    assert.ok(!JSON.stringify(report).includes("secret diary"), JSON.stringify(real));
    // The same problem on a seeded fixture shows values.
    assert.ok(report.findings.some((f) => f.fixture === "schema-2" && /probe output differs at \[1\]\.pinned: r2 read 1, r3 read 0/.test(f.message)), JSON.stringify(report.findings));
  });

  it("are rejected when they do not match their release or pinned hash", async () => {
    const configPath = writeConfig("wrong", "{}", `[
      { id: "old", path: "./real.sqlite", release: "r1" },
      { id: "pinned", path: "./real.sqlite", release: "r2", sha256: "${"0".repeat(64)}" },
    ]`);
    await captureFixtures({ configPath });
    const report = await check({ configPath, checks: ["upgrade"] });
    const problems = report.findings.filter((f) => f.check === "fixtures").map((f) => `${f.fixture}: ${f.message}`);
    assert.ok(problems.some((p) => /^old: .*schema 2, but r1 writes schema 1/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /^pinned: .*sha256/.test(p)), problems.join("\n"));
    assert.ok(!report.fixtures.includes("old") && !report.fixtures.includes("pinned"));
  });
});
