import * as Schema from "effect/Schema";

import { isRecordPackageName } from "./record-tag.ts";
import { isStableReleaseVersion } from "./version.ts";

/**
 * The stable manifest versions of named workspace packages at a stable record's source commit that
 * the caller's checks tested together, such as
 * `{ "@elmeragroup/fuse": "1.2.0", "@elmeragroup/fuse-effect": "0.3.0" }`. The engine validates the
 * shape and stores the map verbatim on the stable record; it never computes or interprets it.
 * Canary siblings pair by their shared source commit instead.
 */
export type TestedVersions = Readonly<Record<string, string>>;

/**
 * The JSON shape of a tested-versions map. Effect Schema defines a decoded `__proto__` key as an
 * own property rather than writing the prototype, so the grammar check below sees every key.
 */
const TestedVersionsDocument = Schema.Record(Schema.String, Schema.String);

/**
 * Parses a tested-versions map from caller input or a record body. Throws unless it is a non-empty
 * object whose own keys are record package names and whose values are stable versions. The result
 * is a new object with sorted keys.
 */
export function parseTestedVersions(input: TestedVersions): TestedVersions {
  let decoded: TestedVersions;
  try {
    decoded = Schema.decodeSync(TestedVersionsDocument)(input);
  } catch (error) {
    throw new Error("Tested versions must map package names to version strings", { cause: error });
  }
  const entries: [string, string][] = [];
  for (const name of Object.keys(decoded).sort()) {
    if (!isRecordPackageName(name)) throw new Error(`Tested versions name an invalid package ${name}`);
    const version = decoded[name];
    if (version === undefined || !isStableReleaseVersion(version)) {
      throw new Error(`Tested version of ${name} must be a stable x.y.z version`);
    }
    entries.push([name, version]);
  }
  if (entries.length === 0) throw new Error("Tested versions must name at least one package");
  return Object.fromEntries(entries);
}

/** Whether two parsed maps name the same packages at the same versions, in any key order. */
export function sameTestedVersions(
  left: TestedVersions | undefined,
  right: TestedVersions | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right;
  const leftNames = Object.keys(left);
  if (leftNames.length !== Object.keys(right).length) return false;
  return leftNames.every((name) => Object.hasOwn(right, name) && left[name] === right[name]);
}

/** The version `packageName` has in `tested`, when the map names it as an own key. */
export function testedVersionOf(tested: TestedVersions, packageName: string): string | undefined {
  return Object.hasOwn(tested, packageName) ? tested[packageName] : undefined;
}
