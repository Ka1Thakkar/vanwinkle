import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { captureFixtures, check, verifyFixtures } from "../src/index.ts";
import { hintsFor, synthesizeRows } from "../src/synthesize.ts";

const config = (name: string) => join(import.meta.dirname, `subject/configs/${name}.config.ts`);
const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });
const fresh = () => { const d = mkdtempSync(join(tmpdir(), "vanwinkle-synth-")); scratch.push(d); return d; };

describe("synthesized rows", () => {
  it("reads constraint lists quickly, whatever is in them", () => {
    const check = (condition: string) => hintsFor([`CREATE TABLE t (c TEXT CHECK (${condition}))`], "c");
    const many = Array.from({ length: 40 }, (_, i) => 1000 + i * 100);
    assert.deepEqual(check(`c IN (${many.join(", ")}, NULL)`), many);
    assert.deepEqual(check("c IN ('it''s', 'a, b', -2.5, null)"), ["it's", "a, b", -2.5]);
    assert.deepEqual(check("c IN (SELECT x FROM y)"), []);
    assert.deepEqual(check("c GLOB '[*'"), []);
  });

  it("follow enums, formats and 'exactly one of' rules in CHECKs and insert triggers", () => {
    const path = join(fresh(), "h.sqlite");
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE items (id TEXT PRIMARY KEY CHECK (length(id) = 36), status TEXT NOT NULL CHECK (status IN ('open', 'done')),
        day TEXT NOT NULL, url TEXT NOT NULL CHECK (url LIKE 'https://%'), singleton INTEGER NOT NULL DEFAULT 1 CHECK (singleton = 1)) STRICT;
      CREATE TRIGGER items_day BEFORE INSERT ON items WHEN NEW.day NOT GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
        BEGIN SELECT RAISE(ABORT, 'day is invalid'); END;
      CREATE TABLE links (id INTEGER PRIMARY KEY AUTOINCREMENT, a TEXT NOT NULL REFERENCES items(id), b TEXT NOT NULL REFERENCES items(id),
        note TEXT, label TEXT, CHECK (a != b), CHECK ((note IS NOT NULL) != (label IS NOT NULL)));
      CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, link_id INTEGER NOT NULL REFERENCES links(id));
      CREATE TRIGGER links_log AFTER INSERT ON links BEGIN INSERT INTO log (link_id) VALUES (NEW.id); END;
    `);
    db.close();
    const result = synthesizeRows(path);
    assert.deepEqual(result.skipped, {});
    assert.equal(result.rows.items, 7);
    assert.equal(result.rows.links, 7);
    const check = new DatabaseSync(path);
    try {
      // Every links insert also inserted into log through the trigger: AUTOINCREMENT still has room.
      assert.equal((check.prepare("SELECT count(*) AS n FROM log").get() as { n: number }).n >= 7, true);
      assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      check.close();
    }
  });

  it("fill every table the schema allows, valid for every constraint", () => {
    const path = join(fresh(), "s.sqlite");
    const db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE authors (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, meta TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)));
      CREATE TABLE books (
        id INTEGER PRIMARY KEY, author_id TEXT NOT NULL REFERENCES authors(id),
        parent_id INTEGER REFERENCES books(id), title TEXT NOT NULL CHECK (length(title) > 0),
        title_upper TEXT GENERATED ALWAYS AS (upper(title)) VIRTUAL, cover BLOB, rating REAL
      );
      CREATE TABLE tags (book_id INTEGER NOT NULL REFERENCES books(id), tag TEXT NOT NULL, PRIMARY KEY (book_id, tag)) WITHOUT ROWID;
      CREATE VIRTUAL TABLE search USING fts5(title);
      CREATE TABLE impossible (id INTEGER PRIMARY KEY, x INTEGER NOT NULL CHECK (0));
    `);
    db.close();

    const result = synthesizeRows(path, { wideIntegers: true });
    assert.deepEqual(result.rows, { authors: 7, books: 7, tags: 7 });
    assert.deepEqual(Object.keys(result.skipped), ["impossible"]);
    assert.match(result.skipped.impossible!, /CHECK constraint failed/);

    const check = new DatabaseSync(path);
    try {
      assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), []);
      assert.equal((check.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
      const statement = check.prepare("SELECT id FROM books");
      statement.setReadBigInts(true);
      const ids = statement.all().map((row) => (row as { id: bigint }).id);
      for (const awkward of [-1n, 0n, 9007199254740993n]) assert.ok(ids.includes(awkward), `${awkward} missing from ${ids.join(", ")}`);
      // The extreme rowid would leave AUTOINCREMENT tables unable to insert again.
      assert.ok(!ids.includes(9223372036854775807n));
    } finally {
      check.close();
    }
  });
});

describe("synthesized fixtures", () => {
  it("are captured per schema version from the release's empty database, and labelled", async () => {
    const fixturesDir = fresh();
    const manifest = await captureFixtures({ configPath: config("synthesized"), fixturesDir });
    const synthesized = manifest.fixtures.filter((f) => f.kind === "synthesized");
    assert.deepEqual(synthesized.map((f) => f.id), ["schema-1-synthesized", "schema-2-synthesized", "schema-3-synthesized"]);
    assert.deepEqual(synthesized.at(-1)!.synthesized, { rows: { notes: 7, tags: 7 }, skipped: {} });
    assert.deepEqual(await verifyFixtures({ configPath: config("synthesized"), fixturesDir }), []);
  });

  it("only warn about an invariant their data already broke", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath: config("synthesized"), fixturesDir });
    const report = await check({ configPath: config("synthesized"), fixturesDir, checks: ["upgrade", "preservation"] });
    assert.deepEqual(report.findings.filter((f) => f.severity === "fail"), []);
    assert.ok(report.findings.some((f) => f.fixture.endsWith("-synthesized") && /already failed for 1 rows before upgrading/.test(f.message)));
  });

  it("catch ids that do not survive a trip through a double, which seeded fixtures cannot", async () => {
    const fixturesDir = fresh();
    await captureFixtures({ configPath: config("doubleids"), fixturesDir });
    const report = await check({ configPath: config("doubleids"), fixturesDir, checks: ["preservation"] });
    const failing = report.findings.filter((f) => f.severity === "fail");
    assert.ok(failing.some((f) => f.fixture === "schema-2-synthesized" && /9007199254740993.*9007199254740992/.test(f.message)), JSON.stringify(failing));
    assert.ok(failing.every((f) => f.fixture.endsWith("-synthesized")), JSON.stringify(failing));
  });
});
