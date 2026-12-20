import type { CanaryIntent, CommitSha, ReleaseIntent, StableIntent, VerifiedRelease } from "./intent.ts";
import type { Registry } from "./npm.ts";
import {
  assertCanaryReleaseVersion,
  compareCanaryVersions,
  compareStableVersions,
  formatCanaryVersion,
  isCanaryReleaseVersion,
  isStableReleaseVersion,
  parseCanaryVersion,
} from "./version.ts";
import type { CanaryVersion, StableVersion } from "./version.ts";

/** Whether `ancestor` is an ancestor of `descendant` in the release checkout. */
export type CommitAncestry = (ancestor: CommitSha, descendant: CommitSha) => boolean;

/** Which published release already covers a commit: a descendant canary, or a stable. */
export type Supersession = "canary-superseded" | "stable-superseded";

/** Whether a commit still owns its canary channel, or which published release already covers it. */
type CanarySupersession = "owned" | Supersession;

/**
 * What publication should do with a verified release against one registry read. Only a canary is
 * ever superseded, so that plan carries the canary's intent.
 */
type PublicationPlan =
  | { kind: "superseded"; reason: Supersession; canary: CanaryIntent }
  | { kind: "publish"; upload: boolean; promote: boolean };

const conflictingCanaryVersion =
  "Commit already has a different canary version or its durable release record is missing";

/** The npm dist-tag a channel promotes: `latest` for stable, `canary` otherwise. */
export function distTagFor(channel: ReleaseIntent["channel"]): "canary" | "latest" {
  return channel === "stable" ? "latest" : "canary";
}

function highestStableVersion(registry: Registry): StableVersion | undefined {
  let highest: StableVersion | undefined;
  for (const version of registry.versions.keys()) {
    if (!isStableReleaseVersion(version)) continue;
    if (highest === undefined || compareStableVersions(version, highest) > 0) highest = version;
  }
  return highest;
}

function publishedCanaryCommits(registry: Registry): { version: CanaryVersion; commit: CommitSha }[] {
  const canaries: { version: CanaryVersion; commit: CommitSha }[] = [];
  for (const [version, published] of registry.versions) {
    if (isCanaryReleaseVersion(version) && published.commit !== undefined) {
      canaries.push({ version, commit: published.commit });
    }
  }
  return canaries;
}

type CanaryHistory = {
  publishedVersion: CanaryVersion | undefined;
  superseded: boolean;
};

function canaryHistory(commit: CommitSha, registry: Registry, isAncestor: CommitAncestry): CanaryHistory {
  const versionsForCommit: CanaryVersion[] = [];
  let diverged = false;
  let descendant = false;
  for (const published of publishedCanaryCommits(registry)) {
    if (published.commit === commit) {
      versionsForCommit.push(published.version);
      continue;
    }
    if (isAncestor(commit, published.commit)) {
      descendant = true;
      continue;
    }
    if (!isAncestor(published.commit, commit)) diverged = true;
  }
  if (versionsForCommit.length > 1) throw new Error(conflictingCanaryVersion);
  if (diverged) throw new Error("Published canary history diverged from main");
  return { publishedVersion: versionsForCommit[0], superseded: descendant };
}

/** The canary a main commit would cut: its source commit, the checked-out line, and the planned base. */
type CanaryTarget = {
  commit: CommitSha;
  current: StableVersion;
  base: StableVersion;
};

/**
 * Whether `commit` still owns the canary channel at `base`. Ancestry covers published canaries and
 * published stables from descendant commits; the base comparison covers stables at or above the base.
 * Callers pass the version of their durable record so a published canary for the same commit and
 * version is owned rather than a conflict.
 */
function canarySupersession(
  commit: CommitSha,
  base: StableVersion,
  registry: Registry,
  isAncestor: CommitAncestry,
  recordedVersion?: CanaryVersion
): CanarySupersession {
  const history = canaryHistory(commit, registry, isAncestor);
  if (history.publishedVersion !== undefined && history.publishedVersion !== recordedVersion) {
    throw new Error(conflictingCanaryVersion);
  }
  if (history.superseded) return "canary-superseded";
  if (descendantStableSupersedes(commit, registry, isAncestor)) return "stable-superseded";
  const highestStable = highestStableVersion(registry);
  if (highestStable !== undefined && compareStableVersions(highestStable, base) >= 0) {
    return "stable-superseded";
  }
  return "owned";
}

/** Why a checked commit does not cut a canary. Each kind renders one log sentence. */
export type CanarySkip = Supersession | "regressed-base";

/** The Canary decision: the version to cut, or the skip and its sentence. */
type CanaryDecision = { cut: CanaryVersion } | { skip: CanarySkip; reason: string };

const skipReasons = {
  "canary-superseded": "Skipping a commit superseded by a published canary",
  "stable-superseded": "Skipping a commit superseded by a stable release",
  "regressed-base": "Skipping a commit superseded by a canary on a newer base",
} satisfies Readonly<Record<CanarySkip, string>>;

function skip(kind: CanarySkip): CanaryDecision {
  return { skip: kind, reason: skipReasons[kind] };
}

/**
 * Numbers the next canary for `base`, or reports `undefined` when a published or reserved canary
 * already belongs to a newer base. A regressed base skips; it never blocks publication.
 */
function nextCanaryVersion(base: StableVersion, taken: readonly string[]): CanaryVersion | undefined {
  let highest = -1n;
  for (const version of taken) {
    if (!isCanaryReleaseVersion(version)) continue;
    const candidate = parseCanaryVersion(version);
    if (compareStableVersions(candidate.base, base) > 0) return undefined;
    if (candidate.base === base && candidate.n > highest) highest = candidate.n;
  }
  return formatCanaryVersion({ base, n: highest + 1n });
}

/**
 * Decides the canary for a checked main commit. Ancestry and the planned base settle whether the
 * commit still owns the channel; published and reserved versions together settle the number, so a
 * reservation is taken even when npm has not seen it yet.
 */
export function decideCanary(
  target: CanaryTarget,
  registry: Registry,
  reserved: readonly CanaryVersion[],
  isAncestor: CommitAncestry
): CanaryDecision {
  if (compareStableVersions(target.base, target.current) <= 0) {
    throw new Error("The planned version must advance the stable version");
  }
  const status = canarySupersession(target.commit, target.base, registry, isAncestor);
  if (status !== "owned") return skip(status);
  const version = nextCanaryVersion(target.base, [...registry.versions.keys(), ...reserved]);
  if (version === undefined) return skip("regressed-base");
  return { cut: version };
}

/** Whether npm already carries this exact archive; a same-version mismatch is fatal. */
export function npmIdentity(release: VerifiedRelease, registry: Registry): "absent" | "match" {
  const existing = registry.versions.get(release.version);
  if (existing === undefined) return "absent";
  if (existing.integrity === undefined) {
    throw new Error(`npm ${release.version} is missing dist integrity`);
  }
  if (existing.integrity !== release.integrity || existing.commit !== release.commit) {
    throw new Error(`npm ${release.version} does not match the recorded archive and commit`);
  }
  return "match";
}

function descendantStableSupersedes(
  commit: CommitSha,
  registry: Registry,
  isAncestor: CommitAncestry
): boolean {
  for (const [version, published] of registry.versions) {
    if (!isStableReleaseVersion(version) || published.commit === undefined) continue;
    if (isAncestor(commit, published.commit)) return true;
  }
  return false;
}

/** The placeholder npm tags `latest` with when staged publishing creates a package name. */
const npmStagePlaceholder = "0.0.0-stage";

/**
 * Whether a stable moves `latest`: it outranks the version `latest` holds, and no stable npm lists
 * is newer. The second condition keeps a retry from moving `latest` back when its read of the tag
 * predates a newer job's promotion but its version list already shows that newer stable; a read
 * whose version list also predates it cannot tell, and this decision does not claim to.
 */
function stableTakesLatest(release: StableIntent, registry: Registry): boolean {
  const highest = highestStableVersion(registry);
  return (
    stableOutranksLatest(release, registry) &&
    (highest === undefined || compareStableVersions(release.version, highest) >= 0)
  );
}

/**
 * Whether a stable outranks the version on `latest`. An older stable on `latest` yields to a newer
 * stable. A legacy canary yields to a stable at or past its base. npm's staged-publishing
 * placeholder yields to any stable. Any other version on `latest` is one this engine never cuts, so
 * planning fails closed.
 */
function stableOutranksLatest(release: StableIntent, registry: Registry): boolean {
  const current = registry.tags.get(distTagFor(release.channel));
  if (current === undefined) return true;
  if (current === release.version) return false;
  if (isStableReleaseVersion(current)) return compareStableVersions(release.version, current) > 0;
  if (isCanaryReleaseVersion(current)) {
    return compareStableVersions(release.version, parseCanaryVersion(current).base) >= 0;
  }
  if (current === npmStagePlaceholder) return true;
  throw new Error(`npm latest holds ${current}, which is neither a stable nor a canary release`);
}

function canaryTakesTag(release: CanaryIntent, registry: Registry): boolean {
  const current = registry.tags.get(distTagFor(release.channel));
  if (current === undefined) return true;
  if (current === release.version) return false;
  // Reachable only once canarySupersession accepted this commit's ancestry, so a tagged canary that
  // records its source commit is behind us. Versions predating that metadata fall back to suffix order.
  if (registry.versions.get(current)?.commit !== undefined) return true;
  return compareCanaryVersions(release.version, assertCanaryReleaseVersion(current)) > 0;
}

/**
 * Decides what `release` needs against the registry: upload a missing archive, promote a dist-tag,
 * both, or nothing because a newer release supersedes it, naming which kind of release does. A
 * same-version identity mismatch throws.
 */
export function planPublication(
  release: VerifiedRelease,
  registry: Registry,
  isAncestor: CommitAncestry
): PublicationPlan {
  const published = npmIdentity(release, registry) === "match";
  if (release.channel === "stable") {
    return { kind: "publish", upload: !published, promote: stableTakesLatest(release, registry) };
  }
  const status = canarySupersession(
    release.commit,
    parseCanaryVersion(release.version).base,
    registry,
    isAncestor,
    release.version
  );
  if (status !== "owned") {
    return published
      ? { kind: "publish", upload: false, promote: false }
      : {
          kind: "superseded",
          reason: status,
          canary: { channel: "canary", version: release.version, commit: release.commit },
        };
  }
  return { kind: "publish", upload: !published, promote: canaryTakesTag(release, registry) };
}
