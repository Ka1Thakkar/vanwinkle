import { PER_FIXTURE, type CheckName, type CheckReport, type ReportedFinding } from "./check.ts";
import { helpFor, meaning } from "./problems.ts";
import { PLAIN_REPRO, type Repro } from "./repro.ts";

interface Group {
  readonly finding: ReportedFinding;
  readonly points: string[];
}

/** Crash checks repeat one problem at many points; show each problem once with where it happens. */
export function groupFindings(findings: readonly ReportedFinding[]): Group[] {
  const groups = new Map<string, Group>();
  for (const finding of findings) {
    const key = [finding.severity, finding.check, finding.fixture, finding.message].join("\u0000");
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { finding, points: [] }));
    if (finding.point) group.points.push(`#${finding.point.index} ${finding.point.label}`);
  }
  const index = (point: string) => Number(point.slice(1, point.indexOf(" ")));
  for (const group of groups.values()) group.points.sort((a, b) => index(a) - index(b));
  return [...groups.values()].sort((a, b) =>
    Number(a.finding.severity === "warn") - Number(b.finding.severity === "warn") || a.finding.check.localeCompare(b.finding.check));
}

/** One thing that is wrong, however many fixtures and points show it. */
interface Shown {
  /** The first finding, for its check, severity and repro command. */
  readonly finding: ReportedFinding;
  /** What it means for a user. Undefined when it is not a known kind of problem. */
  readonly meaning?: string;
  readonly fixtures: readonly string[];
  readonly details: readonly { readonly message: string; readonly fixtures: readonly string[]; readonly points: number; readonly examples: readonly string[] }[];
}

/** Text about a fixture without its own schema version, as in `backup.schema-3.sqlite`. */
const withoutVersion = (text: string, fixture: string): string => {
  const own = /^schema-\d+/.exec(fixture)?.[0];
  return own ? text.replace(new RegExp(`${own}(?!\\d)`, "g"), "schema-N") : text;
};

const by = <T>(items: readonly T[], key: (item: T) => string): T[][] => [...Map.groupBy(items, key).values()];
const distinct = (texts: readonly string[]) => [...new Set(texts)];

/**
 * Findings by problem, and within one by message. Messages that differ only
 * in the schema version of their fixture count as the same.
 */
function problemsIn(findings: readonly ReportedFinding[]): Shown[] {
  const general = ({ finding }: Group) => withoutVersion(finding.message, finding.fixture);
  const problems = by(groupFindings(findings), (group) => [group.finding.severity, group.finding.check, meaning(group.finding) ?? general(group)].join("\u0000"));
  return problems.map((groups) => ({
    finding: groups[0]!.finding,
    meaning: meaning(groups[0]!.finding),
    fixtures: distinct(groups.map(({ finding }) => finding.fixture)),
    details: by(groups, general).map((same) => {
      const messages = distinct(same.map(({ finding }) => finding.message));
      const points = same.flatMap((group) => group.points.map((point) => (messages.length > 1 ? withoutVersion(point, group.finding.fixture) : point)));
      return {
        message: messages.length > 1 ? general(same[0]!) : messages[0]!,
        fixtures: distinct(same.map(({ finding }) => finding.fixture)),
        points: points.length,
        examples: distinct(points).slice(0, 3),
      };
    }),
  }));
}

/** Details shown per problem. The JSON and JUnit reports have them all. */
const DETAILS = 6;

/** "at 7 points, such as #1 ...; #2 ..." */
const whereText = ({ points, examples }: Shown["details"][number], show = (text: string) => text): string =>
  `at ${points} point${points === 1 ? "" : "s"}${points > examples.length ? ", such as" : ":"} ${examples.map(show).join("; ")}`;

export interface ReportOptions {
  /** Warnings fail the run too. */
  readonly strict?: boolean;
  /** How to run a finding again. Default `vanwinkle explain <id>`. */
  readonly repro?: Repro;
}

/** Whether a finding makes the run fail. */
const fatal = (finding: ReportedFinding, strict = false) => finding.severity === "fail" || strict;

/** The command that runs a finding again. A problem with the fixtures themselves has none. */
const reproOf = (finding: ReportedFinding, repro: Repro = PLAIN_REPRO) => (finding.check === "fixtures" ? undefined : repro.command(finding.id));

export function formatReport(report: CheckReport, options: Omit<ReportOptions, "repro"> & { readonly color?: boolean; readonly repro?: Repro | false } = {}): string {
  const paint = (code: number, text: string) => (options.color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const lines = [
    `vanwinkle check · ${report.subject} · target ${report.target} · ${report.fixtures.length} fixtures (${report.fixtures.join(", ")})`,
    `  ${report.stats.releaseRuns} release runs, ${report.stats.crashPoints} crash points, ${report.stats.distinctCrashStates} distinct crash states`,
    "",
  ];
  const problems = problemsIn(report.findings);
  for (const { finding, meaning, fixtures, details } of problems) {
    const badge = finding.severity === "fail" ? paint(31, "✗ fail") : options.strict ? paint(31, "✗ warn") : paint(33, "! warn");
    lines.push(`${badge}  ${finding.check} · ${fixtures.join(", ")}${meaning ? `  ${meaning}` : ""}`);
    for (const detail of details.slice(0, DETAILS)) {
      const about = detail.fixtures.length < fixtures.length ? `${detail.fixtures.join(", ")}: ` : "";
      for (const line of `${about}${detail.message}`.split("\n")) lines.push(`        ${line}`);
      if (detail.points) lines.push(`          ${whereText(detail)}`);
    }
    if (details.length > DETAILS) lines.push(`        and ${details.length - DETAILS} more like these; see --json`);
    const repro = fatal(finding, options.strict) && options.repro !== false ? reproOf(finding, options.repro) : undefined;
    if (repro) lines.push(`        repro: ${repro}`);
    if (repro && meaning) lines.push(`        help:  ${helpFor(finding.check)}`);
  }
  const fails = report.findings.filter((f) => f.severity === "fail").length;
  const warns = report.findings.length - fails;
  lines.push(problems.length ? "" : report.untested.length ? paint(33, "! no failures, but some checks could not run") : paint(32, "✓ every check passed"));
  lines.push(`${fails} failures, ${warns} warnings${options.strict && warns ? " (warnings fail too, with strict)" : ""}${report.untested.length ? `, ${report.untested.length} checks not run` : ""}`);
  for (const reason of reasons(report)) lines.push(`  not run: ${reason}`);
  for (const line of notes(report)) lines.push(`  note: ${line}`);
  if (report.emptyTables.length) lines.push(`  ${NO_ROWS}: ${withoutRows(report).join("; ")}`);
  return lines.join("\n");
}

/** The machine-readable report: the check report plus a format version and a summary. */
export function jsonReport(report: CheckReport, options: { readonly strict?: boolean } = {}) {
  const failures = report.findings.filter((f) => f.severity === "fail").length;
  const warnings = report.findings.length - failures;
  return {
    formatVersion: 1,
    passed: failures === 0 && !(options.strict && warnings > 0),
    summary: { failures, warnings },
    ...report,
  };
}

const WHOLE_RUN: Partial<Record<CheckName, string>> = { retreat: "target", "same-version": "all releases" };

/**
 * JUnit XML: one suite per check, one case per fixture (or per target for
 * checks on the target), so passes are visible too. Failures carry every
 * message for that case with its crash points and repro command; warnings
 * go to system-out (failures with `strict`).
 */
interface TestCase {
  readonly suite: string;
  readonly name: string;
  readonly findings: ReportedFinding[];
}

export function formatJUnit(report: CheckReport, options: ReportOptions = {}): string {
  const cases = new Map<string, TestCase>();
  const add = (suite: string, name: string) => {
    const key = `${suite}\u0000${name}`;
    if (!cases.has(key)) cases.set(key, { suite, name, findings: [] });
    return cases.get(key)!;
  };
  for (const name of report.checks) {
    if (PER_FIXTURE.includes(name)) for (const fixture of report.fixtures) add(name, fixture);
    else if (WHOLE_RUN[name]) add(name, WHOLE_RUN[name]!);
  }
  for (const finding of report.findings) add(finding.check, finding.fixture).findings.push(finding);

  const suites = new Map<string, TestCase[]>();
  for (const testCase of cases.values()) suites.set(testCase.suite, [...(suites.get(testCase.suite) ?? []), testCase]);
  const failing = (testCase: TestCase) =>
    testCase.findings.some((f) => fatal(f, options.strict));
  const seconds = (report.stats.durationMs / 1000).toFixed(3);
  const total = cases.size;
  const failed = [...cases.values()].filter(failing).length;
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="vanwinkle ${xml(report.subject)} → ${xml(report.target)}" tests="${total}" failures="${failed}" time="${seconds}">`,
  ];
  for (const [suite, members] of suites) {
    lines.push(`  <testsuite name="vanwinkle.${xml(suite)}" tests="${members.length}" failures="${members.filter(failing).length}">`);
    for (const testCase of members) {
      const open = `    <testcase classname="vanwinkle.${xml(suite)}" name="${xml(testCase.name)}"`;
      if (!testCase.findings.length) {
        const reason = skipped(report, suite, testCase.name);
        lines.push(reason
          ? `${open}>\n      <skipped message="could not run: ${xml(reason)}" />\n    </testcase>`
          : `${open} />`);
        continue;
      }
      lines.push(`${open}>`);
      const describe = (severity: "fail" | "warn") => groupFindings(testCase.findings.filter((f) => f.severity === severity)).map(({ finding, points }) =>
        [...(meaning(finding) ? [meaning(finding)!] : []), finding.message, ...(points.length ? [`at ${points.length} crash point${points.length === 1 ? "" : "s"}: ${points.join("; ")}`] : []),
          ...(finding.check !== "fixtures" ? [`repro: ${reproOf(finding, options.repro)}`] : [])].join("\n"));
      const fails = describe("fail");
      const warns = describe("warn");
      const asFailures = options.strict ? [...fails, ...warns] : fails;
      if (asFailures.length) {
        const first = asFailures[0]!.split("\n")[0]!;
        lines.push(`      <failure message="${xml(first)}" type="${fails.length ? "fail" : "warn"}">${xml(asFailures.join("\n\n"))}</failure>`);
      }
      if (!options.strict && warns.length) lines.push(`      <system-out>${xml(warns.map((w) => `warning: ${w}`).join("\n\n"))}</system-out>`);
      lines.push("    </testcase>");
    }
    lines.push("  </testsuite>");
  }
  lines.push("</testsuites>");
  return `${lines.join("\n")}\n`;
}

/** Why a check did not run on a fixture, if it did not. */
export function skipped(report: CheckReport, check: string, fixture: string): string | undefined {
  const name = check === "retreat" ? "target" : fixture;
  return report.untested.find((entry) => entry.check === check && entry.fixture === name)?.reason;
}

const reasons = (report: CheckReport) => [...new Set(report.untested.map((entry) => entry.reason))];

/** Notes on what a check left out, once each with the fixtures they are about. */
function notes(report: CheckReport): string[] {
  const fixtures = new Map<string, string[]>();
  for (const { check, fixture, message } of report.notes) {
    const key = `${check}: ${message}`;
    fixtures.set(key, [...(fixtures.get(key) ?? []), fixture]);
  }
  return [...fixtures].map(([text, names]) => `${text} (${names.length === report.fixtures.length ? "every fixture" : names.join(", ")})`);
}

/** Room for the details lists: GitHub rejects a job summary over 1 MiB. */
const NO_ROWS = "not tested with data, because the upgrade changes these tables but no fixture has rows in them";
const SUMMARY_PROBLEMS = 50;

export interface KeptDatabases {
  /** One directory per failure, by name. */
  readonly directories: readonly string[];
  /** The CI artifact they are uploaded in. */
  readonly artifact?: string;
}

/**
 * Markdown for a GitHub job summary: a headline, a fixture × check matrix,
 * then each problem that fails the run once, with its crash points and repro
 * command, and the warnings that do not folded away.
 */
export function formatMarkdown(report: CheckReport, options: ReportOptions & { /** Where the databases of failures were kept. */ readonly kept?: KeptDatabases } = {}): string {
  const { passed, summary } = jsonReport(report, options);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const lines = [
    `## vanwinkle: ${passed ? "✅ passed" : "❌ failed"} · ${plural(summary.failures, "failure")}, ${plural(summary.warnings, "warning")}${options.strict && summary.warnings ? " (warnings fail too, with strict)" : ""}`,
    "",
    `${code(report.subject)} → target ${code(report.target)} · ${plural(report.fixtures.length, "fixture")} · ${report.stats.releaseRuns} release runs · ${report.stats.crashPoints} crash points · ${(report.stats.durationMs / 1000).toFixed(1)} s`,
    "",
  ];
  const cell = (findings: readonly ReportedFinding[]) =>
    findings.some((f) => fatal(f, options.strict)) ? "❌" : findings.length ? "⚠️" : "✅";
  const matching = (check: string, fixture?: string) =>
    report.findings.filter((f) => f.check === check && (fixture === undefined || f.fixture === fixture));
  const columns = report.checks.filter((name) => PER_FIXTURE.includes(name));
  if (columns.length && report.fixtures.length) {
    lines.push(`| fixture | ${columns.join(" | ")} |`, `|---|${columns.map(() => ":-:").join("|")}|`);
    for (const fixture of report.fixtures) {
      const cells = columns.map((name) => skipped(report, name, fixture) ? "–" : cell(matching(name, fixture)));
      lines.push(`| ${md(fixture)}${matching("fixtures", fixture).length ? " ❌" : ""} | ${cells.join(" | ")} |`);
    }
    lines.push("");
    if (report.untested.length) lines.push(`– not run: ${reasons(report).join("; ")}.`, "");
    for (const line of notes(report)) lines.push(`Note: ${md(line)}.`, "");
  }
  const whole = report.checks.filter((name) => WHOLE_RUN[name]).map((name) => `${name} (${WHOLE_RUN[name]}) ${skipped(report, name, "target") ? "–" : cell(matching(name))}`);
  if (whole.length) lines.push(whole.join(" · "), "");
  if (report.emptyTables.length) lines.push(`N${NO_ROWS.slice(1)}: ${md(withoutRows(report).join("; "))}. [What to do](https://github.com/Ka1Thakkar/vanwinkle#tables-without-rows)`, "");

  const problems = problemsIn(report.findings);
  const section = (failing: boolean) => {
    const chosen = problems.filter(({ finding }) => fatal(finding, options.strict) === failing);
    const items = chosen.slice(0, SUMMARY_PROBLEMS).map(({ finding, meaning, fixtures, details }) => {
      const repro = failing ? reproOf(finding, options.repro) : undefined;
      const help = meaning ? ` · [what to do](${helpFor(finding.check)})` : "";
      return [
        `**${md(meaning ?? `${finding.check}: a problem on ${fixtures.join(", ")}`)}**`,
        "",
        `${code(finding.check)} on ${fixtures.map(md).join(", ")}${help}`,
        "",
        ...details.slice(0, DETAILS).map((detail) => {
          const about = detail.fixtures.length < fixtures.length ? `${detail.fixtures.map(md).join(", ")}: ` : "";
          const [first, ...rest] = detail.message.split("\n");
          return [`- ${about}${md(first!)}${detail.points ? ` (${whereText(detail, md)})` : ""}`, ...rest.map((line) => `  ${md(line)}`)].join("\n");
        }),
        ...(details.length > DETAILS ? [`- … and ${details.length - DETAILS} more like these; see the JSON or JUnit report.`] : []),
        ...(repro ? ["", "```sh", repro.replace(/[`\r\n]/g, "'"), "```"] : []),
        "",
      ].join("\n");
    });
    if (chosen.length > SUMMARY_PROBLEMS) items.push(`… and ${chosen.length - SUMMARY_PROBLEMS} more; see the JSON or JUnit report.`, "");
    return items;
  };
  const fails = section(true);
  if (fails.length) lines.push("### Failures", "", ...fails);
  if (options.repro?.setup && problems.some(({ finding }) => fatal(finding, options.strict) && finding.check !== "fixtures")) {
    lines.push("### Run one on your machine", "", "With the same commit checked out and Node 24 or later, run this once in the repository. Then paste a command from above.", "", "```sh", options.repro.setup, "```", "");
  }
  if (options.kept?.directories.length) {
    const { directories, artifact } = options.kept;
    lines.push(`The databases of ${plural(directories.length, "failure")}, from before the upgrade to after it, are ${artifact ? `in this run's ${code(artifact)} artifact, under ${code("failures/")}` : "kept"}: ${directories.map(code).join(", ")}.`, "");
  }
  const warns = section(false);
  if (warns.length) lines.push("<details><summary>Warnings</summary>", "", ...warns, "</details>", "");
  return `${lines.join("\n")}\n`;
}

/** The empty tables, those of the same schema versions together. */
function withoutRows({ emptyTables }: CheckReport): string[] {
  const groups = new Map<string, string[]>();
  for (const { table, schemaVersions } of emptyTables) {
    const versions = schemaVersions.length > 3
      ? `${schemaVersions.length} versions, schema ${schemaVersions[0]} to ${schemaVersions.at(-1)}`
      : `schema ${schemaVersions.join(", ")}`;
    groups.set(versions, [...(groups.get(versions) ?? []), table]);
  }
  return [...groups].map(([versions, tables]) => `${tables.join(", ")} (${versions})`);
}

/** Text from findings, made inert in Markdown: no HTML, table breaks or emphasis. */
function md(text: string): string {
  return text.replace(/[\\`*_[\]<>|&#]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A Markdown code span. Entities do not decode inside one, so only backticks and line breaks are replaced. */
function code(text: string): string {
  return `\`${text.replace(/[`\r\n]/g, "'")}\``;
}

function xml(text: string): string {
  // Characters XML 1.0 cannot hold at all are dropped; the rest are escaped.
  return text
    .replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
