import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

import { withoutReleaseCredentials } from "./credentials.ts";
import { lift } from "./errors.ts";
import type { ReleaseError } from "./errors.ts";
import { readJson } from "./json.ts";
import { assertStableReleaseVersion, nextPatchVersion } from "./version.ts";
import type { StableVersion } from "./version.ts";

// The plan file lives inside the ignored scratch directory.
const planFileName = ".artifacts/changeset-release-plan.json";

const ChangesetConfig = Schema.Struct({
  baseBranch: Schema.String,
});

// Changesets omits `newVersion` for a workspace package without a `version`, such as a private app
// listed as a `none` dependent of the public package.
const PlannedReleaseEntry = Schema.Struct({
  name: Schema.String,
  type: Schema.String,
  newVersion: Schema.optionalKey(Schema.String),
});

const ChangesetPlan = Schema.Struct({
  releases: Schema.Array(PlannedReleaseEntry),
});

/** One entry of the Changesets release plan; `type` is `none` for a package that stays put. */
export type PlannedRelease = typeof PlannedReleaseEntry.Type;

function changesetBin(checkoutRoot: string): string {
  return createRequire(resolve(checkoutRoot, "package.json")).resolve("@changesets/cli/bin.js");
}

/**
 * Reads the Changesets base branch from the consuming checkout. Throws when the config is absent,
 * invalid, or names a local branch instead of a remote-tracking `origin/<branch>` ref.
 */
export function changesetBaseBranch(checkoutRoot: string): string {
  const base = readJson(resolve(checkoutRoot, ".changeset/config.json"), ChangesetConfig).baseBranch;
  if (!base.startsWith("origin/")) {
    throw new Error("Changesets baseBranch must be a remote-tracking ref (origin/<branch>)");
  }
  return base;
}

/**
 * Asks Changesets which releases the pending changesets in `checkoutRoot` would produce.
 *
 * The load-bearing property of the pinned CLI is that it resolves the configured `baseBranch`
 * through `git merge-base`, which is why `.changeset/config.json` names `origin/<branch>` — the
 * publisher runs in a detached checkout of one commit, where a bare branch name does not resolve.
 * Passing `--since` is not a substitute: it also filters out every changeset added before that ref,
 * which would silently plan the wrong version.
 *
 * The CLI binary is resolved from the consuming checkout, never from this package's location. It is
 * dependency code that needs only the checkout, so it runs without the release credentials.
 */
export function readReleasePlan(checkoutRoot: string): readonly PlannedRelease[] {
  const planPath = resolve(checkoutRoot, planFileName);
  mkdirSync(dirname(planPath), { recursive: true });
  try {
    execFileSync(process.execPath, [changesetBin(checkoutRoot), "status", "--output", planPath], {
      cwd: checkoutRoot,
      encoding: "utf8",
      env: withoutReleaseCredentials(process.env),
      stdio: "pipe",
    });
    return readJson(planPath, ChangesetPlan).releases;
  } catch (error) {
    const message = error instanceof Error ? error.message : "changeset status failed";
    const stderr = error instanceof Error && "stderr" in error ? error.stderr : undefined;
    const details = Schema.is(Schema.String)(stderr) ? stderr : "";
    throw new Error(details === "" ? message : `${message}\n${details}`, { cause: error });
  } finally {
    rmSync(planPath, { force: true });
  }
}

/** The stable version a fresh canary counts up from: the planned release, else the next patch. */
export function plannedCanaryBase(
  current: StableVersion,
  packageName: string,
  checkoutRoot: string
): Effect.Effect<StableVersion, ReleaseError> {
  return lift(() => {
    const planned = readReleasePlan(checkoutRoot).filter(
      (release) => release.name === packageName && release.type !== "none"
    );
    if (planned.length > 1) throw new Error("Multiple release plans for the public package");
    const release = planned[0];
    if (release === undefined) return nextPatchVersion(current);
    if (release.newVersion === undefined) {
      throw new Error(`The release plan for ${packageName} has no newVersion`);
    }
    return assertStableReleaseVersion(release.newVersion);
  });
}
