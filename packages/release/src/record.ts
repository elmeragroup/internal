import * as Schema from "effect/Schema";

import { releaseAssetId } from "./github.ts";
import type { GitHubReleaseAsset, ReleaseAssetId } from "./github.ts";
import { assertCommit } from "./intent.ts";
import type { ReleaseIntent } from "./intent.ts";
import { decodeJson } from "./json.ts";
import { decodeRecordTag, isRecordPackageName, recordTagText } from "./record-tag.ts";
import type { RecordTag } from "./record-tag.ts";
import { parseTestedVersions, testedVersionOf } from "./tested-versions.ts";
import type { TestedVersions } from "./tested-versions.ts";
import { assertCanaryReleaseVersion, assertStableReleaseVersion, isCanaryReleaseVersion } from "./version.ts";

/*
 * A Record is a GitHub release that this module owns, created as a draft: its tag is the lookup
 * key, its body carries the intent with an owner marker, and its single asset is the recorded
 * archive. This file holds the record's format rules: owner identity, body parse and serialize,
 * the schema-and-tag pairing, legacy attribution by release title, the archive asset name, and
 * record and asset classification. Asset classification reads GitHub's asset state and size
 * because GitHub drafts are the only record store (ADR 0005); the store keeps transport and the
 * catalog translation.
 */

/** Body marker that claims a record for this owner; read before intent validation (ADR 0002). */
export const releaseRecordOwner = "elmera-release";

/** Asset name of the recorded archive on its GitHub draft release. */
export const releaseArchiveName = "release.tgz";

const channel = Schema.Literals(["stable", "canary"]);

/** Schema 1: written before records were scoped; readable only under a legacy tag. */
const IntentDocument = Schema.Struct({
  schema: Schema.Literal(1),
  owner: Schema.optionalKey(Schema.Literal(releaseRecordOwner)),
  channel,
  version: Schema.String,
  commit: Schema.String,
});

/** Schema 2: written from now on, always marked, naming its package; readable only under a scoped tag. */
const RecordDocument = Schema.Struct({
  schema: Schema.Literal(2),
  owner: Schema.Literal(releaseRecordOwner),
  package: Schema.String,
  channel,
  version: Schema.String,
  commit: Schema.String,
  tested: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

function intentFrom(value: { channel: "stable" | "canary"; version: string; commit: string }): ReleaseIntent {
  const commit = assertCommit(value.commit);
  if (value.channel === "stable") {
    return { channel: "stable", version: assertStableReleaseVersion(value.version), commit };
  }
  return { channel: "canary", version: assertCanaryReleaseVersion(value.version), commit };
}

/**
 * Parses a schema-1 record body into an intent. Throws `release intent is invalid` for a body that
 * does not decode, and the channel-specific version error when the version does not match the channel.
 */
export function parseIntent(text: string): ReleaseIntent {
  return intentFrom(decodeJson(text, IntentDocument, "release intent"));
}

/** A decoded schema-2 record body. */
type RecordBody = {
  readonly packageName: string;
  readonly intent: ReleaseIntent;
  readonly tested: TestedVersions | undefined;
};

/**
 * The one rule for a record's tested versions, applied when a record body is read and before one is
 * written: only a stable record carries them, the map has the parsed shape, and a map that names
 * the record's own package names the record's version. Returns the parsed map with sorted keys.
 */
export function recordTestedVersions(
  packageName: string,
  intent: ReleaseIntent,
  tested: TestedVersions | undefined
): TestedVersions | undefined {
  if (tested === undefined) return undefined;
  if (intent.channel !== "stable") throw new Error("Only a stable record carries tested versions");
  const parsed = parseTestedVersions(tested);
  const own = testedVersionOf(parsed, packageName);
  if (own !== undefined && own !== intent.version) {
    throw new Error(
      `Tested versions name ${packageName} ${own}, but this release is ${packageName} ${intent.version}`
    );
  }
  return parsed;
}

/** Parses a schema-2 record body. Throws for a body that does not decode or breaks the tested rule. */
export function parseRecordBody(text: string): RecordBody {
  const value = decodeJson(text, RecordDocument, "release record");
  const intent = intentFrom(value);
  return {
    packageName: value.package,
    intent,
    tested: recordTestedVersions(value.package, intent, value.tested),
  };
}

/**
 * Renders the schema-2 record body: the owner marker, the package, the intent, and, on a stable
 * record, the tested versions. The map is written from its sorted entries, so its keys appear in
 * code-unit order even when they look like integers, which `JSON.stringify` would list first.
 * Throws when the tested versions break the record rule.
 */
export function serializeRecord(
  packageName: string,
  intent: ReleaseIntent,
  tested: TestedVersions | undefined
): string {
  const body = JSON.stringify({
    schema: 2,
    owner: releaseRecordOwner,
    package: packageName,
    channel: intent.channel,
    version: intent.version,
    commit: intent.commit,
  });
  const recorded = recordTestedVersions(packageName, intent, tested);
  if (recorded === undefined) return body;
  const entries = Object.keys(recorded)
    .sort()
    .map((name) => `${JSON.stringify(name)}:${JSON.stringify(recorded[name])}`);
  return `${body.slice(0, -1)},"tested":{${entries.join(",")}}}`;
}

/**
 * How a GitHub release relates to this owner. `ignored`: its tag is not a record tag. `foreign`:
 * someone else's release on a record tag. `valid` and `damaged`: an owned record, whose
 * `packageName` is the package it is attributed to, or `undefined` for a legacy record whose title
 * does not name its package.
 */
export type ClassifiedRecord =
  | { readonly kind: "ignored" }
  | { readonly kind: "foreign"; readonly tag: RecordTag }
  | {
      readonly kind: "valid";
      readonly tag: RecordTag;
      readonly packageName: string | undefined;
      readonly intent: ReleaseIntent;
      readonly tested: TestedVersions | undefined;
    }
  | {
      readonly kind: "damaged";
      readonly tag: RecordTag;
      readonly packageName: string | undefined;
      readonly reason: string;
    };

/**
 * The fields read from a body before it is validated: the owner marker, the declared schema, and
 * the version. Each is read on its own, so a body whose schema is unsupported or not even a finite
 * number (`1e400` parses to `Infinity`) still shows its owner marker and stays owned and damaged.
 */
const BodyProbe = Schema.Struct({
  schema: Schema.optionalKey(Schema.Unknown),
  owner: Schema.optionalKey(Schema.Unknown),
  version: Schema.optionalKey(Schema.Unknown),
});
type BodyProbe = typeof BodyProbe.Type;

function tryParseBody(body: string): BodyProbe | undefined {
  try {
    return decodeJson(body, BodyProbe, "release body");
  } catch {
    return undefined;
  }
}

const isText = Schema.is(Schema.String);

const unreadableRecord = "Unreadable release record";

function matchesTag(intent: ReleaseIntent, tag: RecordTag): boolean {
  if (intent.channel !== tag.channel) return false;
  return tag.channel === "stable" ? intent.version === tag.version : intent.commit === tag.commit;
}

type BodyResult =
  | { readonly ok: true; readonly intent: ReleaseIntent; readonly tested: TestedVersions | undefined }
  | { readonly ok: false; readonly reason: string };

/** Schema 2 under a scoped tag, naming the tag's package, channel and version or commit. */
function scopedBody(body: string, tag: RecordTag & { generation: "scoped" }): BodyResult {
  try {
    const record = parseRecordBody(body);
    if (record.packageName !== tag.packageName) {
      return { ok: false, reason: `Record body names package ${record.packageName}, not ${tag.packageName}` };
    }
    if (!matchesTag(record.intent, tag))
      return { ok: false, reason: "Release tag does not match its intent" };
    return { ok: true, intent: record.intent, tested: record.tested };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : unreadableRecord };
  }
}

/** Schema 1 (marked or unmarked) under a legacy tag; a schema-2 body there is damaged. */
function legacyBody(body: string, probe: BodyProbe | undefined, tag: RecordTag): BodyResult {
  if (probe?.schema === 2) {
    return { ok: false, reason: `A schema-2 record body cannot live under legacy tag ${recordTagText(tag)}` };
  }
  try {
    const intent = parseIntent(body);
    if (!matchesTag(intent, tag)) return { ok: false, reason: "Release tag does not match its intent" };
    return { ok: true, intent, tested: undefined };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : unreadableRecord };
  }
}

/**
 * The package a legacy record belongs to, read from its GitHub release title. The title must be
 * exactly `<package> <version>`: a record package name, then a version that fits the tag (the tag's
 * own version on a stable tag, a canary version on a canary tag). When the body declares a version,
 * under whatever schema, the title's version must equal it; that is checked before the body's other
 * fields are validated, so a body that is damaged elsewhere cannot lend its title a version it does
 * not hold. Anything else leaves the record unattributed.
 */
function legacyAttribution(
  tag: RecordTag,
  title: string | null | undefined,
  probe: BodyProbe | undefined
): string | undefined {
  if (title === null || title === undefined) return undefined;
  const parts = title.split(" ");
  const [packageName, version] = parts;
  if (parts.length !== 2 || packageName === undefined || version === undefined) return undefined;
  if (!isRecordPackageName(packageName)) return undefined;
  if (tag.channel === "stable" ? version !== tag.version : !isCanaryReleaseVersion(version)) return undefined;
  const declared = probe?.version;
  if (declared !== undefined && (!isText(declared) || declared !== version)) return undefined;
  return packageName;
}

function ownsLegacyTag(probe: BodyProbe | undefined, assetNames: readonly string[]): boolean {
  if (probe?.owner === releaseRecordOwner) return true;
  if (probe?.schema === 1 && probe.owner === undefined) return true;
  const clearlyForeign =
    probe !== undefined && probe.owner !== undefined && probe.owner !== releaseRecordOwner;
  return assetNames.includes(releaseArchiveName) && !clearlyForeign;
}

/**
 * Classifies one GitHub release (ADR 0002, ADR 0009). Ownership is decided first and before the
 * title is read: only the owner marker claims a scoped tag, while a legacy tag is also claimed by an
 * unmarked schema-1 body or a `release.tgz` asset without a foreign marker. A scoped record belongs
 * to the package its tag names; a legacy record to the package its title names. The body is then
 * validated for every owned record, attributed or not, so a damaged record is reported rather than
 * skipped as foreign.
 */
export function classifyReleaseRecord(
  tagName: string,
  title: string | null | undefined,
  body: string,
  assetNames: readonly string[]
): ClassifiedRecord {
  const tag = decodeRecordTag(tagName);
  if (tag === undefined) return { kind: "ignored" };
  const probe = tryParseBody(body);
  if (tag.generation === "scoped") {
    if (probe?.owner !== releaseRecordOwner) return { kind: "foreign", tag };
    const result = scopedBody(body, tag);
    return result.ok
      ? { kind: "valid", tag, packageName: tag.packageName, intent: result.intent, tested: result.tested }
      : { kind: "damaged", tag, packageName: tag.packageName, reason: result.reason };
  }
  if (!ownsLegacyTag(probe, assetNames)) return { kind: "foreign", tag };
  const packageName = legacyAttribution(tag, title, probe);
  const result = legacyBody(body, probe, tag);
  return result.ok
    ? { kind: "valid", tag, packageName, intent: result.intent, tested: undefined }
    : { kind: "damaged", tag, packageName, reason: result.reason };
}

/** The recorded archive's presence on a release, with the asset identity when one exists. */
export type ReleaseAsset = { state: "missing" } | { state: "starter" | "uploaded"; id: ReleaseAssetId };

/** `starterAllowed` records that an empty placeholder is only legal on a draft release. */
export function classifyReleaseAsset(
  starterAllowed: boolean,
  asset: GitHubReleaseAsset | undefined
): ReleaseAsset {
  if (asset === undefined) return { state: "missing" };
  if (asset.state === "starter") {
    if (!starterAllowed || asset.size !== 0) throw new Error("Unsupported starter release asset");
    return { state: "starter", id: releaseAssetId(asset.id) };
  }
  if (asset.state !== "uploaded") throw new Error(`Unsupported release asset state ${asset.state}`);
  if (asset.size <= 0) throw new Error("Uploaded release asset has no bytes");
  return { state: "uploaded", id: releaseAssetId(asset.id) };
}
