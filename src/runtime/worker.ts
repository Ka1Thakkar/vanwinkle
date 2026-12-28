/** Loaded with --require in every worker thread a release starts (see `threads.ts`). No top-level await. */
import { appendFileSync, writeFileSync } from "node:fs";
import { getEnvironmentData } from "node:worker_threads";
import { installCrashInstrumentation } from "../crash/instrument.ts";
import { installDeterminism, moveClock } from "./determinism.ts";
import type { ChildResult } from "./protocol.ts";
import { instrumentWorkers, SETUP_KEY, type ThreadSetup } from "./threads.ts";

const setup = getEnvironmentData(SETUP_KEY) as unknown as ThreadSetup | undefined;
if (setup) {
  const write = writeFileSync.bind(null);
  const append = appendFileSync.bind(null);
  if (setup.crash) {
    const { workDir, mode, resultPath, counter, log } = setup.crash;
    installCrashInstrumentation(workDir, mode, (event) => write(resultPath, JSON.stringify({ status: "killed", event } satisfies ChildResult)), {
      counter,
      onEvent: (event) => append(log, `${JSON.stringify(event)}\n`),
    });
  }
  if (setup.laterMs) moveClock(setup.laterMs);
  else if (setup.deterministic) installDeterminism(setup.deterministic);
  instrumentWorkers(setup);
}
