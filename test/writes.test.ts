import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { recorderLibrary, recorderRejected, recordingEnvironment, Replay, Unrecorded } from "../src/crash/writes.ts";
import { Scratch } from "../src/files.ts";
import { execute } from "../src/runtime/command.ts";
import { captureFixtures, check, formatReport } from "../src/index.ts";
import { messages, show } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-writes-"));
const scratch = new Scratch();
let library: string;
before(async () => { library = await recorderLibrary(join(root, "cache")); });
after(() => { scratch.dispose(); rmSync(root, { recursive: true, force: true }); });

/** Runs a program on a directory with a file `a` and `d/in`. Making the replay checks it against what the program left. */
async function record(argv: readonly string[], database = "db"): Promise<{ replay: Replay; labels: string[] }> {
  const start = scratch.directory("start");
  writeFileSync(join(start, "a"), "alpha");
  mkdirSync(join(start, "d"));
  writeFileSync(join(start, "d/in"), "inner");
  const directory = scratch.copy(start);
  const trace = join(scratch.directory("trace"), "trace");
  const run = await execute(argv, directory, recordingEnvironment({ library, trace }, directory, process.env), 60_000);
  assert.equal(run.code, 0, run.stderr);
  const replay = new Replay(scratch, database, trace, start, directory);
  after(() => replay.close());
  return { replay, labels: replay.events.map((event) => event.label) };
}

const python = (code: string) => ["python3", "-c", `import os, shutil, sqlite3, subprocess, sys, tempfile\n${code}`];
const node = (code: string) => [process.execPath, "-e", `const fs = require("fs"); ${code}`];

describe("the write recorder", () => {
  const programs: Record<string, readonly string[]> = {
    "whole files, appends and modes": python("open('n','w').write('x'*100000)\nopen('a','ab').write(b'zz'); os.rename('a','b'); os.chmod('b', 0o400)"),
    "writes in several pieces": python("f = os.open('a', os.O_RDWR); os.writev(f, [b'x', b'yz']); os.pwritev(f, [b'1', b'23'], 9)\nif hasattr(os, 'RWF_APPEND'): os.pwritev(f, [b'end'], 0, os.RWF_APPEND)"),
    "copies and deleted trees": python("shutil.copy2('a','c'); shutil.copytree('d','e'); shutil.rmtree('d')"),
    "hard and symbolic links": python("os.link('a','h'); open('h','r+b').write(b'QQ'); os.symlink('a','s'); os.symlink(os.path.abspath('a'),'t'); open('t','ab').write(b'!')"),
    "temporary file, then replace": python("f = tempfile.NamedTemporaryFile(dir='.', delete=False); f.write(b'new'); f.close(); os.replace(f.name, 'a')"),
    "files moved in and out": python("t = tempfile.mkdtemp(); open(t+'/x','w').write('outside'); os.rename(t+'/x','x'); os.rename('a',t+'/a'); os.truncate('x',3); shutil.rmtree(t)"),
    "writes to a file that was deleted and made again": python("f = open('a','r+b',0); os.unlink('a'); f.write(b'gone'); open('a','w').write('again'); f.write(b'gone')"),
    "renamed directories": python("os.rename('d','D2'); open('D2/in','a').write('more'); os.mkdir('m')"),
    "child processes, and every descriptor closed": python("subprocess.run([sys.executable,'-c','open(\"kid\",\"w\").write(\"k\")'], check=True); os.closerange(3, 256)\nfiles = [open('f%d' % i,'w') for i in range(230)]\nfor f in files: f.write('data')"),
    "SQLite's backup and VACUUM INTO": python("d = sqlite3.connect('db'); d.execute('create table t(a)'); d.execute('insert into t values(1)'); d.commit(); b = sqlite3.connect('db2'); d.backup(b); d.execute(\"vacuum into 'db3'\")"),
    "Node's file functions": node("fs.writeFileSync('n','hello'); fs.copyFileSync('a','c'); fs.cpSync('d','e',{recursive:true}); fs.appendFileSync('c','x'); fs.rmSync('d',{recursive:true})"),
    "Node's streams and promises": node("fs.createWriteStream('s').end('q'.repeat(300000)); fs.promises.writeFile('p','x').then(() => fs.promises.copyFile('p','q'))"),
  };
  for (const [name, argv] of Object.entries(programs)) {
    it(`sees ${name}`, async () => { assert.ok((await record(argv)).labels.length > 0); });
  }

  it("sees C's buffered output", async () => {
    const source = join(root, "stdio.c");
    writeFileSync(source, `#include <stdio.h>
int main(void) {
  FILE *f = fopen("c", "w");
  for (int i = 0; i < 9000; i++) fprintf(f, "%d ", i);
  fflush(f); fseek(f, 0, SEEK_SET); fputs("HEAD", f); fclose(f);
  f = fopen("a", "a"); fputs("tail", f); fclose(f);
  return remove("d/in") || remove("d");
}`);
    execFileSync("cc", ["-o", join(root, "stdio"), source]);
    const { labels } = await record([join(root, "stdio")]);
    assert.deepEqual(labels.slice(-2), ["after deleting /d/in", "after deleting /d"]);
  });

  it("rebuilds what a crash after each write leaves", async () => {
    const { replay, labels } = await record(python("f = open('n','wb',0); f.write(b'one'); f.write(b'two'); f.close(); os.rename('n','a')"));
    assert.deepEqual(labels, ["after creating /n", "after writing 3 bytes at 0 to /n", "after writing 3 bytes at 3 to /n", "after renaming /n → /a"]);
    const states = replay.events.map((event) => replay.stateAt(event, "state"));
    assert.deepEqual(states.slice(0, 3).map((state) => readFileSync(join(state, "n"), "utf8")), ["", "one", "onetwo"]);
    assert.deepEqual(states.map((state) => readFileSync(join(state, "a"), "utf8")), ["alpha", "alpha", "alpha", "onetwo"]);
  });

  it("has a certain crash point after every commit in the WAL", async () => {
    const { replay } = await record(python(`d = sqlite3.connect('db', isolation_level=None)
d.execute('pragma journal_mode=wal'); d.execute('pragma synchronous=normal'); d.execute('pragma wal_autocheckpoint=0')
d.execute('create table t(a)')
for i in range(5):
  d.execute('begin'); d.executemany('insert into t values(?)', [('x' * 3000,)] * 10); d.execute('commit')
os._exit(0)`));
    const rows = new Set<number>();
    for (const event of replay.events) {
      const state = replay.stateAt(event, "state");
      if (event.inTransaction || !event.label.endsWith("/db-wal")) continue;
      const db = new DatabaseSync(join(state, "db"));
      try { rows.add(db.prepare("SELECT count(*) AS n FROM t").get()!.n as number); } catch { rows.add(-1); } finally { db.close(); }
    }
    for (const expected of [0, 10, 20, 30, 40, 50]) assert.ok(rows.has(expected), `${expected} rows in ${[...rows]}`);
  });

  it("notices writes it could not see", async () => {
    await assert.rejects(record(python("subprocess.run([sys.executable, '-c', 'open(\"n\",\"w\").write(\"x\")'], env={}, check=True)")),
      (error: Unrecorded) => error instanceof Unrecorded && error.file === "n");
    await assert.rejects(record(python("import mmap\nf = open('a','r+b'); m = mmap.mmap(f.fileno(), 0); m[0:1] = b'X'; m.flush()")),
      (error: Unrecorded) => error instanceof Unrecorded && error.file === "a");
  });

  it("works from a cache whose path has a space and a colon, which preloading cannot name", async () => {
    const copy = join(root, "a cache: here");
    const usual = library;
    library = await recorderLibrary(copy);
    try {
      assert.deepEqual((await record(python("os.unlink('a')"))).labels, ["after deleting /a"]);
    } finally {
      library = usual;
    }
  });

  it("does not blame the app when a program cannot load the recorder", { skip: process.platform !== "darwin" }, () => {
    const recording = { library: "/cache/recorder/abc.dylib", trace: "" };
    assert.ok(recorderRejected(recording, "dyld[1]: terminating because inserted dylib '/cache/recorder/abc.dylib' could not be loaded: tried: ..."));
    assert.ok(!recorderRejected(recording, "Error: plugin.so could not be loaded"));
  });

  it("says why it cannot be compiled", async () => {
    const { CC } = process.env;
    try {
      process.env.CC = "no-such-compiler";
      await assert.rejects(recorderLibrary(join(root, "other")), /needs a C compiler, and there is no no-such-compiler/);
      process.env.CC = "false";
      await assert.rejects(recorderLibrary(join(root, "other")), /recording what a release writes failed/);
    } finally {
      if (CC === undefined) delete process.env.CC;
      else process.env.CC = CC;
    }
  });
});

// Upgrades from schema 1 to 2 in Python. BUG picks how the upgrade is unsafe to interrupt.
const APP = `import os, shutil, sqlite3, sys, time
path, supported, bug = sys.argv[1], int(sys.argv[2]), os.environ.get("BUG", "")
db = sqlite3.connect(path, isolation_level=None)
if os.environ.get("WAL"): db.execute("PRAGMA journal_mode = WAL")
found = db.execute("PRAGMA user_version").fetchone()[0]
if found > supported: sys.exit(64)
if found < 1:
    db.executescript("BEGIN; CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL); PRAGMA user_version = 1; COMMIT;")
    if len(sys.argv) > 3: db.executemany("INSERT INTO notes (body) VALUES (?)", [("note %d " % i * 200,) for i in range(40)])
if found < 2 and supported >= 2:
    if bug == "litter" and found: shutil.copyfile(path, "%s.%d.bak" % (path, time.time_ns()))
    if bug != "autocommit": db.execute("BEGIN")
    db.execute("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
    db.execute("UPDATE notes SET pinned = 1 WHERE id % 2 = 0")
    if bug == "two-commits": db.execute("COMMIT"); db.execute("BEGIN")
    db.execute("PRAGMA user_version = 2")
    if bug != "autocommit": db.execute("COMMIT")
db.close()
`;

async function run(env: Record<string, string>, options: { open?: string; checks?: ["crash"]; config?: string } = {}) {
  const directory = mkdtempSync(join(root, "app-"));
  writeFileSync(join(directory, "app.py"), APP);
  const configPath = join(directory, "vanwinkle.config.mjs");
  writeFileSync(configPath, `export default {
  subject: "py", database: "notes.sqlite", fixtures: { dir: "./fixtures" }, cacheDir: ${JSON.stringify(join(root, "cache"))},
  releases: [{ id: "r1", schemaVersion: 1 }, { id: "r2", schemaVersion: 2 }],
  runtime: { command: { open: ${options.open ?? `["python3", "{config}/app.py", "{db}", "{version}"]`}, seed: ["python3", "-c", "import sqlite3, sys; d = sqlite3.connect(sys.argv[1]); d.executemany('INSERT INTO notes (body) VALUES (?)', [('note %d ' % i * 200,) for i in range(40)]); d.commit(); d.close()", "{db}"], env: ${JSON.stringify(env)} } },
  ${options.config ?? ""}
};
`);
  await captureFixtures({ configPath });
  return check({ configPath, checks: options.checks });
}

describe("crashing commands", () => {
  for (const env of [{}, { WAL: "1" }] as Record<string, string>[]) {
    it(`passes a safe upgrade${env.WAL ? " in WAL mode" : ""}, crashed at many points`, async () => {
      const report = await run(env);
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual(report.untested, []);
      assert.ok(report.stats.distinctCrashStates >= 5, show(report));
    });

    for (const bug of ["autocommit", "two-commits"]) {
      it(`catches an upgrade that cannot be interrupted: ${bug}${env.WAL ? " in WAL mode" : ""}`, async () => {
        const report = await run({ ...env, BUG: bug }, { checks: ["crash"] });
        assert.ok(messages(report).some((m) => /after a crash, r2 cannot open the database.*duplicate column name: pinned/.test(m)), show(report));
      });
    }
  }

  it("catches backups that pile up", async () => {
    const report = await run({ BUG: "litter" }, { checks: ["crash"] });
    assert.ok(report.findings.some((finding) => /files left behind after recovery|files pile up/.test(finding.message)), show(report));
  });

  it("does not pass what it could not record", async () => {
    const open = `["python3", "-c", "import subprocess, sys; sys.exit(subprocess.run([sys.executable] + sys.argv[1:], env={}).returncode)", "{config}/app.py", "{db}", "{version}"]`;
    const all = await run({}, { open });
    assert.deepEqual(all.findings, [], show(all));
    assert.deepEqual(all.untested.map((entry) => `${entry.check}/${entry.fixture}`), ["crash/schema-1"], show(all));
    assert.match(formatReport(all), /not run: vanwinkle did not see everything it wrote, starting with notes\.sqlite/);
    const named = await run({}, { open, checks: ["crash"] });
    assert.match(messages(named).join(), /the crash check could not run: vanwinkle did not see everything/);
  });
});
