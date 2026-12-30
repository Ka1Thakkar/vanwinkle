import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { captureFixtures, check, formatJUnit, formatReport, type CheckReport } from "../src/index.ts";
import { loadConfig, prepareRelease } from "../src/config.ts";
import { execute } from "../src/runtime/command.ts";
import { messages, show } from "./subject/tiny.ts";

// A notes app in Python, to show that nothing here depends on JavaScript.
// BUG switches one bug on in the upgrade to schema 2.
const APP = `import json, os, sqlite3, subprocess, sys, time
op, path, supported = sys.argv[1], sys.argv[2], int(sys.argv[3])
bug = os.environ.get("BUG", "")
db = sqlite3.connect(path, isolation_level=None)
found = db.execute("PRAGMA user_version").fetchone()[0]
if found > supported and bug != "opens-newer":
    print("this file is newer than the app", file=sys.stderr)
    sys.exit(int(os.environ.get("REFUSE_WITH", "64")))
if found < supported:
    if os.environ.get("PIDFILE"):
        # The second name has digits of its own that match the process id.
        temporary = "%s.%d.tmp-1" % (path, os.getpid())
        if os.environ["PIDFILE"] == "uuid": temporary = "%s.%08d-0000-4000-8000-%012x.tmp" % (path, os.getpid(), int.from_bytes(os.urandom(6), "big"))
        open(temporary, "w").close()
        os.remove(temporary)
    if found >= 1 and bug == "hang":
        subprocess.Popen(["sleep", "600"])
        time.sleep(600)
    if found >= 1 and bug == "daemon":
        subprocess.Popen(["sleep", "600"])
    db.execute("BEGIN")
    if found < 1: db.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
    if supported >= 2: db.execute("ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
    if found >= 1 and bug == "loses": db.execute("DELETE FROM notes WHERE id = 1")
    db.execute("PRAGMA user_version = %d" % supported)
    db.execute("COMMIT")
if op == "seed": db.execute("INSERT INTO notes (id, body) VALUES (1, 'a'), (2, 'b')")
if op == "probe":
    big = 9007199254740993 if supported == 2 and bug == "rounds" else 9007199254740992
    # Opening for the probe changes the database; the checks must not see that.
    print(json.dumps({"notes": db.execute("SELECT id, body FROM notes ORDER BY id").fetchall(), "big": big}))
    db.execute("DELETE FROM notes")
db.close()
`;

const scratch: string[] = [];
after(() => { for (const directory of scratch) rmSync(directory, { recursive: true, force: true }); });

/** Writes the app and a config into a directory whose name has a space and a quote. */
function write(options: { env?: Record<string, string>; config?: string; command?: string; releases?: string } = {}): string {
  const directory = join(mkdtempSync(join(tmpdir(), "vanwinkle-command-")), "it's here");
  scratch.push(join(directory, ".."));
  mkdirSync(directory);
  writeFileSync(join(directory, "app.py"), APP);
  const configPath = join(directory, "vanwinkle.config.mjs");
  writeFileSync(configPath, `const run = (op) => ["python3", "{config}/app.py", op, "{db}", "{version}"];
export default {
  subject: "py", database: "notes.sqlite", fixtures: { dir: "./fixtures" }, cacheDir: "./cache",
  releases: ${options.releases ?? `[{ id: "r1", schemaVersion: 1 }, { id: "r2", schemaVersion: 2 }]`},
  runtime: { command: { open: run("open"), seed: run("seed"), probe: run("probe"), env: ${JSON.stringify(options.env ?? {})}, ${options.command ?? ""} } },
  ${options.config ?? ""}
};
`);
  return configPath;
}

async function run(options: Parameters<typeof write>[0] = {}, checks?: Omit<Parameters<typeof check>[0], "configPath">): Promise<CheckReport> {
  const configPath = write(options);
  await captureFixtures({ configPath });
  return check({ configPath, ...checks });
}

describe("the command runtime", () => {
  it("passes a good app, crashes included", async () => {
    const report = await run();
    assert.deepEqual(report.findings, [], show(report));
    assert.deepEqual(report.untested, []);
    assert.ok(report.stats.crashPoints > 0);
  });

  it("says why the crash check did not run without a C compiler, and refuses to pass it when asked for by name", async () => {
    const configPath = write();
    await captureFixtures({ configPath });
    const { CC } = process.env;
    process.env.CC = "no-such-compiler";
    try {
      const report = await check({ configPath });
      assert.deepEqual(report.findings, [], show(report));
      assert.deepEqual(report.untested.map(({ check: name, fixture }) => `${name}/${fixture}`), ["crash/schema-1", "crash/schema-2"]);
      assert.match(formatReport(report), /not run: recording what a release writes needs a C compiler/);
      assert.match(formatJUnit(report), /classname="vanwinkle\.crash" name="schema-1">\n\s+<skipped message="could not run: recording what a release writes/);
      await assert.rejects(check({ configPath, checks: ["crash"] }), /The crash check cannot run: recording what a release writes needs a C compiler/);
    } finally {
      if (CC === undefined) delete process.env.CC;
      else process.env.CC = CC;
    }
  });

  it("catches lost data and an old release that opens a newer database", async () => {
    const lost = await run({ env: { BUG: "loses" } });
    assert.ok(messages(lost).some((m) => m === "notes: 2 rows → 1"), show(lost));
    assert.ok(messages(lost).some((m) => /probe output differs at \.notes\.length/.test(m)), show(lost));
    const opened = await run({ env: { BUG: "opens-newer" } });
    assert.ok(messages(opened).some((m) => /r1: opened a schema-2 database without refusing/.test(m)), show(opened));
    // Said once, not as every difference between the two schemas.
    const crashed = opened.findings.filter((f) => f.check === "crash").map((f) => f.message);
    assert.deepEqual([...new Set(crashed)], ["r1 opened the crashed database without refusing, though its schema is already newer"], show(opened));
  });

  it("shows what an error says, not its stack trace", async () => {
    const failure = async (open: string) => {
      const error = await captureFixtures({ configPath: write({ command: `open: ${open},` }) }).then(() => assert.fail("it did not fail"), (reason: Error) => reason);
      return error.message;
    };
    const python = await failure(`["python3", "-c", "import sqlite3\\ndef a(): sqlite3.connect(':memory:').execute('SELECT * FROM missing')\\ndef b(): a()\\nb()"]`);
    assert.match(python, /exit code 1: sqlite3\.OperationalError: no such table: missing$/m);
    // Uncaught, with the line that threw above it, and caught and logged with more output after it.
    const thrown = `const e = Object.assign(new Error("duplicate column name"), { code: "SQLITE_ERROR" });`;
    assert.match(await failure(`[${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(`${thrown} throw e;`)}]`), /exit code 1: Error: duplicate column name$/m);
    assert.match(await failure(`[${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(`${thrown} console.error(e); console.error("could not load"); process.exit(1);`)}]`),
      /exit code 1: Error: duplicate column name \| could not load$/m);
  });

  it("does not show the random name of the directory it works in", async () => {
    const configPath = write({ command: `open: ["python3", "-c", "import sys; sys.exit('cannot open ' + sys.argv[1])", "{db}"],` });
    await assert.rejects(captureFixtures({ configPath }), /cannot open \S*\/<directory>\/notes\.sqlite/);
  });

  it("skips the probe comparison only for releases named in expect.probe", async () => {
    const env = { BUG: "rounds" };
    const skipped = await run({ env, config: `expect: { probe: { r1: "shown elsewhere" } },` }, { checks: ["preservation"] });
    assert.deepEqual(messages(skipped), [], show(skipped));
    const lost = await run({ env: { BUG: "loses" }, config: `expect: { probe: { r1: "shown elsewhere" } },` }, { checks: ["preservation"] });
    assert.deepEqual(messages(lost), ["notes: 2 rows → 1"], show(lost));
    await assert.rejects(loadConfig(write({ config: `expect: { probe: { r9: "?" } },` })), /expect\.probe names r9, which is not in releases/);
  });

  it("does not put process ids in findings", async () => {
    const env = { PIDFILE: "1" };
    const report = await run({ env }, { checks: ["crash"] });
    const left = report.findings.filter(({ message }) => message.startsWith("files left behind"));
    assert.ok(left.length, show(report));
    for (const { message, point } of left) {
      assert.match(message, /: notes\.sqlite\.<pid>\.tmp-1$/);
      assert.doesNotMatch(point!.label, /\.\d+\.tmp/);
    }
  });

  it("shows random ids the same everywhere, so that one problem is one finding", async () => {
    const report = await run({ env: { PIDFILE: "uuid" } }, { checks: ["crash"] });
    const left = report.findings.filter(({ message }) => /left behind/.test(message));
    assert.ok(left.length, show(report));
    for (const { message } of left) assert.match(message, /notes\.sqlite\.<uuid>\.tmp/);
    assert.doesNotMatch(show(report), /<pid>/);
  });

  it("compares integers past 2^53 in probe output exactly", async () => {
    const report = await run({ env: { BUG: "rounds" } });
    assert.ok(messages(report).some((m) => /probe output differs at \.big.*9007199254740992.*9007199254740993/.test(m)), show(report));
  });

  it("recognises a refusal by its text when the config has a pattern, and does not take exit code 64 for one", async () => {
    const config = `refusal: /newer than the app/,`;
    assert.deepEqual((await run({ config, env: { REFUSE_WITH: "3" } })).findings, []);
    const wrong = await run({ config: `refusal: /some other text/,` }, { checks: ["retreat"] });
    assert.match(messages(wrong, "warn").join(), /r1: failed with an error that does not match the refusal pattern: error: exit code 64: this file is newer/);
  });

  it("stops a hung command and everything it started", async () => {
    const report = await run({ env: { BUG: "hang" }, config: "timeoutMs: 1500," }, { checks: ["upgrade"] });
    assert.match(messages(report).join(), /r2 failed on it: crashed: still running after 1\.5 s/);
  });

  it("warns about processes left running after a command ends", async () => {
    const report = await run({ env: { BUG: "daemon" } }, { checks: ["upgrade"] });
    assert.deepEqual(messages(report), []);
    assert.match(messages(report, "warn").join(), /still had work running 5 s after its command ended/);
  });

  it("ends the whole process group, also when a child left it and holds the output", async () => {
    const started = performance.now();
    const result = await execute(["python3", "-c", "import subprocess; print(subprocess.Popen(['sleep', '20'], start_new_session=True).pid)"], tmpdir(), process.env, 60_000);
    assert.equal(result.lingering, true);
    assert.ok(performance.now() - started < 15_000);
    process.kill(Number(result.stdout), "SIGKILL"); // it left the group, so only the test can end it
  });

  it("explains a command that cannot start, a missing seed, and a wrong schema version", async () => {
    await assert.rejects(captureFixtures({ configPath: write({ command: `open: ["no-such-program"],` }) }), /Could not start no-such-program/);
    await assert.rejects(captureFixtures({ configPath: write({ command: "seed: undefined," }) }), /runtime\.command\.seed is required/);
    await assert.rejects(captureFixtures({ configPath: write({ releases: `[{ id: "r1", schemaVersion: 1 }, { id: "r3", schemaVersion: 3 }]`, command: `open: ["python3", "{config}/app.py", "open", "{db}", "1"], seed: ["true"],` }) }),
      /r3 created a database at schema version 1, but the config says it writes 3/);
  });

  it("gives the seed command the name of a seed, or nothing", async () => {
    const configPath = write({
      command: `seed: ["python3", "-c", "import os, sqlite3, sys; db = sqlite3.connect(sys.argv[1]); db.execute('INSERT INTO notes (body) VALUES (?)', (sys.argv[2] + '/' + os.environ['VANWINKLE_SEED'],)); db.commit()", "{db}", "{seed}"],`,
      config: `fixtures: { dir: "./fixtures", seeds: ["drafts"] },`,
    });
    const { fixtures } = await captureFixtures({ configPath });
    const bodies = fixtures.map(({ id, file }) => {
      const db = new DatabaseSync(join(configPath, "../fixtures", file), { readOnly: true });
      try { return [id, db.prepare("SELECT body FROM notes").get()!.body]; } finally { db.close(); }
    });
    assert.deepEqual(bodies, [["schema-1", "/"], ["schema-1-drafts", "drafts/drafts"], ["schema-2", "/"], ["schema-2-drafts", "drafts/drafts"]]);
  });

  it("reports probe output that is not JSON", async () => {
    const report = await run({ command: `probe: ["echo", "hello"],` }, { checks: ["upgrade"] });
    assert.match(messages(report).join(), /probe command did not print one JSON value/);
  });

  it("rejects options that need the node runtime", async () => {
    await assert.rejects(loadConfig(write({ config: "deterministic: true," })), /deterministic needs the node runtime/);
    await assert.rejects(loadConfig(write({ config: `fixtures: { dir: "./f", walPending: 1 },` })), /walPending needs the node runtime/);
    await assert.rejects(loadConfig(write({ config: `expect: { leftovers: { "*.tmp": { reason: "kept", goneAfterMinutes: 5 } } },` })), /goneAfterMinutes needs the node runtime/);
    await assert.rejects(loadConfig(write({ releases: `[{ id: "r1", schemaVersion: 1, module: "./x.mjs" }]` })), /has a module, but the command runtime/);
  });
});

describe("releases from git for the command runtime", () => {
  const git = (repo: string, ...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();

  /** Two commits of the app; the build bakes the version and its own path into a file. */
  function repository(build: string): string {
    const configPath = write({
      releases: `(await import("node:fs")).readFileSync(new URL("./commits", import.meta.url), "utf8").split(" ").map((commit, i) => ({ id: "r" + (i + 1), schemaVersion: i + 1, source: { repo: "./repo", commit } }))`,
      command: `...Object.fromEntries(["open", "seed", "probe"].map((op) => [op, ["sh", "./notes", op, "{db}"]])), build: ${build},`,
    });
    const directory = join(configPath, "..");
    const repo = join(directory, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "app.py"), APP);
    writeFileSync(join(directory, "build.sh"), `echo built >> "$VANWINKLE_CONFIG/builds.log"; printf 'exec python3 "%s/app.py" "$1" "$2" %s\\n' "$PWD" "$(cat VERSION)" > notes\n`);
    const commits = ["1", "2"].map((version) => {
      writeFileSync(join(repo, "VERSION"), version);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "--no-verify", "-m", version);
      return git(repo, "rev-parse", "HEAD");
    });
    writeFileSync(join(directory, "commits"), commits.join(" "));
    return configPath;
  }

  it("builds each checkout once, in the place it runs from, and again when the build script changes", async () => {
    const configPath = repository(`["sh", "{config}/build.sh"]`);
    const directory = join(configPath, "..");
    const builds = () => readFileSync(join(directory, "builds.log"), "utf8").trim().split("\n").length;
    await captureFixtures({ configPath });
    const report = await check({ configPath });
    assert.deepEqual(report.findings, [], show(report));
    assert.equal(builds(), 2);
    assert.equal(git(join(directory, "repo"), "status", "--porcelain"), "");
    writeFileSync(join(directory, "build.sh"), `${readFileSync(join(directory, "build.sh"), "utf8")}# changed\n`);
    await check({ configPath, checks: ["upgrade"] });
    assert.equal(builds(), 3); // only the target runs in this check
  });

  it("agrees on one checkout when two runs prepare it together, and leaves nothing of a failed build", async () => {
    const configPath = repository(`["sh", "{config}/build.sh"]`);
    const prepare = async () => { const loaded = await loadConfig(configPath); return (await prepareRelease(loaded, loaded.target)).directory; };
    const [a, b] = await Promise.all([prepare(), prepare()]);
    assert.equal(a, b);
    assert.deepEqual(readdirSync(join(a, "..")).sort(), [a.split("/").at(-1), "ready"].sort());

    const failing = repository(`["sh", "-c", "echo no compiler >&2; exit 7"]`);
    const loaded = await loadConfig(failing);
    await assert.rejects(prepareRelease(loaded, loaded.target), /Building r2 failed \(exit code 7\)[^]*no compiler/);
    const checkouts = join(failing, "..", "cache", "checkouts");
    assert.ok(existsSync(checkouts));
    for (const key of readdirSync(checkouts)) assert.deepEqual(readdirSync(join(checkouts, key)), []);
  });
});
