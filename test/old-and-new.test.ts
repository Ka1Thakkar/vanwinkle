import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { captureFixtures, check, formatMarkdown, parseFindingId, type CheckReport } from "../src/index.ts";
import { messages, show } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-old-and-new-"));
after(() => { rmSync(root, { recursive: true, force: true }); });

/**
 * Three releases. The upgrade to schema 2 adds a column, the one to 3 renames
 * the table. BUG picks what goes wrong when an old one and r3 start together.
 */
const APP = `
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
const BUG = process.env.BUG ?? "";
const ver = (db) => Number(db.prepare("PRAGMA user_version").get().user_version);
export function open(path, v) {
  const old = v < 3;
  if (BUG === "cleanup") {
    if (old) for (const name of fs.globSync(path + ".*.tmp")) fs.unlinkSync(name);
    else if (fs.existsSync(path)) {
      const copy = path + "." + process.pid + ".tmp";
      fs.copyFileSync(path, copy);
      fs.renameSync(copy, path + ".backup");
    }
  }
  if (BUG === "backups" && fs.existsSync(path)) {
    const db = new DatabaseSync(path);
    const found = ver(db);
    db.close();
    if (found && found < v) fs.copyFileSync(path, path + ".schema-" + found);
  }
  const db = new DatabaseSync(path, { timeout: Number(process.env.WAIT ?? 0) });
  if (process.env.MODE) db.exec("PRAGMA journal_mode = " + process.env.MODE);
  const refuse = () => { db.close(); throw new Error("newer"); };
  if (ver(db) > v) refuse();
  if (BUG === "recreate" && old) db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  if (ver(db) < v) {
    db.exec("BEGIN IMMEDIATE");
    if (BUG === "fails" && old && ver(db) > v) throw new Error("surprise");
    const found = ver(db);
    if (found > v && BUG !== "stamp") { db.exec("ROLLBACK"); refuse(); }
    if (found < 1) db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    if (found < 2 && v >= 2) db.exec("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
    if (found < 3 && v >= 3) db.exec("ALTER TABLE notes RENAME TO items");
    db.exec("PRAGMA user_version = " + v);
    db.exec("COMMIT");
  }
  return { close: () => db.close(), seed: () => db.exec("INSERT INTO " + (old ? "notes" : "items") + " (body) VALUES ('a')") };
}
`;

async function run(env: Record<string, string> = {}, extra = "", checks: Parameters<typeof check>[0]["checks"] | "all" = ["old-and-new"]): Promise<{ readonly configPath: string; readonly report: CheckReport; readonly again: (id: string) => Promise<CheckReport> }> {
  const directory = mkdtempSync(join(root, "app-"));
  const configPath = join(directory, "vanwinkle.config.mjs");
  writeFileSync(join(directory, "app.mjs"), `${Object.entries(env).map(([name, value]) => `process.env.${name} = ${JSON.stringify(value)};`).join("\n")}\n${APP}`);
  writeFileSync(configPath, `export default {
  subject: "three", database: "three.sqlite", refusal: /newer/, fixtures: { dir: "./fixtures" }, cacheDir: ${JSON.stringify(join(root, "cache"))},
  releases: [1, 2, 3].map((v) => ({ id: "r" + v, schemaVersion: v, module: "./app.mjs" })),
  runtime: { open: (app, path, release) => app.open(path, release.schemaVersion), close: (handle) => handle.close(), seed: (handle) => handle.seed() },
  expect: { changes: { notes: "renamed to items" } },
  ${extra}
};
`);
  await captureFixtures({ configPath });
  return { configPath, report: await check({ configPath, ...(checks === "all" ? {} : { checks }) }), again: (id) => check({ configPath, only: parseFindingId(id) }) };
}

const OTHERS = ["upgrade", "preservation", "reopen", "path-independence", "retreat", "crash", "two-copies"] as const;

describe("an old release and the new one at once", () => {
  for (const env of [{ MODE: "delete" }, { MODE: "wal", WAIT: "20000" }] as Record<string, string>[]) {
    it(`passes releases that look again once they have the lock: ${JSON.stringify(env)}`, async () => {
      const { report } = await run(env);
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual(report.untested, []);
      assert.ok(report.stats.crashPoints >= 20, JSON.stringify(report.stats));
      assert.deepEqual(report.notes.map(({ fixture }) => fixture), ["schema-3"]);
    });
  }

  it("catches an old release that writes its own version over a newer one, which no other check does", async () => {
    const { report, again } = await run({ BUG: "stamp" }, "", [...OTHERS, "old-and-new"]);
    const broken = report.findings.filter(({ problem }) => problem === "together-breaks");
    assert.ok(broken.length, show(report));
    for (const { check, fixture, severity, point, message } of broken) {
      assert.deepEqual([check, fixture, severity, point!.waits], ["old-and-new", "schema-1", "fail", "old-2"]);
      assert.match(message, /^after r2 and r3 opened the database at once, r3 cannot open it: .*notes/);
      assert.match(point!.label, /\(r2 waits\)$/);
    }
    assert.deepEqual(messages({ ...report, findings: report.findings.filter(({ check }) => check !== "old-and-new") }), [], show(report));
    assert.equal(broken[0]!.id, `old-and-new/schema-1/old-2/${broken[0]!.point!.index}`);
    const repeated = await again(broken[0]!.id);
    assert.deepEqual(repeated.findings.map(({ id }) => id).filter((id, at, ids) => ids.indexOf(id) === at), [broken[0]!.id], show(repeated));
    assert.equal(repeated.stats.crashPoints, 1);
    assert.match(formatMarkdown(report), /\*\*If an older version opens the database while the new one upgrades it, the app may not be able to open it afterwards\.\*\*/);
  });

  it("warns about a table that the old release makes again, the same way each time", async () => {
    const { configPath, report, again } = await run({ BUG: "recreate" });
    assert.deepEqual(messages(report), [], show(report));
    const extra = report.findings.filter(({ message }) => /not as if one had come after the other: unexpected table notes/.test(message));
    assert.ok(extra.length && extra.every(({ point }) => point!.waits!.startsWith("old-")), show(report));
    assert.ok((await again(extra[0]!.id)).findings.some(({ id }) => id === extra[0]!.id));
    const all = ({ findings }: CheckReport) => findings.map(({ id, message }) => `${id} ${message}`).sort();
    assert.deepEqual(all(await check({ configPath, checks: ["old-and-new"] })), all(report));
  });

  it("warns when the old release removes a file the upgrade is using", async () => {
    const { report, again } = await run({ BUG: "cleanup" });
    const failed = report.findings.filter(({ message }) => /and r3 fails, and not because the database is locked: .*ENOENT/.test(message));
    assert.ok(failed.length && failed.every(({ point }) => point!.waits!.startsWith("new-")), show(report));
    assert.ok((await again(failed[0]!.id)).findings.some(({ id }) => id === failed[0]!.id));
  });

  it("knows the files of whichever came first", async () => {
    const { report } = await run({ BUG: "backups" });
    assert.deepEqual(report.findings, [], show(report));
  });

  it("only notes an error of the old release that loses nothing", async () => {
    const { report } = await run({ BUG: "fails" });
    assert.deepEqual(report.findings, [], show(report));
    assert.ok(report.notes.some(({ fixture, message }) => fixture === "schema-1" && message === "r2 can fail when r3 opens the database at the same time: error: surprise"), JSON.stringify(report.notes));
  });

  it("shares crash.maxPoints between the releases, and says so", async () => {
    const { report } = await run({}, "crash: { maxPoints: 8 },");
    assert.ok(report.stats.crashPoints <= 16, JSON.stringify(report.stats));
    assert.match(messages(report, "warn").join("\n"), /coverage reduced by crash\.maxPoints: tested 8 of \d+ points/);
  });

  it("runs with the others when the config asks for it", async () => {
    const { report } = await run({}, "crash: { oldAndNew: true, maxPoints: 1 },", "all");
    assert.ok(report.checks.includes("old-and-new"));
  });

  it("has ids that name who waits", () => {
    assert.deepEqual(parseFindingId("old-and-new/schema-1/old-2/3"), { check: "old-and-new", fixture: "schema-1", point: 3, waits: "old-2" });
    assert.deepEqual(parseFindingId("old-and-new/my/library"), { check: "old-and-new", fixture: "my/library", point: undefined });
  });
});
