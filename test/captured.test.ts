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

  it("are never kept for explain unless asked", async () => {
    const configPath = writeConfig("keep", "{}", `[{ id: "real", path: "./real.sqlite", release: "r2" }]`);
    await captureFixtures({ configPath });
    const only = { check: "upgrade" as const, fixture: "real" };
    const keep = mkdtempSync(join(tmpdir(), "vanwinkle-keep-"));
    try {
      const report = await check({ configPath, only, keep });
      assert.equal(report.kept, null);
      const { readdirSync } = await import("node:fs");
      assert.deepEqual(readdirSync(keep), []);
      const asked = await check({ configPath, only, keep, keepPrivate: true });
      assert.equal(asked.kept, keep);
      assert.ok(readdirSync(keep).length > 0);
    } finally {
      rmSync(keep, { recursive: true, force: true });
    }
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

  it("are read from WAL content without anything written next to the source", async () => {
    // A WAL-mode copy whose newest row exists only in the -wal file, with no -shm.
    const { DatabaseSync } = await import("node:sqlite");
    const { copyFileSync: copy, readdirSync, existsSync } = await import("node:fs");
    const live = join(root, "live.sqlite");
    copy(realDb, live);
    const db = new DatabaseSync(live);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO notes (id, body) VALUES (11, 'only in the wal')");
    const walOnly = join(root, "walonly.sqlite");
    copy(live, walOnly);
    copy(`${live}-wal`, `${walOnly}-wal`);
    db.close();
    assert.ok(!existsSync(`${walOnly}-shm`));
    const walHash = sha256File(`${walOnly}-wal`);
    const configPath = writeConfig("wal", "{}", `[{ id: "wal", path: "./walonly.sqlite", release: "r2" }]`,
      `invariants: [{ name: "the WAL row arrived", sql: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM notes WHERE id = 11)" }],`);
    await captureFixtures({ configPath });
    const report = await check({ configPath, checks: ["upgrade"] });
    // The invariant fails on the seeded fixtures, which never had row 11; that proves it runs.
    assert.ok(report.findings.some((f) => f.fixture === "schema-2" && /WAL row/.test(f.message)));
    assert.deepEqual(report.findings.filter((f) => f.fixture === "wal"), [], JSON.stringify(report.findings));
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith("walonly.sqlite")).sort(), ["walonly.sqlite", "walonly.sqlite-wal"]);
    assert.equal(sha256File(`${walOnly}-wal`), walHash);
  });

  it("redact app error messages that may contain private data", async () => {
    const probe = `runtime: { ...base.runtime, probe: (h) => { const row = h.db.prepare("SELECT body FROM notes WHERE id = 10").get(); throw new Error("Invalid note: " + row.body); } },`;
    const configPath = writeConfig("errors", "{}", `[{ id: "real", path: "./real.sqlite", release: "r2" }]`, probe);
    await captureFixtures({ configPath }).catch(() => undefined);
    const report = await check({ configPath, checks: ["preservation"] });
    const real = report.findings.filter((f) => f.fixture === "real");
    assert.ok(real.some((f) => /error \(message hidden: private data; digest [0-9a-f]{12}\)/.test(f.message)), JSON.stringify(real));
    assert.ok(!JSON.stringify(report).includes("secret diary"), JSON.stringify(real));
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
