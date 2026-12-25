/**
 * Ends this process as a crash would. The signal can take a moment to arrive,
 * most of all when a worker thread sends it, so this blocks: code after the
 * crash point must not run in the meantime.
 */
export function killSelf(): never {
  process.kill(process.pid, "SIGKILL");
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
