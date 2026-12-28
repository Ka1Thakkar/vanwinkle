import { basename, relative, sep } from "node:path";

/** How to run a finding again on the reader's own machine. */
export interface Repro {
  /** Commands to paste once, in the app's repository, before any `command`. Undefined when vanwinkle is already there. */
  readonly setup?: string;
  command(findingId: string): string;
}

export const PLAIN_REPRO: Repro = { command: (id) => `vanwinkle explain ${quote(id)}` };

/**
 * The command that was used to start vanwinkle, but with `explain`. The Action
 * runs from a checkout that readers of its report do not have, so there it
 * comes with the commands that fetch the same version.
 */
export function reproFor({ script, cwd, workspace, options }: {
  /** The program that runs, as in `process.argv[1]`. */
  readonly script: string;
  readonly cwd: string;
  /** Where CI checked out the app. */
  readonly workspace?: string;
  /** Options to repeat, by name. Undefined ones were not given. */
  readonly options: Readonly<Record<string, string | undefined>>;
}): Repro {
  const rest = Object.entries(options).flatMap(([name, value]) => (value === undefined ? [] : [`--${name}`, quote(value)])).join(" ");
  const using = (program: string): Repro["command"] => (id) => [program, "explain", quote(id), rest].filter(Boolean).join(" ");
  // The runner puts actions in _actions/<owner>/<repository>/<ref>.
  const [, repository, ref] = /[\\/]_actions[\\/]([^\\/]+[\\/][^\\/]+)[\\/](.+)[\\/]src[\\/]cli\.ts$/.exec(script) ?? [];
  if (repository && ref) {
    const inside = workspace ? relative(workspace, cwd) : "";
    const nested = inside && !inside.startsWith("..") ? inside.split(sep) : [];
    const setup = [
      `git clone https://github.com/${repository}.git ../vanwinkle`,
      `git -C ../vanwinkle checkout ${quote(ref)}`,
      "npm ci --omit=dev --prefix ../vanwinkle",
      ...(nested.length ? [`cd ${quote(inside)}`] : []),
    ].join("\n");
    return { setup, command: using(`node ${[...nested.map(() => ".."), "../vanwinkle/src/cli.ts"].join("/")}`) };
  }
  const near = relative(cwd, script);
  return { command: using(/^cli\.[jt]s$/.test(basename(script)) ? `node ${quote(near.length < script.length ? near : script)}` : "vanwinkle") };
}

const quote = (text: string) => (/^[\w./:@=+-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);
