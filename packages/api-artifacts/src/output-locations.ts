import type { BigIntStats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

import { projectOpenError } from "@elmeragroup/api-extractor";

/**
 * The file a write to a path replaces. An existing entry is its device and inode, which every
 * spelling the volume opens it by shares, whatever case or Unicode form that spelling uses. A new
 * entry is the device and inode of its deepest existing directory plus the rest of its path, in
 * canonically decomposed form, because the volume decides only on creation which spellings alias.
 * A path through a symlink whose target does not exist yet is dangling: creating its directories
 * would fail after earlier outputs were written. Two locations can be one file only when their
 * `key`s are equal: an existing entry's key is its identity, and a new entry's is its directory's
 * identity plus its case-folded rest.
 */
type Location =
  | { readonly _tag: "Existing"; readonly key: string; readonly symlink: boolean }
  | { readonly _tag: "Dangling"; readonly link: string }
  | {
      readonly _tag: "New";
      readonly key: string;
      readonly id: string;
      readonly directory: string;
      readonly device: bigint;
      readonly rest: string;
    };

/** A location a write can reach. */
type Reachable = Exclude<Location, { readonly _tag: "Dangling" }>;

/** Whether two locations are one file; `unknown` when only the volume's case handling could tell. */
type Sameness = "same" | "distinct" | "unknown";

/** How a volume compares names that differ only in letter case. */
type CaseRule = "ignored" | "kept" | "unknown";

/** An output already checked, and where a write to it lands. */
type Earlier = { readonly file: string; readonly location: Reachable };

/** The earlier outputs with one key, in request order, and those among them with each spelling. */
type Bucket = { readonly all: Earlier[]; readonly spelled: Map<string, Earlier[]> };

/** What `read` reports for `file`, or `undefined` when nothing exists there. */
async function present<A>(read: (file: string) => Promise<A>, file: string): Promise<A | undefined> {
  try {
    return await read(file);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      return undefined;
    throw error;
  }
}

const statOf = (file: string): Promise<BigIntStats> => stat(file, { bigint: true });
const linkStatOf = (file: string): Promise<BigIntStats> => lstat(file, { bigint: true });
const idOf = (entry: BigIntStats): string => `${String(entry.dev)}:${String(entry.ino)}`;

/** `name` with the case of its ASCII letters swapped. */
function swapAsciiCase(name: string): string {
  return name.replace(/[A-Za-z]/gu, (letter) =>
    letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()
  );
}

/**
 * `name` with full case folding, so `ß`, `ẞ` and `ss` or `ſ` and `s` meet, as they do on a
 * case-insensitive APFS volume. Case folding leaves the Turkic dotless `ı` its own letter, so the
 * volume keeps `kır` apart from `kir`, while `toUpperCase` turns `ı` into `I`; the round trip
 * therefore runs only on the text around each `ı`. Every other pair of letters the round trip
 * folds together, case folding folds together too.
 */
function caseFolded(name: string): string {
  return name
    .split("\u0131")
    .map((text) => text.toLowerCase().toUpperCase().toLowerCase())
    .join("\u0131")
    .normalize("NFD");
}

/**
 * Where a write to `file` lands. The file itself is not followed: a write replaces the directory
 * entry, never a link's target.
 */
async function locationOf(file: string): Promise<Location> {
  const own = await present(linkStatOf, file);
  if (own !== undefined)
    return { _tag: "Existing", key: `existing ${idOf(own)}`, symlink: own.isSymbolicLink() };
  const missing = [path.basename(file)];
  let directory = path.dirname(file);
  for (;;) {
    const entry = await present(statOf, directory);
    if (entry?.isDirectory() === true) {
      const rest = missing.reverse().join("/").normalize("NFD");
      const id = idOf(entry);
      return { _tag: "New", key: `new ${id} ${caseFolded(rest)}`, id, directory, device: entry.dev, rest };
    }
    if (entry === undefined && (await present(linkStatOf, directory))?.isSymbolicLink() === true)
      return { _tag: "Dangling", link: directory };
    const parent = path.dirname(directory);
    // The filesystem root always exists, so the walk ends before it runs out of parents.
    if (parent === directory) throw new Error(`No existing directory contains ${file}`);
    missing.push(path.basename(directory));
    directory = parent;
  }
}

/**
 * Whether the volume holding `directory` ignores letter case, probed without listing or writing:
 * the nearest name on the same volume, from `directory` up, that has an ASCII letter is looked up
 * again with its case swapped. `unknown` when no such name exists below the volume's root.
 */
async function caseRuleOf(directory: string, device: bigint): Promise<CaseRule> {
  for (let candidate = await realpath(directory); ; candidate = path.dirname(candidate)) {
    const parent = path.dirname(candidate);
    // A mount point's own name belongs to the volume it is mounted on.
    if (parent === candidate || (await statOf(parent)).dev !== device) return "unknown";
    const name = path.basename(candidate);
    const swapped = swapAsciiCase(name);
    if (swapped !== name) {
      const own = await linkStatOf(candidate);
      const other = await present(linkStatOf, path.join(parent, swapped));
      return other !== undefined && idOf(other) === idOf(own) ? "ignored" : "kept";
    }
  }
}

/**
 * Where a write to the tsconfig, or to the file a symlinked tsconfig points at, lands. Missing
 * entries are new locations, so the compiler reports a missing tsconfig itself.
 *
 * @throws The extractor's typed `BackendError` when the tsconfig's location cannot be read, as
 *   opening the project would.
 */
async function configLocations(tsconfigPath: string): Promise<readonly Reachable[]> {
  try {
    const target = await present((file) => realpath(file), tsconfigPath);
    const locations = [await locationOf(tsconfigPath)];
    if (target !== undefined) locations.push(await locationOf(target));
    return locations.filter((location): location is Reachable => location._tag !== "Dangling");
  } catch (cause) {
    throw projectOpenError(tsconfigPath, cause);
  }
}

/**
 * The outputs that would write the same file as another output or as the tsconfig, or as the file
 * a symlinked tsconfig points at, however their paths spell it, and the outputs that are symlinks:
 * a write replaces the link, while an unchanged output and check mode read the file it points at.
 * Outputs are indexed by `key`, so only outputs that share one are compared, and by exact spelling
 * within a key, so a volume that keeps case compares only identical spellings. Reads the filesystem
 * only, and probes a volume's case handling only for two new names that fold together but are
 * spelled differently, so check mode stays free of writes and a directory need not be listable.
 *
 * @param outputs - The absolute output paths, in request order.
 * @param tsconfigPath - The absolute tsconfig path.
 * @returns One message per conflict, in request order, empty when every output is a distinct file.
 * @throws The extractor's typed `BackendError` when the tsconfig's location cannot be read.
 */
export async function outputLocationProblems(
  outputs: readonly string[],
  tsconfigPath: string
): Promise<readonly string[]> {
  const probes = new Map<string, Promise<CaseRule>>();
  /** The case rule of the volume a new location would be created on, probed once per directory. */
  const caseRuleFor = (location: Extract<Location, { readonly _tag: "New" }>): Promise<CaseRule> => {
    let probe = probes.get(location.id);
    if (probe === undefined) {
      probe = caseRuleOf(location.directory, location.device);
      probes.set(location.id, probe);
    }
    return probe;
  };
  /** Whether two locations with one key are one file. */
  const sameness = async (left: Reachable, right: Reachable): Promise<Sameness> => {
    if (left._tag !== "New" || right._tag !== "New" || left.rest === right.rest) return "same";
    const rule = await caseRuleFor(left);
    return rule === "ignored" ? "same" : rule === "kept" ? "distinct" : "unknown";
  };
  /** The exact spelling of a location: within one key, only new names can differ in it. */
  const spellingOf = (location: Reachable): string => (location._tag === "New" ? location.rest : "");
  const unknownCase = (location: Location): string =>
    location._tag === "New"
      ? ` unless their volume tells letter case apart; no name from ${location.directory} up to its volume's root has a letter to probe it with`
      : "";
  const config = await configLocations(tsconfigPath);
  const earlier = new Map<string, Bucket>();
  const problems: string[] = [];
  for (const file of outputs) {
    const location = await locationOf(file);
    if (location._tag === "Dangling") {
      problems.push(`Output ${file} goes through ${location.link}, a symlink whose target does not exist`);
      continue;
    }
    if (location._tag === "Existing" && location.symlink) {
      problems.push(
        `Output ${file} is a symlink: a write would replace the link, while check mode reads the file it points at`
      );
      continue;
    }
    for (const protectedLocation of config) {
      if (protectedLocation.key !== location.key) continue;
      const verdict = await sameness(location, protectedLocation);
      if (verdict === "distinct") continue;
      problems.push(
        `The tsconfig cannot be an artifact output: ${file} is the same file as ${tsconfigPath}${verdict === "unknown" ? unknownCase(location) : ""}`
      );
      break;
    }
    const bucket = earlier.get(location.key) ?? { all: [], spelled: new Map<string, Earlier[]>() };
    const spelling = spellingOf(location);
    const sameSpelling = bucket.spelled.get(spelling) ?? [];
    // Only an earlier output spelled differently needs the volume's case rule. When the volume
    // keeps case, the outputs with this exact spelling are the only aliases, so the rest of the
    // bucket is skipped rather than compared one by one.
    const rule =
      location._tag === "New" && bucket.all.length > sameSpelling.length
        ? await caseRuleFor(location)
        : "kept";
    for (const other of rule === "kept" ? sameSpelling : bucket.all) {
      const unknown = rule === "unknown" && spellingOf(other.location) !== spelling;
      problems.push(
        `Outputs ${other.file} and ${file} are the same file${unknown ? unknownCase(location) : ""}`
      );
    }
    const entry = { file, location };
    bucket.all.push(entry);
    sameSpelling.push(entry);
    bucket.spelled.set(spelling, sameSpelling);
    earlier.set(location.key, bucket);
  }
  return problems;
}
