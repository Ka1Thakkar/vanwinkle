/** What a finding means for someone who uses the app, in one sentence. */
import type { CheckName, Finding } from "./context.ts";

/** What happened to the user before things went wrong. */
const CAUSES: Partial<Record<CheckName | "fixtures", string>> = {
  "crash": "If the app is killed while it upgrades the database",
  "power-loss": "If the power goes while the app upgrades the database",
  "disk-full": "If the disk fills up while the app upgrades the database",
  "read-only": "If the app may not write to the database when it upgrades it",
  "two-copies": "If the app is started twice and both copies upgrade the database",
  "still-open": "If an older version still has the database open during the upgrade",
  "old-and-new": "If an older version opens the database while the new one upgrades it",
};

/** Kinds of problem. Findings that are none of these have no `problem`, and are shown as they are. */
const PROBLEMS = {
  "upgrade-fails": () => "After updating, the app cannot open the database.",
  "unreadable": () => "After updating, SQLite cannot read the database.",
  "wrong-version": () => "After updating, the database is not at the schema version it should be at.",
  "unhealthy": () => "After updating, the database does not pass SQLite's own checks.",
  "invariant": () => "After updating, the data breaks a rule from the config.",
  "data-changed": () => "Updating loses or changes data.",
  "shown-differently": () => "After updating, the app shows something else than before.",
  "reopen-fails": () => "After updating, the app opens the database once, and then not again.",
  "reopen-changes": () => "After updating, opening the database again changes it.",
  "step-fails": () => "Installing every version in between fails.",
  "path-dependent": () => "Skipping versions gives a different database than installing every one.",
  "not-like-new": () => "An updated database is not built like a new one.",
  "same-version-differs": () => "Two releases with the same schema version build different databases.",
  "not-refused": () => "An older version opens a newer database instead of refusing it.",
  "newer-changed": () => "An older version changes a newer database.",
  "refused-oddly": () => "An older version fails on a newer database, but not with the message it should give.",
  "sqlite-fails": () => "With one of the SQLite versions in the config, the app cannot open the database.",
  "sqlite-differs": () => "With one of the SQLite versions in the config, updating gives a different database.",

  // After something went wrong during the upgrade. These start with the cause.
  "cannot-recover": (cause) => `${cause}, it cannot open the database the next time.`,
  "recovers-wrong": (cause) => `${cause}, the next start does not put it right: the database is not as a normal upgrade leaves it.`,
  "files-pile-up": (cause) => `${cause}, it leaves files behind, and more every time.`,
  "files-stay": (cause) => `${cause}, it leaves files behind that are still there when the config says they are gone.`,
  "files-left": (cause) => `${cause}, it leaves files behind.`,
  "silently-incomplete": (cause) => `${cause}, it reports no error, but the upgrade is not complete.`,
  "old-changes": (cause) => `${cause} and the user goes back to the older version, that version refuses the database but changes it.`,
  "old-not-refused": (cause) => `${cause} and the user goes back to the older version, that version opens a database that is already newer.`,
  "old-differs": (cause) => `${cause} and the user goes back to the older version, that version opens the database, but not everything is as it was.`,
  "old-fails": (cause) => `${cause} and the user goes back to the older version, that version cannot open the database.`,

  // Two processes at once.
  "copy-fails": (cause) => `${cause}, one of them can fail with an error.`,
  "copy-hangs": (cause) => `${cause}, one of them can hang.`,
  "together-wrong": (cause) => `${cause}, the result can differ from a normal upgrade.`,
  "together-breaks": (cause) => `${cause}, the app may not be able to open it afterwards.`,
  "write-lost": (cause) => `${cause}, what the user saves there can be lost, though that version reports that it was saved.`,
} satisfies Record<string, (cause: string) => string>;

export type Problem = keyof typeof PROBLEMS;

/** The sentence for a finding, or undefined when it fits no known problem. */
export function meaning(finding: Finding): string | undefined {
  if (!finding.problem) return undefined;
  return PROBLEMS[finding.problem](CAUSES[finding.check] ?? "");
}

/** Where the README says what to do about a check that fails. */
export const helpFor = (check: Finding["check"]) => `https://github.com/Ka1Thakkar/vanwinkle#${check}-fails`;
