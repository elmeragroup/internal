import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { liftPromise } from "./errors.ts";
import type { ReleaseError } from "./errors.ts";
import { GitHubRelease, GitHubReleaseAsset, GitHubTagRef, releaseId } from "./github.ts";
import type { GitHubClient, ReleaseId } from "./github.ts";
import type { ReleaseIntent } from "./intent.ts";
import {
  formatRecordTag,
  legacyRecordTag,
  recordLookup,
  recordTagText,
  scopedRecordTag,
} from "./record-tag.ts";
import type { RecordLookup, RecordTag } from "./record-tag.ts";
import {
  classifyReleaseAsset,
  classifyReleaseRecord,
  recordTestedVersions,
  releaseArchiveName,
  serializeRecord,
} from "./record.ts";
import type { ClassifiedRecord, ReleaseAsset } from "./record.ts";
import { sameTestedVersions } from "./tested-versions.ts";
import type { TestedVersions } from "./tested-versions.ts";
import type { CanaryVersion } from "./version.ts";

/**
 * A durable GitHub release record: its release identity, the tag it actually lives under, the
 * package it is attributed to (`undefined` for a legacy record whose title does not name one), its
 * parsed intent, the tested versions a stable schema-2 record carries, and its archive asset state.
 */
export type SavedRelease = {
  readonly id: ReleaseId;
  readonly tag: RecordTag;
  readonly packageName: string | undefined;
  readonly intent: ReleaseIntent;
  readonly tested: TestedVersions | undefined;
  readonly asset: ReleaseAsset;
};

/**
 * Record-store port for one package.
 *
 * - `findByTag` is the exact lookup a retry makes. It fails for another package's tag before any
 *   request, for a foreign, damaged, or other package's occupant, for an unattributed legacy record
 *   without an uploaded archive, and when the same release also has a record under its other tag
 *   generation. It returns `undefined` for a tag with no record.
 * - `findRecord` is the logical lookup planning and `create` make: this package's record for a
 *   stable version or canary commit under either its scoped or its legacy tag. It fails closed on
 *   damage, foreign occupants of the scoped tag, unattributed legacy records, and duplicates.
 * - `create` resumes an existing record after the same-intent check, otherwise writes the scoped tag
 *   and a schema-2 draft. It never probes, moves, or creates a legacy tag.
 * - `upload` repairs an interrupted preparation after re-reading the whole record, but never
 *   replaces a recorded archive; `download` refuses an incomplete record; `complete` publishes the
 *   draft release.
 * - `reservedCanaryVersions` lists this package's canary reservations of both tag generations.
 */
export type ReleaseStore = {
  findByTag: (tag: RecordTag) => Effect.Effect<SavedRelease | undefined, ReleaseError>;
  findRecord: (lookup: RecordLookup) => Effect.Effect<SavedRelease | undefined, ReleaseError>;
  create: (
    intent: ReleaseIntent,
    tested: TestedVersions | undefined
  ) => Effect.Effect<SavedRelease, ReleaseError>;
  upload: (release: SavedRelease, bytes: Uint8Array) => Effect.Effect<SavedRelease, ReleaseError>;
  download: (release: SavedRelease) => Effect.Effect<Uint8Array, ReleaseError>;
  complete: (release: SavedRelease) => Effect.Effect<void, ReleaseError>;
  reservedCanaryVersions: () => Effect.Effect<readonly CanaryVersion[], ReleaseError>;
};

/**
 * Facts about a GitHub release read from its raw fields, whatever its ownership, body, or title:
 * whether it is still a draft, whether it holds an uploaded non-empty `release.tgz`, and whether it
 * holds any uploaded asset at all. Recovery guidance reads them, because an uploaded archive may be
 * the only copy and a published release is history, so neither may ever be offered for deletion.
 */
type ReleaseFacts = {
  readonly draft: boolean;
  readonly holdsArchive: boolean;
  readonly hasUploadedAsset: boolean;
};

/**
 * One record tag's catalog entry. A `broken` entry keeps the package it is attributed to, so a
 * sibling's damaged record never fails this package's lookups.
 */
type CatalogEntry = ReleaseFacts &
  (
    | { readonly kind: "foreign"; readonly tag: RecordTag }
    | { readonly kind: "saved"; readonly tag: RecordTag; readonly release: SavedRelease }
    | {
        readonly kind: "broken";
        readonly tag: RecordTag;
        readonly packageName: string | undefined;
        readonly reason: string;
      }
  );
type SavedEntry = CatalogEntry & { readonly kind: "saved" };
type ReleaseCatalog = Map<string, CatalogEntry>;

function assertSameIntent(saved: ReleaseIntent, intended: ReleaseIntent): void {
  if (
    saved.commit !== intended.commit ||
    saved.version !== intended.version ||
    saved.channel !== intended.channel
  )
    throw new Error("Release intent differs from the saved release");
}

function entryOwner(entry: CatalogEntry & { kind: "saved" | "broken" }): string | undefined {
  return entry.kind === "saved" ? entry.release.packageName : entry.packageName;
}

function releaseFacts(value: GitHubRelease): ReleaseFacts {
  return {
    draft: value.draft === true,
    holdsArchive: value.assets.some(
      (asset) => asset.name === releaseArchiveName && asset.state === "uploaded" && asset.size > 0
    ),
    hasUploadedAsset: value.assets.some((asset) => asset.state === "uploaded"),
  };
}

/**
 * Whether guidance may suggest deleting the release: only an owned draft that holds no uploaded
 * asset of any kind. A published release, a foreign release, or any release holding an uploaded
 * asset is never offered for deletion.
 */
function deletable(entry: CatalogEntry): boolean {
  return entry.kind !== "foreign" && entry.draft && !entry.hasUploadedAsset;
}

/** A release's state as guidance names it; it is called a draft only when GitHub says it is one. */
function releaseState(entry: CatalogEntry): string {
  const kind = entry.draft ? "a draft" : "a published release";
  if (entry.holdsArchive) return `${kind} holding an uploaded release.tgz`;
  if (entry.hasUploadedAsset) return `${kind} holding uploaded assets but no release.tgz`;
  return `${kind} with no uploaded assets`;
}

const recordNamespace =
  "any tag other than v<version>, canary-<commit>, <package>@v<version> or <package>@canary-<commit>";

function retireAdvice(tag: string): string {
  return `move it to a tag outside the record namespace (${recordNamespace}), such as retired/${tag}; the store ignores non-record tags`;
}

const retitle = `read the package name from the archive's package/package.json and retitle the release "<package> <version>"`;

/**
 * The failure for a release on the very tag a lookup asked for that the lookup cannot use: a
 * foreign occupant, a damaged record, or a legacy record whose title does not name its package.
 * Names the tag, the release's state, and a repair that makes the tag usable again. Only an owned
 * draft without uploaded assets is ever offered for deletion.
 */
function unusableRecord(tag: string, entry: CatalogEntry): Error {
  const state = `It is ${releaseState(entry)}`;
  const keepCopy = entry.hasUploadedAsset ? "download a copy of its uploaded assets, then " : "";
  if (entry.kind === "foreign") {
    return new Error(
      `A foreign GitHub release occupies release record ${tag}. ${state}: ${keepCopy}restore its record body with the owner marker if it is a record, or ${retireAdvice(tag)}. Do not delete it`
    );
  }
  if (entry.kind === "broken") {
    const unattributed = entry.packageName === undefined;
    const title = unattributed
      ? ` Its title does not name its package either: it must be "<package> <version>".`
      : "";
    const repair =
      unattributed && entry.holdsArchive ? `repair its body and ${retitle}` : "repair its body or title";
    const advice = deletable(entry)
      ? `${repair}, or delete that draft release and its tag`
      : `${keepCopy}${repair}. Do not delete it`;
    return new Error(`Release record ${tag} is damaged: ${entry.reason}.${title} ${state}: ${advice}`);
  }
  const advice = deletable(entry)
    ? `retitle it "<package> <version>", or delete that draft release and its tag`
    : entry.holdsArchive
      ? `${keepCopy}${retitle}. Do not delete it`
      : `${keepCopy}retitle it "<package> <version>". Do not delete it`;
  return new Error(
    `Release record ${tag} does not name its package: its GitHub release title must be "<package> <version>". ${state}: ${advice}`
  );
}

function otherPackageRecord(tag: string, owner: string, packageName: string): Error {
  return new Error(`Record tag ${tag} belongs to ${owner}, not ${packageName}`);
}

/** What makes the release on the other record tag unusable, or `undefined` for a readable record. */
function occupantProblem(tag: string, entry: CatalogEntry): string | undefined {
  if (entry.kind === "foreign") return `${tag} is a foreign GitHub release`;
  if (entry.kind === "broken") return `${tag} is damaged: ${entry.reason}`;
  if (entry.release.packageName === undefined) return `${tag} does not name its package in its title`;
  return undefined;
}

/**
 * The failure for a release this package has under both its scoped and its legacy tag, where the
 * release on the other tag blocks the lookup. Repairing that release's body or title would leave it
 * on the record tag, still blocking, so the guidance unblocks the lookup instead: an owned draft
 * with no uploaded assets may be deleted; any other release is kept and moved to a tag outside the
 * record namespace, after saving every archive and deciding against npm which record to keep.
 */
function conflictingRecords(
  packageName: string,
  selected: SavedEntry,
  otherTag: string,
  other: CatalogEntry
): Error {
  const selectedTag = recordTagText(selected.tag);
  const version = selected.release.intent.version;
  const problem = occupantProblem(otherTag, other);
  const facts = `${problem === undefined ? "" : `${problem}. `}${selectedTag} is ${releaseState(selected)}; ${otherTag} is ${releaseState(other)}.`;
  const conflict = `${packageName} has two records for one release: ${selectedTag} and ${otherTag}. ${facts}`;
  if (deletable(other)) {
    return new Error(`${conflict} Delete the draft ${otherTag} and its tag, which unblocks ${selectedTag}`);
  }
  if (problem === undefined && deletable(selected)) {
    return new Error(`${conflict} Delete the draft ${selectedTag} and its tag, then use ${otherTag}`);
  }
  if (!other.draft || other.hasUploadedAsset) {
    const archives = [selected, other]
      .filter((entry) => entry.holdsArchive)
      .map((entry) => recordTagText(entry.tag));
    const saved = archives.length === 0 ? "neither holds a release.tgz" : `from ${archives.join(" and ")}`;
    return new Error(
      `${conflict} Delete neither. 1. Download a copy of every release.tgz involved (${saved}) and of any other uploaded asset. 2. Decide which record to keep by comparing each archive's sha512 integrity with npm's (npm view ${packageName}@${version} dist.integrity). 3. Move the release you do not keep to a tag outside the record namespace (${recordNamespace}), such as retired/<its tag>; the store ignores non-record tags, so that unblocks the retry`
    );
  }
  return new Error(
    `${conflict} Do not delete ${otherTag}: ${retireAdvice(otherTag)}, which unblocks ${selectedTag}`
  );
}

function savedReleaseFrom(
  value: GitHubRelease,
  classified: ClassifiedRecord & { kind: "valid" }
): SavedRelease {
  const assets = value.assets.filter((asset) => asset.name === releaseArchiveName);
  if (assets.length > 1) throw new Error("Duplicate release archives");
  return {
    id: releaseId(value.id),
    tag: classified.tag,
    packageName: classified.packageName,
    intent: classified.intent,
    tested: classified.tested,
    asset: classifyReleaseAsset(value.draft === true, assets[0]),
  };
}

/**
 * One release's catalog entry. Ignored tags produce no entry; a record this owner cannot read
 * becomes `broken` so one damaged release does not fail the whole catalog listing.
 */
function classifyCatalogEntry(value: GitHubRelease): CatalogEntry | undefined {
  const classified = classifyReleaseRecord(
    value.tag_name,
    value.name,
    value.body ?? "",
    value.assets.map((asset) => asset.name)
  );
  const facts = releaseFacts(value);
  switch (classified.kind) {
    case "ignored":
      return undefined;
    case "foreign":
      return { ...facts, kind: "foreign", tag: classified.tag };
    case "damaged":
      return {
        ...facts,
        kind: "broken",
        tag: classified.tag,
        packageName: classified.packageName,
        reason: classified.reason,
      };
    case "valid":
      try {
        return { ...facts, kind: "saved", tag: classified.tag, release: savedReleaseFrom(value, classified) };
      } catch (cause) {
        return {
          ...facts,
          kind: "broken",
          tag: classified.tag,
          packageName: classified.packageName,
          reason: cause instanceof Error ? cause.message : "Unreadable release record",
        };
      }
  }
}

/** Builds the catalog entry of a response that must be a readable record of this owner. */
function savedFromRecord(value: GitHubRelease): SavedEntry {
  const entry = classifyCatalogEntry(value);
  if (entry === undefined) throw new Error(`GitHub release ${value.tag_name} is not a release record`);
  if (entry.kind === "saved") return entry;
  throw unusableRecord(value.tag_name, entry);
}

/** Whether two saved records are the same record: tag, attribution, intent, and tested versions. */
function sameRecord(left: SavedRelease, right: SavedRelease): boolean {
  return (
    recordTagText(left.tag) === recordTagText(right.tag) &&
    left.packageName === right.packageName &&
    left.intent.channel === right.intent.channel &&
    left.intent.version === right.intent.version &&
    left.intent.commit === right.intent.commit &&
    sameTestedVersions(left.tested, right.tested)
  );
}

/**
 * Builds the GitHub release store for one package. The first read lists every release page once and
 * caches the catalog for the life of the store, so later reads and writes see one consistent view.
 */
export function createReleaseStore(client: GitHubClient, packageName: string): ReleaseStore {
  const { root, request } = client;
  let catalog: ReleaseCatalog | undefined;

  async function readTagSha(tag: string): Promise<string | undefined> {
    const response = await request(`${root}/git/ref/tags/${encodeURIComponent(tag)}`, { allow404: true });
    if (response === undefined) return undefined;
    const { object } = await client.json(response, GitHubTagRef, "tag target");
    if (object.type !== "commit") {
      throw new Error("Release tag does not point at a commit");
    }
    return object.sha;
  }

  async function assertTagMatchesCommit(saved: SavedRelease): Promise<void> {
    const tag = recordTagText(saved.tag);
    const sha = await readTagSha(tag);
    if (sha !== saved.intent.commit) throw new Error(`Release tag ${tag} was moved from the release commit`);
  }

  async function listReleases(): Promise<ReleaseCatalog> {
    const listed: ReleaseCatalog = new Map();
    for (let page = 1; ; page += 1) {
      const pageItems = await client.json(
        await request(`${root}/releases?per_page=100&page=${String(page)}`),
        Schema.Array(GitHubRelease),
        "GitHub releases"
      );
      for (const value of pageItems) {
        const entry = classifyCatalogEntry(value);
        if (entry !== undefined) listed.set(value.tag_name, entry);
      }
      if (pageItems.length < 100) break;
    }
    return listed;
  }

  // One listing per store instance; every later read and write goes through this same catalog.
  async function releaseCatalog(): Promise<ReleaseCatalog> {
    catalog ??= await listReleases();
    return catalog;
  }

  async function remember(entry: SavedEntry): Promise<void> {
    (await releaseCatalog()).set(recordTagText(entry.tag), entry);
  }

  /** The record an exact lookup may return from `entry`, or the error that stops it. */
  function exactRecord(tag: string, entry: CatalogEntry): SavedEntry {
    if (entry.kind === "foreign") throw unusableRecord(tag, entry);
    const owner = entryOwner(entry);
    if (owner !== undefined && owner !== packageName) throw otherPackageRecord(tag, owner, packageName);
    if (entry.kind === "broken") throw unusableRecord(tag, entry);
    // The archive's packed name, checked against this package before publication, decides an
    // unattributed record; without an archive nothing can.
    if (owner === undefined && entry.release.asset.state !== "uploaded") throw unusableRecord(tag, entry);
    return entry;
  }

  /** Fails when the release `requested` names also has a record of this package under its other tag. */
  function assertNoCounterpart(requested: RecordTag, selected: SavedEntry, listed: ReleaseCatalog): void {
    const lookup = recordLookup(requested);
    const counterpart =
      requested.generation === "scoped" ? legacyRecordTag(lookup) : scopedRecordTag(packageName, lookup);
    const counterpartTag = recordTagText(counterpart);
    const entry = listed.get(counterpartTag);
    if (entry === undefined) return;
    if (requested.generation === "scoped") {
      // A foreign release or another package's record on the legacy tag is not this release.
      if (entry.kind === "foreign") return;
      const owner = entryOwner(entry);
      if (owner !== undefined && owner !== packageName) return;
    }
    throw conflictingRecords(packageName, selected, counterpartTag, entry);
  }

  async function findByTag(requested: RecordTag): Promise<SavedRelease | undefined> {
    const tag = recordTagText(requested);
    if (requested.generation === "scoped" && requested.packageName !== packageName) {
      throw otherPackageRecord(tag, requested.packageName, packageName);
    }
    // Listing with push access includes drafts, unlike the published-release-by-tag endpoint.
    const listed = await releaseCatalog();
    const entry = listed.get(tag);
    if (entry === undefined) return undefined;
    const selected = exactRecord(tag, entry);
    assertNoCounterpart(requested, selected, listed);
    await assertTagMatchesCommit(selected.release);
    return selected.release;
  }

  async function findRecord(lookup: RecordLookup): Promise<SavedRelease | undefined> {
    const listed = await releaseCatalog();
    const candidates: SavedEntry[] = [];
    const scopedTag = recordTagText(scopedRecordTag(packageName, lookup));
    const scoped = listed.get(scopedTag);
    if (scoped !== undefined) {
      if (scoped.kind !== "saved") throw unusableRecord(scopedTag, scoped);
      candidates.push(scoped);
    }
    const legacyTag = recordTagText(legacyRecordTag(lookup));
    const legacy = listed.get(legacyTag);
    // A foreign release or another package's record on the legacy tag is not this package's.
    if (legacy !== undefined && legacy.kind !== "foreign") {
      const owner = entryOwner(legacy);
      if (owner === undefined || (owner === packageName && legacy.kind === "broken")) {
        throw unusableRecord(legacyTag, legacy);
      }
      if (owner === packageName && legacy.kind === "saved") candidates.push(legacy);
    }
    const [found, second] = candidates;
    if (found !== undefined && second !== undefined) {
      throw conflictingRecords(packageName, found, recordTagText(second.tag), second);
    }
    if (found !== undefined) await assertTagMatchesCommit(found.release);
    return found?.release;
  }

  /**
   * Re-reads the record `selected` came from and requires it to be the same record: same tag,
   * attribution, intent, and tested versions, with its tag still at the release commit. The
   * catalog learns the refreshed record only once it matches; on a mismatch the cached catalog is
   * dropped, so the next read lists GitHub again rather than holding the old and the new tag.
   */
  async function refreshSelected(selected: SavedRelease): Promise<SavedEntry> {
    const value = await client.jsonFrom(
      `${root}/releases/${String(selected.id)}`,
      GitHubRelease,
      "GitHub release"
    );
    let current: SavedEntry;
    try {
      current = savedFromRecord(value);
      if (!sameRecord(current.release, selected)) {
        throw new Error(
          `Release record ${recordTagText(selected.tag)} changed while its archive was packed; rerun its original Merge job`
        );
      }
    } catch (error) {
      catalog = undefined;
      throw error;
    }
    await assertTagMatchesCommit(current.release);
    await remember(current);
    return current;
  }

  async function create(intent: ReleaseIntent, tested: TestedVersions | undefined): Promise<SavedRelease> {
    // The tested versions are parsed once and the body rendered from them, before any request.
    const recordTested = recordTestedVersions(packageName, intent, tested);
    const body = serializeRecord(packageName, intent, recordTested);
    const lookup: RecordLookup =
      intent.channel === "stable"
        ? { channel: "stable", version: intent.version }
        : { channel: "canary", commit: intent.commit };
    const existing = await findRecord(lookup);
    if (existing !== undefined) {
      assertSameIntent(existing.intent, intent);
      return existing;
    }
    const tag = formatRecordTag({ packageName, ...lookup });
    const sha = await readTagSha(tag);
    if (sha === undefined) {
      await client.json(
        await request(`${root}/git/refs`, {
          method: "POST",
          body: JSON.stringify({ ref: `refs/tags/${tag}`, sha: intent.commit }),
        }),
        GitHubTagRef,
        "created tag"
      );
    } else if (sha !== intent.commit) {
      throw new Error(`Existing release tag ${tag} points to a different commit`);
    }
    const response = await request(`${root}/releases`, {
      method: "POST",
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: intent.commit,
        name: `${packageName} ${intent.version}`,
        body,
        draft: true,
        prerelease: intent.channel === "canary",
      }),
    });
    let createdEntry: SavedEntry;
    try {
      createdEntry = savedFromRecord(await client.json(response, GitHubRelease, "GitHub release"));
      const created = createdEntry.release;
      assertSameIntent(created.intent, intent);
      if (
        recordTagText(created.tag) !== tag ||
        created.packageName !== packageName ||
        !sameTestedVersions(created.tested, recordTested)
      ) {
        throw new Error(
          `Created release record ${recordTagText(created.tag)} differs from the requested ${tag}`
        );
      }
    } catch (error) {
      // GitHub accepted the draft, so the cached catalog no longer describes GitHub: relist.
      catalog = undefined;
      throw error;
    }
    await remember(createdEntry);
    return createdEntry.release;
  }

  async function upload(release: SavedRelease, bytes: Uint8Array): Promise<SavedRelease> {
    // Revalidate the whole record and its current asset before repairing an interrupted preparation.
    const refreshed = await refreshSelected(release);
    const current = refreshed.release;
    if (current.asset.state === "uploaded") throw new Error("A recorded release archive cannot be replaced");
    if (current.asset.state === "starter") {
      await request(`${root}/releases/assets/${String(current.asset.id)}`, { method: "DELETE" });
    }
    const uploadedAsset = await client.json(
      await request(`${client.uploadRoot}/releases/${String(release.id)}/assets?name=${releaseArchiveName}`, {
        method: "POST",
        body: new Blob([new Uint8Array(bytes)]),
      }),
      GitHubReleaseAsset,
      "uploaded asset"
    );
    const uploaded: SavedRelease = { ...current, asset: classifyReleaseAsset(false, uploadedAsset) };
    await remember({ ...refreshed, holdsArchive: true, hasUploadedAsset: true, release: uploaded });
    return uploaded;
  }

  async function download(release: SavedRelease): Promise<Uint8Array> {
    if (release.asset.state !== "uploaded")
      throw new Error(
        "Release preparation is incomplete; rerun its original Merge job before retrying publication"
      );
    const response = await request(`${root}/releases/assets/${String(release.asset.id)}`, {
      accept: "application/octet-stream",
    });
    return new Uint8Array(await response.arrayBuffer());
  }

  async function complete(release: SavedRelease): Promise<void> {
    if (release.asset.state !== "uploaded")
      throw new Error("A release record cannot be published without its verified archive");
    await client.json(
      await request(`${root}/releases/${String(release.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ draft: false, make_latest: "false" }),
      }),
      GitHubRelease,
      "GitHub release"
    );
  }

  /**
   * This package's canary reservations, scoped and legacy. Fails closed, naming the tag, on this
   * package's damaged canary record and on a legacy canary record whose title names no package,
   * since either may hold a number a new canary must not reuse. Other packages' records, damaged or
   * not, never affect this listing.
   */
  async function reservedCanaryVersions(): Promise<readonly CanaryVersion[]> {
    const versions: CanaryVersion[] = [];
    for (const entry of (await releaseCatalog()).values()) {
      if (entry.kind === "foreign" || entry.tag.channel !== "canary") continue;
      const tag = recordTagText(entry.tag);
      const owner = entryOwner(entry);
      if (owner === undefined) throw unusableRecord(tag, entry);
      if (owner !== packageName) continue;
      if (entry.kind === "broken") throw unusableRecord(tag, entry);
      if (entry.release.intent.channel === "canary") versions.push(entry.release.intent.version);
    }
    return versions;
  }

  return {
    findByTag: (tag) => liftPromise(() => findByTag(tag)),
    findRecord: (lookup) => liftPromise(() => findRecord(lookup)),
    create: (intent, tested) => liftPromise(() => create(intent, tested)),
    upload: (release, bytes) => liftPromise(() => upload(release, bytes)),
    download: (release) => liftPromise(() => download(release)),
    complete: (release) => liftPromise(() => complete(release)),
    reservedCanaryVersions: () => liftPromise(() => reservedCanaryVersions()),
  };
}
