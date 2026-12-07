import { describe, expect, it } from "vitest";

import { assertCommit, isCommit } from "../src/intent.ts";
import type { ReleaseIntent } from "../src/intent.ts";
import {
  classifyReleaseRecord,
  parseIntent,
  parseRecordBody,
  releaseArchiveName,
  releaseRecordOwner,
  serializeRecord,
} from "../src/record.ts";
import { commit, releaseIntent } from "./lib/release-fixtures.ts";

const stable: ReleaseIntent = releaseIntent("0.2.0");
const canary: ReleaseIntent = releaseIntent("0.3.0-canary.0");
const fuse = "@elmeragroup/fuse";

describe("schema-1 record bodies", () => {
  it("parses unmarked and marked schema-1 bodies written before records were scoped", () => {
    expect(parseIntent(`{"schema":1,"channel":"stable","version":"0.2.0","commit":"${commit}"}`)).toEqual(
      stable
    );
    expect(
      parseIntent(
        `{"schema":1,"owner":"elmera-release","channel":"canary","version":"0.3.0-canary.0","commit":"${commit}"}`
      )
    ).toEqual(canary);
  });

  it("rejects a foreign owner, unsupported channel, canary-as-stable, and short SHA", () => {
    const recorded = { schema: 1, channel: "stable", version: "0.2.0", commit };
    expect(() => parseIntent(JSON.stringify({ ...recorded, owner: "other-release" }))).toThrow(
      "release intent is invalid"
    );
    expect(() => parseIntent(JSON.stringify({ ...recorded, channel: "beta" }))).toThrow(
      "release intent is invalid"
    );
    expect(() => parseIntent(JSON.stringify({ ...recorded, version: "0.2.0-canary.0" }))).toThrow(
      "Expected a stable version"
    );
    expect(() => parseIntent(JSON.stringify({ ...recorded, commit: "main" }))).toThrow(
      "Expected a full commit SHA"
    );
  });

  it.each(["HEAD", "origin/main", "0".repeat(39), "0".repeat(41), "A".repeat(40), "0123456f"])(
    "rejects %s as a commit SHA",
    (invalid) => {
      expect(isCommit(invalid)).toBe(false);
      expect(() => assertCommit(invalid)).toThrow(`Expected a full commit SHA; received ${invalid}`);
    }
  );
});

describe("schema-2 record bodies", () => {
  it("writes the package and sorted tested versions on a stable record", () => {
    const body = serializeRecord(fuse, stable, { "@elmeragroup/fuse-effect": "0.3.0", [fuse]: "0.2.0" });
    expect(body).toBe(
      `{"schema":2,"owner":"elmera-release","package":"@elmeragroup/fuse","channel":"stable","version":"0.2.0","commit":"${commit}","tested":{"@elmeragroup/fuse":"0.2.0","@elmeragroup/fuse-effect":"0.3.0"}}`
    );
    expect(parseRecordBody(body)).toEqual({
      packageName: fuse,
      intent: stable,
      tested: { [fuse]: "0.2.0", "@elmeragroup/fuse-effect": "0.3.0" },
    });
  });

  it("writes no tested key when the record carries none", () => {
    const body = serializeRecord(fuse, canary, undefined);
    expect(body).toBe(
      `{"schema":2,"owner":"elmera-release","package":"@elmeragroup/fuse","channel":"canary","version":"0.3.0-canary.0","commit":"${commit}"}`
    );
    expect(parseRecordBody(body)).toEqual({ packageName: fuse, intent: canary, tested: undefined });
  });

  it("parses the base body the rejected rows below change", () => {
    const body = JSON.stringify({
      schema: 2,
      owner: releaseRecordOwner,
      package: fuse,
      channel: "stable",
      version: "0.2.0",
      commit,
    });
    expect(parseRecordBody(body)).toEqual({ packageName: fuse, intent: stable, tested: undefined });
  });

  it.each([
    [
      "a canary carrying tested versions",
      { channel: "canary", version: "0.3.0-canary.0", tested: { [fuse]: "0.3.0" } },
      "Only a stable record carries tested versions",
    ],
    ["an empty tested map", { tested: {} }, "Tested versions must name at least one package"],
    [
      "a canary tested version",
      { tested: { [fuse]: "0.2.0-canary.1" } },
      "Tested version of @elmeragroup/fuse must be a stable x.y.z version",
    ],
    [
      "an invalid tested package name",
      { tested: { Fuse: "0.2.0" } },
      "Tested versions name an invalid package Fuse",
    ],
    ["a non-string tested version", { tested: { [fuse]: 2 } }, "release record is invalid"],
    ["a missing package", { package: undefined }, "release record is invalid"],
    ["a missing owner marker", { owner: undefined }, "release record is invalid"],
  ])("rejects %s", (_label, override, reason) => {
    const body = JSON.stringify({
      schema: 2,
      owner: releaseRecordOwner,
      package: fuse,
      channel: "stable",
      version: "0.2.0",
      commit,
      ...override,
    });
    expect(() => parseRecordBody(body)).toThrow(reason);
  });

  it("rejects a __proto__ tested key instead of dropping it", () => {
    const body = `{"schema":2,"owner":"elmera-release","package":"${fuse}","channel":"stable","version":"0.2.0","commit":"${commit}","tested":{"__proto__":"0.2.0"}}`;
    expect(() => parseRecordBody(body)).toThrow("Tested versions name an invalid package __proto__");
  });
});

describe("schema and tag pairing", () => {
  const scopedStable = `${fuse}@v0.2.0`;
  const schema2 = (packageName: string, intent: ReleaseIntent) =>
    serializeRecord(packageName, intent, undefined);
  const markedSchema1 = `{"schema":1,"owner":"elmera-release","channel":"stable","version":"0.2.0","commit":"${commit}"}`;

  it("accepts a schema-2 body naming the scoped tag's package, channel, and version", () => {
    expect(classifyReleaseRecord(scopedStable, null, schema2(fuse, stable), [])).toMatchObject({
      kind: "valid",
      packageName: fuse,
      intent: stable,
    });
  });

  it.each([
    ["a schema-1 body", markedSchema1, "release record is invalid"],
    [
      "another package's body",
      schema2("@elmeragroup/fuse-effect", stable),
      "names package @elmeragroup/fuse-effect",
    ],
    ["another version", schema2(fuse, releaseIntent("0.2.1")), "Release tag does not match its intent"],
    [
      "a schema-3 body",
      `{"schema":3,"owner":"elmera-release","package":"${fuse}","channel":"stable","version":"0.2.0","commit":"${commit}"}`,
      "release record is invalid",
    ],
  ])("damages an owned scoped record carrying %s", (_label, body, reason) => {
    const classified = classifyReleaseRecord(scopedStable, `${fuse} 0.2.0`, body, []);
    expect(classified).toMatchObject({ kind: "damaged", packageName: fuse });
    expect(classified.kind === "damaged" ? classified.reason : "").toContain(reason);
  });

  it("damages a schema-2 body under a legacy tag", () => {
    expect(classifyReleaseRecord("v0.2.0", `${fuse} 0.2.0`, schema2(fuse, stable), [])).toEqual({
      kind: "damaged",
      tag: { generation: "legacy", channel: "stable", version: "0.2.0" },
      packageName: fuse,
      reason: "A schema-2 record body cannot live under legacy tag v0.2.0",
    });
  });

  it("claims a scoped tag only by the owner marker", () => {
    const unmarked = `{"schema":1,"channel":"stable","version":"0.2.0","commit":"${commit}"}`;
    expect(
      classifyReleaseRecord(scopedStable, `${fuse} 0.2.0`, unmarked, [releaseArchiveName])
    ).toMatchObject({
      kind: "foreign",
    });
  });
});

describe("legacy record attribution", () => {
  const unmarked = `{"schema":1,"channel":"stable","version":"0.2.0","commit":"${commit}"}`;

  it.each([
    [`${fuse} 0.2.0`, fuse],
    ["left-pad 0.2.0", "left-pad"],
    [null, undefined],
    [undefined, undefined],
    ["", undefined],
    ["Release 0.2.0", undefined],
    [`${fuse} 0.2.1`, undefined],
    [`${fuse}  0.2.0`, undefined],
    [`${fuse} 0.2.0 final`, undefined],
  ])("attributes a stable legacy record titled %s to %s", (title, packageName) => {
    expect(classifyReleaseRecord("v0.2.0", title, unmarked, [])).toMatchObject({
      kind: "valid",
      packageName,
    });
  });

  it("requires a canary version in a canary record's title, equal to the body's", () => {
    const body = `{"schema":1,"channel":"canary","version":"0.3.0-canary.0","commit":"${commit}"}`;
    const tag = `canary-${commit}`;
    expect(classifyReleaseRecord(tag, `${fuse} 0.3.0-canary.0`, body, [])).toMatchObject({
      packageName: fuse,
    });
    expect(classifyReleaseRecord(tag, `${fuse} 0.3.0-canary.1`, body, [])).toMatchObject({
      packageName: undefined,
    });
    expect(classifyReleaseRecord(tag, `${fuse} 0.3.0`, body, [])).toMatchObject({ packageName: undefined });
  });

  it("decides ownership before reading the title", () => {
    expect(classifyReleaseRecord("v0.2.0", "release 0.2.0", "Human release notes.", [])).toEqual({
      kind: "foreign",
      tag: { generation: "legacy", channel: "stable", version: "0.2.0" },
    });
    expect(classifyReleaseRecord("v0.2.0", `${fuse} 0.2.0`, "Human release notes.", [])).toMatchObject({
      kind: "foreign",
    });
  });

  it("keeps an attributed legacy record's damage with its package", () => {
    const shortCommit = `{"schema":1,"channel":"stable","version":"0.2.0","commit":"main"}`;
    expect(classifyReleaseRecord("v0.2.0", `${fuse} 0.2.0`, shortCommit, [])).toMatchObject({
      kind: "damaged",
      packageName: fuse,
      reason: "Expected a full commit SHA; received main",
    });
    // A body that decodes to another version also makes the title's version disagree.
    const tagMismatch = `{"schema":1,"channel":"canary","version":"0.2.0-canary.0","commit":"${commit}"}`;
    expect(classifyReleaseRecord("v0.2.0", `${fuse} 0.2.0`, tagMismatch, [])).toMatchObject({
      kind: "damaged",
      packageName: undefined,
      reason: "Release tag does not match its intent",
    });
  });
});

describe("release record classification", () => {
  it("ignores a valid intent body whose tag is not a record tag", () => {
    expect(classifyReleaseRecord("v1", null, JSON.stringify({ schema: 1, ...stable }), [])).toEqual({
      kind: "ignored",
    });
  });

  it("fails an owned record whose payload is missing a field", () => {
    expect(
      classifyReleaseRecord(
        "v0.2.0",
        null,
        JSON.stringify({ schema: 1, owner: releaseRecordOwner, channel: "stable", version: "0.2.0" }),
        []
      )
    ).toMatchObject({ kind: "damaged", reason: "release intent is invalid" });
  });

  it("fails an archive-carrying record whose body is not readable intent", () => {
    expect(classifyReleaseRecord("v0.2.0", null, "not json", [releaseArchiveName])).toMatchObject({
      kind: "damaged",
      reason: "release intent is not valid JSON",
    });
    expect(
      classifyReleaseRecord("v0.2.0", null, JSON.stringify({ notes: "human" }), [releaseArchiveName])
    ).toMatchObject({ kind: "damaged", reason: "release intent is invalid" });
  });

  it("treats an archive-carrying record with another owner marker as foreign", () => {
    expect(
      classifyReleaseRecord(
        "v0.2.0",
        null,
        JSON.stringify({ schema: 1, owner: "other-release", ...stable }),
        [releaseArchiveName]
      )
    ).toMatchObject({ kind: "foreign" });
  });
});

describe("review round 1 record rules", () => {
  it.each([
    [`${fuse}@canary-${commit}`, null],
    [`canary-${commit}`, `${fuse} 0.2.0-canary.0`],
  ])("keeps %s owned and damaged when its schema is not a finite number", (tag, title) => {
    for (const schema of ["1e400", "1e999"]) {
      const body = `{"schema":${schema},"owner":"elmera-release","package":"${fuse}","channel":"canary","version":"0.2.0-canary.0","commit":"${commit}"}`;
      expect(classifyReleaseRecord(tag, title, body, [])).toMatchObject({
        kind: "damaged",
        packageName: fuse,
      });
    }
  });

  it("damages a stable record whose tested versions name its own package at another version", () => {
    const body = `{"schema":2,"owner":"elmera-release","package":"${fuse}","channel":"stable","version":"1.2.0","commit":"${commit}","tested":{"${fuse}":"1.1.0"}}`;
    expect(classifyReleaseRecord(`${fuse}@v1.2.0`, null, body, [releaseArchiveName])).toMatchObject({
      kind: "damaged",
      packageName: fuse,
      reason: "Tested versions name @elmeragroup/fuse 1.1.0, but this release is @elmeragroup/fuse 1.2.0",
    });
  });

  it("refuses to write tested versions that break the record rule", () => {
    expect(() => serializeRecord(fuse, canary, { [fuse]: "0.3.0" })).toThrow(
      "Only a stable record carries tested versions"
    );
    expect(() => serializeRecord(fuse, stable, { [fuse]: "0.1.9" })).toThrow(
      "Tested versions name @elmeragroup/fuse 0.1.9, but this release is @elmeragroup/fuse 0.2.0"
    );
  });

  it("writes tested keys in code-unit order, including keys that look like integers", () => {
    expect(serializeRecord(fuse, stable, { "2": "1.0.0", "1a": "1.0.0", "10": "1.0.0" })).toBe(
      `{"schema":2,"owner":"elmera-release","package":"@elmeragroup/fuse","channel":"stable","version":"0.2.0","commit":"${commit}","tested":{"10":"1.0.0","1a":"1.0.0","2":"1.0.0"}}`
    );
  });

  it("leaves a legacy record unattributed when its schema-2 body's version differs from its title", () => {
    const body = `{"schema":2,"owner":"elmera-release","package":"${fuse}","channel":"canary","version":"1.2.0-canary.1","commit":"${commit}"}`;
    expect(classifyReleaseRecord(`canary-${commit}`, `${fuse} 1.2.0-canary.2`, body, [])).toMatchObject({
      kind: "damaged",
      packageName: undefined,
    });
  });

  it("reads the body's version before its other fields when attributing a legacy record", () => {
    const body = `{"schema":1,"channel":"canary","version":"1.2.0-canary.0","commit":"main"}`;
    expect(classifyReleaseRecord(`canary-${commit}`, `${fuse} 1.2.0-canary.1`, body, [])).toMatchObject({
      kind: "damaged",
      packageName: undefined,
    });
    expect(classifyReleaseRecord(`canary-${commit}`, `${fuse} 1.2.0-canary.0`, body, [])).toMatchObject({
      kind: "damaged",
      packageName: fuse,
    });
  });
});
