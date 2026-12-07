import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { compareStates, readState } from "../src/sqlite/inspect.ts";

const directory = mkdtempSync(join(tmpdir(), "vanwinkle-inspect-"));
after(() => rmSync(directory, { recursive: true, force: true }));
let counter = 0;
function database(sql: string): string {
  const path = join(directory, `db-${counter++}.sqlite`);
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
  return path;
}

describe("inspect", () => {
  it("treats CREATE statements that differ only in whitespace as equal", () => {
    const a = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY,  name TEXT);"));
    const b = readState(database("CREATE TABLE t (\n  id INTEGER PRIMARY KEY,\n  name TEXT\n);"));
    assert.deepEqual(compareStates(a, b), []);
  });

  it("exact mode sees ALTER TABLE ADD COLUMN as equal to a fresh CREATE", () => {
    const altered = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY); ALTER TABLE t ADD COLUMN n INTEGER NOT NULL DEFAULT 0;"));
    const fresh = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);"));
    assert.deepEqual(compareStates(altered, fresh, { data: false }), []);
  });

  it("structural mode ignores identifier quoting but still sees a missing index", () => {
    const altered = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0); CREATE INDEX t_n ON t(n);"));
    const fresh = readState(database(`CREATE TABLE t (id INTEGER PRIMARY KEY, "n" INTEGER NOT NULL DEFAULT 0); CREATE INDEX t_n ON t(n);`));
    const missing = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);"));
    assert.deepEqual(compareStates(altered, fresh, { schema: "structural", data: false }), []);
    assert.ok(compareStates(altered, fresh, { schema: "exact", data: false }).length > 0);
    assert.ok(compareStates(altered, missing, { schema: "structural", data: false }).some((d) => /t_n/.test(d)));
  });

  it("detects changed rows and ignores volatile columns", () => {
    const a = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, at INTEGER); INSERT INTO t VALUES (1, 'x', 10);"));
    const b = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, at INTEGER); INSERT INTO t VALUES (1, 'x', 99);"));
    const c = readState(database("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT, at INTEGER); INSERT INTO t VALUES (1, 'y', 10);"));
    assert.ok(compareStates(a, b).some((d) => /\bt\b/.test(d)));
    assert.deepEqual(compareStates(a, b, { volatile: ["t.at"] }), []);
    assert.ok(compareStates(a, c, { volatile: ["t.at"] }).length > 0);
  });

  it("digests large integers and blobs exactly", () => {
    const a = readState(database("CREATE TABLE t (n INTEGER, b BLOB); INSERT INTO t VALUES (9007199254740993, x'00ff');"));
    const b = readState(database("CREATE TABLE t (n INTEGER, b BLOB); INSERT INTO t VALUES (9007199254740992, x'00ff');"));
    assert.ok(compareStates(a, b).length > 0);
  });
});
