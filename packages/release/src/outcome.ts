import type { CanaryIntent, CommitSha, ReleaseIntent } from "./intent.ts";
import type { CanarySkip, Supersession } from "./policy.ts";

/**
 * Why a release call ended without publishing. Planning skips a commit whose canary a published
 * canary (`canary-superseded`) or stable (`stable-superseded`) already covers, or whose planned base
 * is older than a published or reserved canary (`regressed-base`). `stable-superseded` also
 * covers a published stable at or above the canary's base, with or without commit metadata.
 * Publication skips a recorded canary for the first two reasons when npm never received it.
 * `already-released` is a finished record whose archive npm already holds: this call verified it
 * against npm and did not write the record again.
 */
export type ReleaseSkipReason = CanarySkip | "already-released";

/** The record a call read: the tag it lives under, legacy or scoped, and its recorded intent. */
export type ReleaseRecordIdentity = {
  /** The record tag exactly as the record lives, such as `@acme/app@v1.2.0` or `canary-<commit>`. */
  readonly tag: string;
  /** The channel, version, and source commit the record holds. */
  readonly intent: ReleaseIntent;
};

/** This call finished a release: npm holds the version and its record is published. */
export type ReleasePublished = {
  readonly _tag: "Published";
  /** The package the call released. */
  readonly packageName: string;
  /** The record tag exactly as the record lives: scoped for a new record, legacy for an old one. */
  readonly tag: string;
  /** The channel, version, and source commit that were released. */
  readonly intent: ReleaseIntent;
};

/** Planning skipped the checked commit before reserving a record. */
type PlannedSkip = {
  readonly _tag: "Skipped";
  /** The package the call was asked to release. */
  readonly packageName: string;
  /** Why planning cut no canary. */
  readonly reason: CanarySkip;
  /** The checked commit. */
  readonly commit: CommitSha;
  /** No record was read or reserved. */
  readonly record: undefined;
};

/** Publication found a newer release covering the recorded canary, which npm never received. */
type SupersededSkip = {
  readonly _tag: "Skipped";
  /** The package the call was asked to release. */
  readonly packageName: string;
  /** Which kind of published release covers the canary. */
  readonly reason: Supersession;
  /** The canary record the call read; its intent holds the source commit. */
  readonly record: { readonly tag: string; readonly intent: CanaryIntent };
};

/** An earlier call finished the record, and npm already holds its archive. */
type AlreadyReleasedSkip = {
  readonly _tag: "Skipped";
  /** The package the call was asked to release. */
  readonly packageName: string;
  /** The record was already finished. */
  readonly reason: "already-released";
  /** The record the call read, of either channel; its intent holds the source commit. */
  readonly record: ReleaseRecordIdentity;
};

/**
 * This call ended without publishing anything new. `record` is `undefined` when planning skipped
 * the checked commit, named by `commit`; otherwise it is the record the call read, whose intent
 * names the commit. `regressed-base` never has a record, a superseded record is always a canary,
 * and `already-released` always has a record.
 */
export type ReleaseSkipped = PlannedSkip | SupersededSkip | AlreadyReleasedSkip;

/**
 * What one `releaseCheckedCommit` or `retryRelease` call did. `Published` means this call
 * finished the record. `Skipped` with `already-released` means the record was already finished and
 * npm already holds its archive.
 *
 * A caller that announces `Published` outcomes may miss an announcement but does not make a
 * duplicate one on public npm. When the engine cannot tell which call did the work, it reports
 * `Skipped`: a completion whose reply was lost fails the call, and the next call returns
 * `already-released`; an upload of a finished record whose reply was lost returns
 * `already-released`. When a GitHub answer leaves out `draft`, the store reads the release by id
 * and never guesses, and the call fails when that answer leaves it out too.
 *
 * The engine uploads a finished record again when npm does not show its version. Only a registry
 * that accepts a second upload of the same version then returns `Published` a second time. Public
 * npm refuses that upload, even for an unpublished version
 * (https://docs.npmjs.com/policies/unpublish/). If the first upload is not visible yet, the engine
 * then finds the same bytes and returns `already-released`; if the version was unpublished, the
 * call fails.
 */
export type ReleaseOutcome = ReleasePublished | ReleaseSkipped;

/** The outcome of a call that finished `record` for `packageName`. */
export function publishedOutcome(packageName: string, record: ReleaseRecordIdentity): ReleasePublished {
  return { _tag: "Published", packageName, tag: record.tag, intent: record.intent };
}

/** The outcome of a call whose planning skipped `commit` for `reason`. */
export function plannedSkip(packageName: string, commit: CommitSha, reason: CanarySkip): PlannedSkip {
  return { _tag: "Skipped", packageName, reason, commit, record: undefined };
}

/** The outcome of a call that read the canary `record` and found it superseded for `reason`. */
export function supersededSkip(
  packageName: string,
  reason: Supersession,
  record: SupersededSkip["record"]
): SupersededSkip {
  return { _tag: "Skipped", packageName, reason, record };
}

/** The outcome of a call that read `record`, which an earlier call already finished. */
export function alreadyReleasedSkip(packageName: string, record: ReleaseRecordIdentity): AlreadyReleasedSkip {
  return { _tag: "Skipped", packageName, reason: "already-released", record };
}
