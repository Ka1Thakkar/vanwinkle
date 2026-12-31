import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, verifyFixtures } from "../src/index.ts";
import { app, cleanUp, messages, show, write } from "./subject/tiny.ts";

after(cleanUp);

// The upgrade loses every draft, which only shows if there is one.
const APP = app(`
  if (ver(db) < v) {
    db.exec("BEGIN");
    if (ver(db) < 1) db.exec(m1 + "CREATE TABLE drafts (body TEXT);");
    if (ver(db) < 2 && v >= 2) db.exec(m2 + "DROP TABLE drafts; CREATE TABLE drafts (body TEXT, title TEXT);");
    db.exec("PRAGMA user_version = " + v + "; COMMIT");
  }`);
const seeds = (list: string) => `
  fixtures: { dir: "./fixtures", seeds: ${list} },
  runtime: { ...base.runtime, seed: (handle, release, app, name) => {
    handle.seed();
    if (name === "drafts") handle.db.exec("INSERT INTO drafts (body) VALUES ('unfinished')");
  } },`;

const files = (configPath: string) => {
  const directory = join(dirname(configPath), "fixtures");
  return Object.fromEntries(readdirSync(directory).map((name) => [name, readFileSync(join(directory, name)).toString("base64")]));
};

describe("named seeds", () => {
  it("adds fixtures next to the frozen ones, and finds what those miss", async () => {
    const configPath = write(APP);
    const plain = await captureFixtures({ configPath });
    const before = files(configPath);
    const lacking = await check({ configPath, checks: ["upgrade", "preservation"] });
    assert.deepEqual(lacking.findings, [], show(lacking));
    assert.deepEqual(lacking.emptyTables.map(({ table }) => table), ["drafts"]);

    // A new file name, because Node keeps the config it has already imported.
    const named = join(dirname(configPath), "named.config.mjs");
    writeFileSync(named, readFileSync(configPath, "utf8").replace("{ ...base,", `{ ...base, ${seeds(`["drafts"]`)}`));
    assert.match((await verifyFixtures({ configPath: named })).join("\n"), /schema version 1 \(r1\) has no drafts fixture/);
    const { fixtures } = await captureFixtures({ configPath: named });
    assert.deepEqual(fixtures.map(({ id, seed }) => [id, seed]), [
      ["schema-1", undefined], ["schema-1-drafts", "drafts"], ["schema-2", undefined], ["schema-2-drafts", "drafts"],
    ]);
    const now = files(named);
    for (const { file } of plain.fixtures) assert.equal(now[file], before[file], file);
    assert.deepEqual(fixtures.filter(({ seed }) => !seed), plain.fixtures);
    assert.deepEqual(Object.keys(now).filter((name) => /-(wal|shm)$/.test(name)), []);
    assert.deepEqual(await verifyFixtures({ configPath: named }), []);

    const report = await check({ configPath: named, checks: ["upgrade", "preservation"] });
    assert.match(messages(report).join("\n"), /drafts/);
    assert.deepEqual([...new Set(report.findings.map(({ fixture }) => fixture))], ["schema-1-drafts"], show(report));
    assert.deepEqual(report.emptyTables, []);
  });

  it("skips versions before `from`", async () => {
    const configPath = write(APP, seeds(`[{ name: "drafts", from: 2 }]`));
    const { fixtures } = await captureFixtures({ configPath });
    assert.deepEqual(fixtures.map(({ id }) => id), ["schema-1", "schema-2", "schema-2-drafts"]);
    assert.deepEqual(await verifyFixtures({ configPath }), []);
  });

  it("stops when the seed ignores the name, or fails", async () => {
    await assert.rejects(captureFixtures({ configPath: write(APP, `fixtures: { dir: "./fixtures", seeds: ["drafts"] }`) }), /schema-1-drafts: it has the same data as schema-1\./);
    const failing = `fixtures: { dir: "./fixtures", seeds: ["drafts"] }, runtime: { ...base.runtime, seed: (handle, release, app, name) => { if (name) handle.addDraft(); } }`;
    await assert.rejects(captureFixtures({ configPath: write(APP, failing) }), /schema-1-drafts with r1 failed: .*addDraft is not a function.*from: …/);
  });

  it("rejects names it cannot use", async () => {
    for (const [list, message] of [
      [`["My Drafts"]`, /only lowercase letters/], [`["../x"]`, /only lowercase letters/], [`["synthesized"]`, /another kind of fixture/],
      [`["a", { name: "a" }]`, /listed twice/], [`[{ name: "a", from: 3 }]`, /no release has schema version 3/], [`[{ name: "a", form: 1 }]`, /form/],
    ] as const) await assert.rejects(captureFixtures({ configPath: write(APP, seeds(list)) }), message, list);
  });
});
