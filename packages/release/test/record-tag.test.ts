import { describe, expect, it } from "vitest";

import { formatRecordTag, parseRecordTag } from "../src/index.ts";
import type { RecordKey } from "../src/index.ts";

const sha = "a".repeat(40);

describe("record tag grammar", () => {
  it.each([
    [
      "@elmeragroup/fuse@v1.2.0",
      { generation: "scoped", packageName: "@elmeragroup/fuse", channel: "stable", version: "1.2.0" },
    ],
    [
      `@elmeragroup/fuse-effect@canary-${sha}`,
      { generation: "scoped", packageName: "@elmeragroup/fuse-effect", channel: "canary", commit: sha },
    ],
    [
      "left-pad@v0.0.1",
      { generation: "scoped", packageName: "left-pad", channel: "stable", version: "0.0.1" },
    ],
    [
      `@a.lock/x@canary-${sha}`,
      { generation: "scoped", packageName: "@a.lock/x", channel: "canary", commit: sha },
    ],
    ["v0.2.0", { generation: "legacy", channel: "stable", version: "0.2.0" }],
    [`canary-${sha}`, { generation: "legacy", channel: "canary", commit: sha }],
  ])("parses %s", (tag, parsed) => {
    expect(parseRecordTag(tag)).toEqual(parsed);
  });

  it.each([
    "@v1.0.0",
    "a@b@v1.0.0",
    "../x@v1.0.0",
    "@scope@v1.0.0",
    "@Scope/x@v1.0.0",
    "Fuse@v1.0.0",
    "_private@v1.0.0",
    ".hidden@v1.0.0",
    "@scope/__proto__@v1.0.0",
    "a~b@v1.0.0",
    "a/b@v1.0.0",
    "@elmeragroup/fuse@1.2.0",
    "@elmeragroup/fuse@v1.2.0-canary.0",
    "@elmeragroup/fuse@canary-abc",
    "v1",
    "v0.2.0-canary.0",
    "weekly-notes",
    `canary-${"A".repeat(40)}`,
  ])("rejects %s", (tag) => {
    expect(parseRecordTag(tag)).toBeUndefined();
  });
});

describe("formatting a new record tag", () => {
  const version = "1.2.0";

  it.each([
    [{ packageName: "@elmeragroup/fuse", channel: "stable", version: "1.2.0" }, "@elmeragroup/fuse@v1.2.0"],
    [
      { packageName: "@elmeragroup/fuse-effect", channel: "canary", commit: sha },
      `@elmeragroup/fuse-effect@canary-${sha}`,
    ],
    [{ packageName: "left-pad", channel: "stable", version: "0.0.1" }, "left-pad@v0.0.1"],
    // The `.lock` rule binds a path component, and `foo.lock@v1.2.0` is the last component here.
    [{ packageName: "@scope/foo.lock", channel: "stable", version: "1.2.0" }, "@scope/foo.lock@v1.2.0"],
  ] satisfies [RecordKey, string][])("formats %j as %s, which parses back to its key", (key, tag) => {
    expect(formatRecordTag(key)).toBe(tag);
    expect(parseRecordTag(tag)).toEqual({ generation: "scoped", ...key });
  });

  it.each([
    [{ packageName: "a@b", channel: "stable", version }, "Record tag package name a@b is not"],
    [{ packageName: "../x", channel: "stable", version }, "Record tag package name ../x is not"],
    [{ packageName: "@Scope/x", channel: "stable", version }, "Record tag package name @Scope/x is not"],
    [
      { packageName: "@acme/app", channel: "canary", commit: "abc" },
      "Expected a full commit SHA; received abc",
    ],
    [
      { packageName: "@acme/app", channel: "canary", commit: "A".repeat(40) },
      `Expected a full commit SHA; received ${"A".repeat(40)}`,
    ],
    [
      { packageName: "@acme/app", channel: "stable", version: "1.2.0-canary.0" },
      "Expected a stable version; received 1.2.0-canary.0",
    ],
  ] satisfies [RecordKey, string][])("refuses %j", (key, problem) => {
    expect(() => formatRecordTag(key)).toThrow(problem);
  });

  // JavaScript callers are not held to `RecordKey`; these keys reach the formatter untyped.
  // An object without a prototype has no `toString`, so turning it into text throws.
  const withoutPrototype: unknown = Object.create(null);
  it.each<[string, unknown, string]>([
    ["a missing package name", { channel: "stable", version }, "Record tag package name is not a string"],
    [
      "a numeric package name",
      { packageName: 7, channel: "stable", version },
      "Record tag package name is not a string",
    ],
    [
      "the channel nightly",
      { packageName: "@acme/app", channel: "nightly", commit: sha },
      "Record tag channel nightly is neither stable nor canary",
    ],
    [
      "the channel preview",
      { packageName: "@acme/app", channel: "preview", commit: sha },
      "Record tag channel preview is neither stable nor canary",
    ],
    ["a missing channel", { packageName: "@acme/app", commit: sha }, "Record tag channel is not a string"],
    [
      "a missing commit",
      { packageName: "@acme/app", channel: "canary" },
      "Record tag commit is not a string",
    ],
    [
      "a commit wrapped in an array",
      { packageName: "@acme/app", channel: "canary", commit: [sha] },
      "Record tag commit is not a string",
    ],
    [
      "a missing version",
      { packageName: "@acme/app", channel: "stable" },
      "Record tag version is not a string",
    ],
    [
      "a numeric version",
      { packageName: "@acme/app", channel: "stable", version: 120 },
      "Record tag version is not a string",
    ],
    [
      "a version without a prototype",
      { packageName: "@acme/app", channel: "stable", version: withoutPrototype },
      "Record tag version is not a string",
    ],
    [
      "a channel without a prototype",
      { packageName: "@acme/app", channel: withoutPrototype, version },
      "Record tag channel is not a string",
    ],
  ])("refuses an untyped key with %s", (_case, key, problem) => {
    // SAFETY: the key is deliberately not a `RecordKey`, as a JavaScript caller may pass.
    expect(() => formatRecordTag(key as RecordKey)).toThrow(problem);
  });

  it.each([
    ["@a.lock/x", "refs/tags/@a.lock/x@v1.2.0 has a component ending with .lock (@a.lock)"],
    ["@a./x", "refs/tags/@a./x@v1.2.0 has a component ending with . (@a.)"],
    ["a..b", "refs/tags/a..b@v1.2.0 contains .."],
  ])("refuses %s, whose tag is not a git ref", (packageName, problem) => {
    expect(() => formatRecordTag({ packageName, channel: "stable", version })).toThrow(problem);
  });

  it.each(["Fuse", "a~b", "@scope/_x", ""])("refuses the package name %s", (packageName) => {
    expect(() => formatRecordTag({ packageName, channel: "stable", version })).toThrow(
      `Record tag package name ${packageName} is not a lowercase npm package name`
    );
  });
});
