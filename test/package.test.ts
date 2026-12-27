import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { app } from "./subject/tiny.ts";

const repository = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "vanwinkle-package-"));
const installed = join(root, "node_modules/vanwinkle");
after(() => rmSync(root, { recursive: true, force: true }));

const vanwinkle = (...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(join(root, "node_modules/.bin/vanwinkle"), args, { cwd: root, encoding: "utf8" });
  return { status, output: stdout + stderr };
};

// The package as npm would install it, without needing the network for esbuild.
before(() => {
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--silent", "--pack-destination", root], { cwd: repository, encoding: "utf8" }).replace(/^[^[]*(?=\[)/, "")) as { filename: string }[];
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", ["-xzf", join(root, packed!.filename), "-C", installed, "--strip-components", "1"]);
  for (const name of ["esbuild", "@types"]) symlinkSync(join(repository, "node_modules", name), join(root, "node_modules", name));
  const { bin } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { bin: { vanwinkle: string } };
  mkdirSync(join(root, "node_modules/.bin"));
  chmodSync(join(installed, bin.vanwinkle), 0o755); // as npm does
  symlinkSync(join(installed, bin.vanwinkle), join(root, "node_modules/.bin/vanwinkle"));
  writeFileSync(join(root, "app.mjs"), app(`if (process.env.UNSAFE) bad(db, v); else good(db, v);
const { Worker } = await import("node:worker_threads");
await new Promise((done, fail) => new Worker("", { eval: true }).once("exit", done).once("error", fail));`));
  writeFileSync(join(root, "vanwinkle.config.ts"), `import { defineConfig, type Release } from "vanwinkle";
const release = (v: number): Release => ({ id: "r" + v, schemaVersion: v, module: "./app.mjs" });
export default defineConfig({
  subject: "tiny", database: "tiny.sqlite", refusal: /newer/, fixtures: { dir: "./fixtures" }, cacheDir: "./cache", deterministic: true,
  releases: [release(1), release(2)],
  runtime: { open: (app, path, { schemaVersion }) => app.open(path, schemaVersion), close: (handle) => handle.close(), seed: (handle) => handle.seed() },
});
`);
});

describe("the npm package", () => {
  it("has what it needs and nothing else", () => {
    const files = execFileSync("find", [installed, "-type", "f"], { encoding: "utf8" }).trim().split("\n").map((path) => path.slice(installed.length + 1));
    assert.deepEqual(files.filter((path) => !/^dist\/.*\.(js|d\.ts)$/.test(path)).sort(), ["CHANGELOG.md", "LICENSE", "README.md", "native/recorder.c", "package.json"]);
  });

  it("knows its version", () => {
    const { version } = JSON.parse(readFileSync(join(repository, "package.json"), "utf8")) as { version: string };
    assert.deepEqual(vanwinkle("--version"), { status: 0, output: `${version}\n` });
  });

  it("types a config", () => {
    execFileSync(join(repository, "node_modules/.bin/tsc"), ["--noEmit", "--strict", "--module", "nodenext", "--target", "es2024", "--types", "node", "vanwinkle.config.ts"], { cwd: root, encoding: "utf8" });
  });

  it("captures fixtures and runs every check, with both kinds of instrumentation", () => {
    const captured = vanwinkle("fixtures", "capture");
    assert.equal(captured.status, 0, captured.output);
    const every = vanwinkle("check");
    assert.equal(every.status, 0, every.output);
    assert.match(every.output, /every check passed/);
    const more = vanwinkle("check", "--checks", "power-loss,disk-full,two-copies");
    assert.doesNotMatch(more.output, /could not run/);
    assert.match(more.output, /[1-9]\d* crash points/);
  });

  it("finds an upgrade that a crash breaks", () => {
    process.env.UNSAFE = "1";
    try {
      const { status, output } = vanwinkle("check", "--checks", "crash");
      assert.equal(status, 1, output);
      assert.match(output, /after a crash, r2 cannot open the database: .*duplicate column/);
    } finally {
      delete process.env.UNSAFE;
    }
  });
});
