import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as setTimer } from "node:timers/promises";
import { releasePath, trackChild, trackedDirectory } from "../cleanup.ts";
import { ownFile } from "../own.ts";
import { holdTimer, type Hold } from "./hold.ts";
import type { ChildJob, ChildResult } from "./protocol.ts";

const childEntry = join(import.meta.dirname, ownFile("child"));

export interface ChildOutcome {
  readonly result: ChildResult | { readonly status: "crashed"; readonly message: string };
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  /** Of the process that opened the database. */
  readonly pid?: number;
}

export const DEFAULT_TIMEOUT_MS = 60_000;

/** Runs one release against one database file in a fresh Node process. */
export async function runChild(job: Omit<ChildJob, "resultPath" | "hold">, timeoutMs = DEFAULT_TIMEOUT_MS, { node = process.execPath, env, hold }: { readonly node?: string; readonly env?: NodeJS.ProcessEnv; readonly hold?: Hold } = {}): Promise<ChildOutcome> {
  const scratch = trackedDirectory(join(tmpdir(), "vanwinkle-job-"));
  const resultPath = join(scratch, "result.json");
  const jobPath = join(scratch, "job.json");
  const files = { ready: join(scratch, "ready"), go: join(scratch, "go") };
  let ended = false;
  try {
    writeFileSync(jobPath, JSON.stringify({ ...job, resultPath, ...(hold ? { hold: files } : {}) } satisfies ChildJob));
    let timedOut = false;
    const { signal, stderr, code, pid } = await new Promise<{ pid?: number; signal: NodeJS.Signals | null; stderr: string; code: number | null }>((done, fail) => {
      const child = spawn(node, ["--no-warnings", childEntry, jobPath], {
        stdio: ["ignore", "ignore", "pipe"],
        cwd: job.workDir,
        env,
      });
      trackChild(child);
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
      const clear = holdTimer(timeoutMs, () => { timedOut = true; child.kill("SIGKILL"); }, hold);
      if (hold) void (async () => {
        while (!ended && !existsSync(files.ready)) await setTimer(5);
        if (ended) return;
        hold.reached();
        await hold.resumed;
        if (!ended) writeFileSync(files.go, "");
      })();
      child.on("error", (error) => { ended = true; clear(); fail(error); });
      child.on("close", (exitCode, exitSignal) => { ended = true; clear(); done({ pid: child.pid, signal: exitSignal, stderr, code: exitCode }); });
    });
    const crashed = (message: string): ChildOutcome => ({ result: { status: "crashed", message }, signal, stderr, pid });
    if (timedOut) return crashed(`still running after ${timeoutMs / 1000} s, so it was stopped (timeoutMs in the config raises the limit)`);
    const result = existsSync(resultPath) ? JSON.parse(readFileSync(resultPath, "utf8")) as ChildResult : undefined;
    // Only two runs are meant to die: a simulated crash and an abandoned seed.
    const expected = result?.status === "killed" || (job.abandon ? signal === "SIGKILL" : code === 0);
    if (result && expected) return { result, signal, stderr, pid };
    return crashed(`release process ended early (${signal ?? `exit code ${code}`}): ${errorLine(stderr)}`);
  } finally {
    releasePath(scratch);
  }
}

/** The error in a Node crash dump, which ends in a stack trace. */
function errorLine(stderr: string): string {
  const lines = stderr.trim().split("\n");
  return lines.find((line) => /^(Uncaught )?[\w$]*(Error|Exception)\b/.test(line)) ?? lines.slice(-3).join(" | ");
}

/**
 * Runs async tasks with bounded concurrency, keeping result order. After an
 * error no new task starts, and the error is thrown once the running ones
 * have finished, so nothing goes on in the background.
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`The number of parallel jobs must be a whole number above 0, got ${limit}`);
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !errors.length) {
      const index = next++;
      try {
        results[index] = await task(items[index]!, index);
      } catch (error) {
        errors.push(error);
      }
    }
  });
  await Promise.all(workers);
  if (errors.length) throw errors[0];
  return results;
}
