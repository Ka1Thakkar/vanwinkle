import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, formatReport } from "../src/index.ts";
import { cleanUp, HEAD, messages, run, show, write } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-open-"));
after(() => { cleanUp(); rmSync(root, { recursive: true, force: true }); });

const ADD = "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;";
/** Upgrades by changing a copy and renaming it over the original. */
const SWAP = `if (ver(db) < 2) { db.exec("VACUUM INTO '" + p + ".new'"); db.close(); const copy = new DatabaseSync(p + ".new"); copy.exec(m2 + "PRAGMA user_version = 2"); copy.close(); fs.renameSync(p + ".new", p); db = new DatabaseSync(p); }`;
const inPlace = (sql: string) => `if (ver(db) < 2) { db.exec("BEGIN IMMEDIATE"); db.exec(${JSON.stringify(sql)}); db.exec("PRAGMA user_version = 2; COMMIT"); }`;

/** Schema 1 with 1000 notes, and as many deleted so that VACUUM moves the rest to other pages; then the given upgrade to 2, with the old release still open. */
async function upgradeAndKeep(upgrade: string, { mode = "wal", use = `(handle) => handle.use()`, open = "", config = "", kind = false } = {}) {
  const module = `${HEAD}
export function open(p, v) {
  let db = new DatabaseSync(p); db.exec("PRAGMA busy_timeout = 100; PRAGMA journal_mode = ${mode}"); guard(db, v);
  if (v === 1) { good(db, v); ${open} }
  else { if (!ver(db)) db.exec(m1 + "PRAGMA user_version = 1"); ${upgrade} }
  return {
    close: () => db.close(),
    use: () => { if (db.isTransaction) db.exec("COMMIT"); db.exec(v === 2 && ${kind} ? "INSERT INTO notes (body, kind) VALUES ('written late', 'x')" : "INSERT INTO notes (body) VALUES ('written late')"); },
    seed: () => db.exec(v === 2 && ${kind} ? "INSERT INTO notes (body, kind) VALUES ('a', 'x')" : "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000) INSERT INTO notes (body) SELECT 'note number ' || i FROM n; DELETE FROM notes WHERE id % 2"),
  };
}`;
  const configPath = write(module, `runtime: { ...base.runtime, ${use ? `use: ${use}` : ""} }, ${config}`);
  await captureFixtures({ configPath });
  return { configPath, report: await check({ configPath, checks: ["still-open"] }) };
}
const upgradeWith = async (...options: Parameters<typeof upgradeAndKeep>) => (await upgradeAndKeep(...options)).report;

describe("an old release that is still open", () => {
  for (const mode of ["wal", "delete"]) {
    it(`passes when the write fits the new schema, with journal_mode ${mode}`, async () => {
      const report = await upgradeWith(inPlace(ADD), { mode });
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual([report.untested, report.notes], [[], []]);
      assert.ok(report.stats.crashPoints >= 6, JSON.stringify(report.stats));
    });

    it(`passes when the write fails and nothing is lost, with journal_mode ${mode}`, async () => {
      const report = await upgradeWith(inPlace("CREATE TABLE n2 (id INTEGER PRIMARY KEY, body TEXT NOT NULL, kind TEXT NOT NULL); INSERT INTO n2 SELECT id, body, 'x' FROM notes; DROP TABLE notes; ALTER TABLE n2 RENAME TO notes;"), { mode, kind: true });
      assert.deepEqual(report.findings, [], show(report));
    });
  }

  it("catches a write that is lost because the upgrade renames another file into place", async () => {
    const report = await upgradeWith(SWAP);
    assert.ok(messages(report).includes("r1 reported that its write worked, but the database is not as if it had written before the upgrade: notes: 1001 rows → 1000"), show(report));
  });

  it("catches a write between the copy and the rename, and explain finds it again", async () => {
    const { report, configPath } = await upgradeAndKeep(SWAP, { mode: "delete" });
    const lost = report.findings.filter(({ message }) => message.endsWith("notes: 1001 rows → 1000"));
    assert.ok(lost.length, show(report));
    // Afterwards SQLite notices the other file, as there is no WAL, and the write fails.
    assert.ok(lost.every(({ point }) => point), show(report));
    assert.ok(lost.some(({ point }) => point!.label.includes("tiny.sqlite.new")), show(report));
    const again = await check({ configPath, only: { check: "still-open", fixture: "schema-1", point: lost[0]!.point!.index } });
    assert.ok(again.findings.some(({ id }) => id === lost[0]!.id), show(again));
  });

  it("still tests a write after the upgrade without a C compiler, and says what it left out", async () => {
    const { CC } = process.env;
    process.env.CC = "no-such-compiler";
    try {
      const report = await upgradeWith(inPlace("CREATE TABLE items AS SELECT * FROM notes;"), { config: `cacheDir: ${JSON.stringify(join(root, "empty-cache"))},` });
      assert.match(messages(report).join("\n"), /items: 1001 rows → 1000$/);
      assert.match(formatReport(report), /note: still-open: writes during the upgrade were not tested, only after it: recording what a release writes needs a C compiler/);
    } finally {
      if (CC === undefined) delete process.env.CC;
      else process.env.CC = CC;
    }
  });

  it("catches rows that only reached the tables the new release no longer reads", async () => {
    const moved = await upgradeWith(inPlace("CREATE TABLE items AS SELECT * FROM notes;"));
    assert.match(messages(moved).join("\n"), /items: 1001 rows → 1000$/);
    const derived = await upgradeWith(inPlace("CREATE TABLE words (note INTEGER, n INTEGER); INSERT INTO words SELECT id, length(body) FROM notes;"));
    assert.match(messages(derived).join("\n"), /words: 1001 rows → 1000$/);
  });

  it("only warns when the row is there with other values", async () => {
    const report = await upgradeWith(inPlace("ALTER TABLE notes ADD COLUMN length INTEGER; UPDATE notes SET length = length(body);"));
    assert.deepEqual(messages(report), [], show(report));
    assert.match(messages(report, "warn").join("\n"), /notes: values changed in notes\.length$/);
  });

  it("accepts an upgrade that waits for the old release, but not one that goes on without", async () => {
    const open = `db.exec("BEGIN; SELECT count(*) FROM notes");`;
    const waits = await upgradeWith(inPlace(ADD), { mode: "delete", open });
    assert.deepEqual(waits.findings, [], show(waits));
    const goesOn = await upgradeWith(`try { ${inPlace(ADD)} } catch { if (db.isTransaction) db.exec("ROLLBACK"); }`, { mode: "delete", open });
    assert.match(messages(goesOn).join("\n"), /r2 reported no error while r1 had the database open, but the upgrade is not complete: user_version 2 → 1/);
  });

  it("leaves out values that differ on every run, and says so", async () => {
    const report = await upgradeWith(inPlace("ALTER TABLE notes ADD COLUMN tag TEXT; UPDATE notes SET tag = hex(randomblob(8));"));
    assert.deepEqual(messages(report), [], show(report));
    assert.deepEqual(messages(report, "warn"), [], show(report));
    assert.match(formatReport(report), /note: still-open: not compared, because they differ on every run: notes\.tag \(schema-1\)/);
  });

  it("does not pass when two runs in a row differ in more than values", async () => {
    const report = await upgradeWith(inPlace(ADD), { use: `(handle) => { for (let i = Number(process.hrtime.bigint() / 1000n % 1000n); i >= 0; i--) handle.use(); }` });
    assert.match(messages(report).join(), /the still-open check could not run: two runs in a row do not give the same database: notes: /);
  });

  it("says what a config cannot test", async () => {
    const none = await upgradeWith(inPlace(ADD), { use: "" });
    assert.deepEqual(none.findings, [], show(none));
    assert.match(formatReport(none), /note: still-open: no write was tested, because the config has no runtime\.use \(every fixture\)/);
    const nothing = await upgradeWith(inPlace(ADD), { use: "() => {}" });
    assert.match(messages(nothing, "warn").join(), /the use step leaves nothing in the database that can be compared/);
    const fails = await upgradeWith(inPlace(ADD), { use: `() => { throw new Error("no such feature"); }` });
    assert.match(messages(fails).join(), /r1 cannot write to its own database: error: opened, then runtime\.use threw: no such feature/);
  });

  it("runs only when it is asked for", async () => {
    const on = await run(`${HEAD} export async function open(p, v) { const db = new DatabaseSync(p); guard(db, v); good(db, v); return wrap(db); }`, { extra: "crash: { stillOpen: true }" });
    assert.ok(on.checks.includes("still-open"));
    const off = await run(`${HEAD} export async function open(p, v) { const db = new DatabaseSync(p); guard(db, v); good(db, v); return wrap(db); }`);
    assert.ok(!off.checks.includes("still-open"));
  });
});

const APP = `import os, sqlite3, sys
op, path, supported = sys.argv[1], sys.argv[2], int(sys.argv[3])
db = sqlite3.connect(path, isolation_level=None)
db.execute("PRAGMA journal_mode = WAL")
found = db.execute("PRAGMA user_version").fetchone()[0]
if found > supported: sys.exit(64)
if found < supported:
    db.execute("BEGIN IMMEDIATE")
    if found < 1: db.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
    if supported >= 2: db.execute("CREATE TABLE items AS SELECT * FROM notes" if os.environ.get("BUG") else "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
    db.execute("PRAGMA user_version = %d" % supported)
    db.execute("COMMIT")
if op == "seed": db.execute("INSERT INTO notes (body) VALUES ('a'), ('b')")
if op == "use":
    if not os.environ.get("SILENT"): print("vanwinkle: ready", flush=True)
    sys.stdin.readline()
    db.execute("INSERT INTO notes (body) VALUES ('written late')")
db.close()
`;

describe("an old release that is still open, with commands", () => {
  async function runApp(env: Record<string, string> = {}, { use = `run("use")`, config = "" } = {}) {
    const directory = mkdtempSync(join(root, "app-"));
    writeFileSync(join(directory, "app.py"), APP);
    const configPath = join(directory, "vanwinkle.config.mjs");
    writeFileSync(configPath, `const run = (op) => ["python3", "{config}/app.py", op, "{db}", "{version}"];
export default {
  subject: "py", database: "notes.sqlite", fixtures: { dir: "./fixtures" }, cacheDir: "./cache",
  releases: [{ id: "r1", schemaVersion: 1 }, { id: "r2", schemaVersion: 2 }],
  runtime: { command: { open: run("open"), seed: run("seed"), use: ${use}, env: ${JSON.stringify(env)} } }, ${config}
};
`);
    await captureFixtures({ configPath });
    return check({ configPath, checks: ["still-open"] });
  }

  it("keeps the command waiting while the target upgrades", async () => {
    const good = await runApp();
    assert.deepEqual(good.findings, [], show(good));
    const report = await runApp({ BUG: "1" });
    assert.match(messages(report).join("\n"), /r1 reported that its write worked, but .*items: 3 rows → 2$/);
  });

  it("explains a command that never says it is ready, or is missing", async () => {
    assert.match(messages(await runApp({}, { use: `["true"]` })).join(), /the use command ended without printing the line "vanwinkle: ready"/);
    assert.match(messages(await runApp({ SILENT: "1" }, { config: "timeoutMs: 1500," })).join(), /r1 cannot keep its own database open: crashed: still running after 1\.5 s/);
    await assert.rejects(runApp({}, { use: "undefined" }), /the still-open check needs runtime\.command\.use/);
  });
});
