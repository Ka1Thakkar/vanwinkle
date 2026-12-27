import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { after, describe, it } from "node:test";
import { releasePath, trackedDirectory } from "../src/cleanup.ts";
import { captureFixtures, check, discoverReleases, formatJUnit, formatReport, type CheckReport } from "../src/index.ts";
import { mapLimit } from "../src/runtime/node.ts";
import { app, cleanUp, HEAD, messages, run, show, write } from "./subject/tiny.ts";

after(cleanUp);
const cli = join(import.meta.dirname, "../src/cli.ts");
const fails = (report: CheckReport, pattern: RegExp) => assert.ok(messages(report).some((m) => pattern.test(m)), `${pattern}\n${show(report)}`);
const clean = (report: CheckReport) => assert.deepEqual(messages(report), [], show(report));

describe("what differs between runs", { concurrency: 2 }, () => {
  const drifted = (report: CheckReport) => messages(report, "warn").filter((m) => m.startsWith("crash point drifted"));

  it("does not warn about a process id in another file's name", async () => {
    const report = await run(app('const t = `${p}.${process.pid}.tmp`; fs.writeFileSync(t, "x"); fs.rmSync(t); good(db, v);'), { checks: ["crash"] });
    clean(report);
    assert.deepEqual(drifted(report), []);
  });

  it("warns when it is another file", async () => {
    const report = await run(app('const t = join(dirname(p), "abcdefghij"[Math.floor(Math.random() * 10)]); fs.writeFileSync(t, "x"); fs.rmSync(t); good(db, v);'), { checks: ["crash"] });
    assert.ok(drifted(report).length > 0, show(report));
  });
});

describe("a migrations table of the app's own", () => {
  it("needs no folder unless releases are discovered", async () => {
    const extra = `migrations: { name: "ours", table: "done", version: "SELECT count(*) FROM done" }, releases: base.releases.map((release) => ({ ...release, opensNewer: true })),`;
    const module = `${HEAD} export function open(p, v) { const db = new DatabaseSync(p); db.exec("BEGIN; CREATE TABLE IF NOT EXISTS done (id INTEGER)");
      const c = db.prepare("SELECT count(*) AS n FROM done").get().n; if (c < 1) db.exec(m1 + "INSERT INTO done VALUES (1)"); if (c < 2 && v >= 2) db.exec(m2 + "INSERT INTO done VALUES (2)"); db.exec("COMMIT"); return wrap(db); }`;
    const report = await run(module, { extra });
    assert.deepEqual(report.findings, [], show(report));
    const directory = mkdtempSync(join(tmpdir(), "vanwinkle-discover-"));
    try {
      const format = { name: "ours", table: "done", version: "SELECT count(*) FROM done" };
      assert.throws(() => discoverReleases({ sources: [{ repo: ".", ref: "main" }] }, directory, format), /discover needs file, or migrations with folder and describe/);
      assert.throws(() => discoverReleases({ sources: [{ repo: ".", ref: "main" }] }, directory, { ...format, folder: "m" }), /needs both folder and describe/);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("a table an upgrade leaves behind", { concurrency: 4 }, () => {
  // The upgrade moves the notes to a new table and keeps the old one if it had rows; `extra` leaves another by mistake.
  const module = (extra = "") => `${HEAD}
    export function open(p, v) { const db = new DatabaseSync(p); guard(db, v); const c = ver(db);
      if (c < v) { db.exec("BEGIN"); if (c < 1) db.exec(m1);
        if (v === 2) { db.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, body TEXT)"); if (c === 1) db.exec("ALTER TABLE notes RENAME TO old_notes; CREATE INDEX old_body ON old_notes (body);${extra}"); else db.exec("DROP TABLE notes"); }
        db.exec("PRAGMA user_version = " + v); db.exec("COMMIT"); }
      return { ...wrap(db), seed: () => db.exec(v === 1 ? "INSERT INTO notes VALUES (1, 'a')" : "INSERT INTO entries VALUES (1, 'a')") }; }`;
  const checks = ["fresh-equivalence"] as const;
  const extra = `schema: { leftovers: { old_notes: "kept because it has notes" } },`;

  it("is a difference from a fresh install", async () => {
    fails(await run(module(), { checks }), /unexpected table old_notes/);
  });

  it("is allowed with its indexes when schema.leftovers names it, and no other is", async () => {
    clean(await run(module(), { extra, checks }));
    const report = await run(module(" CREATE TABLE stray (x);"), { extra, checks });
    assert.deepEqual(messages(report), ["the upgraded database differs from a fresh install: unexpected table stray"], show(report));
  });
});

describe("files that belong to the database", { concurrency: 4 }, () => {
  const sidecar = `sidecars: ["id"],`;
  const id = `const id = join(dirname(p), "id"); const c = ver(db);`;

  it("may not disappear in an upgrade", async () => {
    const report = await run(app(`${id} if (c < 1) fs.writeFileSync(id, "device-1"); good(db, v); if (c === 1 && v === 2) fs.rmSync(id);`), { extra: sidecar });
    fails(report, /^sidecar id is gone$/);
  });

  it("may not change, unless expect.changes names them", async () => {
    const module = app(`${id} if (c < 1) fs.writeFileSync(id, "device-1"); good(db, v); if (c === 1 && v === 2) fs.writeFileSync(id, "device-2");`);
    fails(await run(module, { extra: sidecar, checks: ["preservation"] }), /^sidecar id has different content$/);
    clean(await run(module, { extra: `${sidecar} expect: { changes: { id: "new format" } },`, checks: ["preservation"] }));
  });

  it("may not be lost by a crash", async () => {
    const report = await run(app(`${id} if (c < 1) fs.writeFileSync(id, "device-1");
      if (c === 1 && v === 2) { const old = fs.readFileSync(id); good(db, v); fs.unlinkSync(id); fs.writeFileSync(id, old); } else good(db, v);`), { extra: sidecar, checks: ["preservation", "crash"] });
    fails(report, /after a crash and reopen, .*sidecar id is gone/);
    assert.ok(!report.findings.some((f) => f.check === "preservation"), show(report));
  });

  it("may not be touched by an old release that refuses", async () => {
    const report = await run(`${HEAD} export function open(p, v) { const id = join(dirname(p), "id"); const db = new DatabaseSync(p);
      if (v === 1) { fs.writeFileSync(id, ver(db) > 1 ? "RESET" : "device-1"); if (ver(db) > 1) fs.writeFileSync(p + ".junk", "x"); }
      guard(db, v); good(db, v); return wrap(db); }`, { extra: sidecar, checks: ["retreat"] });
    fails(report, /changed the newer database: sidecar id has different content/);
    assert.ok(messages(report, "warn").some((m) => /left files next to the newer database: tiny\.sqlite\.junk/.test(m)), show(report));
  });
});

describe("crash points reach every way of writing", { concurrency: 4 }, () => {
  const caught = async (module: string, extra?: string) => fails(await run(module, { extra, checks: ["crash"] }), /duplicate column name|differs from an uninterrupted upgrade|conf is torn/);
  // Two ALTERs outside a transaction: only a crash between them shows the bug.
  const twoAlters = `const c = ver(db); if (c < 1) { db.exec(m1); db.exec("PRAGMA user_version = 1"); }
    if (c < 2 && v === 2) { db.exec("PRAGMA user_version = 2"); db.exec("ALTER TABLE notes ADD COLUMN a"); db.exec("ALTER TABLE notes ADD COLUMN b"); }`;

  it("a worker thread", () => caught(`${HEAD}
    import { isMainThread, Worker, workerData } from "node:worker_threads";
    if (!isMainThread) { const db = new DatabaseSync(workerData.p); bad(db, workerData.v); db.close(); }
    export async function open(p, v) {
      const before = new DatabaseSync(p); guard(before, v); before.close();
      await new Promise((ok, no) => { const w = new Worker(new URL(import.meta.url), { workerData: { p, v } }); w.on("error", no); w.on("exit", ok); });
      return wrap(new DatabaseSync(p));
    }`));

  it("a tag store", () => caught(app(`const c = ver(db); if (c < 1) { db.exec(m1); db.exec("PRAGMA user_version = 1"); }
    if (c < 2 && v === 2) { const s = db.createTagStore(); s.run\`ALTER TABLE notes ADD COLUMN pinned INTEGER\`; s.run\`PRAGMA user_version = 2\`; }`)));

  it("a connection that was closed and opened again", () => caught(app(`db.close(); db.open(); ${twoAlters}`)));

  it("a connection with the app's own authorizer, which still applies", async () => {
    await caught(app(`db.setAuthorizer(() => 0); ${twoAlters}`));
    const denied = await run(app(`good(db, v); if (v === 2) { db.setAuthorizer((action) => action === 9 ? 1 : 0); try { db.exec("DELETE FROM notes"); } catch {} }`), { checks: ["preservation", "crash"] });
    clean(denied);
  });

  it("a script that ends in an unclosed comment", () => caught(app(`const c = ver(db); if (c < 1) { db.exec(m1); db.exec("PRAGMA user_version = 1"); }
    if (c < 2 && v === 2) db.exec(m2 + "PRAGMA user_version = 2; /* the end");`)));

  it("fs.writeFileSync on a descriptor", () => caught(app(`const conf = join(dirname(p), "conf"); if (fs.existsSync(conf) && fs.readFileSync(conf, "utf8") !== "ok") { db.close(); throw new Error("conf is torn"); }
    const c = ver(db); good(db, v); if (c === 1 && v === 2) { const fd = fs.openSync(conf, "w"); fs.writeFileSync(fd, "ok"); fs.closeSync(fd); }`)));

  it("or fails when it saw no write at all", async () => {
    const report = await run(`${HEAD} import { execFileSync } from "node:child_process";
      export function open(p, v) { const db = new DatabaseSync(p); guard(db, v); const c = ver(db); db.close();
        if (c < v) execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", 'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); db.exec(process.argv[2]); db.close();', p,
          "BEGIN;" + (c < 1 ? m1 : "") + (v === 2 ? m2 : "") + "PRAGMA user_version = " + v + "; COMMIT"]);
        return wrap(new DatabaseSync(p)); }`, { checks: ["crash"] });
    fails(report, /saw no write/);
  });
});

describe("work after the database closes", { concurrency: 4 }, () => {
  const late = (work: string) => app(`const c = ver(db); good(db, v); if (c === 1 && v === 2) ${work};`);

  it("fails the upgrade when it throws", async () => {
    fails(await run(late(`setTimeout(() => { throw new Error("backfill failed"); }, 100)`), { checks: ["upgrade"] }), /release process ended early \(exit code 1\): .*backfill failed/);
  });

  it("is cut off with a warning when it never ends", async () => {
    const report = await run(late(`setInterval(() => {}, 1000)`), { checks: ["upgrade"] });
    clean(report);
    assert.ok(messages(report, "warn").some((m) => /still had work running 5 s after runtime\.close/.test(m)), show(report));
  });

  it("and a hung upgrade is reported as one, within timeoutMs", async () => {
    fails(await run(late(`await new Promise((done) => setTimeout(done, 60_000))`), { extra: "timeoutMs: 3000,", checks: ["upgrade"] }), /still running after 3 s/);
  });
});

describe("numbers that would turn a check off", () => {
  it("are refused for jobs, on the command line and in the API", async () => {
    const configPath = write(app("bad(db, v);"));
    await captureFixtures({ configPath });
    for (const jobs of ["auto", "0", "1.5"]) {
      const result = spawnSync(process.execPath, [cli, "check", "--config", configPath, "--checks", "crash", "--jobs", jobs], { encoding: "utf8" });
      assert.equal(result.status, 2, result.stdout);
      assert.match(result.stderr, /--jobs must be a whole number above 0/);
    }
    await assert.rejects(check({ configPath, jobs: NaN }), /whole number above 0/);
    await assert.rejects(mapLimit([1], NaN, async () => 1), /whole number above 0/);
  });

  it("are refused for crash settings in the config", async () => {
    for (const extra of ["crash: { maxPoints: NaN },", "crash: { sampleInTransaction: -1 },", "timeoutMs: 0,"]) {
      await assert.rejects(check({ configPath: write(app("good(db, v);"), extra) }), /must be a whole number/);
    }
  });

  it("mapLimit finishes what is running before it throws", async () => {
    let running = 0;
    await assert.rejects(mapLimit([0, 1, 2, 3], 2, async (item) => {
      running++;
      await new Promise((done) => setTimeout(done, item === 0 ? 1 : 40));
      running--;
      if (item === 0) throw new Error("first");
    }), /first/);
    assert.equal(running, 0);
  });
});

describe("probe outputs", { concurrency: 4 }, () => {
  const lost = app(`const c = ver(db); good(db, v); if (c === 1 && v === 2) db.exec("UPDATE notes SET body = 'LOST'");`);
  const config = (probe: string, more = "") => `expect: { changes: { notes: "hides the table check" } }, ${more} runtime: { ...base.runtime, probe: (h) => { const rows = h.db.prepare("SELECT id, body FROM notes").all(); ${probe} } },`;

  it("compare Maps and Sets by content", async () => {
    fails(await run(lost, { extra: config("return new Map(rows.map((r) => [r.id, r.body]));"), checks: ["preservation"] }), /probe output differs at \.Map\[0\]\[1\]: r1 read "a", r2 read "LOST"/);
    fails(await run(lost, { extra: config("return rows.map((r) => r.body);", "normalizeProbe: (rows) => new Set(rows),"), checks: ["preservation"] }), /probe output differs/);
  });

  it("must hold something to compare", async () => {
    fails(await run(lost, { extra: config("rows.length;"), checks: ["preservation"] }), /runtime\.probe returned nothing to compare/);
    fails(await run(lost, { extra: config("return { reader: new (class Reader { #rows = rows; })() };"), checks: ["preservation"] }), /returned a Reader with nothing to compare/);
  });
});

describe("crash states", { concurrency: 4 }, () => {
  it("that differ only in a subfolder are all tested", async () => {
    // The marker is written after the commit, so the database is the same with and without it.
    const report = await run(app(`const d = join(dirname(p), "state"); const busy = join(d, "busy");
      if (v === 2 && fs.existsSync(busy)) { db.close(); throw new Error("busy forever"); }
      const c = ver(db); good(db, v); if (c === 1 && v === 2) { fs.mkdirSync(d); fs.writeFileSync(busy, "1"); fs.rmSync(busy); }`), { checks: ["crash"] });
    fails(report, /busy forever/);
  });

  it("that SQLite or the file system cannot read are findings, not the end of the run", async () => {
    const garbage = await run(app(`if (ver(db) === 1 && v === 2) { db.close(); const bytes = fs.readFileSync(p); fs.writeFileSync(p, "not a database ".repeat(100)); fs.writeFileSync(p, bytes); db.open(); } good(db, v);`), { checks: ["crash"] });
    fails(garbage, /after a crash, r2 cannot open the database: error: file is not a database/);
    const locked = await run(app(`const c = ver(db); good(db, v); if (c === 1 && v === 2) { fs.chmodSync(p, 0o000); fs.chmodSync(p, 0o644); }`), { checks: ["crash"] });
    fails(locked, /after a crash, r2 cannot open the database: error: unable to open database file/);
  });

  it("only count as tested when the crash happened", async () => {
    const report = await run(app(`const mode = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).crash?.mode;
      if (mode === "record" && v === 2) for (let i = 0; i < 9; i++) db.exec("PRAGMA foreign_keys = ON"); good(db, v);`), { checks: ["crash"] });
    const missed = report.findings.filter((f) => /was not reached, so it was not tested/.test(f.message));
    assert.ok(missed.length > 0, show(report));
    assert.ok(report.stats.crashPoints < 24 - missed.length + 1, `${report.stats.crashPoints} counted`);
  });
});

describe("schemas that need the app", () => {
  it("are checked without the app's functions, with a warning", async () => {
    const report = await run(`${HEAD} export function open(p, v) { const db = new DatabaseSync(p); db.function("norm", { deterministic: true }, (s) => String(s).toLowerCase()); guard(db, v);
      if (ver(db) < 1) db.exec("BEGIN;" + m1 + "CREATE INDEX by_norm ON notes(norm(body)); PRAGMA user_version = 1; COMMIT"); good(db, v); return wrap(db); }`,
    { extra: `invariants: [{ name: "has notes", sql: "SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM notes)" }],` });
    clean(report);
    assert.ok(messages(report, "warn").some((m) => /only partly checked: .*function norm\(\)/.test(m)), show(report));
  });
});

describe("invariants", () => {
  it("fail for a new row even when an old one was fixed", async () => {
    const report = await run(`${HEAD.replace("(1, 'a'), (2, 'b'), (3, 'c')", "(1, ''), (2, 'b')")} export function open(p, v) { const db = new DatabaseSync(p); guard(db, v); const c = ver(db); good(db, v);
      if (c === 1 && v === 2) db.exec("UPDATE notes SET body = CASE body WHEN '' THEN 'fixed' ELSE '' END"); return wrap(db); }`,
    { extra: `invariants: [{ name: "no empty notes", sql: "SELECT * FROM notes WHERE body = ''" }],`, checks: ["upgrade"] });
    fails(report, /"no empty notes" newly fails for 1 rows, e\.g\. \{"id":"2".*it failed for 1 others before/);
    assert.ok(messages(report, "warn").some((m) => /already failed for 1 rows/.test(m)), "the untouched schema-2 fixture only warns");
  });
});

describe("the frozen clock", () => {
  it("covers new Date() and Date() too", async () => {
    clean(await run(app(`const c = ver(db); if (c < 1) db.exec("CREATE TABLE log (at, text)"); good(db, v);
      if (v === 2 && !db.prepare("SELECT 1 FROM log").get()) db.prepare("INSERT INTO log VALUES (?, ?)").run(new Date().toISOString(), Date() + new Date(5).getTime() + (new Date() instanceof Date));`),
    { extra: "deterministic: true,", checks: ["crash", "reopen"] }));
  });
});

describe("private databases", () => {
  const secret = "SECRET diagnosis";
  function captured(extra = ""): { configPath: string; directory: string } {
    // A file named after a note, and a probe keyed by one.
    const module = app(`const c = ver(db); if (c === 1 && v === 2) for (const { body } of db.prepare("SELECT body FROM notes").all()) { const t = join(dirname(p), body + "." + crypto.randomUUID() + ".tmp"); fs.writeFileSync(t, "x"); fs.renameSync(t, join(dirname(p), body + ".md")); } good(db, v);`);
    const configPath = write(module, `captured: [{ id: "mine", path: "./link.sqlite", release: "r1" }],
      invariants: [{ name: "the WAL row is there", sql: "SELECT 1 WHERE (SELECT count(*) FROM notes) = 1" }],
      runtime: { ...base.runtime, probe: (h, r) => Object.fromEntries(h.db.prepare("SELECT body FROM notes").all().map((n) => [n.body, r.schemaVersion])) }, ${extra}`);
    const directory = dirname(configPath);
    mkdirSync(join(directory, "real"));
    // The second row exists only in the WAL, which sits next to the real file, not next to the link.
    const db = new DatabaseSync(join(directory, "live.sqlite"));
    db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO notes (body) VALUES ('${secret}'); PRAGMA user_version = 1; PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO notes (body) VALUES ('in the WAL')`);
    for (const suffix of ["", "-wal"]) spawnSync("cp", [join(directory, `live.sqlite${suffix}`), join(directory, "real", `db.sqlite${suffix}`)]);
    db.close();
    symlinkSync("real/db.sqlite", join(directory, "link.sqlite"));
    return { configPath, directory };
  }

  it("keep data out of file names and probe keys, and are read through a link with their WAL", async () => {
    const { configPath, directory } = captured();
    await captureFixtures({ configPath });
    const report = await check({ configPath });
    const mine = report.findings.filter((f) => f.fixture === "mine");
    assert.ok(mine.some((f) => /probe output differs at \.<key [0-9a-f]{8}> \(values hidden/.test(f.message)), show(report));
    assert.ok(mine.some((f) => /files (left behind|pile up).*<file [0-9a-f]{8}>/.test(f.message)), show(report));
    assert.ok(!mine.some((f) => /invariant/.test(f.message)), show(report));
    for (const text of [JSON.stringify(report), formatReport(report), formatJUnit(report)]) assert.ok(!text.includes("SECRET"), text);
    assert.deepEqual(readdirSync(join(directory, "real")).sort(), ["db.sqlite", "db.sqlite-wal"]);
  });

  it("never stop listening for signals while copies exist, which would lose one", () => {
    const first = trackedDirectory(join(tmpdir(), "vanwinkle-first-"));
    let removed = 0;
    const onRemove = () => { removed++; };
    process.on("removeListener", onRemove);
    try {
      releasePath(trackedDirectory(join(tmpdir(), "vanwinkle-second-")));
      assert.equal(removed, 0);
    } finally {
      process.removeListener("removeListener", onRemove);
      releasePath(first);
    }
  });

  it("leave no copies behind when the run is interrupted", async () => {
    const { configPath } = captured();
    await captureFixtures({ configPath });
    const temporary = mkdtempSync(join(tmpdir(), "vanwinkle-interrupted-"));
    try {
      const child = spawn(process.execPath, ["--no-warnings", cli, "check", "--config", configPath], { env: { ...process.env, TMPDIR: temporary }, stdio: "ignore" });
      const ended = new Promise((done) => child.on("close", (code) => done(code)));
      while (!readdirSync(temporary).some((name) => name.startsWith("vanwinkle-mine-")) && child.exitCode === null) await new Promise((done) => setTimeout(done, 10));
      child.kill("SIGTERM");
      assert.equal(await ended, 143);
      assert.deepEqual(readdirSync(temporary), []);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
});

describe("reports", () => {
  it("do not show checks that had no database as passed", async () => {
    const report = await run(app(`if (v === 2 && ver(db) > 0) throw new Error("boom"); good(db, v);`));
    const xml = formatJUnit(report);
    assert.match(xml, /classname="vanwinkle\.retreat" name="target">\n\s+<skipped/);
    assert.match(xml, /classname="vanwinkle\.crash" name="schema-1">\n\s+<skipped/);
    assert.match(xml, /classname="vanwinkle\.upgrade" name="schema-1">\n\s+<failure/);
    assert.match(formatReport(report), /checks not run/);
  });
});

describe("captures", () => {
  it("keep the fixtures that worked when a later one fails", async () => {
    const configPath = write(app("good(db, v);"), `sidecars: ["id"], runtime: { ...base.runtime, seed: (h, r) => { if (r.schemaVersion === 2 && !process.env.SEED_FIXED) throw new Error("seed bug"); h.seed(); } },`);
    await assert.rejects(captureFixtures({ configPath }), /seed bug/);
    process.env.SEED_FIXED = "1";
    try {
      assert.deepEqual((await captureFixtures({ configPath })).fixtures.map((f) => f.id), ["schema-1", "schema-2"]);
    } finally {
      delete process.env.SEED_FIXED;
    }
  });

  it("work from read-only fixture files", async () => {
    const configPath = write(app("good(db, v);"));
    const { fixtures } = await captureFixtures({ configPath });
    for (const { file } of fixtures) chmodSync(join(dirname(configPath), "fixtures", file), 0o444);
    clean(await check({ configPath }));
  });
});
