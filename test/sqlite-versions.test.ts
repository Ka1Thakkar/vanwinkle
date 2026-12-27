import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { captureFixtures, check, formatMarkdown, loadConfig, type CheckReport } from "../src/index.ts";
import { libraryRejected, writtenBy } from "../src/sqlite/engines.ts";
import { app, cleanUp, messages, run, show, write } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-sqlite-"));
after(() => { cleanUp(); rmSync(root, { recursive: true, force: true }); });

const { sqlite } = process.versions;
const engines = (...list: object[]) => `sqlite: ${JSON.stringify(list)}`;
const here = { version: sqlite, node: process.execPath };

describe("the version in a database's header", () => {
  for (const mode of ["delete", "wal"]) {
    it(`is that of the SQLite that wrote it, in ${mode} mode`, () => {
      const directory = mkdtempSync(join(root, "header-"));
      const db = new DatabaseSync(join(directory, "db"));
      db.exec(`PRAGMA journal_mode = ${mode}; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t (a)`);
      assert.equal(writtenBy(directory, "db"), sqlite); // still open, so it may only be in the WAL
      db.close();
    });
  }

  it("is unknown without a database", () => {
    const directory = mkdtempSync(join(root, "header-"));
    assert.equal(writtenBy(directory, "db"), undefined);
    writeFileSync(join(directory, "db"), "");
    assert.equal(writtenBy(directory, "db"), undefined);
  });
});

describe("the sqlite-versions check", () => {
  it("runs when versions are configured, and passes an app that works on them", async () => {
    const report = await run(app("good(db, v);"), { extra: engines(here) });
    assert.ok(report.checks.includes("sqlite-versions"));
    assert.deepEqual(report.findings, [], show(report));
    assert.match(formatMarkdown(report), /\| sqlite-versions \|/);
    assert.ok(!(await run(app("good(db, v);"))).checks.includes("sqlite-versions"));
  });

  // The environment stands in for an old SQLite, which lacks things or does them differently.
  const old = { ...here, env: { OLD_SQLITE: "1" } };

  it("catches an upgrade that fails on one version only", async () => {
    const report = await run(app(`if (process.env.OLD_SQLITE && ver(db) === 1) throw new Error('near "HAVING": syntax error'); good(db, v);`), { extra: engines(old) });
    assert.deepEqual(messages(report), [`with SQLite ${sqlite}, r2 failed on it: error: near "HAVING": syntax error`], show(report));
    assert.equal(report.findings[0]!.id, "sqlite-versions/schema-1");
  });

  it("catches an upgrade that gives something else on one version", async () => {
    const report = await run(app(`const from = ver(db); good(db, v); if (process.env.OLD_SQLITE && from === 1) db.exec("UPDATE notes SET pinned = 7");`), { extra: engines(old) });
    assert.match(messages(report).join(), /with SQLite [\d.]+, the upgraded database is different: .*notes\.pinned/, show(report));
  });

  it("catches an app that cannot start from nothing, or read, on one version", async () => {
    const fresh = await run(app(`if (process.env.OLD_SQLITE && ver(db) === 0) throw new Error("no such function: json"); good(db, v);`), { extra: engines(old) });
    assert.deepEqual(messages(fresh), [`with SQLite ${sqlite}, r2 could not create a new database: error: no such function: json`], show(fresh));
    const read = await run(app("good(db, v);"), { extra: `${engines(old)}, runtime: { ...base.runtime, probe: () => { if (process.env.OLD_SQLITE) throw new Error("no JSON"); return 1; } }` });
    assert.match(messages(read).join(), /runtime\.probe threw: no JSON/, show(read));
  });

  it("fails when another SQLite did the work", async () => {
    const report = await run(app("good(db, v);"), { extra: engines({ version: "3.32.2", node: process.execPath }) });
    assert.equal(messages(report).length, 1, show(report));
    assert.ok(messages(report)[0]!.startsWith(`SQLite 3.32.2 was not tested: r2 ran with ${sqlite}.`), show(report));
  });

  it("fails when a configured version cannot run", async () => {
    const report = await run(app("good(db, v);"), { extra: engines({ version: "3.32.2", node: "./missing" }) });
    assert.match(messages(report).join(), /SQLite 3\.32\.2 was not tested: .*missing does not exist/, show(report));
  });

  it("needs versions, and settings that fit the runtime", async () => {
    await assert.rejects(run(app("good(db, v);"), { checks: ["sqlite-versions"] }), /needs sqlite in the config/);
    const load = (...list: object[]) => loadConfig(write(app(""), engines(...list)));
    await assert.rejects(load({ version: "3.32", node: "x" }), /looks like 3\.32\.2/);
    await assert.rejects(load({ version: "3.32.2", library: "x" }), /library is for commands/);
    await assert.rejects(load({ version: "3.32.2" }), /say how to run it, with node/);
    await assert.rejects(load(here, here), /listed twice/);
  });

  it("knows a library that lacks what the program needs", () => {
    assert.ok(libraryRejected("app: symbol lookup error: app: undefined symbol: sqlite3_error_offset"));
    assert.ok(libraryRejected("dyld[1]: Symbol not found: _sqlite3_changes64"));
    assert.ok(!libraryRejected("SqliteError: no such column: symbol"));
  });
});

// A program that uses SQLite as a shared library, compiled here. VANWINKLE_TEST_SQLITE is the sqlite3.c of 3.32.2 (CI fetches it).
const amalgamation = process.env.VANWINKLE_TEST_SQLITE;
const CLIENT = `#include <stdio.h>
#include <stdlib.h>
typedef struct sqlite3 sqlite3;
int sqlite3_open(const char *, sqlite3 **); int sqlite3_close(sqlite3 *);
int sqlite3_exec(sqlite3 *, const char *, int (*)(void *, int, char **, char **), void *, char **);
static int number(void *out, int count, char **values, char **names) { (void)count; (void)names; *(int *)out = atoi(values[0]); return 0; }
static sqlite3 *db;
static void run(const char *sql) { char *error = 0; if (sqlite3_exec(db, sql, 0, 0, &error)) { fprintf(stderr, "%s\\n", error); exit(1); } }
int main(int argc, char **argv) {
  int found = 0, version = atoi(argv[2]);
  if (argc < 3 || sqlite3_open(argv[1], &db)) return 1;
  sqlite3_exec(db, "PRAGMA user_version", number, &found, 0);
  if (found > version) return 64;
  run("BEGIN");
  if (found < 1) run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT, junk TEXT); INSERT INTO notes (body) VALUES ('a'), ('b'); PRAGMA user_version = 1");
  if (found < 2 && version > 1) run(getenv("SAFE") ? "ALTER TABLE notes RENAME COLUMN junk TO extra; PRAGMA user_version = 2" : "ALTER TABLE notes DROP COLUMN junk; PRAGMA user_version = 2");
  run("COMMIT");
  return sqlite3_close(db);
}`;

describe("an old SQLite, for commands", { skip: amalgamation ? false : "set VANWINKLE_TEST_SQLITE to the sqlite3.c of 3.32.2" }, () => {
  async function commands(env: Record<string, string>, version = "3.32.2"): Promise<CheckReport> {
    const directory = mkdtempSync(join(root, "c-"));
    writeFileSync(join(directory, "app.c"), CLIENT);
    execFileSync("cc", ["-o", join(directory, "app"), join(directory, "app.c"), ...(process.platform === "darwin" ? ["-lsqlite3"] : ["-l:libsqlite3.so.0"])]);
    const configPath = join(directory, "vanwinkle.config.mjs");
    writeFileSync(configPath, `export default {
  subject: "c", database: "notes.sqlite", fixtures: { dir: "./fixtures" }, cacheDir: ${JSON.stringify(join(root, "cache"))},
  releases: [{ id: "r1", schemaVersion: 1 }, { id: "r2", schemaVersion: 2 }],
  runtime: { command: { open: ["{config}/app", "{db}", "{version}"], seed: ["true"], env: ${JSON.stringify(env)} } },
  sqlite: [{ version: ${JSON.stringify(version)}, library: ${JSON.stringify(amalgamation)} }],
};`);
    await captureFixtures({ configPath });
    return check({ configPath, checks: ["upgrade", "sqlite-versions"] });
  }

  it("compiles it, and catches DROP COLUMN, which it does not have", async () => {
    const report = await commands({});
    assert.ok(messages(report).some((message) => /with SQLite 3\.32\.2, r2 failed on it: .*near "DROP": syntax error/.test(message)), show(report));
    assert.ok(report.findings.every((finding) => finding.check === "sqlite-versions"), show(report));
  });

  it("passes an upgrade it can do", async () => {
    const report = await commands({ SAFE: "1" });
    assert.deepEqual(report.findings, [], show(report));
  });

  it("notices when the library is another version", async () => {
    assert.match(messages(await commands({ SAFE: "1" }, "3.30.0")).join(), /SQLite 3\.30\.0 was not tested: r2 ran with 3\.32\.2/);
  });
});
