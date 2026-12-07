import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { compareStates, readState, type DatabaseState } from "../src/sqlite/inspect.ts";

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

describe("schema SQL normalisation", () => {
  it("leaves whitespace and comment markers inside literals alone", () => {
    const a = readState(database("CREATE TABLE t (x TEXT DEFAULT 'a  b', y TEXT DEFAULT '--')"));
    const b = readState(database("CREATE TABLE t (x TEXT DEFAULT 'a b', y TEXT DEFAULT '--')"));
    assert.ok(compareStates(a, b).some((d) => /table t differs/.test(d)));
    const c = readState(database("CREATE TABLE t (x TEXT DEFAULT 'a  b',  y TEXT DEFAULT '--') -- formatting only"));
    assert.deepEqual(compareStates(a, c), []);
  });
});

describe("generated values", () => {
  const generated = /7e57ed00-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
  const id = () => `7e57ed00${randomUUID().slice(8)}`;
  function state(childOf: (parents: { a: string; b: string }) => string): DatabaseState {
    const dir = mkdtempSync(join(tmpdir(), "vanwinkle-generated-"));
    try {
      const db = new DatabaseSync(join(dir, "g.sqlite"));
      const parents = { a: id(), b: id() };
      db.exec("CREATE TABLE parent (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE child (id TEXT PRIMARY KEY, parent TEXT)");
      db.prepare("INSERT INTO parent VALUES (?, 'alpha'), (?, 'beta')").run(parents.a, parents.b);
      db.prepare("INSERT INTO child VALUES (?, ?)").run(id(), childOf(parents));
      db.close();
      return readState(join(dir, "g.sqlite"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("match across runs when only the generated values differ", () => {
    assert.deepEqual(compareStates(state((p) => p.a), state((p) => p.a), { generated }), []);
  });

  it("do not depend on row order when references tell rows apart", () => {
    function ordered(parentsFirst: "a" | "b"): DatabaseState {
      const dir = mkdtempSync(join(tmpdir(), "vanwinkle-generated-"));
      try {
        const db = new DatabaseSync(join(dir, "g.sqlite"));
        const parents = { a: id(), b: id() };
        // The parent table is numbered first (by name), and its rows tie once ids are blanked.
        db.exec("CREATE TABLE parent (id TEXT); CREATE TABLE zchild (name TEXT, parent TEXT)");
        const insert = db.prepare("INSERT INTO parent VALUES (?)");
        for (const which of parentsFirst === "a" ? (["a", "b"] as const) : (["b", "a"] as const)) insert.run(parents[which]);
        db.prepare("INSERT INTO zchild VALUES ('kid', ?)").run(parents.a);
        db.close();
        return readState(join(dir, "g.sqlite"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    // Random ids decide the tied rows' order, so try several times.
    for (let i = 0; i < 12; i++) assert.deepEqual(compareStates(ordered("a"), ordered("b"), { generated }), []);
  });

  it("still catch a reference to the wrong generated row", () => {
    const differences = compareStates(state((p) => p.a), state((p) => p.b), { generated });
    // Each column still has the same values; the rows pair them differently.
    assert.ok(differences.some((d) => /^(parent|child):/.test(d)), differences.join("\n"));
  });
});
