import { assertCommit, isCommit } from "./intent.ts";
import type { CommitSha } from "./intent.ts";
import { assertStableReleaseVersion, isStableReleaseVersion } from "./version.ts";
import type { StableVersion } from "./version.ts";

/*
 * The record tag grammar (ADR 0009). Records written from now on are scoped to their package:
 * `<name>@v<stable>` and `<name>@canary-<40-hex sha>`. Records written before that carry the legacy
 * tags `v<stable>` and `canary-<sha>`, which stay readable and are never written again. A scoped tag
 * splits at its last `@`, so a scoped package name keeps its own leading `@`.
 */

const stablePrefix = "v";
const canaryPrefix = "canary-";

/** One npm name segment: lowercase `[a-z0-9._-]`, never starting with `.` or `_`. */
const nameSegment = "[a-z0-9-][a-z0-9._-]*";
const packageNamePattern = new RegExp(`^(?:@${nameSegment}/)?${nameSegment}$`);

/**
 * A record tag split into its parts. Scoped tags name their package; legacy tags do not, so a
 * legacy record is attributed by its GitHub release title instead. Every field is already
 * validated: package names follow the record package grammar, versions are stable `x.y.z`, and
 * commits are full lowercase SHAs.
 */
export type ParsedRecordTag =
  | {
      readonly generation: "scoped";
      readonly packageName: string;
      readonly channel: "stable";
      readonly version: string;
    }
  | {
      readonly generation: "scoped";
      readonly packageName: string;
      readonly channel: "canary";
      readonly commit: string;
    }
  | { readonly generation: "legacy"; readonly channel: "stable"; readonly version: string }
  | { readonly generation: "legacy"; readonly channel: "canary"; readonly commit: string };

/** Which record a lookup means, whatever generation of tag it lives under. */
export type RecordLookup =
  | { readonly channel: "stable"; readonly version: StableVersion }
  | { readonly channel: "canary"; readonly commit: CommitSha };

/** The internal form of a parsed record tag, with branded versions and commits. */
export type RecordTag =
  | ({ readonly generation: "scoped"; readonly packageName: string } & RecordLookup)
  | ({ readonly generation: "legacy" } & RecordLookup);

/** The scoped record key a new record is written under. */
export type RecordKey = { readonly packageName: string } & RecordLookup;

/**
 * Whether `name` may name a record's package: an npm package name, optionally `@scope/`-prefixed,
 * of lowercase `[a-z0-9._-]` segments that never start with `.` or `_`.
 */
export function isRecordPackageName(name: string): boolean {
  return packageNamePattern.test(name);
}

function decodeLookup(rest: string): RecordLookup | undefined {
  if (rest.startsWith(canaryPrefix)) {
    const commit = rest.slice(canaryPrefix.length);
    return isCommit(commit) ? { channel: "canary", commit } : undefined;
  }
  if (rest.startsWith(stablePrefix)) {
    const version = rest.slice(stablePrefix.length);
    return isStableReleaseVersion(version) ? { channel: "stable", version } : undefined;
  }
  return undefined;
}

/** Parses a record tag of either generation into its internal form; `undefined` when it is not one. */
export function decodeRecordTag(tag: string): RecordTag | undefined {
  const at = tag.lastIndexOf("@");
  if (at === -1) {
    const lookup = decodeLookup(tag);
    return lookup === undefined ? undefined : { generation: "legacy", ...lookup };
  }
  const packageName = tag.slice(0, at);
  if (!isRecordPackageName(packageName)) return undefined;
  const lookup = decodeLookup(tag.slice(at + 1));
  return lookup === undefined ? undefined : { generation: "scoped", packageName, ...lookup };
}

/**
 * Parses a release record tag: `<package>@v<version>` or `<package>@canary-<commit>` for records
 * written per package, or the legacy `v<version>` and `canary-<commit>`. Returns `undefined` for any
 * other string, including a malformed package name such as `a@b@v1.0.0` or `../x@v1.0.0`.
 *
 * @param tag - The tag to parse, such as `@elmeragroup/internal@v0.3.0`.
 * @returns The parsed tag, or `undefined` when `tag` is not a release record tag.
 */
export function parseRecordTag(tag: string): ParsedRecordTag | undefined {
  return decodeRecordTag(tag);
}

function lookupText(lookup: RecordLookup): string {
  return lookup.channel === "stable" ? `${stablePrefix}${lookup.version}` : `${canaryPrefix}${lookup.commit}`;
}

/** The text of a parsed tag. Parsing is strict, so this reproduces the tag that was parsed. */
export function recordTagText(tag: RecordTag): string {
  return tag.generation === "scoped" ? `${tag.packageName}@${lookupText(tag)}` : lookupText(tag);
}

/** The legacy tag a record for `lookup` was stored under before records were scoped. */
export function legacyRecordTag(lookup: RecordLookup): RecordTag {
  return lookup.channel === "stable"
    ? { generation: "legacy", channel: "stable", version: lookup.version }
    : { generation: "legacy", channel: "canary", commit: lookup.commit };
}

/** The scoped tag of `packageName`'s record for `lookup`, without validating it as a git ref. */
export function scopedRecordTag(packageName: string, lookup: RecordLookup): RecordTag {
  return lookup.channel === "stable"
    ? { generation: "scoped", packageName, channel: "stable", version: lookup.version }
    : { generation: "scoped", packageName, channel: "canary", commit: lookup.commit };
}

/** The channel and version or commit a tag stands for, without its package. */
export function recordLookup(tag: RecordTag): RecordLookup {
  return tag.channel === "stable"
    ? { channel: "stable", version: tag.version }
    : { channel: "canary", commit: tag.commit };
}

const forbiddenRefCharacters = /[ ~^:?*[\\]/;

/** Whether `ref` holds an ASCII control character, which `git check-ref-format` forbids. */
function hasControlCharacter(ref: string): boolean {
  for (let index = 0; index < ref.length; index += 1) {
    const code = ref.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Why `ref` breaks `git check-ref-format`, or `undefined` when it is a valid ref. */
function refFormatProblem(ref: string): string | undefined {
  if (ref.includes("..")) return "contains ..";
  if (ref.includes("@{")) return "contains @{";
  if (hasControlCharacter(ref) || forbiddenRefCharacters.test(ref))
    return "contains a space, control character, or one of ~ ^ : ? * [ \\";
  if (ref.endsWith("/")) return "ends with /";
  for (const component of ref.split("/")) {
    if (component === "") return "has an empty path component";
    if (component.startsWith(".")) return `has a component starting with . (${component})`;
    if (component.endsWith(".")) return `has a component ending with . (${component})`;
    if (component.endsWith(".lock")) return `has a component ending with .lock (${component})`;
  }
  return undefined;
}

/**
 * Formats the scoped tag a new record is written under. Throws, naming the bad field, when the
 * package name, version or commit is malformed, and naming the tag when `refs/tags/<tag>` is not a
 * valid git ref (for example a scope ending in `.lock`).
 */
export function formatRecordTag(key: RecordKey): string {
  if (!isRecordPackageName(key.packageName)) {
    throw new Error(`Record tag package name ${key.packageName} is not a lowercase npm package name`);
  }
  const lookup: RecordLookup =
    key.channel === "stable"
      ? { channel: "stable", version: assertStableReleaseVersion(key.version) }
      : { channel: "canary", commit: assertCommit(key.commit) };
  const tag = recordTagText(scopedRecordTag(key.packageName, lookup));
  const problem = refFormatProblem(`refs/tags/${tag}`);
  if (problem !== undefined) {
    throw new Error(`Record tag ${tag} cannot be a git tag: refs/tags/${tag} ${problem}`);
  }
  return tag;
}
