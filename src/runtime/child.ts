/**
 * Child-process entry point: opens one database with one release's own code.
 * It runs in its own process so a simulated crash (SIGKILL) and any
 * process-wide state in the release stay isolated.
 *
 *   node child.ts <job.json>
 */
import "../self.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Runtime } from "../config.ts";
import type { CrashEvent } from "../crash/instrument.ts";
import { killSelf } from "../crash/kill.ts";
import { plainValue } from "../plain.ts";
import type { ChildJob, ChildResult } from "./protocol.ts";

/** How long work a release started may go on after `runtime.close` before it is cut off. */
const SETTLE_MS = 5_000;

const job = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as ChildJob;
// Keep real functions for vanwinkle's own use before any patching.
const writeResult = writeFileSync.bind(null);
const readLog = readFileSync.bind(null);
const setTimer = setTimeout;
const exists = existsSync.bind(null);
const result = (value: ChildResult) => writeResult(job.resultPath, JSON.stringify(value));

const { loadConfig, refusalFor } = await import("../config.ts");
let collect: (() => CrashEvent[]) | undefined;
const threads: { crash?: import("./threads.ts").ThreadSetup["crash"]; deterministic?: import("./determinism.ts").DeterminismOptions; laterMs?: number } = {};
if (job.crash) {
  const { installCrashInstrumentation } = await import("../crash/instrument.ts");
  const log = join(dirname(job.resultPath), "worker-events.jsonl");
  const counter = new Int32Array(new SharedArrayBuffer(4));
  threads.crash = { workDir: job.workDir, mode: job.crash, resultPath: job.resultPath, counter, log };
  const own = installCrashInstrumentation(job.workDir, job.crash, (event) => result({ status: "killed", event }), { counter });
  collect = () => {
    const fromWorkers = existsSync(log) ? String(readLog(log)).trim().split("\n").map((line) => JSON.parse(line) as CrashEvent) : [];
    return [...own(), ...fromWorkers].sort((a, b) => a.index - b.index);
  };
}

const loaded = await loadConfig(job.configPath);
const configured = loaded.config.releases.find((r) => r.id === job.releaseId);
if (!configured) throw new Error(`Unknown release ${job.releaseId}`);
const release = { ...configured, directory: job.directory };
const runtime = loaded.config.runtime as Runtime;
if (job.laterMs) {
  (await import("./determinism.ts")).moveClock(job.laterMs);
  threads.laterMs = job.laterMs;
} else if (loaded.config.deterministic && job.op !== "seed") {
  const { installDeterminism } = await import("./determinism.ts");
  threads.deterministic = typeof loaded.config.deterministic === "object" ? loaded.config.deterministic : {};
  installDeterminism(threads.deterministic);
}
if (threads.crash || threads.deterministic || threads.laterMs) (await import("./threads.ts")).instrumentWorkers(threads);
const module = await import(pathToFileURL(job.modulePath).href);

let handle: unknown;
try {
  handle = await runtime.open(module, job.dbPath, release);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const refusal = refusalFor(loaded, release);
  result({ status: refusal?.test(message) ? "refused" : "error", message, events: collect?.() });
  process.exit(0);
}

// Name the step that failed: an error in runtime.probe is a config problem, not a failed upgrade.
let stage = "runtime.seed";
let probe: unknown;
try {
  if (job.op === "seed") {
    if (!runtime.seed) throw new Error("runtime.seed is required to capture seeded fixtures");
    await runtime.seed(handle, release, module, job.seed);
    if (job.abandon) {
      result({ status: "ok" });
      killSelf();
    }
  }
  if (job.op === "use") {
    writeResult(job.hold!.ready, "");
    while (!exists(job.hold!.go)) await new Promise((done) => setTimer(done, 5));
    stage = "runtime.use";
    await runtime.use?.(handle, release, module);
  }
  stage = "runtime.probe";
  if (job.probe && runtime.probe) probe = plainValue(await runtime.probe(handle, release, module), "runtime.probe");
  stage = "runtime.close";
  await runtime.close(handle, release);
} catch (error) {
  // An app that could not write goes on, and closes the database some time later.
  if (stage === "runtime.use") try { await runtime.close(handle, release); } catch { /* the first error is the one to report */ }
  result({ status: "error", message: `opened, then ${stage} threw: ${error instanceof Error ? error.message : String(error)}`, events: collect?.() });
  process.exit(0);
}

// The run is only a success once everything the release started has finished:
// an error in work it left behind ends this process with a non-zero code and
// no result, which the parent reports.
let lingering = false;
process.on("exit", (code) => {
  if (code === 0) result({ status: "ok", probe, events: collect?.(), ...(lingering ? { lingering } : {}) });
});
setTimer(() => { lingering = true; process.exit(0); }, SETTLE_MS).unref();
