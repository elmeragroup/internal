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
import { GitHubRelease, GitHubReleaseAsset, GitHubTagRef } from "./github.ts";
import type { GitHubClient, ReleaseId } from "./github.ts";
import type { ReleaseIntent } from "./intent.ts";
import { formatRecordTag, recordTagText } from "./record-tag.ts";
import type { RecordLookup, RecordTag } from "./record-tag.ts";
import { classifyReleaseAsset, releaseArchiveName, serializeRecord } from "./record.ts";
import type { ReleaseAsset } from "./record.ts";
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
 * - Both lookups read the release's two record tags alike: when one holds this package's record
 *   and the other blocks it, they fail with the guidance for two records of one release. A record
 *   tag holding several GitHub releases fails every lookup that reads it.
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

function assertSameIntent(saved: ReleaseIntent, intended: ReleaseIntent): void {
  if (
    saved.commit !== intended.commit ||
    saved.version !== intended.version ||
    saved.channel !== intended.channel
  )
    throw new Error("Release intent differs from the saved release");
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

  async function remember(entry: RecordEntry): Promise<void> {
    rememberRecord(await releaseCatalog(), entry);
  }

  async function findByTag(requested: RecordTag): Promise<SavedRelease | undefined> {
    if (requested.generation === "scoped" && requested.packageName !== packageName) {
      throw otherPackageRecord(recordTagText(requested), requested.packageName, packageName);
    }
    // Listing with push access includes drafts, unlike the published-release-by-tag endpoint.
    const found = findExactRecord(await releaseCatalog(), packageName, requested);
    if (found !== undefined) await assertTagMatchesCommit(found.release);
    return found?.release;
  }

  async function findRecord(lookup: RecordLookup): Promise<SavedRelease | undefined> {
    const found = findLogicalRecord(await releaseCatalog(), packageName, lookup);
    if (found !== undefined) await assertTagMatchesCommit(found.release);
    return found?.release;
  }

  /**
   * Re-reads the record `selected` came from and requires it to be the same record: same tag,
   * attribution, intent, and tested versions, with its tag still at the release commit. The
   * catalog learns the refreshed record only once it matches; on a mismatch the cached catalog is
   * dropped, so the next read lists GitHub again rather than holding the old and the new tag.
   */
  async function refreshSelected(selected: SavedRelease): Promise<RecordEntry> {
    const value = await client.jsonFrom(
      `${root}/releases/${String(selected.id)}`,
      GitHubRelease,
      "GitHub release"
    );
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
    await remember(current);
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
    const uploaded = withUploadedArchive(refreshed, classifyReleaseAsset(false, uploadedAsset));
    await remember(uploaded);
    return uploaded.release;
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
