import { spawn, type ChildProcessByStdio } from "node:child_process";
import { basename, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { trackRunning } from "../cleanup.ts";
import type { Command, CommandRuntime, LoadedConfig, Release } from "../config.ts";
import { Scratch } from "../files.ts";
import { recordingEnvironment, type Recording } from "../crash/writes.ts";
import { plainValue } from "../plain.ts";
import { holdTimer, type Hold } from "./hold.ts";
import type { ChildOutcome } from "./node.ts";

/** Exit code by which a command says it refuses the database. */
export const REFUSED = 64;

/** How long processes a command leaves behind may go on before they are stopped. */
const SETTLE_MS = 5_000;
/** What the `use` command prints once it has the database open. */
const READY = /^vanwinkle: ready\r?$/m;
const KEPT_OUTPUT = 8_000;
const MAX_PROBE = 256 * 1024 * 1024;

/** Values commands can use, as `{name}` in an argument or `VANWINKLE_NAME` in the environment. */
export interface CommandValues {
  readonly config: string;
  readonly directory: string;
  readonly release: string;
  readonly version: string;
  readonly db?: string;
  /** For the `seed` command only. */
  readonly seed?: string;
}

/** The command with its placeholders filled in. Braces that are not a known placeholder stay as they are. */
export function resolveCommand(command: Command, release: Release, values: CommandValues): string[] {
  const argv = typeof command === "function" ? command(release) : command;
  if (!Array.isArray(argv) || !argv.length || argv.some((part) => typeof part !== "string")) {
    throw new Error(`A command must be a list of strings: the program, then its arguments (for ${release.id})`);
  }
  return argv.map((part: string) => part.replace(/\{(config|directory|release|version|db|seed)\}/g, (whole, name: keyof CommandValues) => values[name] ?? whole));
}

export function commandEnvironment(runtime: CommandRuntime, values: CommandValues): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...runtime.command.env,
    ...Object.fromEntries(Object.entries(values).map(([name, value]) => [`VANWINKLE_${name.toUpperCase()}`, value])),
  };
}

export interface CommandRun {
  readonly loaded: LoadedConfig;
  readonly runtime: CommandRuntime;
  readonly release: Release;
  /** The release's directory, where its commands run. */
  readonly directory: string;
  /** Holds the database. */
  readonly workDir: string;
  readonly op: "open" | "seed" | "use";
  /** With `seed`: which of `fixtures.seeds` to write. */
  readonly seed?: string;
  readonly probe?: boolean;
  /** With `use`. */
  readonly hold?: Hold;
  readonly timeoutMs: number;
  /** Records what `open` writes to the work directory. */
  readonly record?: Recording;
  /** On top of the config's. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Runs one release against one database with the config's commands. */
export async function runCommands(run: CommandRun): Promise<ChildOutcome> {
  const { loaded, runtime, release, workDir } = run;
  const { open, seed, probe, use } = runtime.command;
  const step = (command: Command, directory: string, record?: Recording, hold?: Hold) => {
    const values: CommandValues = {
      config: loaded.directory, directory: run.directory, release: release.id,
      version: String(release.schemaVersion), db: join(directory, loaded.database),
      ...(command === seed ? { seed: run.seed ?? "" } : {}),
    };
    const env = { ...commandEnvironment(runtime, values), ...run.env };
    return execute(resolveCommand(command, release, values), run.directory, record ? recordingEnvironment(record, directory, env) : env, run.timeoutMs, hold);
  };

  if (run.op === "use" && !use) throw new Error("runtime.command.use is required to keep a release open");
  const opened = run.op === "use" ? await step(use!, workDir, undefined, run.hold) : await step(open, workDir, run.record);
  let lingering = opened.lingering;
  // The work directory has a random name, and the same failure should read the same on every run.
  const outcome = (result: ChildOutcome["result"], from: Execution): ChildOutcome => ({
    result: "message" in result ? { ...result, message: result.message.replaceAll(basename(workDir), "<directory>") } : result, signal: from.signal, stderr: from.stderr, pid: from.pid,
  });
  if (opened.timedOut || opened.signal || opened.code !== 0) {
    return outcome(refused(opened, release.refusal ?? loaded.config.refusal)
      ? { status: "refused", message: output(opened) }
      : { status: opened.timedOut || opened.signal ? "crashed" : "error", message: describeFailure(opened, run.timeoutMs) }, opened);
  }
  if (run.op === "seed") {
    if (!seed) return outcome({ status: "error", message: "runtime.command.seed is required to capture seeded fixtures" }, opened);
    const seeded = await step(seed, workDir);
    if (seeded.code !== 0) return outcome({ status: "error", message: `opened, then the seed command failed: ${describeFailure(seeded, run.timeoutMs)}` }, seeded);
    return outcome({ status: "ok" }, seeded);
  }
  if (!run.probe || !probe) return outcome({ status: "ok", ...(lingering ? { lingering } : {}) }, opened);

  // The probe opens the database again, so it gets a copy: whatever that changes is not the upgrade's doing.
  const scratch = new Scratch();
  try {
    const read = await step(probe, scratch.copy(workDir, "probe"));
    if (read.code !== 0) return outcome({ status: "error", message: `opened, then the probe command failed: ${describeFailure(read, run.timeoutMs)}` }, read);
    lingering ||= read.lingering;
    let value: unknown;
    try {
      value = plainValue(parseExact(read.stdout), "the probe command");
    } catch (error) {
      return outcome({ status: "error", message: `opened, then the probe command did not print one JSON value on stdout: ${(error as Error).message}` }, read);
    }
    return outcome({ status: "ok", probe: value, ...(lingering ? { lingering } : {}) }, read);
  } finally {
    scratch.dispose();
  }
}

/** JSON with integers past 2^53 kept exact, so two that differ never round to the same number. */
function parseExact(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? "") ? BigInt(context!.source!) : value);
}

/**
 * A `refusal` pattern decides alone when there is one, because argument
 * parsers use exit code 64 (EX_USAGE) for their own errors too.
 */
function refused(run: Execution, pattern: RegExp | undefined): boolean {
  if (run.timedOut || run.signal) return false;
  if (!pattern) return run.code === REFUSED;
  const matches = (text: string) => new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).test(text);
  return matches(run.stderr) || matches(run.stdout.slice(-KEPT_OUTPUT));
}

/** The end of what a failed command printed: stderr, or stdout when that is empty. */
function output(run: Execution): string {
  const text = run.stderr.trim() || run.stdout.trim();
  const lines = text.split("\n");
  const said = withoutTraces(lines);
  return (said.length ? said : lines).slice(-5).join(" | ").slice(-1_000);
}

/** Leaves out Node and Python stack traces, with the source lines they quote, so that what the error says is left. */
function withoutTraces(lines: readonly string[]): string[] {
  const kept: string[] = [];
  let inside: "frame" | "properties" | undefined;
  for (const line of lines) {
    if (inside === "properties") { // what Node prints of an error's fields, in braces after its stack
      if (/^\}/.test(line)) inside = undefined;
      continue;
    }
    if (/^\s+at .*\{$/.test(line)) { inside = "properties"; continue; }
    if (/^\s+at /.test(line) || /^Traceback \(most recent call last\):$/.test(line) || /^Node\.js v\d/.test(line)) continue;
    if (/^\s+File ".*", line \d+/.test(line)) { inside = "frame"; continue; }
    if (inside === "frame" && /^\s/.test(line)) continue;
    inside = undefined;
    if (/^\s*\^+\s*$/.test(line)) { // under the line that threw, which comes after its place
      if (/:\d+$/.test(kept.at(-2) ?? "")) kept.length -= 2;
      continue;
    }
    if (line.trim()) kept.push(line);
  }
  return kept;
}

function describeFailure(run: Execution, timeoutMs: number): string {
  if (run.timedOut) return `still running after ${timeoutMs / 1000} s, so it was stopped (timeoutMs in the config raises the limit)`;
  return `${run.signal ? `killed by ${run.signal}` : `exit code ${run.code}`}: ${output(run) || "it printed nothing"}`;
}

export interface Execution {
  readonly pid?: number;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  /** The last part of it. */
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Processes it started were still running 5 s after it ended, so they were stopped. */
  readonly lingering: boolean;
}

/**
 * Runs a command in its own process group, so that a timeout or an interrupt
 * also ends whatever it started, and waits for those processes too.
 */
export async function execute(argv: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, hold?: Hold): Promise<Execution> {
  const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: [hold ? "pipe" : "ignore", "pipe", "pipe"] }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
  const group = child.pid;
  const stop = () => { if (group !== undefined) killGroup(group); };
  const untrack = trackRunning(stop);
  const stdout: Buffer[] = [];
  let size = 0;
  let stderr = "";
  let timedOut = false;
  child.stdout.on("data", (chunk: Buffer) => { if ((size += chunk.length) <= MAX_PROBE) stdout.push(chunk); });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-KEPT_OUTPUT); });
  if (hold) {
    let printed = "";
    const look = (chunk: Buffer) => {
      printed += chunk.toString("latin1");
      if (!READY.test(printed.slice(0, printed.lastIndexOf("\n") + 1))) return;
      child.stdout.off("data", look);
      hold.reached();
    };
    child.stdout.on("data", look);
    child.stdin!.on("error", () => { /* it ended without reading */ });
    void hold.ready.then(() => hold.resumed).then(() => child.stdin!.end("\n"));
  }
  let closed = false;
  child.once("close", () => { closed = true; });
  const clear = holdTimer(timeoutMs, () => { timedOut = true; stop(); }, hold);
  try {
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, fail) => {
      child.once("error", (error) => fail(new Error(`Could not start ${argv[0]} in ${cwd}: ${error.message}`)));
      child.once("exit", (exitCode, exitSignal) => done({ code: exitCode, signal: exitSignal }));
    });
    clear();
    // Output stays open while a process that left the group still holds it.
    const until = Date.now() + SETTLE_MS;
    const busy = () => !closed || groupAlive(group!);
    while (busy() && Date.now() < until) await new Promise((done) => setTimeout(done, 10));
    const lingering = busy();
    if (lingering) {
      stop();
      child.stdout.destroy();
      child.stderr.destroy();
    }
    if (size > MAX_PROBE) throw new Error(`${argv[0]} printed more than ${MAX_PROBE / 1024 / 1024} MB`);
    return { pid: group, code, signal, stdout: Buffer.concat(stdout).toString("utf8"), stderr, timedOut, lingering };
  } finally {
    clear();
    untrack();
  }
}

function killGroup(group: number): void {
  try { process.kill(-group, "SIGKILL"); } catch { /* already gone */ }
}

function groupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch {
    return false; // gone, or (on macOS) only processes that already ended
  }
}
