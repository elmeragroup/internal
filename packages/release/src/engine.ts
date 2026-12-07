import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { resolve } from "node:path";

import { verifyReleaseArchive } from "./archive.ts";
import { lift, ReleaseError } from "./errors.ts";
import { packageManifestGitPath } from "./files.ts";
import type { ReleasePackage } from "./files.ts";
import {
  assertChangelogNamesVersion,
  assertChangesetsConsumed,
  assertStableBump,
  createStableReleaseGate,
  readStableVersion,
} from "./gate.ts";
import type { StableReleaseGate } from "./gate.ts";
import { createCommitAncestry, createGitPort } from "./git.ts";
import type { GitPort } from "./git.ts";
import { createGitHubClient, releaseEnvironment } from "./github.ts";
import type { ReleaseEnvironment } from "./github.ts";
import { assertCommit } from "./intent.ts";
import type { CanaryIntent, CommitSha, ReleaseIntent, StableIntent, VerifiedRelease } from "./intent.ts";
import { createNpmPublisher, readRegistry } from "./npm.ts";
import { changesetBaseBranch, plannedCanaryBase } from "./plan.ts";
import { decideCanary } from "./policy.ts";
import { liveConfirmation, publishVerifiedRelease } from "./publication.ts";
import type { PublicationDeps } from "./publication.ts";
import { decodeRecordTag, recordTagText } from "./record-tag.ts";
import { recordTestedVersions } from "./record.ts";
import { createReleaseStore } from "./store.ts";
import type { ReleaseStore, SavedRelease } from "./store.ts";
import { parseTestedVersions, sameTestedVersions } from "./tested-versions.ts";
import type { TestedVersions } from "./tested-versions.ts";
import { compareStableVersions } from "./version.ts";
import type { StableVersion } from "./version.ts";

/**
 * Consumer seam: stamp packed identity, build, pack, verify, and return the archive bytes the
 * engine records. Retry never calls this.
 */
export type PackAndVerify = {
  pack: (intent: ReleaseIntent) => Uint8Array;
};

/**
 * Dependencies shared by the retry and checked-commit paths: the record store, the ancestry
 * oracle, the registry, the npm publisher, and archive verification. Deliberately free of git,
 * the stable gate, and the Changesets base branch, so a retry never reads branch configuration.
 */
export type ReleaseDeps = PublicationDeps & {
  store: ReleaseStore;
  verifyArchive: (
    intent: ReleaseIntent,
    bytes: Uint8Array
  ) => Effect.Effect<VerifiedRelease, ReleaseError, Scope.Scope>;
  log: (message: string) => void;
};

/** `ReleaseDeps` plus the branch-scoped ports the checked-commit plan needs. */
export type CheckedCommitDeps = ReleaseDeps & {
  git: GitPort;
  stableGate: StableReleaseGate;
  plannedCanaryBase: (current: StableVersion) => Effect.Effect<StableVersion, ReleaseError>;
};

/** Optional inputs of a checked-commit publication. */
export type CheckedCommitOptions = {
  /** The stable versions the caller's checks tested together; written only on a stable record. */
  readonly tested?: TestedVersions;
};

type RecordedRelease = {
  saved: SavedRelease;
  release: VerifiedRelease;
};

/**
 * On resume the record's own tested versions are authoritative: a record is never rewritten, so a
 * different map from this run is logged rather than failing and stranding the draft.
 */
function logResumedTestedVersions(
  saved: SavedRelease,
  tested: TestedVersions | undefined,
  log: (message: string) => void
): void {
  if (sameTestedVersions(saved.tested, tested)) return;
  const tag = recordTagText(saved.tag);
  if (saved.tag.generation === "legacy") {
    log(`Record ${tag} predates tested versions; the tested versions of this run are not written to it`);
    return;
  }
  const recorded = saved.tested === undefined ? "none" : JSON.stringify(saved.tested);
  log(
    `Record ${tag} keeps its tested versions (${recorded}); this run's tested versions differ and are not written`
  );
}

/** Reserves the record, then packs, verifies, and uploads its archive. Resuming never repacks. */
function recordRelease(
  intent: ReleaseIntent,
  tested: TestedVersions | undefined,
  adapter: PackAndVerify,
  deps: ReleaseDeps
): Effect.Effect<RecordedRelease, ReleaseError, Scope.Scope> {
  return Effect.gen(function* () {
    const saved = yield* deps.store.create(intent, tested);
    logResumedTestedVersions(saved, tested, deps.log);
    if (saved.asset.state === "uploaded") {
      const bytes = yield* deps.store.download(saved);
      const release = yield* deps.verifyArchive(intent, bytes);
      return { saved, release };
    }
    const bytes = yield* lift(() => adapter.pack(intent));
    const release = yield* deps.verifyArchive(intent, bytes);
    const uploaded = yield* deps.store.upload(saved, bytes);
    return { saved: uploaded, release };
  });
}

function finishRelease(
  saved: SavedRelease,
  release: VerifiedRelease,
  pkg: ReleasePackage,
  deps: ReleaseDeps
): Effect.Effect<void, ReleaseError> {
  return Effect.gen(function* () {
    const result = yield* publishVerifiedRelease(release, deps);
    if (result === "superseded") {
      deps.log(`Skipping superseded canary ${saved.intent.version}; its draft record remains reserved`);
      return;
    }
    yield* deps.store.complete(saved);
    deps.log(
      `Released ${pkg.packageName}@${saved.intent.version} from ${saved.intent.commit}. Record: ${recordTagText(saved.tag)}`
    );
  });
}

function mainReleaseIntent(
  commit: CommitSha,
  deps: CheckedCommitDeps
): Effect.Effect<ReleaseIntent | undefined, ReleaseError> {
  return Effect.gen(function* () {
    const previous = yield* deps.git.stableVersionAt(`${commit}^1`);
    const line = yield* deps.stableGate(commit, previous);
    if (line.channel === "stable") {
      const stable: StableIntent = { channel: "stable", version: line.version, commit };
      return stable;
    }
    const recorded = yield* deps.store.findRecord({ channel: "canary", commit });
    if (recorded !== undefined) return recorded.intent;
    const base = yield* deps.plannedCanaryBase(line.current);
    const registry = yield* deps.readRegistry();
    const reserved = yield* deps.store.reservedCanaryVersions();
    const decision = yield* lift(() =>
      decideCanary({ commit, current: line.current, base }, registry, reserved, deps.ancestry)
    );
    if ("skip" in decision) {
      deps.log(decision.reason);
      return undefined;
    }
    const canary: CanaryIntent = { channel: "canary", version: decision.cut, commit };
    return canary;
  });
}

function assertCheckedCommit(commit: CommitSha, deps: CheckedCommitDeps): Effect.Effect<void, ReleaseError> {
  return Effect.gen(function* () {
    const baseBranchTip = yield* deps.git.baseBranchTip();
    const head = yield* deps.git.head();
    if (head !== commit) {
      return yield* new ReleaseError({
        message: `Checkout ${head} differs from the checked commit ${commit}`,
      });
    }
    if (!(yield* lift(() => deps.ancestry(commit, baseBranchTip)))) {
      return yield* new ReleaseError({
        message: `Release source ${commit} is not an ancestor of the tracked branch tip ${baseBranchTip}`,
      });
    }
    if (!(yield* deps.git.isClean())) {
      return yield* new ReleaseError({ message: "Release requires a clean checkout" });
    }
  });
}

/**
 * The tested versions a planned record carries: only a stable record stores them, and a map that
 * names the releasing package must name the version being released. A canary logs that its map is
 * not written, since canary siblings pair by their shared source commit.
 */
function testedForIntent(
  pkg: ReleasePackage,
  intent: ReleaseIntent,
  tested: TestedVersions | undefined,
  log: (message: string) => void
): TestedVersions | undefined {
  if (tested === undefined) return undefined;
  if (intent.channel === "canary") {
    log(
      `Tested versions are recorded only on stable records; canary ${intent.version} pairs with its siblings by source commit ${intent.commit}`
    );
    return undefined;
  }
  return recordTestedVersions(pkg.packageName, intent, tested);
}

/** Shared engine for a checked-commit publication. Pack-and-verify is an argument, not a Layer. */
export function executeCheckedCommit(
  pkg: ReleasePackage,
  adapter: PackAndVerify,
  commit: string,
  deps: CheckedCommitDeps,
  options: CheckedCommitOptions = {}
): Effect.Effect<void, ReleaseError, Scope.Scope> {
  return Effect.gen(function* () {
    const checked = yield* lift(() => assertCommit(commit));
    const { tested: requested } = options;
    // Validated before any skip path, so a malformed map fails every run, not only a releasing one.
    const tested = requested === undefined ? undefined : yield* lift(() => parseTestedVersions(requested));
    yield* assertCheckedCommit(checked, deps);
    const intent = yield* mainReleaseIntent(checked, deps);
    if (intent === undefined) return;
    const recordTested = yield* lift(() => testedForIntent(pkg, intent, tested, deps.log));
    const recorded = yield* recordRelease(intent, recordTested, adapter, deps);
    yield* finishRelease(recorded.saved, recorded.release, pkg, deps);
  });
}

/** Finish a prepared record from its saved archive bytes. Does not pack or read branch config. */
export function executeRetry(
  pkg: ReleasePackage,
  recordTag: string,
  deps: ReleaseDeps
): Effect.Effect<void, ReleaseError, Scope.Scope> {
  return Effect.gen(function* () {
    const tag = decodeRecordTag(recordTag);
    if (tag === undefined) {
      return yield* new ReleaseError({
        message: `Expected a release record tag (<package>@v<version>, <package>@canary-<commit>, v<version> or canary-<commit>); received ${recordTag}`,
      });
    }
    const saved = yield* deps.store.findByTag(tag);
    if (saved === undefined) {
      return yield* new ReleaseError({ message: `No prepared release exists for record tag ${recordTag}` });
    }
    const bytes = yield* deps.store.download(saved);
    const release = yield* deps.verifyArchive(saved.intent, bytes);
    yield* finishRelease(saved, release, pkg, deps);
  });
}

function liveGit(pkg: ReleasePackage, baseBranch: string): GitPort {
  return createGitPort(pkg.checkoutRoot, packageManifestGitPath(pkg), baseBranch);
}

/** The packages one release PR check covers: one package, or several from one checkout. */
type ReleasePrPackages = ReleasePackage | readonly ReleasePackage[];

function isPackageList(packages: ReleasePrPackages): packages is readonly ReleasePackage[] {
  return Array.isArray(packages);
}

/** A non-empty list of distinct packages that share one checkout root. */
function releasePrPackages(packages: ReleasePrPackages): readonly ReleasePackage[] {
  const list = isPackageList(packages) ? packages : [packages];
  const [first] = list;
  if (first === undefined) throw new Error("checkReleasePr needs at least one package");
  const names = new Set<string>();
  for (const pkg of list) {
    if (names.has(pkg.packageName)) throw new Error(`checkReleasePr lists ${pkg.packageName} twice`);
    names.add(pkg.packageName);
    if (resolve(pkg.checkoutRoot) !== resolve(first.checkoutRoot)) {
      throw new Error(
        `checkReleasePr packages must share one checkout root; ${pkg.packageName} is in ${pkg.checkoutRoot}, not ${first.checkoutRoot}`
      );
    }
  }
  return list;
}

/**
 * Checks several packages of one release PR: no version decreases, at least one package is bumped,
 * every changeset is consumed, and each bumped package's changelog names its new version. A
 * package the PR leaves alone passes.
 */
function checkReleasePrPackages(
  packages: readonly ReleasePackage[],
  checkoutRoot: string,
  baseBranch: string
): Effect.Effect<void, ReleaseError> {
  return Effect.gen(function* () {
    const bumped: { pkg: ReleasePackage; version: StableVersion }[] = [];
    for (const pkg of packages) {
      const current = yield* readStableVersion(pkg.packageDirectory);
      const previous = yield* liveGit(pkg, baseBranch).stableVersionAt(baseBranch);
      const order = compareStableVersions(current, previous);
      if (order < 0) {
        return yield* new ReleaseError({
          message: `Stable version of ${pkg.packageName} must not decrease (${previous} to ${current})`,
        });
      }
      if (order > 0) bumped.push({ pkg, version: current });
    }
    if (bumped.length === 0) {
      return yield* new ReleaseError({
        message: `Release PR bumps none of ${packages.map((pkg) => pkg.packageName).join(", ")}`,
      });
    }
    yield* assertChangesetsConsumed(checkoutRoot);
    for (const { pkg, version } of bumped) {
      yield* assertChangelogNamesVersion(pkg.packageDirectory, version);
    }
  });
}

function executeCheckReleasePr(packages: ReleasePrPackages): Effect.Effect<void, ReleaseError> {
  return Effect.gen(function* () {
    const list = yield* lift(() => releasePrPackages(packages));
    const [first, second] = list;
    if (first === undefined)
      return yield* new ReleaseError({ message: "checkReleasePr needs at least one package" });
    const baseBranch = yield* lift(() => changesetBaseBranch(first.checkoutRoot));
    if (second === undefined) {
      // One package keeps the single-package rule: it must be bumped.
      const current = yield* readStableVersion(first.packageDirectory);
      const previous = yield* liveGit(first, baseBranch).stableVersionAt(baseBranch);
      yield* assertStableBump(previous, current, first.checkoutRoot, first.packageDirectory);
      return;
    }
    yield* checkReleasePrPackages(list, first.checkoutRoot, baseBranch);
  });
}

/** Everything the retry path builds: no git, stable gate, or Changesets configuration. */
function liveReleaseDeps(pkg: ReleasePackage, environment: ReleaseEnvironment): ReleaseDeps {
  return {
    ancestry: createCommitAncestry(pkg.checkoutRoot),
    store: createReleaseStore(createGitHubClient(environment), pkg.packageName),
    readRegistry: () => readRegistry(pkg.packageName, environment.fetch),
    npm: createNpmPublisher(pkg),
    ...liveConfirmation,
    verifyArchive: (intent, bytes) => verifyReleaseArchive(intent, bytes, pkg.packageName),
    log: (message) => {
      console.log(message);
    },
  };
}

/** The checked-commit path reads the Changesets base branch and adds the branch-scoped ports. */
function liveCheckedCommitDeps(pkg: ReleasePackage, environment: ReleaseEnvironment): CheckedCommitDeps {
  // `liveReleaseDeps` builds its own client for the store: the client is stateless (it
  // captures only the environment), so one instance per port owner stays intentional.
  const client = createGitHubClient(environment);
  const baseBranch = changesetBaseBranch(pkg.checkoutRoot);
  return {
    ...liveReleaseDeps(pkg, environment),
    git: liveGit(pkg, baseBranch),
    stableGate: createStableReleaseGate(
      client,
      pkg.checkoutRoot,
      pkg.packageDirectory,
      // The branch Changesets tracks, without the `origin/` prefix.
      baseBranch.slice("origin/".length)
    ),
    plannedCanaryBase: (current) => plannedCanaryBase(current, pkg.packageName, pkg.checkoutRoot),
  };
}

/** The environment one operation runs with; its transport lives until the operation's scope closes. */
type EnvironmentAcquisition = Effect.Effect<ReleaseEnvironment, never, Scope.Scope>;

/**
 * Acquires the environment, builds the deps over it, and gives `run` their scope; the transport is
 * released when the operation ends, and every external failure stays in the channel.
 */
function withLiveDeps<D, A>(
  environment: EnvironmentAcquisition,
  build: (environment: ReleaseEnvironment) => D,
  run: (deps: D) => Effect.Effect<A, ReleaseError, Scope.Scope>
): Effect.Effect<A, ReleaseError> {
  return Effect.gen(function* () {
    const acquired = yield* environment;
    const deps = yield* lift(() => build(acquired));
    return yield* run(deps);
  }).pipe(Effect.scoped);
}

/** The shipped operations with a transport seam that is not part of the public package surface. */
type ReleaseOperations = {
  checkReleasePr: (packages: ReleasePrPackages) => Effect.Effect<void, ReleaseError>;
  releaseCheckedCommit: (
    pkg: ReleasePackage,
    adapter: PackAndVerify,
    commit: string,
    options?: CheckedCommitOptions
  ) => Effect.Effect<void, ReleaseError>;
  retryRelease: (pkg: ReleasePackage, recordTag: string) => Effect.Effect<void, ReleaseError>;
};

/** Builds the operations against an injectable environment; production callers get `releaseEnvironment`. */
export function createReleaseOperations(environment: EnvironmentAcquisition): ReleaseOperations {
  return {
    checkReleasePr: (packages) => executeCheckReleasePr(packages),
    releaseCheckedCommit: (pkg, adapter, commit, options) =>
      withLiveDeps(
        environment,
        (acquired) => liveCheckedCommitDeps(pkg, acquired),
        (deps) => executeCheckedCommit(pkg, adapter, commit, deps, options)
      ),
    retryRelease: (pkg, recordTag) =>
      withLiveDeps(
        environment,
        (acquired) => liveReleaseDeps(pkg, acquired),
        (deps) => executeRetry(pkg, recordTag, deps)
      ),
  };
}

const production = createReleaseOperations(Effect.suspend(releaseEnvironment));

/**
 * Asserts that the checkout is a complete stable release PR for the Changesets base branch. For one
 * package: its version advances, every changeset is consumed, and its changelog names the version.
 * For several packages of one checkout: no version decreases, at least one advances, every
 * changeset is consumed, and each advanced package's changelog names its version; a package the PR
 * leaves alone passes. Reads only the checkout; GitHub credentials are not required.
 */
export const checkReleasePr = production.checkReleasePr;

/**
 * Publishes the checked main-branch commit for one package: verifies the checkout, plans the stable
 * or canary release, packs through the adapter, records and verifies the archive under the
 * package's own record tag, then publishes to npm and promotes the channel dist-tag. `tested`
 * names the stable versions the caller's checks tested together; a stable record stores it.
 * Requires `GITHUB_REPOSITORY` and `GH_TOKEN`, read when it runs.
 */
export const releaseCheckedCommit = production.releaseCheckedCommit;

/**
 * Finishes a prepared release record from its saved archive bytes, verifying them against the
 * recorded intent before publishing. The tag is the package's own (`<package>@v<version>`,
 * `<package>@canary-<commit>`) or a legacy `v<version>` or `canary-<commit>` record. Never packs and
 * never reads the Changesets configuration. A missing record fails naming the requested tag; an
 * incomplete one keeps the Merge-job guidance.
 */
export const retryRelease = production.retryRelease;
