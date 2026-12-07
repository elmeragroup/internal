import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import { lift, liftPromise } from "./errors.ts";
import type { ReleaseError } from "./errors.ts";
import { readManifestVersion } from "./files.ts";
import { GitHubPullRequest } from "./github.ts";
import type { GitHubClient } from "./github.ts";
import type { CommitSha } from "./intent.ts";
import { assertStableReleaseVersion, compareStableVersions } from "./version.ts";
import type { StableVersion } from "./version.ts";

/** Which release line the checked-out manifest puts a main commit on. */
export type ReleaseLine =
  | { channel: "stable"; version: StableVersion }
  | { channel: "canary"; current: StableVersion };

/** Reads the checked-out manifest's version and requires it to be a stable release version. */
export function readStableVersion(packageDirectory: string): Effect.Effect<StableVersion, ReleaseError> {
  return lift(() => assertStableReleaseVersion(readManifestVersion(packageDirectory)));
}

function changesetsConsumed(root: string): void {
  const pending = readdirSync(resolve(root, ".changeset")).filter(
    (name) => name.endsWith(".md") && name !== "README.md"
  );
  if (pending.length !== 0)
    throw new Error("Release PR did not consume all changesets; refresh it against main before merging");
}

function changelogNamesVersion(packageDirectory: string, version: StableVersion): void {
  const changelog = readFileSync(resolve(packageDirectory, "CHANGELOG.md"), "utf8");
  if (!changelog.split("\n").includes(`## ${version}`))
    throw new Error("Stable version is missing from the changelog");
}

/** Fails while the checkout still holds a pending `.changeset/*.md` file. */
export function assertChangesetsConsumed(root: string): Effect.Effect<void, ReleaseError> {
  return lift(() => changesetsConsumed(root));
}

/** Fails unless the package's `CHANGELOG.md` has a `## <version>` heading. */
export function assertChangelogNamesVersion(
  packageDirectory: string,
  version: StableVersion
): Effect.Effect<void, ReleaseError> {
  return lift(() => changelogNamesVersion(packageDirectory, version));
}

/** The release PR is complete only when its stable bump, changelog, and consumed changesets agree. */
export function assertStableBump(
  previous: StableVersion,
  current: StableVersion,
  root: string,
  packageDirectory: string
): Effect.Effect<void, ReleaseError> {
  return lift(() => {
    if (compareStableVersions(current, previous) <= 0) throw new Error("Stable version must increase");
    changesetsConsumed(root);
    changelogNamesVersion(packageDirectory, current);
  });
}

/**
 * Reads the checked-out manifest and decides the line. A stable bump is returned only after every
 * condition holds, so the checks cannot be reordered apart by a later edit.
 */
export type StableReleaseGate = (
  commit: CommitSha,
  previous: StableVersion
) => Effect.Effect<ReleaseLine, ReleaseError>;

/** Only the merge of the generated release PR may raise the published stable version. */
async function assertMergedReleasePullRequest(
  client: GitHubClient,
  commit: CommitSha,
  trackedBranch: string
): Promise<void> {
  const pulls = await client.jsonFrom(
    `${client.root}/commits/${commit}/pulls?per_page=100`,
    Schema.Array(GitHubPullRequest),
    "commit pull requests"
  );
  const releaseHead = `changeset-release/${trackedBranch}`;
  const merged = pulls.some(
    (pull) =>
      pull.merged_at !== null &&
      pull.merge_commit_sha === commit &&
      pull.head.ref === releaseHead &&
      pull.base.ref === trackedBranch &&
      pull.head.repo.full_name === client.repository
  );
  if (!merged) {
    throw new Error(`A stable version change must come from a merged ${releaseHead} PR`);
  }
}

/**
 * Builds the gate over one checkout and GitHub repository. `trackedBranch` is the base branch name
 * without its `origin/` prefix; a version change is accepted only from a merged release PR whose
 * head is `changeset-release/<trackedBranch>` in this repository.
 */
export function createStableReleaseGate(
  client: GitHubClient,
  root: string,
  packageDirectory: string,
  trackedBranch: string
): StableReleaseGate {
  return (commit, previous) =>
    Effect.gen(function* () {
      const current = yield* readStableVersion(packageDirectory);
      if (current === previous) return { channel: "canary", current } as const;
      yield* assertStableBump(previous, current, root, packageDirectory);
      yield* liftPromise(() => assertMergedReleasePullRequest(client, commit, trackedBranch));
      return { channel: "stable", version: current } as const;
    });
}
