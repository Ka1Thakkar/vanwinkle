import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Release } from "./config.ts";
import { commitInfo, commitsTouching, resolveCommit, taggedCommits, showFile, showFolder, type CommitInfo } from "./git.ts";
import type { GitSource } from "./materialize.ts";
import type { MigrationFormat } from "./migrations.ts";

/**
 * Finds releases in git history: for each schema version, the first commit
 * whose migrations file declares it or, with `tags`, the first tagged one. That
 * commit writes the fixture for that version.
 */
export interface DiscoverConfig {
  /**
   * Histories to scan, oldest first. A later history may pick up where an
   * earlier one stops, for example a project that moved to a fresh public repo.
   */
  readonly sources: readonly {
    readonly repo: string;
    readonly ref: string;
    /** Overrides the top-level `firstParent` for this history. */
    readonly firstParent?: boolean;
    /** Overrides the top-level `tags` for this history. */
    readonly tags?: string;
  }[];
  /**
   * Only look at tagged commits, with tags that match this glob, such as `v*`:
   * the versions users could install. Commits in between, whose migrations may
   * have changed before they shipped, are left out. The release being tested is
   * then `ref` itself, looked up on every run, so `HEAD` tests what is checked out.
   */
  readonly tags?: string;
  /**
   * The file whose history defines the schema versions, relative to the
   * repository root. Not needed with `Config.migrations`, which names a folder.
   */
  readonly file?: string;
  /** Reads the schema version from the file: the largest first capture group. Default `version: N`. */
  readonly pattern?: RegExp;
  /**
   * Follow only the first parent, so a merged branch counts when it lands, not
   * at its work-in-progress commits. Default true. Turn it off for a history
   * that was merged as one big branch.
   */
  readonly firstParent?: boolean;
  /** Output file, relative to the config file. Default `releases.json`. */
  readonly out?: string;
}

export interface DiscoveredRelease {
  readonly id: string;
  readonly schemaVersion: number;
  /** Relative to the releases file. */
  readonly repo: string;
  readonly commit: string;
  readonly date: string;
  readonly subject: string;
  /**
   * `introduces`: the first commit with this schema version; it writes the fixture.
   * `last`: the last commit at this version, when the file changed after it was introduced.
   * `head`: the tip of the last source, the release being tested. With `tags`,
   * its `commit` is the ref, so it moves along.
   */
  readonly role: "introduces" | "last" | "head";
  /** Set when `commit` is a ref, which may be at a version nobody has yet. */
  readonly unreleased?: true;
}

export interface ReleasesFile {
  readonly file: string;
  readonly releases: readonly DiscoveredRelease[];
}

export interface DiscoveryResult {
  readonly path: string;
  readonly releases: readonly DiscoveredRelease[];
  /** Human-readable differences from the previous file, if there was one. */
  readonly changes: readonly string[];
  /** Commits whose schema version went backwards (reverts). They are skipped. */
  readonly skipped: readonly string[];
  /** Why the previous file no longer covers every schema version, if so. */
  readonly outdated: readonly string[];
}

const DEFAULT_PATTERN = /\bversion\s*:\s*(\d+)/g;

export function schemaVersionIn(text: string, pattern: RegExp = DEFAULT_PATTERN): number | undefined {
  const global = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
  let max: number | undefined;
  for (const match of text.matchAll(global)) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && (max === undefined || value > max)) max = value;
  }
  return max;
}

/** With `write: false` the releases file stays as it is, and only the result says what would change. */
export function discoverReleases(discover: DiscoverConfig, configDirectory: string, migrations?: MigrationFormat, { write = true }: { readonly write?: boolean } = {}): DiscoveryResult {
  if (migrations && !migrations.folder !== !migrations.describe) throw new Error("migrations needs both folder and describe for releases discover, or neither");
  const describe = migrations?.describe?.bind(migrations);
  const path = migrations?.folder ?? discover.file;
  if (!path) throw new Error("discover needs file, or migrations with folder and describe in the config");
  /** The schema version at a commit, and text that changes when its migrations do. */
  const read = (repo: string, commit: string): { version?: number; text?: string } => {
    if (describe) {
      const found = describe(showFolder(repo, commit, path));
      return { version: found?.version, text: found?.fingerprint };
    }
    const text = showFile(repo, commit, path);
    return { text, version: text === undefined ? undefined : schemaVersionIn(text, discover.pattern) };
  };
  if (!discover.sources.length) throw new Error("discover.sources is empty");
  const out = resolve(configDirectory, discover.out ?? "releases.json");
  const relativeRepo = (repo: string) => relative(dirname(out), repo) || ".";
  const releases: DiscoveredRelease[] = [];
  const skipped: string[] = [];
  let highest = -Infinity;
  let last: { repo: string; commit: string; version: number; text: string; ref?: string } | undefined;
  // The newest commit at the current highest version whose file differs from
  // the introducing commit's. Migrations edited after they were introduced
  // show up as a second release at the same version.
  let introducedText: string | undefined;
  let edited: { repo: string; info: CommitInfo & { readonly tag?: string }; text: string } | undefined;
  const flushEdited = () => {
    if (!edited) return;
    releases.push({
      id: edited.info.tag ?? `v${highest}-last@${edited.info.commit.slice(0, 7)}`, schemaVersion: highest, repo: relativeRepo(edited.repo),
      commit: edited.info.commit, date: edited.info.date, subject: edited.info.subject, role: "last",
    });
    edited = undefined;
  };

  for (const source of discover.sources) {
    const repo = resolve(configDirectory, source.repo);
    const tags = source.tags ?? discover.tags;
    const commits: readonly (CommitInfo & { readonly tag?: string })[] = tags === undefined
      ? commitsTouching(repo, source.ref, path, source.firstParent ?? discover.firstParent ?? true)
      : taggedCommits(repo, tags);
    if (tags !== undefined && !commits.length) throw new Error(`No tag matches ${tags} in ${repo}. If it is a fresh clone, fetch the tags (actions/checkout: fetch-depth: 0).`);
    for (const info of commits) {
      const { text, version } = read(repo, info.commit);
      if (version === undefined) continue;
      if (version < highest) {
        skipped.push(`${info.commit.slice(0, 12)} (${source.repo}) declares schema ${version} after ${highest} was introduced: ${info.subject}`);
        continue;
      }
      if (version > highest) {
        flushEdited();
        releases.push({
          id: info.tag ?? `v${version}@${info.commit.slice(0, 7)}`, schemaVersion: version, repo: relativeRepo(repo),
          commit: info.commit, date: info.date, subject: info.subject, role: "introduces",
        });
        highest = version;
        introducedText = text;
      } else if (text !== introducedText) {
        // Kept even if a later commit restores the original: databases from
        // this commit exist either way.
        edited = { repo, info, text: text! };
      }
    }
    const tip = resolveCommit(repo, source.ref);
    const { text: tipText, version: tipVersion } = read(repo, tip);
    if (tipVersion !== undefined) last = { repo, commit: tip, version: tipVersion, text: tipText!, ...(tags === undefined ? {} : { ref: source.ref }) };
  }
  // For the newest version, the head release stands in for its last edit, unless the edit was undone since.
  if (!(last && last.version === highest && last.text === edited?.text && last.commit !== releases.at(-1)?.commit)) flushEdited();
  if (!releases.length) throw new Error(`No schema versions found in the history of ${path}`);

  // The target is what ships next: the tip of the newest history.
  if (last && (last.ref !== undefined || last.commit !== releases.at(-1)!.commit)) {
    if (last.version < highest) throw new Error(`The tip of the last source declares schema ${last.version}, below ${highest}`);
    const info = commitInfo(last.repo, last.commit);
    // A ref moves along, so nothing about today's commit belongs in the file.
    releases.push(last.ref !== undefined ? {
      id: "head", schemaVersion: last.version, repo: relativeRepo(last.repo), commit: last.ref, date: "", subject: `whatever ${last.ref} is when it runs`, role: "head", unreleased: true,
    } : {
      id: `head@${last.commit.slice(0, 7)}`, schemaVersion: last.version, repo: relativeRepo(last.repo),
      commit: last.commit, date: info.date, subject: info.subject, role: "head",
    });
  }

  const previous = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as ReleasesFile) : undefined;
  const changes = previous ? diffReleases(previous.releases, releases) : [];
  const next: ReleasesFile = { file: path, releases };
  if (write) writeFileSync(out, `${JSON.stringify(next, null, 2)}\n`);
  return { path: out, releases, changes, skipped, outdated: previous ? missingFrom(previous.releases, releases) : [`${out} does not exist`] };
}

/**
 * What makes a releases file miss a schema version, or say the wrong one. Later
 * edits at the same version and a head that moved on are left out: those
 * happen all the time, and do not take away coverage.
 */
function missingFrom(before: readonly DiscoveredRelease[], after: readonly DiscoveredRelease[]): string[] {
  const problems: string[] = [];
  const introduced = new Map(before.filter((r) => r.role === "introduces").map((r) => [r.schemaVersion, r]));
  for (const release of after.filter((r) => r.role === "introduces")) {
    const was = introduced.get(release.schemaVersion);
    if (!was) problems.push(`schema ${release.schemaVersion} is missing (${release.id})`);
    else if (was.commit !== release.commit) problems.push(`schema ${release.schemaVersion} comes from ${release.id} now, not from ${was.id}`);
  }
  const [was, now] = [before, after].map((list) => list.find((r) => r.role === "head"));
  if (was && now && was.schemaVersion !== now.schemaVersion) problems.push(`the release being tested has schema ${now.schemaVersion}, not ${was.schemaVersion}`);
  return problems;
}

function diffReleases(before: readonly DiscoveredRelease[], after: readonly DiscoveredRelease[]): string[] {
  const changes: string[] = [];
  const key = (r: DiscoveredRelease) => `${r.role}:${r.schemaVersion}`;
  const old = new Map(before.map((r) => [key(r), r]));
  for (const release of after) {
    const was = old.get(key(release));
    old.delete(key(release));
    if (!was) changes.push(`+ ${release.id} (schema ${release.schemaVersion})`);
    else if (was.commit !== release.commit) {
      changes.push(`~ schema ${release.schemaVersion} ${release.role}: ${was.commit.slice(0, 12)} → ${release.commit.slice(0, 12)}${release.role === "introduces" ? " (history changed: its fixture was written by a different commit)" : ""}`);
    }
  }
  for (const release of old.values()) changes.push(`- ${release.id} (schema ${release.schemaVersion})`);
  return changes;
}

export type BuildOptions = Omit<GitSource, "repo" | "commit">;

/**
 * Turns a releases file into config releases. Use it from a config file:
 *
 *   releases: gitReleases(new URL("./releases.json", import.meta.url), { entry: "packages/storage/src/index.ts" })
 *
 * A missing file gives no releases, so `vanwinkle releases discover` can run first.
 */
export function gitReleases(
  file: string | URL,
  build: BuildOptions | ((release: DiscoveredRelease) => BuildOptions & { readonly options?: unknown }) = {},
): Release[] {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  if (!isAbsolute(path)) throw new Error("gitReleases needs an absolute path or a file URL (use new URL(..., import.meta.url))");
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as ReleasesFile;
  return parsed.releases.map((release) => {
    const { options, ...buildOptions } = typeof build === "function" ? build(release) : { ...build, options: undefined };
    return {
      id: release.id,
      schemaVersion: release.schemaVersion,
      source: { ...buildOptions, repo: resolve(dirname(path), release.repo), commit: release.commit },
      ...(options === undefined ? {} : { options }),
      ...(release.unreleased ? { unreleased: true } : {}),
    };
  });
}
