# vanwinkle

Upgrade-path testing for apps that ship a database to their users.

Like Rip Van Winkle, your users fall asleep on an old version and wake up years
later. vanwinkle checks that their data survives: every old release upgrading
straight to the current one, migrations interrupted partway, and older apps
opening databases a newer version already touched.

Status: early. SQLite only, apps whose database code runs on Node (`node:sqlite`).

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

Crash points are every SQL action outside a transaction, every write the app
makes to files next to the database, every close, and a sample of points
inside each transaction, in worker threads too. If the upgrade changes the
database and no write was seen (another process did it, say), the check fails
instead of passing untested. vanwinkle records one upgrade run, then reruns it
once per point in a fresh process that kills itself (SIGKILL) at that point.
This tests process crashes, not power loss.

An app that migrates in autocommit mode makes every statement a crash point,
which can mean thousands of runs. `crash: { maxPoints: 40 }` caps the points
per fixture: file operations and closes are kept first, the rest are spread
evenly, and a warning says how many were tested.

Files the app leaves next to the database after a crash and recovery are a
warning (`--strict` makes warnings fail). If crashing at the same point a
second time leaves more of them, it is a failure: on a real device they
would keep piling up.

Files listed in `sidecars` count as part of the database: losing or changing
one fails the same checks as losing data. Work a release starts and leaves
running is waited for after `runtime.close`, so an error in it fails the
upgrade; after 5 seconds it is cut off with a warning.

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
change, and fails if history was rewritten under an existing fixture.

```sh
vanwinkle releases discover  # find releases in git history (config.discover)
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

## GitHub Action

```yaml
- uses: actions/checkout@v7
  with:
    fetch-depth: 0        # needed when releases are built from git history
- run: npm ci             # if your config or releases import your dependencies
- uses: Ka1Thakkar/vanwinkle@main
  with:
    config: vanwinkle.config.ts
```

The job summary shows a fixture × check matrix, then each failure with its
`repro:` command. When a run fails, the JSON and JUnit reports and the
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
| `strict` | `false` | fail on warnings too |
| `keep-failures` | `5` | how many failures' databases to upload; `0` for none |
| `artifact-name` | `vanwinkle` | set it per job in a matrix |
| `retention-days` | `7` | |
| `cache` | `true` | cache releases built from git history |

Outputs: `passed`, `failures`, `warnings`, `report` (JSON path) and `junit`
(XML path). It runs on Linux and macOS runners.

## Research basis

Pillai et al., [*All File Systems Are Not Created Equal: On the Complexity of
Crafting Crash-Consistent Applications* (OSDI 2014)](https://www.usenix.org/conference/osdi14/technical-sessions/presentation/pillai)
introduces ALICE, a framework for finding application crash-consistency bugs.
Its trace-and-replay approach informs vanwinkle's planned later stages:
syscall trace replay to construct migration crash states, followed by opt-in
power-loss testing that explores dropped or reordered unsynced writes.
Neither is implemented yet. Today's logical-event instrumentation reruns
migrations with SIGKILL at selected points; it tests process crashes, not
power loss or filesystem persistence guarantees.

## Development

```sh
npm install
npm run check    # typecheck + tests
```

The tests drive a small synthetic notes app (`test/subject/app.mjs`) with one
switchable bug per check, and a TypeScript workspace version of it committed
to throwaway git repositories (`test/git-releases.test.ts`).

Licensed under Apache-2.0.
