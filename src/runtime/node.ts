import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildJob, ChildResult } from "./protocol.ts";

const childEntry = join(import.meta.dirname, "child.ts");

export interface ChildOutcome {
  readonly result: ChildResult | { readonly status: "crashed"; readonly message: string };
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

/** Runs one release against one database file in a fresh Node process. */
export async function runChild(job: Omit<ChildJob, "resultPath">, timeoutMs = 60_000): Promise<ChildOutcome> {
  const scratch = mkdtempSync(join(tmpdir(), "vanwinkle-job-"));
  const resultPath = join(scratch, "result.json");
  const jobPath = join(scratch, "job.json");
  writeFileSync(jobPath, JSON.stringify({ ...job, resultPath } satisfies ChildJob));
  try {
    const { signal, stderr, code } = await new Promise<{ signal: NodeJS.Signals | null; stderr: string; code: number | null }>((done, fail) => {
      const child = spawn(process.execPath, ["--no-warnings", childEntry, jobPath], {
        stdio: ["ignore", "ignore", "pipe"],
        cwd: job.workDir,
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.on("error", fail);
      child.on("close", (exitCode, exitSignal) => { clearTimeout(timer); done({ signal: exitSignal, stderr, code: exitCode }); });
    });
    if (existsSync(resultPath)) {
      return { result: JSON.parse(readFileSync(resultPath, "utf8")) as ChildResult, signal, stderr };
    }
    return { result: { status: "crashed", message: `release process exited (${signal ?? code}) without a result: ${stderr.trim().split("\n").slice(-3).join(" | ")}` }, signal, stderr };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Runs async tasks with bounded concurrency, keeping result order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]!, index);
    }
  });
  await Promise.all(workers);
  return results;
}
