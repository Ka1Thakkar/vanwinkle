import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { firstRefused, recorderLibrary, recordingEnvironment } from "../src/crash/writes.ts";
import { Scratch } from "../src/files.ts";
import { captureFixtures, check, type CheckName } from "../src/index.ts";
import { execute } from "../src/runtime/command.ts";
import { app, cleanUp, messages, run as tiny, show } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-full-"));
const scratch = new Scratch();
let library: string;
before(async () => { library = await recorderLibrary(join(root, "cache")); });
after(() => { cleanUp(); scratch.dispose(); rmSync(root, { recursive: true, force: true }); });

/** Runs a program in a directory with a file `a` ("alpha") on a disk with room for this many writes that need it. */
async function fill(code: string, room = 0) {
  const directory = scratch.directory("start");
  writeFileSync(join(directory, "a"), "alpha");
  const trace = join(scratch.directory("trace"), "trace");
  const program = `import errno, os, shutil
def full(call):
  try: call()
  except OSError as error:
    assert error.errno == errno.ENOSPC, error
    return
  raise SystemExit("it had room")
w = os.open("n", os.O_RDWR | os.O_CREAT)
${code}`;
  const run = await execute(["python3", "-c", program], directory, recordingEnvironment({ library, trace, room }, directory, process.env), 60_000);
  assert.equal(run.code, 0, run.stderr);
  return { directory, refused: firstRefused(trace, room), read: (name: string) => readFileSync(join(directory, name), "utf8") };
}

describe("a full disk", () => {
  it("refuses writes past the end of a file, and only those", async () => {
    const { read, refused } = await fill(`full(lambda: os.write(w, b"new"))
full(lambda: os.pwrite(w, b"new", 0))
full(lambda: os.writev(w, [b"n", b"ew"]))
full(lambda: os.pwritev(w, [b"n", b"ew"], 0))
a = os.open("a", os.O_RDWR)
os.write(a, b"ALPHA")
full(lambda: os.write(a, b"!"))
os.pwrite(a, b"a", 4)
full(lambda: os.pwrite(a, b"a!", 4))
full(lambda: os.write(os.open("a", os.O_WRONLY | os.O_APPEND), b"!"))
os.write(w, b"")
os.truncate("a", 4)`);
    assert.equal(read("a"), "ALPH");
    assert.equal(read("n"), "");
    assert.equal(refused?.label, "no room for writing 3 bytes at 0 to /n");
  });

  it("stays full from the write it is told", async () => {
    const { read, refused } = await fill(`os.write(w, b"one"); os.write(w, b"two")
full(lambda: os.write(w, b"three"))
full(lambda: os.write(os.open("m", os.O_WRONLY | os.O_CREAT), b"x"))`, 2);
    assert.equal(read("n"), "onetwo");
    assert.equal(refused?.index, 2);
    assert.equal(refused?.label, "no room for writing 5 bytes at 6 to /n");
  });

  it("counts the writes of every process", async () => {
    const { read } = await fill(`import subprocess, sys
os.write(w, b"one")
subprocess.run([sys.executable, "-c", "import os; os.write(os.open('n', os.O_WRONLY | os.O_APPEND), b'two')"], check=True)
full(lambda: os.write(w, b"three"))`, 2);
    assert.equal(read("n"), "onetwo");
  });

  it("refuses copies", async () => {
    const { directory } = await fill(`full(lambda: shutil.copyfile("a", "b"))
a = os.open("a", os.O_RDONLY)
if hasattr(os, "copy_file_range"): full(lambda: os.copy_file_range(a, w, 1 << 30))
if hasattr(os, "posix_fallocate"): full(lambda: os.posix_fallocate(w, 0, 10))`);
    assert.equal(statSync(join(directory, "n")).size, 0);
  });

  it("refuses Node's copies and writes", async () => {
    const directory = scratch.directory("start");
    writeFileSync(join(directory, "a"), "alpha");
    const trace = join(scratch.directory("trace"), "trace");
    const run = await execute([process.execPath, "-e", `const fs = require("fs"), assert = require("assert");
for (const call of [() => fs.copyFileSync("a", "b"), () => fs.writeFileSync("c", "x"), () => fs.appendFileSync("a", "x")]) assert.throws(call, { code: "ENOSPC" });`],
      directory, recordingEnvironment({ library, trace, room: 0 }, directory, process.env), 60_000);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(readFileSync(join(directory, "a"), "utf8"), "alpha");
  });

  it("does not count writes elsewhere", async () => {
    const { refused } = await fill(`import tempfile
with tempfile.TemporaryFile() as f: f.write(b"x"); f.flush()`);
    assert.equal(refused, undefined);
  });
});

// Upgrades from schema 1 to 2 in Python. BUG picks what goes wrong when the disk is full.
const APP = `import glob, os, shutil, sqlite3, sys, uuid
path, supported, bug = sys.argv[1], int(sys.argv[2]), os.environ.get("BUG", "")
def connect():
    db = sqlite3.connect(path, isolation_level=None)
    if os.environ.get("MODE"): db.execute("PRAGMA journal_mode = " + os.environ["MODE"])
    return db
if bug == "in-place" and supported == 2 and os.path.exists(path):
    data = open(path, "rb").read()
    with open(path, "wb") as f: f.write(data)
if supported == 2 and os.path.exists(path) and bug.startswith("backup"):
    if bug == "backup-swept":
        for old in glob.glob(path + ".*.tmp"): os.unlink(old)
    copy = path + "." + str(uuid.uuid4()) + ".tmp"
    with open(path, "rb") as f, open(copy, "wb") as t: t.write(f.read())
    os.unlink(copy)
db = connect()
found = db.execute("PRAGMA user_version").fetchone()[0]
if found > supported: sys.exit(64)
if found < supported:
    def migrate():
        if bug != "autocommit": db.execute("BEGIN")
        if found < 1: db.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
        if supported >= 2:
            db.execute("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
            db.execute("CREATE TABLE copy AS SELECT * FROM notes")
        db.execute("PRAGMA user_version = %d" % supported)
        if bug != "autocommit": db.execute("COMMIT")
    try: migrate()
    except sqlite3.OperationalError:
        if bug != "swallow" or supported < 2: raise
        if db.in_transaction: db.execute("ROLLBACK")
db.close()
if bug == "mmap":
    import mmap
    with open(path + ".map", "w+b") as f:
        f.truncate(10); m = mmap.mmap(f.fileno(), 0); m[0:1] = b"x"; m.flush()
`;

async function run(env: Record<string, string>, options: { checks?: CheckName[]; config?: string } = {}) {
  const directory = mkdtempSync(join(root, "app-"));
  writeFileSync(join(directory, "app.py"), APP);
  const configPath = join(directory, "vanwinkle.config.mjs");
  writeFileSync(configPath, `export default {
  subject: "py", database: "notes.sqlite", fixtures: { dir: "./fixtures" }, cacheDir: ${JSON.stringify(join(root, "cache"))},
  releases: [{ id: "r1", schemaVersion: 1 }, { id: "r2", schemaVersion: 2 }],
  runtime: { command: { open: ["python3", "{config}/app.py", "{db}", "{version}"], seed: ["python3", "-c", "import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.executemany('INSERT INTO notes (body) VALUES (?)', [('note %d ' % i * 200,) for i in range(40)]); d.commit(); d.close()", "{db}"], env: ${JSON.stringify(env)} } },
  ${options.config ?? ""}
};
`);
  await captureFixtures({ configPath });
  return { configPath, report: await check({ configPath, checks: options.checks ?? ["disk-full"] }) };
}

describe("the disk-full check", () => {
  for (const MODE of ["delete", "truncate", "persist", "wal"]) {
    it(`passes an upgrade in a transaction with journal_mode ${MODE}`, async () => {
      const { report } = await run({ MODE });
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual(report.untested, []);
      assert.ok(report.stats.crashPoints >= 3, JSON.stringify(report.stats));
    });
  }

  it("catches an upgrade that cannot go on where it stopped, and explain finds it again", async () => {
    const { configPath, report } = await run({ BUG: "autocommit" });
    const finding = report.findings.find(({ message }) => /^after the disk filled up, r2 cannot open the database: .*duplicate column/.test(message));
    assert.ok(finding, show(report));
    assert.match(finding.point!.label, /^no room for writing \d+ bytes at \d+ to \/notes\.sqlite/);
    const again = await check({ configPath, only: { check: "disk-full", fixture: "schema-1", point: finding.point!.index } });
    assert.ok(again.findings.some(({ id }) => id === finding.id), show(again));
  });

  it("catches an upgrade that says it worked", async () => {
    const { report } = await run({ BUG: "swallow" });
    assert.ok(messages(report).some((message) => /^the disk filled up, but r2 reported no error, and the upgrade is not complete: /.test(message)), show(report));
  });

  it("catches a database that is emptied before it is written again", async () => {
    const { report } = await run({ BUG: "in-place" });
    assert.ok(messages(report).some((message) => /after the disk filled up/.test(message)), show(report));
  });

  it("catches files that pile up with each try", async () => {
    const { report } = await run({ BUG: "backup" });
    assert.ok(messages(report).some((message) => /files pile up: 1 left behind after one full disk here and recovery, 2 after two/.test(message)), show(report));
    const { report: swept } = await run({ BUG: "backup-swept" });
    assert.deepEqual(swept.findings, [], show(swept));
  });

  it("runs with the node runtime too", async () => {
    const config = (upgrade: string) => tiny(
      app(`if (v === 1) good(db, v); else if (ver(db) < 2) { ${upgrade} }`),
      { checks: ["disk-full"], extra: `cacheDir: ${JSON.stringify(join(root, "cache"))}` },
    );
    const safe = await config(`db.exec("BEGIN"); if (ver(db) < 1) db.exec(m1); db.exec(m2); db.exec("PRAGMA user_version = 2; COMMIT");`);
    assert.deepEqual(safe.findings, [], show(safe));
    assert.ok(safe.stats.crashPoints > 0);
    const unsafe = await config(`if (ver(db) < 1) db.exec(m1); db.exec(m2); db.exec("PRAGMA user_version = 2");`);
    assert.ok(messages(unsafe).some((message) => message.startsWith("after the disk filled up")), show(unsafe));
  });

  it("does not pass what it could not record", async () => {
    const { report } = await run({ BUG: "mmap" });
    assert.match(messages(report).join(), /the disk-full check could not run: vanwinkle did not see everything/);
  });

  it("runs only when it is asked for", async () => {
    const { configPath } = await run({});
    assert.ok(!(await check({ configPath })).checks.includes("disk-full"));
    const { configPath: on } = await run({}, { config: "crash: { diskFull: true }" });
    assert.ok((await check({ configPath: on })).checks.includes("disk-full"));
  });
});
