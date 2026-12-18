import * as Schema from "effect/Schema";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { relative } from "node:path";

/** Leaf file helpers shared by every script; this module imports no sibling. */

/** Live timing evidence gates on Node major 26; the exact patch is a recorded observation. */
export const requiredNodeMajor = 26 as const;

/**
 * The Node major that recorded the immutable Issue 02 baseline.
 *
 * `test/fixtures/timing-boundary.json` names Node 24 forever, as it names the compiler that
 * recorded it. Live runs and the refreshable Issue 14 report gate on `requiredNodeMajor`.
 */
export const baselineNodeMajor = 24 as const;

function nodeMajor(version: string): number {
  const [major] = version.split(".");
  const parsed = Number.parseInt(major ?? "", 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid Node version: ${version}`);
  }
  return parsed;
}

export function assertNodeMajor(version: string = process.versions.node): void {
  if (nodeMajor(version) !== requiredNodeMajor) {
    throw new Error(`Timing evidence requires Node ${requiredNodeMajor}.x, got ${version}`);
  }
}

/** Checks the Node version the immutable Issue 02 baseline records, never the live runtime. */
export function assertBaselineNodeMajor(version: string): void {
  if (nodeMajor(version) !== baselineNodeMajor) {
    throw new Error(
      `The Issue 02 timing baseline was recorded on Node ${baselineNodeMajor}.x, got ${version}`
    );
  }
}

export const issue02TimingCommand = "node scripts/timing.ts --plan issue02 --check" as const;

/**
 * Every command identity an Issue 02 timing artifact may carry.
 *
 * The stored baseline is immutable evidence recorded before the Node-major
 * gate landed, so it still names the `fnm exec` invocation the run used then.
 * A live report must use the current, runtime-independent identity; both are
 * checked against this closed list so neither can drift silently.
 */
export const knownIssue02TimingCommands: readonly string[] = [
  issue02TimingCommand,
  "fnm exec --using 24.13.0 -- node scripts/timing.ts --plan issue02 --check",
];

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Reads a JSON file into the closed `Schema.Json` shape. */
export function decodeJson(path: string): Schema.Json {
  return Schema.decodeUnknownSync(Schema.Json)(JSON.parse(readFileSync(path, "utf8")));
}

/** A path relative to `root` with forward slashes on every platform. */
export function posixRelative(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}
