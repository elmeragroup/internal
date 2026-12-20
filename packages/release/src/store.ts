import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  buildCatalog,
  findExactRecord,
  findLogicalRecord,
  otherPackageRecord,
  recordFromResponse,
  rememberRecord,
  reservedCanaryVersions as reservedVersions,
  sameRecord,
  withUploadedArchive,
} from "./catalog.ts";
import type { RecordEntry, ReleaseCatalog } from "./catalog.ts";
import { liftPromise } from "./errors.ts";
import type { ReleaseError } from "./errors.ts";
import { GitHubRelease, GitHubReleaseAsset, GitHubTagRef, releaseId } from "./github.ts";
import type { GitHubClient, ReleaseAssetId, ReleaseId } from "./github.ts";
import type { ReleaseIntent } from "./intent.ts";
import { formatRecordTag, recordTagText } from "./record-tag.ts";
import type { RecordLookup, RecordTag } from "./record-tag.ts";
import { classifyReleaseAsset, releaseArchiveName, serializeRecord } from "./record.ts";
import type { ReleaseAsset } from "./record.ts";
import { sameTestedVersions } from "./tested-versions.ts";
import type { TestedVersions } from "./tested-versions.ts";
import type { CanaryVersion } from "./version.ts";

/** Whether GitHub reports a record as a draft or as published (`completed`). */
type RecordStatus = "draft" | "completed";

/**
 * A durable GitHub release record: its release identity, the tag it actually lives under, the
 * package it is attributed to (`undefined` for a legacy record whose title does not name one), its
 * parsed intent, the tested versions a stable schema-2 record carries, whether it is still a draft
 * or already published (`completed`), and its archive asset state.
 */
export type SavedRelease = {
  readonly id: ReleaseId;
  readonly tag: RecordTag;
  readonly packageName: string | undefined;
  readonly intent: ReleaseIntent;
  readonly tested: TestedVersions | undefined;
  readonly status: RecordStatus;
  readonly asset: ReleaseAsset;
};

/**
 * A record as one GitHub answer reports it. An answer may leave out `draft`, which leaves the
 * status `unknown`; the store reads the release by id before it returns such a record.
 */
export type ListedRelease = Omit<SavedRelease, "status"> & { readonly status: RecordStatus | "unknown" };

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
 * - Both lookups read the release's two record tags alike: when one holds this package's record
 *   and the other blocks it, they fail with the guidance for two records of one release. A record
 *   tag holding several GitHub releases fails every lookup that reads it.
 * - `create` resumes an existing record after the same-intent check, otherwise writes the scoped tag
 *   and a schema-2 draft. It never probes, moves, or creates a legacy tag.
 * - `upload` repairs an interrupted preparation after re-reading the whole record, but never
 *   replaces a recorded archive and never uploads to a record GitHub now reports as published or
 *   without its status; `download` refuses a record without its archive; `complete` publishes the
 *   draft release and updates the cached record, and the engine calls it only on a record whose
 *   `status` is `draft`. A record is `completed` only when GitHub reports `draft: false`. When a
 *   listing leaves out `draft`, the store reads the release by id, and fails, naming the tag, when
 *   that answer leaves it out too; for a record without its archive, the failure asks the operator
 *   to check the status on GitHub before choosing a recovery.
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

function assertSameIntent(saved: ReleaseIntent, intended: ReleaseIntent): void {
  if (
    saved.commit !== intended.commit ||
    saved.version !== intended.version ||
    saved.channel !== intended.channel
  )
    throw new Error("Release intent differs from the saved release");
}

/**
 * `entry`'s record with the status GitHub reported; throws, naming the tag, when it is unknown. A
 * record holding its archive can be retried. One without it recovers by status, which the
 * operator reads on GitHub first: a draft reruns its Merge job, a published release takes back its
 * original archive.
 */
function reportedRecord(entry: RecordEntry): SavedRelease {
  const { status, asset, intent } = entry.release;
  if (status === "unknown") {
    const unknown = `GitHub does not report whether release record ${recordTagText(entry.tag)} is a draft`;
    throw new Error(
      asset.state === "uploaded"
        ? `${unknown}; retry the recorded release`
        : `${unknown}, and it holds no uploaded ${releaseArchiveName}. Check the release on GitHub: rerun the original Merge job for a draft, or attach the original ${releaseArchiveName}, such as npm's tarball of ${intent.version}, to a published release before retrying it`
    );
  }
  return { ...entry.release, status };
}

/**
 * The refusal for a published record that lacks its archive. npm may hold the bytes the record was
 * published from. A rebuild can differ, so only the original archive can restore the record.
 */
export function publishedWithoutArchive(record: SavedRelease): string {
  return `Release record ${recordTagText(record.tag)} is published without its archive. Attach the original ${releaseArchiveName}, such as npm's tarball of ${record.intent.version}, before retrying it`;
}

/**
 * The completed record GitHub reports for `selected` in `value`: the same release under the same
 * tag, holding the same record and the verified archive `archive`. Returns `undefined` unless
 * `value` says `draft: false`. Throws, naming both tags, when the release moved to another tag, so
 * no outcome reports a tag the record lost, and throws when the archive is gone, so no outcome
 * reports a record the next retry would refuse as incomplete.
 */
function completedRecord(
  selected: SavedRelease,
  archive: ReleaseAssetId,
  value: GitHubRelease
): RecordEntry | undefined {
  const tag = recordTagText(selected.tag);
  if (releaseId(value.id) !== selected.id || value.tag_name !== tag) {
    throw new Error(
      `Release record ${tag} is now GitHub release ${String(value.id)} tagged ${value.tag_name}; it was completed but is not reported as released`
    );
  }
  if (value.draft !== false) return undefined;
  const entry = recordFromResponse(value);
  if (!sameRecord(entry.release, selected)) {
    throw new Error(`Release record ${tag} changed while it was completed`);
  }
  const { asset } = entry.release;
  if (asset.state !== "uploaded" || asset.id !== archive) {
    throw new Error(
      `GitHub reports release record ${tag} as published without its verified archive (asset ${String(archive)})`
    );
  }
  return entry;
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

  async function assertTagMatchesCommit(saved: ListedRelease): Promise<void> {
    const tag = recordTagText(saved.tag);
    const sha = await readTagSha(tag);
    if (sha !== saved.intent.commit) throw new Error(`Release tag ${tag} was moved from the release commit`);
  }

  async function listReleases(): Promise<ReleaseCatalog> {
    const releases: GitHubRelease[] = [];
    for (let page = 1; ; page += 1) {
      const pageItems = await client.json(
        await request(`${root}/releases?per_page=100&page=${String(page)}`),
        Schema.Array(GitHubRelease),
        "GitHub releases"
      );
      releases.push(...pageItems);
      if (pageItems.length < 100) break;
    }
    return buildCatalog(releases);
  }

  // One listing per store instance; every later read and write goes through this same catalog.
  async function releaseCatalog(): Promise<ReleaseCatalog> {
    catalog ??= await listReleases();
    return catalog;
  }

  /** Updates the cached catalog in place. Without one, the next read lists GitHub anyway. */
  function remember(entry: RecordEntry): void {
    if (catalog !== undefined) rememberRecord(catalog, entry);
  }

  /** Runs `step`, dropping the cached catalog when it fails, since GitHub may have changed. */
  async function dropCatalogOnFailure<A>(step: () => Promise<A>): Promise<A> {
    try {
      return await step();
    } catch (error) {
      catalog = undefined;
      throw error;
    }
  }

  /** The release `selected` came from, as GitHub reports it now, read by its id. */
  function readRelease(selected: ListedRelease): Promise<GitHubRelease> {
    return client.jsonFrom(`${root}/releases/${String(selected.id)}`, GitHubRelease, "GitHub release");
  }

  /**
   * `entry`'s record with its status. When the answer `entry` came from left out `draft`, the store
   * reads the release by id and keeps what that answer reports; it never guesses the status.
   */
  async function savedRecord(entry: RecordEntry): Promise<SavedRelease> {
    if (entry.release.status !== "unknown") return reportedRecord(entry);
    return dropCatalogOnFailure(async () => {
      const current = recordFromResponse(await readRelease(entry.release));
      if (!sameRecord(current.release, entry.release)) {
        throw new Error(`Release record ${recordTagText(entry.tag)} changed while its status was read`);
      }
      const saved = reportedRecord(current);
      remember(current);
      return saved;
    });
  }

  async function findByTag(requested: RecordTag): Promise<SavedRelease | undefined> {
    if (requested.generation === "scoped" && requested.packageName !== packageName) {
      throw otherPackageRecord(recordTagText(requested), requested.packageName, packageName);
    }
    // Listing with push access includes drafts, unlike the published-release-by-tag endpoint.
    const found = findExactRecord(await releaseCatalog(), packageName, requested);
    if (found === undefined) return undefined;
    await assertTagMatchesCommit(found.release);
    return savedRecord(found);
  }

  async function findRecord(lookup: RecordLookup): Promise<SavedRelease | undefined> {
    const found = findLogicalRecord(await releaseCatalog(), packageName, lookup);
    if (found === undefined) return undefined;
    await assertTagMatchesCommit(found.release);
    return savedRecord(found);
  }

  /**
   * Re-reads the record `selected` came from and requires it to be the same record: same tag,
   * attribution, intent, and tested versions, with its tag still at the release commit. The
   * catalog learns the refreshed record only once it matches; on a mismatch the cached catalog is
   * dropped, so the next read lists GitHub again rather than holding the old and the new tag.
   */
  async function refreshSelected(selected: SavedRelease): Promise<RecordEntry> {
    const value = await readRelease(selected);
    let current: RecordEntry;
    try {
      current = recordFromResponse(value);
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
    remember(current);
    return current;
  }

  async function create(intent: ReleaseIntent, tested: TestedVersions | undefined): Promise<SavedRelease> {
    // Rendering the body applies the tested-versions rule, before any request.
    const body = serializeRecord(packageName, intent, tested);
    // An intent is a lookup: its channel with its version or commit.
    const existing = await findRecord(intent);
    if (existing !== undefined) {
      assertSameIntent(existing.intent, intent);
      return existing;
    }
    const tag = formatRecordTag({ packageName, ...intent });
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
    let createdEntry: RecordEntry;
    try {
      createdEntry = recordFromResponse(await client.json(response, GitHubRelease, "GitHub release"));
      const created = createdEntry.release;
      assertSameIntent(created.intent, intent);
      if (
        recordTagText(created.tag) !== tag ||
        created.packageName !== packageName ||
        !sameTestedVersions(created.tested, tested)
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
    remember(createdEntry);
    return savedRecord(createdEntry);
  }

  async function upload(release: SavedRelease, bytes: Uint8Array): Promise<SavedRelease> {
    // Revalidate the whole record and its current asset before repairing an interrupted preparation.
    const refreshed = await refreshSelected(release);
    // A record published since it was selected never takes an archive, so the status is read again.
    const current = reportedRecord(refreshed);
    if (current.asset.state === "uploaded") throw new Error("A recorded release archive cannot be replaced");
    if (current.status === "completed") throw new Error(publishedWithoutArchive(current));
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
    const uploaded = withUploadedArchive(refreshed, classifyReleaseAsset(false, uploadedAsset));
    remember(uploaded);
    return savedRecord(uploaded);
  }

  async function download(release: SavedRelease): Promise<Uint8Array> {
    if (release.asset.state !== "uploaded")
      throw new Error(
        release.status === "completed"
          ? publishedWithoutArchive(release)
          : "Release preparation is incomplete; rerun its original Merge job before retrying publication"
      );
    const response = await request(`${root}/releases/assets/${String(release.asset.id)}`, {
      accept: "application/octet-stream",
    });
    return new Uint8Array(await response.arrayBuffer());
  }

  /**
   * Publishes the draft and confirms it. The cached catalog is kept through confirmation and learns
   * the completed record in place, so a confirmed completion never depends on listing again. Any
   * failed request, undecodable answer, or failed check drops the cache, since GitHub may have
   * published the release anyway.
   */
  async function complete(release: SavedRelease): Promise<void> {
    if (release.asset.state !== "uploaded")
      throw new Error("A release record cannot be published without its verified archive");
    const archive = release.asset.id;
    await dropCatalogOnFailure(async () => {
      const patched = await client.json(
        await request(`${root}/releases/${String(release.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ draft: false, make_latest: "false" }),
        }),
        GitHubRelease,
        "GitHub release"
      );
      // An answer without `draft: false` does not say the release is published: read it again.
      const completed =
        completedRecord(release, archive, patched) ??
        completedRecord(release, archive, await readRelease(release));
      if (completed === undefined) {
        throw new Error(
          `GitHub does not report release record ${recordTagText(release.tag)} as published after completing it; retry the recorded release`
        );
      }
      remember(completed);
    });
  }

  async function reservedCanaryVersions(): Promise<readonly CanaryVersion[]> {
    return reservedVersions(await releaseCatalog(), packageName);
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
