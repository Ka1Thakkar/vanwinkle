import type { CheckReport, ReportedFinding } from "./check.ts";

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

export function formatReport(report: CheckReport, options: { readonly color?: boolean; readonly repro?: boolean } = {}): string {
  const paint = (code: number, text: string) => (options.color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const lines = [
    `vanwinkle check · ${report.subject} · target ${report.target} · ${report.fixtures.length} fixtures (${report.fixtures.join(", ")})`,
    `  ${report.stats.releaseRuns} release runs, ${report.stats.crashPoints} crash points, ${report.stats.distinctCrashStates} distinct crash states`,
    "",
  ];
  const groups = groupFindings(report.findings);
  for (const { finding, points } of groups) {
    const badge = finding.severity === "fail" ? paint(31, "✗ fail") : paint(33, "! warn");
    const [first, ...rest] = finding.message.split("\n");
    lines.push(`${badge}  ${finding.check} · ${finding.fixture}  ${first}`);
    for (const line of rest) lines.push(`        ${line}`);
    if (points.length) {
      const shown = points.slice(0, 3).join("; ");
      lines.push(`        at ${points.length} crash point${points.length === 1 ? "" : "s"}: ${shown}${points.length > 3 ? "; ..." : ""}`);
    }
    if (finding.severity === "fail" && finding.check !== "fixtures" && options.repro !== false) lines.push(`        repro: vanwinkle explain ${finding.id}`);
  }
  const fails = report.findings.filter((f) => f.severity === "fail").length;
  const warns = report.findings.length - fails;
  lines.push(groups.length ? "" : paint(32, "✓ every check passed"));
  lines.push(`${fails} failures, ${warns} warnings`);
  return lines.join("\n");
}
