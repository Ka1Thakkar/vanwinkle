import type { ChildProcess } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

/**
 * Temporary paths and release processes that must not outlive vanwinkle.
 * They may hold copies of private databases, so Ctrl-C or a kill removes them
 * too, not only a normal finish.
 */
const paths = new Set<string>();
const running = new Set<() => void>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
let listening = false;

function onSignal(signal: NodeJS.Signals): void {
  for (const stop of running) stop();
  for (const path of paths) {
    try { removeTree(path); } catch { /* nothing more to do on the way out */ }
  }
  stopListening();
  // Another listener means the host program decides what the signal does.
  if (process.listenerCount(signal) === 0) process.exit(128 + constants.signals[signal]);
}

function listen(): void {
  if (listening) return;
  listening = true;
  for (const signal of SIGNALS) process.on(signal, onSignal);
}

function stopListening(): void {
  listening = false;
  for (const signal of SIGNALS) process.removeListener(signal, onSignal);
}

/**
 * Listens only while there is something to clean up, so a host program's
 * signals work as usual otherwise. Node drops a signal that arrived but was
 * not handled yet when its last listener goes, so this waits for the event
 * loop to deliver those first.
 */
function settle(): void {
  if (paths.size + running.size) return;
  setImmediate(() => { if (listening && !(paths.size + running.size)) stopListening(); }).unref();
}

export function trackPath(path: string): string {
  listen();
  paths.add(path);
  return path;
}

/** Makes a tracked temporary directory, listening before it exists. */
export function trackedDirectory(prefix: string): string {
  listen();
  return trackPath(mkdtempSync(prefix));
}

/** Stops tracking a path, and deletes it unless it is to be kept. */
export function releasePath(path: string, keep = false): void {
  if (!keep) removeTree(path);
  paths.delete(path);
  settle();
}

export function trackChild(child: ChildProcess): void {
  child.once("close", trackRunning(() => child.kill("SIGKILL")));
}

/** Calls `stop` if vanwinkle is interrupted, until the returned function is called. */
export function trackRunning(stop: () => void): () => void {
  listen();
  running.add(stop);
  return () => { running.delete(stop); settle(); };
}

/** Deletes a file or directory, even one an app left without permissions. */
export function removeTree(path: string): void {
  const remove = () => rmSync(path, { recursive: true, force: true, maxRetries: 3 });
  try {
    remove();
  } catch {
    unlock(path);
    remove();
  }
}

function unlock(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) unlock(join(path, name));
}
