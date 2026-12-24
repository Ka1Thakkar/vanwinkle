export { defineConfig, loadConfig, type CapturedFixture, type Config, type Invariant, type Release, type Runtime } from "./config.ts";
export { captureFixtures, verifyFixtures, type FixtureEntry, type FixtureManifest } from "./fixtures.ts";
export { check, CHECKS, findingId, parseFindingId, type CheckName, type CheckReport, type Finding, type FindingTarget, type ReportedFinding } from "./check.ts";
export { compareStates, readState, type DatabaseState } from "./sqlite/inspect.ts";
export { formatJUnit, formatMarkdown, formatReport, jsonReport } from "./report.ts";
export { discoverReleases, gitReleases, schemaVersionIn, type DiscoverConfig, type DiscoveredRelease } from "./releases.ts";
export type { GitSource } from "./materialize.ts"; // types only: release processes must not load esbuild
