import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { PowerLoss } from "../src/crash/power.ts";
import { recorderLibrary, recordingEnvironment } from "../src/crash/writes.ts";
import { Scratch } from "../src/files.ts";
import { captureFixtures, check, type CheckName } from "../src/index.ts";
import { execute } from "../src/runtime/command.ts";
import { app, cleanUp, messages, run as tiny, show } from "./subject/tiny.ts";

const root = mkdtempSync(join(tmpdir(), "vanwinkle-power-"));
const scratch = new Scratch();
let library: string;
before(async () => { library = await recorderLibrary(join(root, "cache")); });
after(() => { cleanUp(); scratch.dispose(); rmSync(root, { recursive: true, force: true }); });

/** Every state losing power can leave of a directory with files `a` and `b`: its files' contents, by label. */
async function states(code: string, names = ["a", "b", "n"]): Promise<Map<string, string>> {
  const start = scratch.directory("start");
  writeFileSync(join(start, "a"), "alpha");
  writeFileSync(join(start, "b"), "beta");
  mkdirSync(join(start, "d"));
  const directory = scratch.copy(start);
  const trace = join(scratch.directory("trace"), "trace");
  const program = `import os, shutil
def sync(path):
  f = os.open(path, os.O_RDONLY); os.fsync(f); os.close(f)
def put(path, *parts, flags=os.O_TRUNC):
  f = os.open(path, os.O_WRONLY | os.O_CREAT | flags)
  for part in parts: os.write(f, part)
  return f
${code}`;
  const run = await execute(["python3", "-c", program], directory, recordingEnvironment({ library, trace }, directory, process.env), 60_000);
  assert.equal(run.code, 0, run.stderr);
  const power = new PowerLoss(scratch, "db", trace, start, directory);
  try {
    return new Map(power.events.map((event) => {
      const state = power.stateAt(event, "state");
      return [event.label, names.map((name) => existsSync(join(state, name)) ? `${name}=${readFileSync(join(state, name), "utf8")}` : "").filter(Boolean).join(" ")];
    }));
  } finally {
    power.close();
  }
}

describe("what losing power leaves", () => {
  it("whole files, when each step is synced", async () => {
    const all = await states("f = put('n', b'new'); os.fsync(f); sync('.'); os.rename('n', 'a'); sync('.')");
    assert.deepEqual(new Set(all.values()), new Set(["a=alpha b=beta", "a=alpha b=beta n=", "a=alpha b=beta n=new"]), [...all].join("\n"));
  });

  it("an empty file under the new name, when it is renamed before it is synced", async () => {
    const all = await states("put('n', b'new'); os.rename('n', 'a')");
    assert.equal(all.get("losing power after renaming /n → /a, with no unsynced data on disk"), "a= b=beta");
    assert.ok([...all.values()].includes("a=alpha b=beta"));
  });

  it("the old name, when the directory is never synced", async () => {
    const all = await states("f = put('n', b'new'); os.fsync(f); os.rename('n', 'a')");
    assert.ok(![...all.values()].some((state) => state.startsWith("a= ")), [...all].join("\n"));
    assert.ok([...all.values()].includes("a=alpha b=beta"));
  });

  it("writes to two files in either order", async () => {
    const all = await states("put('a', b'A', flags=0); put('b', b'B', flags=0)");
    assert.deepEqual(new Set(all.values()), new Set(["a=alpha b=beta", "a=Alpha b=beta", "a=alpha b=Beta"]));
  });

  it("half of the writes to one file", async () => {
    const all = await states("put('n', b'1', b'2', b'3', b'4')");
    assert.ok([...all.values()].includes("a=alpha b=beta n=12"));
    assert.ok([...all.values()].includes("a=alpha b=beta n=\0\0" + "34"));
  });

  it("names in the order they changed", async () => {
    const all = await states("f = put('n', b'x'); os.fsync(f); os.unlink('a'); os.unlink('b')");
    assert.ok(![...all.values()].some((state) => !state.includes("b=beta") && state.includes("a=alpha")), [...all].join("\n"));
  });

  it("a file cut short only with the names that changed before", async () => {
    const all = await states("os.unlink('b'); os.truncate('a', 2)");
    assert.deepEqual(new Set(all.values()), new Set(["a=alpha b=beta", "a=alpha"]), [...all].join("\n"));
    const before = await states("os.truncate('a', 2); os.unlink('b')");
    assert.ok([...before.values()].includes("a=al b=beta"), [...before].join("\n"));
  });

  it("a database that opens, when VACUUM shrinks it", async () => {
    const start = scratch.directory("start");
    const python = async (code: string, directory: string, env = process.env) => {
      const run = await execute(["python3", "-c", `import sqlite3\ndb = sqlite3.connect('db', isolation_level=None)\n${code}`], directory, env, 60_000);
      assert.equal(run.code, 0, run.stderr);
      return run.stdout;
    };
    // The table to drop comes first, so that VACUUM moves the pages at the end, which hold data.
    await python("db.execute('CREATE TABLE a (x)'); db.execute('CREATE TABLE b (x)'); db.executemany('INSERT INTO a VALUES (?)', [('a' * 3000,)] * 9); db.executemany('INSERT INTO b VALUES (?)', [('b' * 3000,)] * 9)", start);
    const directory = scratch.copy(start);
    const trace = join(scratch.directory("trace"), "trace");
    await python("db.execute('DROP TABLE a'); db.execute('VACUUM')", directory, recordingEnvironment({ library, trace }, directory, process.env));
    const power = new PowerLoss(scratch, "db", trace, start, directory);
    try {
      for (const event of power.events) {
        const found = await python("print(db.execute('PRAGMA integrity_check').fetchone()[0], db.execute('SELECT count(*) FROM b').fetchone()[0])", power.stateAt(event, "state"));
        assert.equal(found.trim(), "ok 9", event.label);
      }
    } finally {
      power.close();
    }
  });

  it("labels whose file names can be hidden", async () => {
    const trace = join(scratch.directory("trace"), "trace");
    const start = scratch.directory("start");
    const directory = scratch.copy(start);
    await execute(["python3", "-c", "open('secret', 'w').write('x')"], directory, recordingEnvironment({ library, trace }, directory, process.env), 60_000);
    const power = new PowerLoss(scratch, "db", trace, start, directory);
    power.close();
    for (const event of power.events) assert.ok(!event.label.includes("secret") || event.files!.includes("/secret"), event.label);
  });

  it("nothing of a write through a descriptor opened with O_SYNC", async () => {
    const all = await states("put('a', b'A', flags=os.O_SYNC)");
    assert.equal(all.size, 0, [...all].join("\n"));
  });

  it("links, directories and files moved in", async () => {
    const all = await states(`import tempfile
os.mkdir('m'); put('m/x', b'x'); os.link('a', 'h'); os.symlink(os.path.abspath('a'), 's'); os.rename('m', 'M'); shutil.rmtree('d')
t = tempfile.mkdtemp(); f = put(t + '/o', b'outside'); os.rename(t + '/o', 'n'); os.rmdir(t)`, ["n", "M/x", "h", "s"]);
    assert.ok([...all.values()].includes("n=outside M/x= h=alpha s=alpha"), [...all].join("\n"));
    assert.ok([...all.values()].includes(""));
  });
});

// Upgrades from schema 1 to 2 in Python. BUG picks what is not safe when the power goes.
const APP = `import os, shutil, sqlite3, sys
path, supported, bug = sys.argv[1], int(sys.argv[2]), os.environ.get("BUG", "")
def sync(name):
    f = os.open(name, os.O_RDONLY); os.fsync(f); os.close(f)
def migrate(name):
    db = sqlite3.connect(name, isolation_level=None)
    if os.environ.get("MODE"): db.execute("PRAGMA journal_mode = " + os.environ["MODE"])
    db.execute("PRAGMA synchronous = " + ("OFF" if bug == "off" else os.environ.get("SYNC", "FULL")))
    found = db.execute("PRAGMA user_version").fetchone()[0]
    if found > supported: sys.exit(64)
    if found < supported:
        db.execute("BEGIN")
        if found < 1: db.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
        if supported >= 2:
            db.execute("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
            db.execute("UPDATE notes SET pinned = 1 WHERE id % 2 = 0")
        db.execute("PRAGMA user_version = %d" % supported)
        db.execute("COMMIT")
    db.close()
if bug.startswith("rename") and supported == 2 and os.path.exists(path):
    shutil.copyfile(path, path + ".new")
    migrate(path + ".new")
    # SQLite syncs the copy when it migrates it, but not when it is up to date already.
    if bug == "rename-synced": sync(path + ".new")
    os.rename(path + ".new", path)
else: migrate(path)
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
  return { configPath, report: await check({ configPath, checks: options.checks }) };
}

describe("the power-loss check", () => {
  for (const env of [{ MODE: "delete" }, { MODE: "truncate" }, { MODE: "persist" }, { MODE: "wal" }, { MODE: "wal", SYNC: "NORMAL" }, { MODE: "delete", SYNC: "EXTRA" }] as Record<string, string>[]) {
    it(`passes SQLite with journal_mode ${env.MODE}, synchronous ${env.SYNC ?? "FULL"}`, async () => {
      const { report } = await run(env, { checks: ["power-loss"] });
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual(report.untested, []);
      assert.ok(report.stats.distinctCrashStates >= 3, JSON.stringify(report.stats));
    });
  }

  it("catches synchronous = OFF, which killing the process does not", async () => {
    const { configPath, report } = await run({ BUG: "off" }, { checks: ["crash", "power-loss"] });
    assert.deepEqual([...new Set(report.findings.filter((finding) => finding.severity === "fail").map((finding) => finding.check))], ["power-loss"], show(report));
    assert.ok(messages(report).some((message) => message.startsWith("after losing power")), show(report));
    const { id } = report.findings.find((finding) => finding.severity === "fail")!;
    const again = await check({ configPath, only: { check: "power-loss", fixture: "schema-1", point: Number(id.split("/").at(-1)) } });
    assert.ok(again.findings.some((finding) => finding.id === id), show(again));
  });

  it("catches a database renamed into place before it is synced", async () => {
    const { report } = await run({ BUG: "rename" }, { checks: ["power-loss"] });
    assert.ok(messages(report).some((message) => /after losing power and reopen, .*notes: 40 rows → 0/.test(message)), show(report));
    const { report: safe } = await run({ BUG: "rename-synced" }, { checks: ["power-loss"] });
    assert.deepEqual(messages(safe), [], show(safe));
  });

  it("runs with the node runtime too", async () => {
    const config = (synchronous: string) => tiny(
      app(`db.exec("PRAGMA synchronous = ${synchronous}"); if (v === 1) good(db, v); else if (ver(db) < 2) { db.exec("BEGIN"); if (ver(db) < 1) db.exec(m1); db.exec(m2); db.exec("UPDATE notes SET pinned = 1 WHERE id % 2 = 0; PRAGMA user_version = 2; COMMIT"); }`),
      // Enough rows for the upgrade to change more than one page.
      { checks: ["power-loss"], extra: `cacheDir: ${JSON.stringify(join(root, "cache"))}, runtime: { ...base.runtime, seed: ({ db }) => { for (let i = 0; i < 60; i++) db.prepare("INSERT INTO notes (body) VALUES (?)").run("note ".repeat(200)); } }` },
    );
    const safe = await config("FULL");
    assert.deepEqual(safe.findings, [], show(safe));
    assert.ok(safe.stats.distinctCrashStates >= 3);
    const off = await config("OFF");
    assert.ok(messages(off).length > 0, show(off));
  });

  it("does not pass what it could not record", async () => {
    const { report } = await run({ BUG: "mmap" }, { checks: ["power-loss"] });
    assert.match(messages(report).join(), /the power-loss check could not run: vanwinkle did not see everything/);
  });

  it("runs only when it is asked for", async () => {
    assert.ok(!(await run({})).report.checks.includes("power-loss"));
    assert.ok((await run({}, { config: "crash: { powerLoss: true }" })).report.checks.includes("power-loss"));
  });
});
