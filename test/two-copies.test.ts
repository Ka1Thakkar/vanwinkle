import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check } from "../src/index.ts";
import { app, cleanUp, messages, run as tiny, show } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-copies-"));
after(() => { cleanUp(); rmSync(root, { recursive: true, force: true }); });

// Upgrades from schema 1 to 2 in Python. BUG picks what goes wrong when two copies do it at once.
const APP = `import os, shutil, sqlite3, sys
path, supported, bug = sys.argv[1], int(sys.argv[2]), os.environ.get("BUG", "")
def version(db): return db.execute("PRAGMA user_version").fetchone()[0]
def migrate(path):
    db = sqlite3.connect(path, isolation_level=None, timeout=float(os.environ.get("TIMEOUT", "0")))
    if os.environ.get("MODE"): db.execute("PRAGMA journal_mode = " + os.environ["MODE"])
    found = version(db)
    if found > supported: sys.exit(64)
    if found < supported:
        db.execute("BEGIN IMMEDIATE")
        # Another copy may have upgraded it since.
        if not bug.startswith("stale"): found = version(db)
        if found < 1: db.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
        if found < 2 and supported >= 2:
            if bug == "stale-data": db.execute("INSERT INTO notes (body) VALUES ('welcome')")
            else: db.execute("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
        db.execute("PRAGMA user_version = %d" % supported)
        db.execute("COMMIT")
    db.close()
if bug == "same-name" and supported == 2 and os.path.exists(path):
    shutil.copyfile(path, path + ".new")
    migrate(path + ".new")
    os.rename(path + ".new", path)
else:
    try: migrate(path)
    except sqlite3.OperationalError as error:
        if bug != "swallow": raise
if bug == "mmap":
    import mmap
    with open(path + ".map", "w+b") as f:
        f.truncate(10); m = mmap.mmap(f.fileno(), 0); m[0:1] = b"x"; m.flush()
`;

async function run(env: Record<string, string>, config = "expect: { changes: { notes: 'a welcome note' } },") {
  const directory = mkdtempSync(join(root, "app-"));
  writeFileSync(join(directory, "app.py"), APP);
  const configPath = join(directory, "vanwinkle.config.mjs");
  writeFileSync(configPath, `export default {
  subject: "py", database: "notes.sqlite", fixtures: { dir: "./fixtures" }, cacheDir: ${JSON.stringify(join(root, "cache"))},
  releases: [{ id: "r1", schemaVersion: 1 }, { id: "r2", schemaVersion: 2 }],
  runtime: { command: { open: ["python3", "{config}/app.py", "{db}", "{version}"], seed: ["python3", "-c", "import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.execute(\\"INSERT INTO notes (body) VALUES ('a')\\"); d.commit(); d.close()", "{db}"], env: ${JSON.stringify(env)} } },
  ${config}
};
`);
  await captureFixtures({ configPath });
  return { configPath, report: await check({ configPath, checks: ["two-copies"] }) };
}

describe("two copies at once", () => {
  for (const env of [{ MODE: "delete" }, { MODE: "wal" }, { MODE: "delete", TIMEOUT: "20" }, { MODE: "wal", TIMEOUT: "20" }] as Record<string, string>[]) {
    it(`passes an upgrade that looks again once it has the lock: ${JSON.stringify(env)}`, async () => {
      const { report } = await run(env);
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual(report.untested, []);
      assert.ok(report.stats.crashPoints >= 6, JSON.stringify(report.stats));
    });
  }

  for (const MODE of ["delete", "wal"]) {
    it(`catches a version read before the lock, with journal_mode ${MODE}, and explain finds it again`, async () => {
      const { configPath, report } = await run({ BUG: "stale-data", MODE });
      const finding = report.findings.find(({ message }) => /^two copies upgraded at once, neither reported an error, and the database differs .*notes: 2 rows → 3/.test(message));
      assert.ok(finding, show(report));
      assert.equal(finding.severity, "fail");
      assert.match(finding.point!.label, /^before (reading|locking) \/notes\.sqlite/);
      const again = await check({ configPath, only: { check: "two-copies", fixture: "schema-1", point: finding.point!.index } });
      assert.ok(again.findings.some(({ id }) => id === finding.id), show(again));
    });
  }

  it("warns when a copy fails on what the other did, and nothing is lost", async () => {
    const { report } = await run({ BUG: "stale" });
    assert.deepEqual(messages(report), [], show(report));
    assert.ok(messages(report, "warn").some((message) => /the first copy fails, and not because the database is locked: .*duplicate column/.test(message)), show(report));
  });

  it("catches a copy that goes on without the upgrade when the database is locked", async () => {
    const { report } = await run({ BUG: "swallow" });
    assert.ok(messages(report).some((message) => /^the second copy reported no error while the first was not done, and the upgrade is not complete: /.test(message)), show(report));
  });

  it("catches two copies that use the same temporary file", async () => {
    const { report } = await run({ BUG: "same-name" });
    const finding = report.findings.find(({ point }) => point?.label === "after creating /notes.sqlite.new");
    assert.ok(finding, show(report));
  });

  it("runs with the node runtime too", async () => {
    const config = (upgrade: string) => tiny(
      app(`if (v === 1) good(db, v); else if (ver(db) < 2) { ${upgrade} }`),
      { checks: ["two-copies"], extra: `cacheDir: ${JSON.stringify(join(root, "cache"))}` },
    );
    const safe = await config(`db.exec("BEGIN IMMEDIATE"); if (ver(db) < 1) db.exec(m1); if (ver(db) < 2) db.exec(m2); db.exec("PRAGMA user_version = 2; COMMIT");`);
    assert.deepEqual(safe.findings, [], show(safe));
    assert.ok(safe.stats.crashPoints > 0);
    const stale = await config(`const c = ver(db); db.exec("BEGIN IMMEDIATE"); if (c < 1) db.exec(m1); else db.exec("INSERT INTO notes (body) VALUES ('welcome')"); db.exec("PRAGMA user_version = 2; COMMIT");`);
    assert.ok(messages(stale).some((message) => message.startsWith("two copies upgraded at once, neither")), show(stale));
  });

  it("does not pass what it could not record", async () => {
    const { report } = await run({ BUG: "mmap" });
    assert.match(messages(report).join(), /the two-copies check could not run: vanwinkle did not see everything/);
  });

  it("runs only when it is asked for", async () => {
    const { configPath } = await run({});
    const { checks } = await check({ configPath });
    assert.ok(!checks.includes("two-copies") && !checks.includes("old-and-new"));
    const { configPath: on } = await run({}, "crash: { twoCopies: true }");
    assert.ok((await check({ configPath: on })).checks.includes("two-copies"));
  });
});
