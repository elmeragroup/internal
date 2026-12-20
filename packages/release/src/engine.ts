import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { resolve } from "node:path";

import { verifyReleaseArchive } from "./archive.ts";
import { lift, ReleaseError } from "./errors.ts";
import { packageManifestGitPath } from "./files.ts";
import type { ReleasePackage } from "./files.ts";
import { assertReleasePrBumps, createStableReleaseGate, readStableVersion } from "./gate.ts";
import type { ReleasePrBump, StableReleaseGate } from "./gate.ts";
import { createCommitAncestry, createGitPort } from "./git.ts";
import type { GitPort } from "./git.ts";
import { createGitHubClient, releaseEnvironment } from "./github.ts";
import type { ReleaseEnvironment } from "./github.ts";
import { assertCommit } from "./intent.ts";
import type { CanaryIntent, CommitSha, ReleaseIntent, StableIntent, VerifiedRelease } from "./intent.ts";
import { createNpmPublisher, readRegistry } from "./npm.ts";
import { alreadyReleasedSkip, plannedSkip, publishedOutcome, supersededSkip } from "./outcome.ts";
import type { ReleaseOutcome, ReleaseRecordIdentity } from "./outcome.ts";
import { changesetBaseBranch, plannedCanaryBase } from "./plan.ts";
import { decideCanary, npmIdentity } from "./policy.ts";
import type { CanarySkip } from "./policy.ts";
import { liveConfirmation, publishVerifiedRelease } from "./publication.ts";
import type { PublicationDeps } from "./publication.ts";
import { decodeRecordTag, recordTagText } from "./record-tag.ts";
import { recordTestedVersions } from "./record.ts";
import { createReleaseStore, publishedWithoutArchive } from "./store.ts";
import type { ReleaseStore, SavedRelease } from "./store.ts";
import { parseTestedVersions, sameTestedVersions } from "./tested-versions.ts";
import type { TestedVersions } from "./tested-versions.ts";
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

/**
 * Reserves the record, then packs, verifies, and uploads its archive. Resuming a record that holds
 * its archive never repacks. A published record without its archive is refused before packing, and
 * a rebuilt archive is attached only when npm lacks its version or holds these exact bytes from
 * this commit, so no record keeps an archive npm contradicts.
 */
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
    if (saved.status === "completed") {
      return yield* new ReleaseError({ message: publishedWithoutArchive(saved) });
    }
    const bytes = yield* lift(() => adapter.pack(intent));
    const release = yield* deps.verifyArchive(intent, bytes);
    const registry = yield* deps.readRegistry();
    yield* lift(() => npmIdentity(release, registry));
    const uploaded = yield* deps.store.upload(saved, bytes);
    return { saved: uploaded, release };
  });
}

function recordIdentity(saved: SavedRelease): ReleaseRecordIdentity {
  return { tag: recordTagText(saved.tag), intent: saved.intent };
}

/**
 * Publishes a verified record and reports what this call did. A record published by an earlier
 * call, whose archive npm already holds, is `already-released`: it is verified but not patched
 * again, so a re-run neither reports a second release nor needs the record write a workflow
 * change may forbid. A draft record finishes as `Published` even when npm already holds its
 * version, because no earlier call finished it.
 */
function finishRelease(
  saved: SavedRelease,
  release: VerifiedRelease,
  pkg: ReleasePackage,
  deps: ReleaseDeps
): Effect.Effect<ReleaseOutcome, ReleaseError> {
  return Effect.gen(function* () {
    const result = yield* publishVerifiedRelease(release, deps);
    const record = recordIdentity(saved);
    if (result.kind === "superseded") {
      deps.log(`Skipping superseded canary ${saved.intent.version}; its release record remains reserved`);
      return supersededSkip(pkg.packageName, result.reason, { tag: record.tag, intent: result.canary });
    }
    if (saved.status === "completed" && result.archive === "already-on-npm") {
      deps.log(
        `Record ${record.tag} was already released; npm holds ${pkg.packageName}@${saved.intent.version}`
      );
      return alreadyReleasedSkip(pkg.packageName, record);
    }
    if (saved.status === "draft") yield* deps.store.complete(saved);
    deps.log(
      `Released ${pkg.packageName}@${saved.intent.version} from ${saved.intent.commit}. Record: ${record.tag}`
    );
    return publishedOutcome(pkg.packageName, record);
  });
}

/** What planning decided for a checked commit: the intent to release, or why it cuts nothing. */
type MainReleasePlan =
  | { readonly kind: "release"; readonly intent: ReleaseIntent }
  | { readonly kind: "skip"; readonly reason: CanarySkip };

/** The intent a checked commit releases, or the policy reason planning skips it. */
function mainReleaseIntent(
  commit: CommitSha,
  deps: CheckedCommitDeps
): Effect.Effect<MainReleasePlan, ReleaseError> {
  return Effect.gen(function* () {
    const previous = yield* deps.git.stableVersionAt(`${commit}^1`);
    const line = yield* deps.stableGate(commit, previous);
    if (line.channel === "stable") {
      const stable: StableIntent = { channel: "stable", version: line.version, commit };
      return { kind: "release", intent: stable };
    }
    const recorded = yield* deps.store.findRecord({ channel: "canary", commit });
    if (recorded !== undefined) return { kind: "release", intent: recorded.intent };
    const base = yield* deps.plannedCanaryBase(line.current);
    const registry = yield* deps.readRegistry();
    const reserved = yield* deps.store.reservedCanaryVersions();
    const decision = yield* lift(() =>
      decideCanary({ commit, current: line.current, base }, registry, reserved, deps.ancestry)
    );
    if ("skip" in decision) {
      deps.log(decision.reason);
      return { kind: "skip", reason: decision.skip };
    }
    const canary: CanaryIntent = { channel: "canary", version: decision.cut, commit };
    return { kind: "release", intent: canary };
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

/**
 * Shared engine for a checked-commit publication. Pack-and-verify is an argument, not a Layer.
 * Returns what the call did; it is the one source of the outcome.
 */
export function executeCheckedCommit(
  pkg: ReleasePackage,
  adapter: PackAndVerify,
  commit: string,
  deps: CheckedCommitDeps,
  options: CheckedCommitOptions = {}
): Effect.Effect<ReleaseOutcome, ReleaseError, Scope.Scope> {
  return Effect.gen(function* () {
    const checked = yield* lift(() => assertCommit(commit));
    const { tested: requested } = options;
    // Validated before any skip path, so a malformed map fails every run, not only a releasing one.
    const tested = requested === undefined ? undefined : yield* lift(() => parseTestedVersions(requested));
    yield* assertCheckedCommit(checked, deps);
    const plan = yield* mainReleaseIntent(checked, deps);
    if (plan.kind === "skip") return plannedSkip(pkg.packageName, checked, plan.reason);
    const recordTested = yield* lift(() => testedForIntent(pkg, plan.intent, tested, deps.log));
    const recorded = yield* recordRelease(plan.intent, recordTested, adapter, deps);
    return yield* finishRelease(recorded.saved, recorded.release, pkg, deps);
  });
}

/**
 * Finish a prepared record from its saved archive bytes. Does not pack or read branch config.
 * Returns what the call did, reporting the record under the tag it lives under.
 */
export function executeRetry(
  pkg: ReleasePackage,
  recordTag: string,
  deps: ReleaseDeps
): Effect.Effect<ReleaseOutcome, ReleaseError, Scope.Scope> {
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
    return yield* finishRelease(saved, release, pkg, deps);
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
function releasePrPackages(packages: ReleasePrPackages): readonly [ReleasePackage, ...ReleasePackage[]] {
  const list = isPackageList(packages) ? packages : [packages];
  const [first, ...rest] = list;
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
  return [first, ...rest];
}

function executeCheckReleasePr(packages: ReleasePrPackages): Effect.Effect<void, ReleaseError> {
  return Effect.gen(function* () {
    const [first, ...rest] = yield* lift(() => releasePrPackages(packages));
    const baseBranch = yield* lift(() => changesetBaseBranch(first.checkoutRoot));
    const bumpOf = (pkg: ReleasePackage): Effect.Effect<ReleasePrBump, ReleaseError> =>
      Effect.gen(function* () {
        const current = yield* readStableVersion(pkg.packageDirectory);
        const previous = yield* liveGit(pkg, baseBranch).stableVersionAt(baseBranch);
        return { packageName: pkg.packageName, packageDirectory: pkg.packageDirectory, previous, current };
      });
    const firstBump = yield* bumpOf(first);
    const restBumps = yield* Effect.forEach(rest, bumpOf);
    yield* assertReleasePrBumps(first.checkoutRoot, [firstBump, ...restBumps]);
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
  ) => Effect.Effect<ReleaseOutcome, ReleaseError>;
  retryRelease: (pkg: ReleasePackage, recordTag: string) => Effect.Effect<ReleaseOutcome, ReleaseError>;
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
 * Succeeds with `Published` (the record tag, package, and intent) when this call finished the
 * release, or `Skipped` with the reason when it published nothing, including a re-run against a
 * record an earlier call finished. Requires `GITHUB_REPOSITORY` and `GH_TOKEN`, read when it runs.
 */
export const releaseCheckedCommit = production.releaseCheckedCommit;

/**
 * Finishes a prepared release record from its saved archive bytes, verifying them against the
 * recorded intent before publishing. The tag is the package's own (`<package>@v<version>`,
 * `<package>@canary-<commit>`) or a legacy `v<version>` or `canary-<commit>` record. Never packs and
 * never reads the Changesets configuration. A missing record fails naming the requested tag; an
 * incomplete draft keeps the Merge-job guidance, and a published record without its archive asks
 * for its original archive. Succeeds with `Published` under the tag the record
 * lives under, legacy or scoped, or `Skipped` when a newer release supersedes the canary or an
 * earlier call already finished the record.
 */
export const retryRelease = production.retryRelease;
