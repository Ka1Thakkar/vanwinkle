# Changelog

Until 1.0, a minor version may change the config, the reports or what a check
finds.

## Unreleased

- Reports list the tables that the upgrade changes while no fixture has rows in them.
  This does not fail the run. `expect.empty` leaves tables out, with a reason.
- `fixtures.seeds` names more sets of data. Each adds a fixture per schema version, next
  to the ones that are already frozen. `runtime.seed` gets the name as its last argument;
  commands get it as `{seed}`.

## 0.6.0

- A new check, `old-and-new`: an old release and the target that open the same
  database at once. Off by default.

## 0.5.0

- An option vanwinkle does not know is now an error that names the closest one. It
  used to be ignored, so a misspelt option could turn a check off unnoticed.
- With `strict`, warnings that fail the run are listed as failures, with a repro
  command and their databases kept.
- Reports start each problem with what it means for a user, show it once for all the
  fixtures it affects, and link to what to do about it. Findings in the JSON report
  have a new field for it, `problem`.
- Repro commands work when pasted: they start vanwinkle the way it was started, with
  the same config. In the Action, the summary says how to fetch the version it ran.
- The job summary names the databases that were uploaded.
- A missing config file or release module stops the run and says so.

## 0.4.0

- `expect.leftovers` names files that an interrupted upgrade leaves on purpose.
  With `goneAfterMinutes`, vanwinkle moves the clock ahead and checks that the app
  removes them.
- `discover.tags` finds releases by git tag, so versions that never shipped are
  left out. The target then follows its ref, so CI tests the commit it runs on.
- `releases discover --check` fails when the releases file misses a schema version.
  In the Action: `check-releases`.
- A random id in the name of a leftover file is shown as `<uuid>` or `<hex>`, so
  one problem is one finding. Digits inside one were sometimes shown as `<pid>`.

## 0.3.0

- A new check, `still-open`: an old release that has the database open during the
  upgrade and writes to it afterwards. Off by default; it needs `runtime.use`.
- What a command says when it fails is no longer lost behind its stack trace.
- `expect.probe` names releases whose data later ones no longer show, on purpose.
- A process id in the name of a leftover file is shown as `<pid>`, so the finding
  reads the same on every run.

## 0.2.0

What running it on apps it was not built around turned up.

- `schema.leftovers` names tables an upgrade leaves on purpose, which a fresh
  install does not have.
- The storage of an FTS3, FTS4 or FTS5 index is no longer compared as data:
  rebuilding an index changes it. The indexed text and the number of documents
  still are.
- A hand-written `MigrationFormat` only needs `folder` and `describe` for
  `releases discover`.
- No warning about a crash point that drifted when only a process id or a size
  in another file than the database differs.
- `power-loss` no longer reports a corrupt database after `VACUUM`: it shrank the
  file without the deletion of the journal that came before.
- When an old release opens a crashed database that already has a newer schema,
  that is one finding instead of one for every difference between the schemas.
  Its own data still has to be there.

## 0.1.0

The first release.

- Checks that run by default: `upgrade`, `fresh-equivalence`, `same-version`,
  `preservation`, `reopen`, `path-independence`, `retreat` and `crash`.
- Checks to turn on: `power-loss`, `disk-full`, `two-copies`, `read-only` and
  `sqlite-versions`.
- Runs Node apps that use `node:sqlite` directly, and apps in any language
  through commands.
- Finds releases in git history and builds them. Supports Drizzle migrations.
- Fixtures: seeded, synthesized, with data left in the WAL, and captured from
  real installs without copying them into the repository.
- Reports for the terminal, JSON, JUnit and Markdown, and `explain` to reproduce
  one finding.
- A GitHub Action.
