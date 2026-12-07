import { describe, expect, it } from "vitest";

import { formatRecordTag, parseRecordTag } from "../src/record-tag.ts";
import { assertStableReleaseVersion } from "../src/version.ts";
import { commit } from "./lib/release-fixtures.ts";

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
  const version = assertStableReleaseVersion("1.2.0");

  it("writes the scoped forms", () => {
    expect(formatRecordTag({ packageName: "@elmeragroup/fuse", channel: "stable", version })).toBe(
      "@elmeragroup/fuse@v1.2.0"
    );
    expect(formatRecordTag({ packageName: "@elmeragroup/fuse-effect", channel: "canary", commit })).toBe(
      `@elmeragroup/fuse-effect@canary-${sha}`
    );
    // The `.lock` rule binds a path component, and `foo.lock@v1.2.0` is the last component here.
    expect(formatRecordTag({ packageName: "@scope/foo.lock", channel: "stable", version })).toBe(
      "@scope/foo.lock@v1.2.0"
    );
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
