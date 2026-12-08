import { releaseId } from "./github.ts";
import type { GitHubRelease, ReleaseId } from "./github.ts";
import { legacyTagText, recordTagText, scopedTagText } from "./record-tag.ts";
import type { RecordLookup, RecordTag } from "./record-tag.ts";
import { classifyReleaseAsset, classifyReleaseRecord, releaseArchiveName } from "./record.ts";
import type { ClassifiedRecord, ReleaseAsset } from "./record.ts";
import type { ListedRelease } from "./store.ts";
import { sameTestedVersions } from "./tested-versions.ts";
import type { CanaryVersion } from "./version.ts";

/*
 * The release catalog: every GitHub release on a record tag, classified for one repository, and the
 * pure rules that read it for one package. It decides which record a lookup returns, which canary
 * numbers a package has reserved, and the recovery guidance for every release that stops a lookup.
 * The store owns the GitHub requests, the tag-ref checks, and the cache lifecycle.
 */

/**
 * Facts about a GitHub release read from its raw fields, whatever its ownership, body, or title:
 * its id, whether it is still a draft, whether it holds an uploaded non-empty `release.tgz`, and
 * whether it holds any uploaded asset at all. Recovery guidance reads them, because an uploaded
 * archive may be the only copy and a published release is history, so neither may ever be offered
 * for deletion.
 */
type ReleaseFacts = {
  readonly id: ReleaseId;
  readonly draft: boolean;
  readonly holdsArchive: boolean;
  readonly hasUploadedAsset: boolean;
};

/** Someone else's release on a record tag. */
type ForeignEntry = ReleaseFacts & { readonly kind: "foreign"; readonly tag: RecordTag };

/** A readable record attributed to a package. */
type SavedEntry = ReleaseFacts & {
  readonly kind: "saved";
  readonly tag: RecordTag;
  readonly release: ListedRelease & { readonly packageName: string };
};

/** A readable legacy record whose title names no package. */
type UnattributedEntry = ReleaseFacts & {
  readonly kind: "unattributed";
  readonly tag: RecordTag;
  readonly release: ListedRelease & { readonly packageName: undefined };
};

/**
 * An owned record that cannot be read. It keeps the package it is attributed to, so a sibling's
 * damaged record never fails this package's lookups; `undefined` when its title names none.
 */
type BrokenEntry = ReleaseFacts & {
  readonly kind: "broken";
  readonly tag: RecordTag;
  readonly packageName: string | undefined;
  readonly reason: string;
};

/** The entry of a record tag that holds exactly one GitHub release. */
type SingleEntry = ForeignEntry | SavedEntry | UnattributedEntry | BrokenEntry;

/**
 * A record tag that holds several GitHub releases. GitHub allows several drafts, or a published
 * release beside drafts, on one tag, and no lookup can tell which of them is the record.
 */
type DuplicatedEntry = {
  readonly kind: "duplicated";
  readonly tag: RecordTag;
  readonly releases: readonly [SingleEntry, SingleEntry, ...SingleEntry[]];
};

/** One record tag's catalog entry. */
type CatalogEntry = SingleEntry | DuplicatedEntry;

/** A readable record a lookup may return: attributed, or an unattributed one an exact retry accepts. */
export type RecordEntry = SavedEntry | UnattributedEntry;

/** Every release on a record tag, keyed by tag text. */
export type ReleaseCatalog = Map<string, CatalogEntry>;

function releaseFacts(value: GitHubRelease): ReleaseFacts {
  return {
    id: releaseId(value.id),
    draft: value.draft === true,
    holdsArchive: value.assets.some(
      (asset) => asset.name === releaseArchiveName && asset.state === "uploaded" && asset.size > 0
    ),
    hasUploadedAsset: value.assets.some((asset) => asset.state === "uploaded"),
  };
}

/**
 * The status GitHub reports: `completed` only for `draft: false`, and `unknown` for an answer
 * without the field. Neither guess is safe. Reading it as a draft would publish a finished record
 * again and report a second `Published`; reading it as completed could skip a needed completion.
 * The store reads the release by id before it returns a record whose status is `unknown`.
 */
function recordStatus(value: GitHubRelease): ListedRelease["status"] {
  if (value.draft === undefined) return "unknown";
  return value.draft ? "draft" : "completed";
}

function savedReleaseFrom(
  value: GitHubRelease,
  classified: ClassifiedRecord & { kind: "valid" }
): ListedRelease {
  const assets = value.assets.filter((asset) => asset.name === releaseArchiveName);
  if (assets.length > 1) throw new Error("Duplicate release archives");
  return {
    id: releaseId(value.id),
    tag: classified.tag,
    packageName: classified.packageName,
    intent: classified.intent,
    tested: classified.tested,
    status: recordStatus(value),
    // A release whose answer leaves out `draft` may be a draft, so it may still hold a starter.
    asset: classifyReleaseAsset(value.draft !== false, assets[0]),
  };
}

function recordEntry(facts: ReleaseFacts, release: ListedRelease): RecordEntry {
  const { packageName } = release;
  return packageName === undefined
    ? { ...facts, kind: "unattributed", tag: release.tag, release: { ...release, packageName } }
    : { ...facts, kind: "saved", tag: release.tag, release: { ...release, packageName } };
}

/**
 * One release's catalog entry. Ignored tags produce no entry; a record this owner cannot read
 * becomes `broken` so one damaged release does not fail the whole catalog listing.
 */
function classifyCatalogEntry(value: GitHubRelease): SingleEntry | undefined {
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
        return recordEntry(facts, savedReleaseFrom(value, classified));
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

/**
 * The catalog of `releases`. A second release on a tag already listed does not replace the first:
 * the tag becomes `duplicated`, so every lookup that reads it fails closed. A release id listed
 * again is the same release, not a second one: the paged listing repeats a release when another
 * is created between two page requests, so the repeat is skipped.
 */
export function buildCatalog(releases: readonly GitHubRelease[]): ReleaseCatalog {
  const catalog: ReleaseCatalog = new Map();
  const listedIds = new Set<ReleaseId>();
  for (const value of releases) {
    const id = releaseId(value.id);
    if (listedIds.has(id)) continue;
    listedIds.add(id);
    const entry = classifyCatalogEntry(value);
    if (entry === undefined) continue;
    const listed = catalog.get(value.tag_name);
    if (listed === undefined) catalog.set(value.tag_name, entry);
    else if (listed.kind === "duplicated") {
      catalog.set(value.tag_name, { ...listed, releases: [...listed.releases, entry] });
    } else {
      catalog.set(value.tag_name, { kind: "duplicated", tag: entry.tag, releases: [listed, entry] });
    }
  }
  return catalog;
}

/**
 * Records `entry` in the catalog under its tag. On a tag that holds several releases it replaces
 * only the release with its id, so the tag still fails every lookup that reads it.
 */
export function rememberRecord(catalog: ReleaseCatalog, entry: RecordEntry): void {
  const tag = recordTagText(entry.tag);
  const listed = catalog.get(tag);
  if (listed?.kind !== "duplicated") {
    catalog.set(tag, entry);
    return;
  }
  const replace = (release: SingleEntry): SingleEntry => (release.id === entry.id ? entry : release);
  const [first, second, ...rest] = listed.releases;
  catalog.set(tag, { ...listed, releases: [replace(first), replace(second), ...rest.map(replace)] });
}

/** `entry` once its archive is uploaded as `asset`. */
export function withUploadedArchive(entry: RecordEntry, asset: ReleaseAsset): RecordEntry {
  const facts: ReleaseFacts = {
    id: entry.id,
    draft: entry.draft,
    holdsArchive: true,
    hasUploadedAsset: true,
  };
  return recordEntry(facts, { ...entry.release, asset });
}

/** The record a response must be: a readable record of this owner, attributed or not. */
export function recordFromResponse(value: GitHubRelease): RecordEntry {
  const entry = classifyCatalogEntry(value);
  if (entry === undefined) throw new Error(`GitHub release ${value.tag_name} is not a release record`);
  if (entry.kind === "saved" || entry.kind === "unattributed") return entry;
  throw unusableRecord(value.tag_name, entry);
}

/** Whether two saved records are the same record: tag, attribution, intent, and tested versions. */
export function sameRecord(left: ListedRelease, right: ListedRelease): boolean {
  return (
    recordTagText(left.tag) === recordTagText(right.tag) &&
    left.packageName === right.packageName &&
    left.intent.channel === right.intent.channel &&
    left.intent.version === right.intent.version &&
    left.intent.commit === right.intent.commit &&
    sameTestedVersions(left.tested, right.tested)
  );
}

/** The package a single release is attributed to: `undefined` for a foreign or unattributed one. */
function ownerOf(entry: SingleEntry): string | undefined {
  switch (entry.kind) {
    case "foreign":
    case "unattributed":
      return undefined;
    case "saved":
      return entry.release.packageName;
    case "broken":
      return entry.packageName;
  }
}

/**
 * The one ownership rule: whether `entry` may be `packageName`'s record. A foreign release is not,
 * nor is another package's record, damaged or not. A record whose title names no package may be.
 * A tag that holds several releases may be when any of them may be, so a duplicate on a sibling's
 * scoped tag, or on a legacy tag where every release is foreign or another package's, never fails
 * this package.
 */
function mayBelongTo(entry: CatalogEntry, packageName: string): boolean {
  if (entry.kind === "duplicated") return entry.releases.some((release) => mayBelongTo(release, packageName));
  if (entry.kind === "foreign") return false;
  const owner = ownerOf(entry);
  return owner === undefined || owner === packageName;
}

/** The release on `tag`; a tag holding several releases fails closed as soon as a lookup reads it. */
function single(tag: string, entry: CatalogEntry): SingleEntry {
  if (entry.kind === "duplicated") throw duplicatedRecords(tag, entry);
  return entry;
}

/** A record tag and the release on it that a lookup reads, or `undefined` for none. */
type Slot = { readonly tag: string; readonly entry: SingleEntry | undefined };

/**
 * Resolves one release's two record tags, `first` before `second`. A usable record is this
 * package's attributed record, or `accepted`, an unattributed record an exact retry may use. One
 * side's record is returned when the other side is empty. When one side holds a usable record and
 * the other side blocks it, the lookup fails with the guidance for two records of one release,
 * because repairing the blocking release in place would leave it on its record tag. Only when
 * neither side holds a usable record does the lookup fail on the first blocking release.
 */
function resolvePair(
  packageName: string,
  first: Slot,
  second: Slot,
  accepted: UnattributedEntry | undefined
): RecordEntry | undefined {
  const usable = (entry: SingleEntry | undefined): RecordEntry | undefined =>
    entry?.kind === "saved" || (entry !== undefined && entry === accepted) ? entry : undefined;
  const firstRecord = usable(first.entry);
  const secondRecord = usable(second.entry);
  if (firstRecord !== undefined && second.entry !== undefined) {
    throw conflictingRecords(packageName, firstRecord, second.tag, second.entry);
  }
  if (secondRecord !== undefined && first.entry !== undefined) {
    throw conflictingRecords(packageName, secondRecord, first.tag, first.entry);
  }
  const found = firstRecord ?? secondRecord;
  if (found !== undefined) return found;
  for (const { tag, entry } of [first, second]) {
    // Neither side is usable here, and an attributed record always is.
    if (entry !== undefined && entry.kind !== "saved") throw unusableRecord(tag, entry);
  }
  return undefined;
}

/** The legacy slot of a lookup: only a release that may be this package's is read there. */
function legacySlot(catalog: ReleaseCatalog, packageName: string, lookup: RecordLookup): Slot {
  const tag = legacyTagText(lookup);
  const entry = catalog.get(tag);
  if (entry === undefined || !mayBelongTo(entry, packageName)) return { tag, entry: undefined };
  return { tag, entry: single(tag, entry) };
}

/** The scoped slot of a lookup: any release on this package's own scoped tag is read there. */
function scopedSlot(catalog: ReleaseCatalog, packageName: string, lookup: RecordLookup): Slot {
  const tag = scopedTagText(packageName, lookup);
  const entry = catalog.get(tag);
  return { tag, entry: entry === undefined ? undefined : single(tag, entry) };
}

/**
 * The logical lookup planning and `create` make: `packageName`'s record for a stable version or
 * canary commit under its scoped or its legacy tag. Only an attributed record is usable.
 */
export function findLogicalRecord(
  catalog: ReleaseCatalog,
  packageName: string,
  lookup: RecordLookup
): RecordEntry | undefined {
  return resolvePair(
    packageName,
    scopedSlot(catalog, packageName, lookup),
    legacySlot(catalog, packageName, lookup),
    undefined
  );
}

/**
 * The exact lookup a retry makes for `requested`, a tag of `packageName` or a legacy tag. It fails
 * for a foreign release on a legacy tag and for another package's record. The requested release is
 * usable when it is this package's record, or an unattributed record holding its uploaded archive,
 * whose packed name decides. The other record tag of the same release is read as
 * `findLogicalRecord` reads it, so both lookups resolve the pair alike.
 */
export function findExactRecord(
  catalog: ReleaseCatalog,
  packageName: string,
  requested: RecordTag
): RecordEntry | undefined {
  const tag = recordTagText(requested);
  const listed = catalog.get(tag);
  if (listed === undefined) return undefined;
  const entry = single(tag, listed);
  if (entry.kind === "foreign" && requested.generation === "legacy") throw unusableRecord(tag, entry);
  const owner = ownerOf(entry);
  if (owner !== undefined && owner !== packageName) throw otherPackageRecord(tag, owner, packageName);
  const counterpart =
    requested.generation === "scoped"
      ? legacySlot(catalog, packageName, requested)
      : scopedSlot(catalog, packageName, requested);
  const accepted =
    entry.kind === "unattributed" && entry.release.asset.state === "uploaded" ? entry : undefined;
  // The requested release is the first side, so a record found is always the requested one.
  return resolvePair(packageName, { tag, entry }, counterpart, accepted);
}

/**
 * `packageName`'s canary reservations, scoped and legacy. Fails closed, naming the tag, on any
 * canary tag that may hold this package's record but cannot be read: its damaged record, a legacy
 * record whose title names no package, or a tag holding several releases, since any of them may
 * hold a number a new canary must not reuse. Foreign releases and other packages' records never
 * affect this listing.
 */
export function reservedCanaryVersions(catalog: ReleaseCatalog, packageName: string): CanaryVersion[] {
  const versions: CanaryVersion[] = [];
  for (const [tag, listed] of catalog) {
    if (listed.tag.channel !== "canary" || !mayBelongTo(listed, packageName)) continue;
    const entry = single(tag, listed);
    if (entry.kind !== "saved") throw unusableRecord(tag, entry);
    if (entry.release.intent.channel === "canary") versions.push(entry.release.intent.version);
  }
  return versions;
}

// Recovery guidance.

/**
 * Whether guidance may suggest deleting the release: only an owned draft attributed to a package
 * that holds no uploaded asset of any kind. A published release, a foreign release, a release
 * holding an uploaded asset, and a release whose title names no package (it may be a sibling's
 * canary reservation) are never offered for deletion.
 */
function deletable(entry: SingleEntry): boolean {
  return entry.kind !== "foreign" && !isUnattributed(entry) && entry.draft && !entry.hasUploadedAsset;
}

/** A release's state as guidance names it; it is called a draft only when GitHub says it is one. */
function releaseState(entry: ReleaseFacts): string {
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

/** How to name the package of a release whose title names none. */
function renameUnnamed(entry: ReleaseFacts): string {
  return entry.holdsArchive
    ? `read the package name from the archive's package/package.json and retitle the release "<package> <version>"`
    : `retitle it "<package> <version>" with the package it belongs to`;
}

/**
 * The failure for a release on the very tag a lookup asked for that the lookup cannot use: a
 * foreign occupant, a damaged record, or a legacy record whose title does not name its package.
 * Names the tag, the release's state, and a repair that makes the tag usable again. Only an owned
 * draft without uploaded assets is ever offered for deletion.
 */
function unusableRecord(tag: string, entry: ForeignEntry | BrokenEntry | UnattributedEntry): Error {
  const state = `It is ${releaseState(entry)}`;
  const keepCopy = entry.hasUploadedAsset ? "download a copy of its uploaded assets, then " : "";
  switch (entry.kind) {
    case "foreign":
      return new Error(
        `A foreign GitHub release occupies release record ${tag}. ${state}: ${keepCopy}restore its record body with the owner marker if it is a record, or ${retireAdvice(tag)}. Do not delete it`
      );
    case "broken": {
      const damaged = `Release record ${tag} is damaged: ${entry.reason}.`;
      if (entry.packageName === undefined) {
        return new Error(
          `${damaged} Its title does not name its package either: it must be "<package> <version>". ${state}, and it may be another package's record: ${keepCopy}repair its body and ${renameUnnamed(entry)}, or ${retireAdvice(tag)}. Do not delete it`
        );
      }
      const advice = deletable(entry)
        ? "repair its body or title, or delete that draft release and its tag"
        : `${keepCopy}repair its body or title. Do not delete it`;
      return new Error(`${damaged} ${state}: ${advice}`);
    }
    case "unattributed":
      return new Error(
        `Release record ${tag} does not name its package: its GitHub release title must be "<package> <version>". ${state}, and it may be another package's record: ${keepCopy}${renameUnnamed(entry)}, or ${retireAdvice(tag)}. Do not delete it`
      );
  }
}

/** The failure for a record tag of another package than the one the lookup is for. */
export function otherPackageRecord(tag: string, owner: string, packageName: string): Error {
  return new Error(`Record tag ${tag} belongs to ${owner}, not ${packageName}`);
}

/** What makes the release on the other record tag unusable, or `undefined` for a readable record. */
function occupantProblem(tag: string, entry: SingleEntry): string | undefined {
  switch (entry.kind) {
    case "foreign":
      return `${tag} is a foreign GitHub release`;
    case "broken":
      return `${tag} is damaged: ${entry.reason}`;
    case "unattributed":
      return `${tag} does not name its package in its title`;
    case "saved":
      return undefined;
  }
}

function isUnattributed(entry: SingleEntry): boolean {
  return entry.kind === "unattributed" || (entry.kind === "broken" && entry.packageName === undefined);
}

/**
 * The repair for a conflict where one release's title names no package: that release may be
 * another package's record, so both are kept. It is retitled with its package, which settles whose
 * record it is, or moved to a tag outside the record namespace.
 */
function retitleUnnamed(tag: string, entry: SingleEntry): string {
  const rename = entry.holdsArchive
    ? `Read the package name from the package/package.json of its release.tgz and retitle ${tag} "<package> <version>"`
    : `Retitle ${tag} "<package> <version>" with the package it belongs to`;
  const keepCopy = entry.hasUploadedAsset ? "download a copy of its uploaded assets, then " : "";
  return `${tag} may be another package's record, so keep both. ${rename}, or ${keepCopy}${retireAdvice(tag)}`;
}

/**
 * The failure for a release this package has under both its scoped and its legacy tag, where the
 * release on the other tag blocks the lookup. Repairing that release's body or title would leave it
 * on the record tag, still blocking, so the guidance unblocks the lookup instead: an owned draft
 * with no uploaded assets may be deleted; any other release is kept and moved to a tag outside the
 * record namespace, after saving every archive and deciding against npm which record to keep. When
 * either release's title names no package, nothing is offered for deletion (`retitleUnnamed`).
 */
function conflictingRecords(
  packageName: string,
  selected: RecordEntry,
  otherTag: string,
  other: SingleEntry
): Error {
  const selectedTag = recordTagText(selected.tag);
  const version = selected.release.intent.version;
  const problem = occupantProblem(otherTag, other);
  const problems = [occupantProblem(selectedTag, selected), problem]
    .filter((text) => text !== undefined)
    .map((text) => `${text}. `)
    .join("");
  const facts = `${problems}${selectedTag} is ${releaseState(selected)}; ${otherTag} is ${releaseState(other)}.`;
  const conflict = `${packageName} has two records for one release: ${selectedTag} and ${otherTag}. ${facts}`;
  if (isUnattributed(selected)) return new Error(`${conflict} ${retitleUnnamed(selectedTag, selected)}`);
  if (isUnattributed(other)) return new Error(`${conflict} ${retitleUnnamed(otherTag, other)}`);
  if (deletable(other)) {
    return new Error(`${conflict} Delete the draft ${otherTag} and its tag, which unblocks ${selectedTag}`);
  }
  if (problem === undefined && deletable(selected)) {
    return new Error(`${conflict} Delete the draft ${selectedTag} and its tag, then use ${otherTag}`);
  }
  if (!other.draft || other.hasUploadedAsset) {
    const archives = [
      { tag: selectedTag, entry: selected },
      { tag: otherTag, entry: other },
    ]
      .filter(({ entry }) => entry.holdsArchive)
      .map(({ tag }) => tag);
    const saved = archives.length === 0 ? "neither holds a release.tgz" : `from ${archives.join(" and ")}`;
    return new Error(
      `${conflict} Delete neither. 1. Download a copy of every release.tgz involved (${saved}) and of any other uploaded asset. 2. Decide which record to keep by comparing each archive's sha512 integrity with npm's (npm view ${packageName}@${version} dist.integrity). 3. Move the release you do not keep to a tag outside the record namespace (${recordNamespace}), such as retired/<its tag>; the store ignores non-record tags, so that unblocks the retry`
    );
  }
  return new Error(
    `${conflict} Do not delete ${otherTag}: ${retireAdvice(otherTag)}, which unblocks ${selectedTag}`
  );
}

/** What one of several releases on a tag is, as duplicate guidance names it. */
function describeRelease(entry: SingleEntry): string {
  switch (entry.kind) {
    case "foreign":
      return "a foreign GitHub release";
    case "saved":
      return `a record of ${entry.release.packageName} ${entry.release.intent.version}`;
    case "unattributed":
      return `a record of ${entry.release.intent.version} whose title names no package`;
    case "broken":
      return `a damaged record (${entry.reason})`;
  }
}

/**
 * The failure for a record tag that holds several GitHub releases. It names each release, what it
 * is, and its state, and keeps every one of them: any may be the record, a published release is
 * history, and an uploaded archive may be the only copy.
 */
function duplicatedRecords(tag: string, entry: DuplicatedEntry): Error {
  const releases = entry.releases
    .map(
      (release) => `release ${String(release.id)} is ${describeRelease(release)}, ${releaseState(release)}`
    )
    .join("; ");
  const decide = entry.releases.some((release) => release.hasUploadedAsset)
    ? "Download a copy of every uploaded asset, then decide"
    : "Decide";
  return new Error(
    `Record tag ${tag} holds ${String(entry.releases.length)} GitHub releases, so no lookup can tell which is the record: ${releases}. Delete none of them. ${decide} which release is the record, keep it on ${tag}, and move every other release to a tag outside the record namespace (${recordNamespace}), such as retired/${tag}; the store ignores non-record tags`
  );
}
