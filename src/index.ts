export { defineConfig, loadConfig, type CapturedFixture, type Command, type CommandRuntime, type Config, type Invariant, type NamedSeed, type Release, type Runtime, type SqliteEngine } from "./config.ts";
export { captureFixtures, verifyFixtures, type FixtureEntry, type FixtureManifest } from "./fixtures.ts";
export { check, CHECKS, findingId, parseFindingId, type CheckName, type CheckReport, type Finding, type FindingTarget, type Note, type ReportedFinding, type Untested } from "./check.ts";
export type { EmptyTable } from "./empty-tables.ts";
export { compareStates, readState, type DatabaseState } from "./sqlite/inspect.ts";
export { formatJUnit, formatMarkdown, formatReport, jsonReport, type KeptDatabases, type ReportOptions } from "./report.ts";
export type { Repro } from "./repro.ts";
export { discoverReleases, gitReleases, schemaVersionIn, type DiscoverConfig, type DiscoveredRelease } from "./releases.ts";
export { drizzle, type DrizzleOptions } from "./drizzle.ts";
export type { MigrationFormat, MigrationTree } from "./migrations.ts";
export type { GitSource } from "./materialize.ts"; // types only: release processes must not load esbuild
