#!/usr/bin/env -S node --no-warnings
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { check, CHECKS, parseFindingId, type CheckName } from "./check.ts";
import { captureFixtures, verifyFixtures } from "./fixtures.ts";
import { importConfig, loadConfig, releaseModule } from "./config.ts";
import { discoverReleases } from "./releases.ts";
import { formatJUnit, formatReport, jsonReport } from "./report.ts";

const HELP = `vanwinkle: upgrade-path testing for apps that ship a SQLite database

Usage:
  vanwinkle check [--checks a,b] [--jobs N] [--format tty|json|junit] [--strict]
  vanwinkle explain <finding-id> [--keep-private]
                                re-run one finding and keep its databases
  vanwinkle fixtures capture
  vanwinkle fixtures verify
  vanwinkle releases discover   find releases in git history (config.discover)
  vanwinkle releases build      build every release from git, to check they bundle

Options:
  --config <file>    config file (default ./vanwinkle.config.ts)
  --fixtures <dir>   fixtures directory (overrides fixtures.dir in the config)
  --checks <list>    subset of: ${CHECKS.join(", ")}
  --strict           warnings fail the run too
  --keep-private     explain: keep copies of private databases too (deleted by default)
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", default: "vanwinkle.config.ts" },
    fixtures: { type: "string" },
    checks: { type: "string" },
    jobs: { type: "string" },
    format: { type: "string", default: "tty" },
    strict: { type: "boolean", default: false },
    "keep-private": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

const configPath = resolve(values.config);
if (!["tty", "json", "junit"].includes(values.format)) {
  process.stderr.write(`vanwinkle: unknown format ${values.format}: use tty, json or junit\n`);
  process.exit(2);
}
/** An option that must be a whole number above 0, so a typo cannot quietly turn a check off. */
function count(name: "jobs"): number | undefined {
  const text = values[name];
  if (text === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(text)) {
    process.stderr.write(`vanwinkle: --${name} must be a whole number above 0, got "${text}"\n`);
    process.exit(2);
  }
  return Number(text);
}
const common = { configPath, fixturesDir: values.fixtures, jobs: count("jobs") };

async function main(): Promise<number> {
  const [command, sub] = positionals;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }
  if (command === "fixtures" && sub === "capture") {
    const manifest = await captureFixtures(common);
    for (const fixture of manifest.fixtures) console.log(`${fixture.id}  ${fixture.release}  ${fixture.sha256.slice(0, 12)}`);
    return 0;
  }
  if (command === "fixtures" && sub === "verify") {
    const problems = await verifyFixtures(common);
    for (const problem of problems) console.log(`✗ ${problem}`);
    if (!problems.length) console.log("✓ fixtures intact, none missing");
    return problems.length ? 1 : 0;
  }
  if (command === "releases" && sub === "discover") {
    const config = await importConfig(configPath);
    if (!config.discover) throw new Error("Add a discover section to the config first");
    const result = discoverReleases(config.discover, dirname(configPath));
    for (const release of result.releases) {
      console.log(`${String(release.schemaVersion).padStart(4)}  ${release.id.padEnd(20)} ${release.date.slice(0, 10)}  ${release.subject}`);
    }
    for (const line of result.skipped) console.log(`skipped: ${line}`);
    if (result.changes.length) console.log(`\nChanged since the last discovery:\n  ${result.changes.join("\n  ")}`);
    console.log(`\nWrote ${result.path}`);
    return result.changes.some((line) => line.includes("history changed")) ? 1 : 0;
  }
  if (command === "releases" && sub === "build") {
    const loaded = await loadConfig(configPath);
    for (const release of loaded.config.releases) {
      console.log(`${release.id.padEnd(20)} ${await releaseModule(loaded, release)}`);
    }
    return 0;
  }
  if (command === "check") {
    const checks = values.checks?.split(",").map((name) => name.trim()) as CheckName[] | undefined;
    const unknown = checks?.filter((name) => !(CHECKS as readonly string[]).includes(name)) ?? [];
    if (unknown.length) throw new Error(`Unknown checks: ${unknown.join(", ")}`);
    const report = await check({ ...common, checks });
    if (values.format === "json") console.log(JSON.stringify(jsonReport(report, { strict: values.strict }), null, 2));
    else if (values.format === "junit") process.stdout.write(formatJUnit(report, { strict: values.strict }));
    else console.log(formatReport(report, { color: process.stdout.isTTY }));
    const failing = report.findings.filter((f) => f.severity === "fail" || values.strict);
    return failing.length ? 1 : 0;
  }
  if (command === "explain") {
    if (!sub) throw new Error("explain needs a finding id, as printed after repro: in a check report");
    const only = parseFindingId(sub);
    const keep = mkdtempSync(join(tmpdir(), "vanwinkle-explain-"));
    const report = await check({ ...common, only, keep, keepPrivate: values["keep-private"] });
    if (!report.kept) rmSync(keep, { recursive: true, force: true });
    const reproduced = report.findings.filter((finding) => finding.id === sub);
    if (values.format === "json") console.log(JSON.stringify({ ...jsonReport(report), reproduced: reproduced.length > 0 }, null, 2));
    else {
      console.log(formatReport(report, { color: process.stdout.isTTY, repro: false }));
      console.log(reproduced.length ? `\nReproduced ${sub}.` : `\nDid not reproduce ${sub}; the other findings above came from the same run.`);
      console.log(report.kept
        ? `Databases kept in ${report.kept} (one directory per step; delete it when done).`
        : "Databases not kept: the subject is private. Pass --keep-private to keep copies (they hold its data).");
    }
    return reproduced.length ? 1 : 0;
  }
  process.stderr.write(`Unknown command: ${positionals.join(" ")}\n\n${HELP}`);
  return 2;
}

main().then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    process.stderr.write(`vanwinkle: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
