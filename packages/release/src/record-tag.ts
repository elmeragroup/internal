import * as Schema from "effect/Schema";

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
const isText = Schema.is(Schema.String);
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

/**
 * The parts of the scoped tag a new record is written under: the package with a stable version or
 * a canary source commit. It mirrors the scoped shapes of `ParsedRecordTag` in plain strings, so a
 * scoped parsed tag formats back to its text; `formatRecordTag` checks every field.
 */
export type RecordKey =
  | { readonly packageName: string; readonly channel: "stable"; readonly version: string }
  | { readonly packageName: string; readonly channel: "canary"; readonly commit: string };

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

/** The legacy tag a record for `lookup` was stored under before records were scoped. */
export function legacyTagText(lookup: RecordLookup): string {
  return lookup.channel === "stable" ? `${stablePrefix}${lookup.version}` : `${canaryPrefix}${lookup.commit}`;
}

/** The scoped tag of `packageName`'s record for `lookup`, without validating it as a git ref. */
export function scopedTagText(packageName: string, lookup: RecordLookup): string {
  return `${packageName}@${legacyTagText(lookup)}`;
}

/** The text of a parsed tag. Parsing is strict, so this reproduces the tag that was parsed. */
export function recordTagText(tag: RecordTag): string {
  return tag.generation === "scoped" ? scopedTagText(tag.packageName, tag) : legacyTagText(tag);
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
 * `value`, checked at run time to be a string. JavaScript callers are not held to `RecordKey`, so
 * each field the formatter reads is checked before its grammar. The error names the field but not
 * the value, because converting an arbitrary value to text can itself throw.
 */
function textField(field: "package name" | "channel" | "version" | "commit", value: string): string {
  if (!isText(value)) throw new Error(`Record tag ${field} is not a string`);
  return value;
}

/** The lookup a record key names; any channel other than `stable` or `canary` throws. */
function recordKeyLookup(key: RecordKey): RecordLookup {
  const channel = textField("channel", key.channel);
  switch (key.channel) {
    case "stable":
      return { channel: "stable", version: assertStableReleaseVersion(textField("version", key.version)) };
    case "canary":
      return { channel: "canary", commit: assertCommit(textField("commit", key.commit)) };
    default:
      throw new Error(`Record tag channel ${channel} is neither stable nor canary`);
  }
}

/**
 * Formats the scoped tag a new record is written under: `<package>@v<version>` or
 * `<package>@canary-<commit>`. This is the one source of the tag grammar the engine writes, and
 * `parseRecordTag` reads every tag it returns back into `key`.
 *
 * @param key - The package and its stable version or full lowercase canary commit SHA.
 * @returns The scoped record tag, such as `@elmeragroup/fuse@v1.2.0`.
 * @throws When the package name, channel, version or commit is missing or malformed, naming the bad
 *   field, or when `refs/tags/<tag>` is not a valid git ref (for example a scope ending in `.lock`),
 *   naming the tag. A caller that passes values the engine produced never sees it.
 */
export function formatRecordTag(key: RecordKey): string {
  const packageName = textField("package name", key.packageName);
  if (!isRecordPackageName(packageName)) {
    throw new Error(`Record tag package name ${packageName} is not a lowercase npm package name`);
  }
  const tag = scopedTagText(packageName, recordKeyLookup(key));
  const problem = refFormatProblem(`refs/tags/${tag}`);
  if (problem !== undefined) {
    throw new Error(`Record tag ${tag} cannot be a git tag: refs/tags/${tag} ${problem}`);
  }
  return tag;
}
