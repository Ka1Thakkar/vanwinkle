#!/usr/bin/env -S node --no-warnings
import "./self.ts";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { check, CHECKS, parseFindingId, type CheckName, type CheckReport } from "./check.ts";
import { captureFixtures, verifyFixtures } from "./fixtures.ts";
import { importConfig, loadConfig, prepareRelease } from "./config.ts";
import { discoverReleases } from "./releases.ts";
import { formatJUnit, formatMarkdown, formatReport, groupFindings, jsonReport } from "./report.ts";
import { reproFor } from "./repro.ts";

const HELP = `vanwinkle: upgrade-path testing for apps that ship a SQLite database

Usage:
  vanwinkle check [--checks a,b] [--jobs N] [--format tty|json|junit] [--strict]
                  [--json <file>] [--junit <file>] [--summary <file>]
                  [--keep-failures <dir>] [--keep-limit N]
  vanwinkle explain <finding-id> [--keep-private]
                                re-run one finding and keep its databases
  vanwinkle fixtures capture
  vanwinkle fixtures verify
  vanwinkle releases discover [--check]
                                find releases in git history (config.discover); --check only
                                says whether the releases file misses a schema version
  vanwinkle releases build      build every release from git, to check they bundle

Options:
  --config <file>    config file (default ./vanwinkle.config.ts)
  --fixtures <dir>   fixtures directory (overrides fixtures.dir in the config)
  --checks <list>    subset of: ${CHECKS.join(", ")}
  --strict           warnings fail the run too
  --json, --junit    check: also write that report to a file
  --summary <file>   check: append a Markdown summary (for $GITHUB_STEP_SUMMARY)
  --keep-failures <dir>
                     check: re-run each distinct failure (up to --keep-limit, default 5)
                     and keep its databases in <dir>, one directory per finding
  --keep-private     explain: keep copies of private databases too (deleted by default)
  --version          print the version
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    check: { type: "boolean", default: false },
    config: { type: "string", default: "vanwinkle.config.ts" },
    fixtures: { type: "string" },
    checks: { type: "string" },
    jobs: { type: "string" },
    format: { type: "string", default: "tty" },
    strict: { type: "boolean", default: false },
    json: { type: "string" },
    junit: { type: "string" },
    summary: { type: "string" },
    "keep-failures": { type: "string" },
    "keep-limit": { type: "string", default: "5" },
    "keep-private": { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
    version: { type: "boolean", short: "v", default: false },
  },
});

if (values.version) {
  const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "../package.json"), "utf8")) as { version: string };
  process.stdout.write(`${version}\n`);
  process.exit(0);
}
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
    const result = discoverReleases(config.discover, dirname(configPath), config.migrations, { write: !values.check });
    if (values.check) {
      for (const problem of result.outdated) console.log(`✗ ${problem}`);
      console.log(result.outdated.length ? "\nRun vanwinkle releases discover, then vanwinkle fixtures capture, and commit what changed." : `✓ ${result.path} covers every schema version`);
      return result.outdated.length ? 1 : 0;
    }
    for (const release of result.releases) {
      console.log(`${String(release.schemaVersion).padStart(4)}  ${release.id.padEnd(20)} ${release.date.slice(0, 10).padEnd(10)}  ${release.subject}`);
    }
    for (const line of result.skipped) console.log(`skipped: ${line}`);
    if (result.changes.length) console.log(`\nChanged since the last discovery:\n  ${result.changes.join("\n  ")}`);
    console.log(`\nWrote ${result.path}`);
    return result.changes.some((line) => line.includes("history changed")) ? 1 : 0;
  }
  if (command === "releases" && sub === "build") {
    const loaded = await loadConfig(configPath);
    for (const release of loaded.config.releases) {
      console.log(`${release.id.padEnd(20)} ${await prepareRelease(loaded, release).then(({ module, directory }) => module ?? directory)}`);
    }
    return 0;
  }
  if (command === "check") {
    const checks = values.checks?.split(",").map((name) => name.trim()) as CheckName[] | undefined;
    const unknown = checks?.filter((name) => !(CHECKS as readonly string[]).includes(name)) ?? [];
    if (unknown.length) throw new Error(`Unknown checks: ${unknown.join(", ")}`);
    const report = await check({ ...common, checks });
    const shown = {
      strict: values.strict,
      repro: reproFor({
        script: process.argv[1]!, cwd: process.cwd(), workspace: process.env.GITHUB_WORKSPACE,
        options: { config: process.argv.some((arg) => /^--config(=|$)/.test(arg)) ? values.config : undefined, fixtures: values.fixtures },
      }),
    };
    if (values.format === "json") console.log(JSON.stringify(jsonReport(report, { strict: values.strict }), null, 2));
    else if (values.format === "junit") process.stdout.write(formatJUnit(report, shown));
    else console.log(formatReport(report, { ...shown, color: process.stdout.isTTY }));
    if (values.json) writeFileSync(values.json, `${JSON.stringify(jsonReport(report, shown), null, 2)}\n`);
    if (values.junit) writeFileSync(values.junit, formatJUnit(report, shown));
    let directories: string[] = [];
    try {
      if (values["keep-failures"]) directories = await keepFailures(report, resolve(values["keep-failures"]), Number(values["keep-limit"]));
    } finally {
      // Last, so that it can say which databases there are.
      if (values.summary) appendFileSync(values.summary, formatMarkdown(report, { ...shown, kept: { directories, artifact: process.env.VANWINKLE_ARTIFACT || undefined } }));
    }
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

/**
 * Re-runs the first finding of each distinct failure and keeps its databases,
 * so CI can upload them for `explain`-style debugging. Private subjects are
 * never kept. Returns the names of the directories, one per failure.
 */
async function keepFailures(report: CheckReport, directory: string, limit: number): Promise<string[]> {
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`--keep-limit must be a whole number, got ${values["keep-limit"]}`);
  const ids = groupFindings(report.findings)
    .filter(({ finding }) => (finding.severity === "fail" || values.strict) && finding.check !== "fixtures")
    .map(({ finding }) => finding.id);
  const chosen = [...new Set(ids)].slice(0, limit);
  if (!chosen.length) return [];
  mkdirSync(directory, { recursive: true });
  const index: string[] = [];
  const kept: string[] = [];
  for (const id of chosen) {
    const name = id.replaceAll("/", "__");
    const keep = join(directory, name);
    mkdirSync(keep, { recursive: true });
    process.stderr.write(`vanwinkle: keeping the databases of ${id}\n`);
    const again = await check({ ...common, only: parseFindingId(id), keep });
    const reproduced = again.findings.some((finding) => finding.id === id);
    if (again.kept) {
      index.push(`${id}  ${reproduced ? "reproduced" : "did not reproduce"}  ${name}/`);
      kept.push(name);
    } else {
      rmSync(keep, { recursive: true, force: true });
      index.push(`${id}  not kept: the subject is private`);
    }
  }
  if (ids.length > chosen.length) index.push(`(${ids.length - chosen.length} more failures not kept: raise --keep-limit)`);
  writeFileSync(join(directory, "index.txt"), `${index.join("\n")}\n`);
  return kept;
}

main().then(
  (code) => { process.exitCode = code; },
  (error: unknown) => {
    process.stderr.write(`vanwinkle: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  },
);
