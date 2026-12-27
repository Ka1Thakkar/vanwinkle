# Changelog

Until 1.0, a minor version may change the config, the reports or what a check
finds.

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
