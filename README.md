# vanwinkle

Upgrade-path testing for apps that ship a database to their users.

Like Rip Van Winkle, your users fall asleep on an old version and wake up years
later. vanwinkle checks that their data survives: every old release upgrading
straight to the current one, migrations interrupted partway, and older apps
opening databases a newer version already touched.

Status: early (0.x), SQLite only, on Linux and macOS. Apps whose database code runs on Node with
`node:sqlite` run directly. Apps in any other language, or with another SQLite
library, run through [commands](#apps-in-any-language), with the same checks.

## What it checks

| Check | Question |
|---|---|
| `upgrade` | Does every old release's database open with the target release, at the right schema version, healthy, with invariants holding? |
| `fresh-equivalence` | Is an upgraded database's schema the same as a fresh install's? |
| `same-version` | Do releases that declare the same schema version create the same schema? (Catches migrations edited after they shipped.) |
| `preservation` | Did user data survive, both in the tables and through the app's own reads? |
| `reopen` | Does opening an upgraded database again change nothing? |
| `path-independence` | Does skipping releases give the same result as installing every one? |
| `retreat` | Does every older release refuse a newer database without touching it? |
| `crash` | If the upgrade is killed at any point, can the target finish it, and can the old release still open the file safely? |
| `power-loss` | The same, if the power goes and writes that were not synced are lost? [Off by default.](#losing-power) |
| `disk-full` | If the disk fills up during the upgrade, does the app notice, and can it finish once there is room? [Off by default.](#running-out-of-disk-space) |
| `two-copies` | If two copies of the app upgrade the same database at once, does it end up as one upgrade would leave it? [Off by default.](#two-copies-at-once) |
| `still-open` | If an old release still has the database open during the upgrade, is what it writes afterwards kept? [Off by default.](#an-old-release-that-is-still-open) |
| `old-and-new` | If an old release and the target open the same database at once, does it end up as if one had come after the other? [Off by default.](#an-old-release-and-the-new-one-at-once) |
| `read-only` | If the app may not write to the database, does it say so, and is the data still there afterwards? [Off by default.](#read-only-databases) |
| `sqlite-versions` | Does the upgrade work, and give the same result, on [the other SQLite versions you list](#other-sqlite-versions)? |

With the Node runtime, crash points are every SQL action outside a transaction, every write the app
makes to files next to the database, every close, and a sample of points
inside each transaction, in worker threads too. If the upgrade changes the
database and no write was seen (another process did it, say), the check fails
instead of passing untested. vanwinkle records one upgrade run, then reruns it
once per point in a fresh process that kills itself (SIGKILL) at that point.
Commands are crashed [another way](#apps-in-any-language). Both test process
crashes; [losing power](#losing-power), [a full disk](#running-out-of-disk-space),
[a second copy of the app](#two-copies-at-once),
[an old release that is still open](#an-old-release-that-is-still-open),
[an old release that starts during the upgrade](#an-old-release-and-the-new-one-at-once) and
[a read-only database](#read-only-databases) are checks of their own.

An app that migrates in autocommit mode makes every statement a crash point,
which can mean thousands of runs. `crash: { maxPoints: 40 }` caps the points
per fixture: file operations and closes are kept first, the rest are spread
evenly, and a warning says how many were tested.

Files the app leaves next to the database after a crash and recovery are a
warning (`--strict` makes warnings fail). If crashing at the same point a
second time leaves more of them, it is a failure: on a real device they
would keep piling up.

An app may have to keep them for a while, because another copy of it could still
be writing one. Then say how long:

```ts
expect: {
  leftovers: {
    "app.sqlite.backup-*.<uuid>.tmp": { reason: "another copy may be writing it", goneAfterMinutes: 61 },
  },
},
```

vanwinkle opens the database once more with the clock that far ahead, and fails if
the files are still there. `*` stands for any part of a name; random ids are
written as findings show them (`<uuid>`, `<hex>`, `<pid>`). The clock is `Date`
in the app's own process, not SQLite's `datetime('now')`, so this needs the Node
runtime. A reason alone, `"*.tmp": "why"`, accepts the files without this test, with
either runtime.

Files listed in `sidecars` count as part of the database: losing or changing
one fails the same checks as losing data. Work a release starts and leaves
running is waited for after `runtime.close`, so an error in it fails the
upgrade; after 5 seconds it is cut off with a warning.

## Install

vanwinkle is not on npm yet. In CI, use the [GitHub Action](#github-action),
which needs no install. To run it yourself, clone it next to your app:

```sh
git clone --branch v0.6.0 https://github.com/Ka1Thakkar/vanwinkle.git
cd vanwinkle && npm ci --omit=dev
```

Then, in your app, write `node ../vanwinkle/src/cli.ts` where this README says
`vanwinkle`. A config can import `vanwinkle` without installing it. It needs
Node 24 or later.

## Usage

```ts
// vanwinkle.config.ts
import { defineConfig } from "vanwinkle";

export default defineConfig({
  subject: "notes",
  database: "notes.sqlite",
  releases: [
    { id: "1.0", schemaVersion: 1, module: "./releases/1.0/db.js" },
    { id: "1.1", schemaVersion: 2, module: "./releases/1.1/db.js" },
  ],
  refusal: /newer than this build/,
  runtime: {
    open: (db, path) => db.open(path),
    close: (handle) => handle.close(),
    seed: (handle) => handle.addNote("hello"),
    probe: (handle) => handle.listNotes(),
  },
  fixtures: { dir: "./fixtures" },
});
```

An option vanwinkle does not know stops the run, so a misspelt one cannot turn a
check off unnoticed.

### Releases from git history

Without release builds or tags, vanwinkle can find releases in git: for each
schema version, the first commit whose migrations file declares it. It builds
each one from that commit with esbuild (TypeScript and workspace packages are
fine) without touching your checkout.

```ts
import { defineConfig, gitReleases } from "vanwinkle";

export default defineConfig({
  // ...
  discover: {
    sources: [{ repo: "../app", ref: "main" }],
    file: "packages/db/src/migrations.ts",   // the largest `version: N` is the schema version
  },
  releases: gitReleases(new URL("./releases.json", import.meta.url), {
    entry: "packages/db/src/index.ts",
    alias: { "@app/shared": "packages/shared/src/index.ts" },
  }),
  sidecars: ["app.sqlite.device-id"],   // files next to the database that belong to it
  deterministic: true,                  // tag generated ids, freeze the clock
});
```

If you tag your releases, add `tags: "v*"` to `discover`. Then only tagged commits
count: the first tag with each schema version, and the last one if the migrations
were edited later. What never shipped is left out. The target becomes `ref`
itself, looked up on every run, so with `ref: "HEAD"` CI tests the commit it runs
on. Without `tags`, the target is the commit that `releases discover` last saw.
Changes that are not committed are not tested.

If a release reads files while it runs, such as a migrations folder, list them
in `assets`: they are put next to the built module, in `release.directory`.

### Apps in any language

`runtime.command` drives releases through commands instead of a JavaScript
module:

```ts
export default defineConfig({
  subject: "notes",
  database: "notes.sqlite",
  releases: [
    { id: "1.0", schemaVersion: 1, directory: "./builds/1.0" },
    { id: "1.1", schemaVersion: 2, directory: "./builds/1.1" },
  ],
  refusal: /newer than this build/,
  runtime: {
    command: {
      open: ["./notes", "--migrate-only", "{db}"],            // open as the app does, then exit
      seed: ["sqlite3", "{db}", ".read {config}/seed.sql"],   // runs after open, for fixtures
      probe: ["./notes", "export", "--json", "{db}"],         // optional: prints one JSON value
    },
  },
  fixtures: { dir: "./fixtures" },
});
```

Commands start without a shell, in the release's directory. `{db}`,
`{release}`, `{version}`, `{directory}`, `{config}` (the config file's
directory) and, for `seed`, [`{seed}`](#more-data-for-the-same-versions) are filled in,
and are also in the environment as `VANWINKLE_DB` and so on. A command can also
be a function of the release that returns the list.

Exit code 0 means it worked. A release refuses a database by failing with
output that matches `refusal`; without a `refusal` pattern, by exiting with
code 64. Anything else is a failure. Processes a command leaves behind get
5 seconds to finish, then are stopped with a warning.

Releases can come from git here too: `gitReleases(new URL("./releases.json", import.meta.url))`.
Each is checked out into the cache without a `.git` directory, and `build`
(such as `["npm", "ci"]`) runs there once.

For the `crash` check, vanwinkle records every change `open` makes to the
database's directory and rebuilds the files as they were after each one. That
is what a killed process leaves, down to half a transaction on disk. Every
file operation, every commit and the end of each run of writes is a crash
point; the writes in between are sampled.

The recorder is a small C library that vanwinkle compiles with `cc` (or `$CC`)
on first use and preloads into the command, on Linux and macOS. It cannot see
into every program:

- macOS keeps it out of its own programs, such as `/bin/sh`, `/usr/bin/env` and
  `/usr/bin/python3`, and anything those start, and out of some hardened apps.
  Name the real program in the command instead of a script.
- On Linux it cannot see into statically linked programs, including Go
  programs that do not use cgo.
- Writes through a shared memory mapping are not seen (SQLite's own `-shm`
  file does not matter).

So vanwinkle checks that the recording leads to exactly the files the command
left. If it does not, the crash check is reported as not run, with the reason,
and asking for it with `--checks crash` fails.

`deterministic` and `walPending` are not available with commands.

### Losing power

A killed process loses nothing it already wrote. Losing power also loses what
was not synced to disk. The `power-loss` check covers that, and is off unless
you ask for it, with `--checks power-loss` or in the config:

```ts
crash: { powerLoss: true },
```

It records the upgrade as the `crash` check does for commands, with either
runtime, so it needs a C compiler and has the same blind spots. Then it rebuilds
what a disk could hold just before each sync, around each rename and delete,
and at the end:

- Unsynced writes may be missing: all of them, all but one file's, or the first
  or last half of one file's.
- A created, renamed or deleted name is only certain once its directory is
  synced. Names reach the disk in the order they changed.
- A file is not found cut to a new size without the names that changed before.

This catches `PRAGMA synchronous = OFF`, and a file that is renamed over the
database before it is synced, which can leave an empty database. SQLite's
defaults pass in every journal mode. With `synchronous = NORMAL` in WAL mode,
the last commits can be lost, which is fine as long as the upgrade can run
again.

It is a model, not a real disk. It tests a few states at each moment, not every
combination, and leaves out torn sectors, disks that ignore a sync, and file
systems that reorder renames. On macOS a plain `fsync` counts as a sync, though
the drive may still hold the data in its cache.

### Running out of disk space

Upgrades need room: for a backup, a rebuilt table, the journal. A user who has
none left gets a write that fails, not a process that dies. The `disk-full`
check covers that, and is off unless you ask for it, with
`--checks disk-full` or in the config:

```ts
crash: { diskFull: true },
```

It records the upgrade as `power-loss` does, with the same needs and blind
spots, and notes each write that makes a file longer. Then it reruns the upgrade
once per point, and from that write on, every write that needs room fails with
`ENOSPC`. The first such write to a file and of each transaction in the WAL is
always tested; the others are sampled. At each point:

- The release may fail, which is the right thing to do. If it reports no error,
  the upgrade has to be complete.
- Once there is room again, the target has to finish the upgrade, and the old
  release has to refuse the database or find its data intact.
- Files left behind are a warning, and a failure if a second try leaves more.

This catches an upgrade that swallows the error, one that stops between two
transactions and cannot go on, and a file that is emptied before its new
content is written.

Writing over what a file already has, creating an empty file and cloning one
always work, and deleting files does not make room again. Files outside the
database's directory, such as SQLite's temporary files, are not limited. On
Linux, what a C program writes through `stdio` is only refused when it is
flushed or closed.

### Two copies at once

A second window, a widget or a background sync can open the database while the
first is still upgrading it. The `two-copies` check covers that, and is off
unless you ask for it, with `--checks two-copies` or in the config:

```ts
crash: { twoCopies: true },
```

It records the upgrade as `power-loss` does, with the same needs and blind
spots, and notes where another process can come in between: before SQLite takes
a read or a write lock, while it holds the write lock, and after the app
creates, renames or deletes a file. At each of these points it stops one copy of
the target, runs a second one on the same database, and lets the first go on.
If the second waits for a lock, both go on after 3 seconds, or longer when the
upgrade is slow.

- Either copy may fail because the database is locked, or refuse it. Another
  error, such as `duplicate column name`, is a warning if nothing is lost.
- A copy that reports no error must leave a finished upgrade, the same as a
  normal one.
- Afterwards the target has to open the database, with the same result.

This catches a schema version that is read before the write lock is taken, so
that both copies run the same migration, an app that carries on with the old
schema when it finds the database locked, and temporary files that both copies
give the same name. Read the version again after `BEGIN IMMEDIATE` to be safe.

Both copies are the target release; for an old one, see the next section. SQLite's usual locks are the only ones vanwinkle knows, not those of
other VFSes such as `unix-dotfile`.

### An old release that is still open

An app checks the schema version when it opens the database. A window, a
terminal or a helper process that was open before the update never looks again,
so refusing newer databases does not stop it from writing to one. The
`still-open` check covers that, and is off unless you ask for it, with
`--checks still-open` or in the config. It needs one write to try:

```ts
crash: { stillOpen: true },
runtime: {
  // ...
  use: (handle) => handle.addNote("written after the update"),
},
```

The release that made the fixture opens it and stays open while the target
upgrades it. Then it writes, closes, and the target opens the database again.
It also tries the write in the middle of the upgrade, at the points that
`two-copies` uses. That part has the same needs and blind spots; without a C
compiler it is left out, with a note.

- If the old release reported that its write worked, the database has to be the
  same as when it had written before the upgrade. Missing rows are a failure,
  other values a warning.
- If it reported an error, nothing else may have changed.
- The upgrade may fail because the database is locked. If it reports no error,
  it has to be complete.

This catches an upgrade that renames a new file over the old one, so that what
the old release writes goes to a file nobody reads, and rows that only reach a table
the new release copied to another one. An old release that opens a newer
database again is what `retreat` tests.

`use` runs after `seed`, so it must not need an empty database. Without it, the
old release only stays open and closes. Values that differ each time, such as
random ids, are found by making the comparison run twice, and left out with a note.

### An old release and the new one at once

Two installs side by side, or a command-line tool next to an app, can open the same
database at the same moment with different versions. The `old-and-new` check covers
that, and is off unless you ask for it, with `--checks old-and-new` or in the config:

```ts
crash: { oldAndNew: true },
```

It works like [`two-copies`](#two-copies-at-once), with the same needs and blind spots,
but one of the two is an old release: the one that made the fixture, and also the
newest one before the target, which many users still have. Each pair is tried both
ways. First the old release stops partway through opening the database and the target
does its whole upgrade, then the other way round.

- Afterwards the target has to open the database, and it must be as if one release had
  come after the other. Anything missing or different is a failure, anything extra a
  warning.
- If the target reports no error, its upgrade has to be complete, even while the old
  release still waits.
- Either may fail because the database is locked, and the old one may refuse it.
  If nothing is lost, another error is a warning for the target, and a note for the old
  release, which has shipped and cannot be changed.

This catches an old release that writes its own, lower schema version over the new one,
creates a table again that the upgrade renamed, or cleans up files that the upgrade
still needs. `crash.maxPoints` is shared between the pairs.

When one waits for a lock that the other holds, both go on at the same time after 3
seconds, and what happens then can differ from run to run. `explain` may need a few tries
to find such a problem again. In a finding's id, `old-2`
means that the old release, with schema 2, was the one that waited, and `new-2` that
the target did.

With commands, `use` is one program. It opens the database, prints the line
`vanwinkle: ready` (flush it), waits for a line on stdin, then writes, closes and
exits:

```ts
runtime: { command: { open: [...], use: ["python", "app.py", "use", "{db}"] } },
```

### Read-only databases

A database restored from a backup, or kept in a folder that belongs to someone
else, may not be writable. The `read-only` check covers that, and is off unless
you ask for it, with `--checks read-only` or in the config:

```ts
crash: { readOnly: true },
```

It upgrades each fixture three times without write permission: to the database
and its journals, to the directory (so SQLite cannot make a journal), and to
everything. Then it gives the permission back, also to journals SQLite made in
the meantime, which get the mode of the database.

- The release may fail, which is the right thing to do. If it reports no error,
  the upgrade has to be complete.
- Once it can write again, the target has to finish the upgrade, and the old
  release has to refuse the database or find its data intact.
- Files left behind are a warning, and a failure if a second try leaves more.

This catches an app that takes a database it cannot write for a broken one and
starts over with an empty one, and one that swallows the error.

It needs no compiler. It uses file permissions, not a read-only file system, so
an app that owns the files can give itself permission again; then the upgrade
has to work. Root may write anyway, so the check does not run as root.

### Other SQLite versions

Phones and distributions ship their own SQLite, often years old. A migration
that works on yours can fail on theirs: `DROP COLUMN` needs 3.35, for example.
List the versions your users have:

```ts
// with commands
sqlite: [{ version: "3.32.2", library: "./sqlite-3.32.2/sqlite3.c" }],
// with the node runtime
sqlite: [{ version: "3.53.4", node: "./node_modules/electron/dist/electron" }],
```

The `sqlite-versions` check then creates a new database and upgrades every
fixture with each of them, and compares the result with a normal upgrade.

- `library` is a shared library, or the `sqlite3.c` from an
  [amalgamation](https://www.sqlite.org/download.html), which is compiled once.
  vanwinkle does not download it. The command has to load SQLite as a shared
  library, not have its own built in, and must not need newer functions than
  the library has.
- `node` is another Node (22.18 or later) or Electron. `node:sqlite` is built
  into it, so these are the only versions the node runtime can test.
- `env` sets extra environment variables, if you choose the SQLite in your own way.

SQLite writes its version into each database it changes. vanwinkle reads it
back, and fails if another version did the work.

### Drizzle

Drizzle records migrations in its own table and never sets `user_version`.
`migrations: drizzle()` makes the schema version the number of migrations:

```ts
import { defineConfig, drizzle, gitReleases } from "vanwinkle";

export default defineConfig({
  // ...
  migrations: drizzle({ folder: "drizzle" }),        // and { table } if you set migrationsTable
  discover: { sources: [{ repo: ".", ref: "main" }] },
  releases: gitReleases(new URL("./releases.json", import.meta.url), {
    entry: "src/db.ts",
    assets: ["drizzle"],                             // the migrator reads it at run time
  }),
  runtime: {
    open: (db, path, release) => db.open(path, `${release.directory}/drizzle`),
    close: (handle) => handle.close(),
  },
});
```

`releases discover` then follows the folder's history, in both the
`meta/_journal.json` layout and the one-folder-per-migration layout of the 1.0
betas, and notices a migration edited after it shipped. Up to 0.45, Drizzle
silently skips a migration dated before the last one applied, which happens
when branches merge out of order; the `upgrade` check catches it. Drizzle does
not refuse a database from a newer release, so `retreat` fails unless the app
checks for that itself or its releases declare `opensNewer: true`.

With `better-sqlite3` or `libsql`, which vanwinkle cannot stop partway from
inside, use the command runtime.

For other tools that keep a migrations table, write a `MigrationFormat`:
a query for the schema version and the table's name:

```ts
migrations: { name: "our own", table: "migrations", version: "SELECT count(*) FROM migrations" },
```

For `releases discover`, add `folder` and `describe`, which say where the
migrations are and how to read them.

### Differences you intend

An upgrade may drop a table, rewrite a column, or keep an old table that a
fresh install never has. Say so, with the reason, and only that is allowed:

```ts
expect: { changes: { drafts: "moved into notes in 2.0" } },          // a table, table.column or sidecar
schema: { leftovers: { old_notes: "kept in 2.0 if it has rows" } },  // for fresh-equivalence
```

If later releases no longer show what an old one did, `expect: { probe: { "1.0":
"2.0 started a new list" } }` skips the comparison of `probe` output for fixtures
of 1.0. The data in their tables is still compared.

### Apps killed with data in the WAL

Phones kill apps without warning, so many users' databases have committed
data that sits in the WAL and was never checkpointed into the main file. A
clean fixture never has that. `walPending` adds a fixture for each of the
newest schema versions where the release seeds the database and is killed
before it closes it:

```ts
fixtures: { dir: "./fixtures", walPending: 3 },
```

The WAL is frozen beside the main file under its own name (`schema-N-wal-pending.wal`)
and installed as `-wal` for each check, so the upgrade has to recover it.
This catches, for example, an app that deletes a "stale" `-wal` on startup
and loses that data. Capture fails if the
release does not use WAL, or if nothing was left pending.

### Tables without rows

vanwinkle can only notice lost data that is in a fixture. After each run it lists the
tables that the upgrade changes, or removes, while no fixture of that schema version
has a row in them:

> not tested with data, because the upgrade changes these tables but no fixture has rows
> in them: drafts, tags (schema 3, 4)

This never fails a run. If the app never writes to a table, say so:

```ts
expect: { empty: { drafts: "not used since 1.2" } },
```

A migration that only changes values, and not how the table is built, does not show up
here.

To add rows, use a named seed.

### More data for the same versions

Fixtures are frozen, so changing `seed` only affects schema versions that have no fixture
yet. A named seed adds a fixture for every version, next to the ones you have:

```ts
runtime: {
  // ...
  seed: (handle, release, db, name) => {
    handle.addNote("hello");
    if (name === "drafts") handle.addDraft("not finished");
  },
},
fixtures: { dir: "./fixtures", seeds: ["drafts"] },
```

`vanwinkle fixtures capture` then writes `schema-1-drafts`, `schema-2-drafts` and so on,
each with that release's own code. `name` is undefined for the plain fixtures. With
commands, `{seed}` and `VANWINKLE_SEED` hold the name, and are empty for the plain ones.

If old releases did not have the feature, give the first schema version that did:

```ts
seeds: [{ name: "drafts", from: 3 }],
```

Each name adds a full set of checks per schema version, so one seed that fills several
tables is faster than several seeds.

### Synthesized fixtures

Seeds only write what you thought of. `synthesize` adds a fixture per schema
version that the release creates empty and vanwinkle fills from the schema
alone: 7 rows per table, every column drawn from awkward values (NULL, empty
text, 0, -1, integers past 32 bits, unicode, long text, `{}`), parents before
children, with foreign keys and CHECK constraints enforced. Enum lists,
`length(...)`, `GLOB` and `LIKE` patterns in CHECKs and insert triggers
become values to try, and retries vary which nullable columns are NULL.

```ts
fixtures: { dir: "./fixtures", synthesize: true },   // or { rows: 5, wideIntegers: true }
```

`wideIntegers` adds integers past 2^53 and SQLite's extremes. JavaScript
cannot read those as numbers, so it is off by default; turn it on to catch,
for example, a migration that moves ids through JavaScript numbers and
rounds the large ones. The rows are valid for the schema but
maybe not for the app, so they are labelled (`schema-N-synthesized`) and the
manifest lists what each table got. An invariant that a fixture already
breaks before the upgrade is a warning, not a failure, for every fixture,
unless the upgrade makes a row fail that did not before.

### Real databases

`captured` adds databases from real installs, such as a copy of your own
library, without copying them anywhere. vanwinkle copies the database and
any journal into a temporary directory before SQLite opens anything, so
nothing is ever written next to the source. It recovers the journal there,
runs every check on that copy, and fails if the source changed. They are private by default: findings show counts,
table and column names, and where a probe differs, never the values. File
names and probe keys that are not in the config or the schema become digests.

```ts
captured: [{
  id: "my-library",
  path: "../snapshots/library.sqlite",
  release: "v20@99d3dbb",               // its user_version must match this release
  sha256: "d976…",                      // optional pin
}],
```

`vanwinkle releases discover` writes `releases.json` for review. If a migration
was edited after it was introduced, the last commit at that version becomes a
release too, and `same-version` compares the two. Discovering again reports any
change, and fails if history was rewritten under an existing fixture. With
`--check` it writes nothing, and fails if the file misses a schema version or has
the wrong one for the target.

```sh
vanwinkle releases discover  # find releases in git history (config.discover)
                             # --check: only say whether releases.json is out of date
vanwinkle releases build     # build them all, to check they bundle
vanwinkle fixtures capture   # one frozen fixture per schema version, written by that release
vanwinkle fixtures verify    # hashes intact, no fixture missing
vanwinkle check              # every check; --checks crash,retreat for a subset
                             # --format json (versioned, with a summary) or junit for CI
                             # --json, --junit and --summary write files as well
                             # --keep-failures <dir> keeps the databases of failures
vanwinkle explain <id>       # re-run one failure (ids follow "repro:") and keep its databases
```

`explain` narrows the run to one check, one fixture and, for a crash, one
crash point, then leaves every step's database (golden, crashed, recovered,
and so on) in a temporary directory for you to open. Copies of private
databases are deleted as usual unless you pass `--keep-private`.

## When a check fails

Start with the repro command from the report. It runs that one case again and keeps
the database from every step, so you can open them and compare.

### upgrade fails

The new release cannot open an old database, or leaves it damaged or at the wrong
schema version. Every user on that version is affected. The message is your app's
own error. Look at the migrations after the fixture's schema version.

### fresh-equivalence fails

A migration and the code that creates a new database disagree, often about a default,
an index or a constraint. Make them the same, in a new migration if the old one has
shipped. For a table that is kept on purpose, use `schema.leftovers`.

### same-version fails

A migration was changed after a release with it had shipped. Users of that release
never get the change. Put the old migration back and make the change in a new one.

### preservation fails

Rows or values differ after the upgrade, or your app reads them differently. If the
migration means to do that, [say so in the config](#differences-you-intend).

### reopen fails

Work that should happen once happens on every start, or an upgrade leaves something
the same release cannot open. Look at what runs outside the migrations.

### path-independence fails

A migration gives another result when it runs together with later ones. A common cause
is a migration that uses today's code or constants, not those from when it was written.

### retreat fails

An older release opens a newer database. Compare the schema version first, before
anything is written, and stop if it is newer. A release that shipped without this
cannot be fixed. If it is safe with newer databases, set `opensNewer` on it.

### crash fails

The upgrade stopped partway and what it left cannot be finished. Usually a migration
and the record that it ran are saved separately: put both in one transaction. For
files that are left behind, remove old ones on the next start.

### power-loss fails

As with `crash`, but what was written last may be missing. Look for files that are
renamed or relied on before they are synced, and at `PRAGMA synchronous`.

### disk-full fails

An error while writing was ignored, or what was half done stays in the way. Roll back
on every error, and remove files that were only partly written.

### two-copies fails

Both copies decided to upgrade before either had the lock. Take the write lock first
(`BEGIN IMMEDIATE`), and only then read the schema version.

### still-open fails

An older release wrote to a database that had been upgraded or replaced under it.
Make sure only one version runs at a time, for example with a lock file. Do not
replace the database file while another process may have it open.

### old-and-new fails

An older version did its own work on a database that the new one was upgrading. Check
the schema version again after `BEGIN IMMEDIATE`, and stop if it is newer by then, not
only if it is older. Create tables and remove old files only after that. Releases that
shipped without this cannot be fixed, so also make sure only one version runs at a time.

A table that differs only in the order of its columns is a sign that a migration ran
twice, or after a later one. Look at what else that migration does.

### read-only fails

The app took a database it cannot write for a broken or new one. Tell the two apart,
and leave the file alone when writing is refused.

### sqlite-versions fails

A migration uses something that SQLite version does not have, or that works differently
there. Avoid it, or ship your own SQLite.

## GitHub Action

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0        # needed when releases are built from git history
- run: npm ci             # if your config or releases import your dependencies
- uses: Ka1Thakkar/vanwinkle@v0.6.0
  with:
    config: vanwinkle.config.ts
```

The job summary shows a fixture × check matrix, then each problem once: what it
means for a user, the fixtures it affects, [what to do](#when-a-check-fails), and a
command to run it again, with how to get vanwinkle on your machine. When a run
fails, the JSON and JUnit reports and the
databases of up to five distinct failures are uploaded as an artifact.
`captured` databases are private by default, and copies of private databases
are never uploaded. A config can import `vanwinkle` without installing it.
Commit your fixtures: the Action checks them, it does not capture them.

| Input | Default | |
|---|---|---|
| `config` | `vanwinkle.config.ts` | relative to `working-directory` |
| `working-directory` | `.` | |
| `checks` | every check | comma-separated subset |
| `fixtures` | from the config | fixtures directory |
| `jobs` | CPUs − 1 | parallel processes |
| `strict` | `false` | fail on warnings too, and report them as failures |
| `keep-failures` | `5` | how many failures' databases to upload; `0` for none |
| `artifact-name` | `vanwinkle` | set it per job in a matrix |
| `retention-days` | `7` | |
| `check-releases` | `false` | also run `releases discover --check` |
| `cache` | `true` | cache releases built or checked out from git history |

Outputs: `passed`, `failures`, `warnings`, `report` (JSON path) and `junit`
(XML path). It runs on Linux and macOS runners.

## Research basis

Pillai et al., [*All File Systems Are Not Created Equal: On the Complexity of
Crafting Crash-Consistent Applications* (OSDI 2014)](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/pillai)
introduces ALICE, a framework for finding application crash-consistency bugs.
vanwinkle tests commands in that way: it records an upgrade's file operations
and replays prefixes of them to construct crash states. Node releases are
instead rerun with SIGKILL at selected points. The opt-in `power-loss` check
drops unsynced writes from the same recording, under a simpler model than
ALICE's: names reach the disk in order, and a few subsets of the writes stand
for all of them.

## Development

```sh
npm install
npm run check    # typecheck + tests
```

vanwinkle runs from its TypeScript sources. `npm pack` makes a package with them
compiled, because Node does not run TypeScript from `node_modules`.

The tests drive a small synthetic notes app (`test/subject/app.mjs`) with one
switchable bug per check, and a TypeScript workspace version of it committed
to throwaway git repositories (`test/git-releases.test.ts`).

Licensed under Apache-2.0.
