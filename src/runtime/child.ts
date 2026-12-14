/**
 * Child-process entry point: opens one database with one release's own code.
 * It runs in its own process so a simulated crash (SIGKILL) and any
 * process-wide state in the release stay isolated.
 *
 *   node child.ts <job.json>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import type { ChildJob, ChildResult } from "./protocol.ts";

const job = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as ChildJob;
// Keep real fs functions for vanwinkle's own writes before any patching.
const writeResult = writeFileSync.bind(null);
const result = (value: ChildResult) => writeResult(job.resultPath, JSON.stringify(value));

let collect: (() => unknown[]) | undefined;
if (job.crash) {
  const { installCrashInstrumentation } = await import("../crash/instrument.ts");
  collect = installCrashInstrumentation(job.workDir, job.crash, (event) => {
    writeResult(job.resultPath, JSON.stringify({ status: "killed", event } satisfies ChildResult));
  });
}

const { loadConfig, refusalFor } = await import("../config.ts");
const loaded = await loadConfig(job.configPath);
const release = loaded.config.releases.find((r) => r.id === job.releaseId);
if (!release) throw new Error(`Unknown release ${job.releaseId}`);
const runtime = loaded.config.runtime;
if (loaded.config.deterministic && job.op !== "seed") {
  const { installDeterminism } = await import("./determinism.ts");
  installDeterminism(typeof loaded.config.deterministic === "object" ? loaded.config.deterministic : {});
}
const module = await import(pathToFileURL(job.modulePath).href);

let handle: unknown;
try {
  handle = await runtime.open(module, job.dbPath, release);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const refusal = refusalFor(loaded, release);
  result({ status: refusal?.test(message) ? "refused" : "error", message, events: collect?.() as never });
  process.exit(0);
}

// Name the step that failed: an error in runtime.probe is a config problem, not a failed upgrade.
let stage = "runtime.seed";
try {
  if (job.op === "seed") {
    if (!runtime.seed) throw new Error("runtime.seed is required to capture seeded fixtures");
    await runtime.seed(handle, release, module);
    if (job.abandon) {
      result({ status: "ok" });
      process.kill(process.pid, "SIGKILL");
    }
  }
  stage = "runtime.probe";
  const probe = job.probe && runtime.probe ? await runtime.probe(handle, release, module) : undefined;
  stage = "runtime.close";
  await runtime.close(handle, release);
  result({ status: "ok", probe: probe === undefined ? undefined : JSON.parse(JSON.stringify(probe, bigints)), events: collect?.() as never });
} catch (error) {
  result({ status: "error", message: `opened, then ${stage} threw: ${error instanceof Error ? error.message : String(error)}`, events: collect?.() as never });
}

function bigints(_key: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}
