import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";

import type { ReleaseError } from "../src/errors.ts";
import { createGitHubClient, releaseAssetId, releaseId } from "../src/github.ts";
import type { ReleaseIntent } from "../src/intent.ts";
import { createReleaseStore } from "../src/store.ts";
import type { SavedRelease } from "../src/store.ts";
import { assertStableReleaseVersion } from "../src/version.ts";
import { fakeGitHub, starterArchive, uploadedArchive } from "./lib/fake-github.ts";
import type { FakeRelease } from "./lib/fake-github.ts";
import { commit, commitSha, newerCommit, releaseIntent } from "./lib/release-fixtures.ts";
import {
  archive,
  found,
  fuse,
  legacyStable,
  mutations,
  refs,
  release,
  run,
  tag,
  unmarkedBody,
} from "./lib/store-fixtures.ts";

const effect = "@acme/fuse-effect";
const stable: ReleaseIntent = releaseIntent("0.2.0");
const stableVersion = assertStableReleaseVersion("0.2.0");

/** A schema-2 body as this engine writes it. */
function scopedBody(packageName: string, version: string, target: string = commit): string {
  const channel = version.includes("-canary.") ? "canary" : "stable";
  return `{"schema":2,"owner":"elmera-release","package":"${packageName}","channel":"${channel}","version":"${version}","commit":"${target}"}`;
}

/** The fixed recovery steps for a blocking release that is published or holds uploaded assets. */
const compareWithNpm =
  "2. Decide which record to keep by comparing each archive's sha512 integrity with npm's (npm view @acme/fuse@0.2.0 dist.integrity).";
const moveAside =
  "3. Move the release you do not keep to a tag outside the record namespace (any tag other than v<version>, canary-<commit>, <package>@v<version> or <package>@canary-<commit>), such as retired/<its tag>; the store ignores non-record tags, so that unblocks the retry";

/** The advice to set `tag`'s release aside without deleting it. */
function retireAside(tag: string): string {
  return `move it to a tag outside the record namespace (any tag other than v<version>, canary-<commit>, <package>@v<version> or <package>@canary-<commit>), such as retired/${tag}; the store ignores non-record tags`;
}

describe("durable GitHub release records", () => {
  it("keeps starter lookup and publication retry read-only", async () => {
    const github = fakeGitHub({ releases: [legacyStable({ assets: [starterArchive(2)] })], refs });
    const store = github.store(fuse);
    const saved = await found(store, "v0.2.0");
    await expect(run(store.download(saved))).rejects.toThrow("original Merge job");
    await expect(run(store.create({ ...stable, commit: commitSha("b") }, undefined))).rejects.toThrow(
      "intent differs"
    );
    expect(mutations(github.requests)).toEqual([]);
    await run(store.upload(await run(store.create(stable, undefined)), archive));
    expect(mutations(github.requests)).toEqual([
      "DELETE https://api.github.com/repos/acme/repo/releases/assets/2",
      "POST https://uploads.github.com/repos/acme/repo/releases/1/assets?name=release.tgz",
    ]);
  });

  it("rejects a moved tag before downloading an archive", async () => {
    const github = fakeGitHub({
      releases: [legacyStable({ assets: [uploadedArchive(2, archive)] })],
      refs: { "v0.2.0": newerCommit },
    });
    await expect(run(github.store(fuse).findByTag(tag("v0.2.0")))).rejects.toThrow("v0.2.0 was moved");
  });

  it("recovers an uploaded asset from a still-draft release", async () => {
    const github = fakeGitHub({ releases: [legacyStable({ assets: [uploadedArchive(2, archive)] })], refs });
    const store = github.store(fuse);
    const saved = await found(store, "v0.2.0");
    expect(saved).toEqual({
      id: releaseId(1),
      tag: { generation: "legacy", channel: "stable", version: "0.2.0" },
      packageName: fuse,
      intent: stable,
      tested: undefined,
      status: "draft",
      asset: { state: "uploaded", id: releaseAssetId(2) },
    });
    await expect(run(store.upload(saved, archive))).rejects.toThrow("cannot be replaced");
    expect(github.requests.filter((request) => request.includes("/releases?"))).toHaveLength(1);
  });

  it.each([
    ["draft", "Release preparation is incomplete; rerun its original Merge job before retrying publication"],
    [
      "completed",
      "Release record v0.2.0 is published without its archive. Attach the original release.tgz, such as npm's tarball of 0.2.0, before retrying it",
    ],
  ] as const)("fails closed when the archive of a %s record was never uploaded", async (status, reason) => {
    const store = createReleaseStore(
      createGitHubClient({
        repository: "example/package",
        token: Redacted.make("test"),
        fetch: () => Promise.reject(new Error("must not request")),
      }),
      fuse
    );
    const missing: SavedRelease = {
      id: releaseId(1),
      tag: tag("v0.2.0"),
      packageName: fuse,
      intent: stable,
      tested: undefined,
      status,
      asset: { state: "missing" },
    };
    await expect(run(store.download(missing))).rejects.toThrow(reason);
  });

  it.each([403, 404])("does not read a %i listing as an empty history", async (status) => {
    const store = createReleaseStore(
      createGitHubClient({
        repository: "example/package",
        token: Redacted.make("test"),
        fetch: () => Promise.resolve(new Response("", { status })),
      }),
      fuse
    );
    await expect(run(store.findByTag(tag("v0.2.0")))).rejects.toThrow(String(status));
  });

  it("creates the scoped tag and a schema-2 draft titled with the package", async () => {
    const github = fakeGitHub();
    const created = await run(github.store(fuse).create(stable, { [effect]: "0.3.0", [fuse]: "0.2.0" }));
    expect(github.refs.get("@acme/fuse@v0.2.0")).toBe(commit);
    expect(github.release("@acme/fuse@v0.2.0")).toMatchObject({
      name: "@acme/fuse 0.2.0",
      draft: true,
      prerelease: false,
      body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"stable","version":"0.2.0","commit":"${commit}","tested":{"@acme/fuse":"0.2.0","@acme/fuse-effect":"0.3.0"}}`,
    });
    expect(created).toMatchObject({
      tag: { generation: "scoped", packageName: fuse, channel: "stable", version: "0.2.0" },
      packageName: fuse,
      tested: { [fuse]: "0.2.0", [effect]: "0.3.0" },
      asset: { state: "missing" },
    });
  });

  it("remembers a created draft and revalidates its upload by id without listing again", async () => {
    const github = fakeGitHub();
    const store = github.store(fuse);
    const created = await run(store.create(stable, undefined));
    expect(await found(store, "@acme/fuse@v0.2.0")).toEqual(created);
    const uploaded = await run(store.upload(created, archive));
    expect(uploaded).toEqual({ ...created, asset: { state: "uploaded", id: releaseAssetId(1002) } });
    expect(github.requests.filter((request) => request.includes("/releases?"))).toHaveLength(1);
  });

  it("parses the created release rather than trusting the requested record", async () => {
    const answers: ((created: FakeRelease) => FakeRelease)[] = [
      (created) => ({ ...created, body: scopedBody(fuse, "0.2.0", newerCommit) }),
      (created) => ({ ...created, tag_name: "@acme/fuse-effect@v0.2.0", body: scopedBody(effect, "0.2.0") }),
      (created) => ({ ...created, body: scopedBody(fuse, "0.2.0") }),
    ];
    const reasons = [
      "intent differs",
      "Created release record @acme/fuse-effect@v0.2.0 differs from the requested @acme/fuse@v0.2.0",
      "Created release record @acme/fuse@v0.2.0 differs from the requested @acme/fuse@v0.2.0",
    ];
    for (const [index, answerCreate] of answers.entries()) {
      const github = fakeGitHub({ answerCreate });
      await expect(run(github.store(fuse).create(stable, { [fuse]: "0.2.0" }))).rejects.toThrow(
        reasons[index]
      );
    }
  });

  it("includes unfinished canary reservations in canary numbering", async () => {
    const github = fakeGitHub({
      releases: [
        release(4, `canary-${commit}`, {
          name: `${fuse} 0.2.0-canary.12`,
          body: unmarkedBody("0.2.0-canary.12"),
        }),
      ],
      refs: { [`canary-${commit}`]: commit },
    });
    const store = github.store(fuse);
    expect(await run(store.findRecord({ channel: "canary", commit }))).toMatchObject({
      id: 4,
      intent: { channel: "canary", version: "0.2.0-canary.12", commit },
    });
    expect(await run(store.reservedCanaryVersions())).toEqual(["0.2.0-canary.12"]);
  });

  it.each([
    [releaseIntent("0.2.0-canary.0"), { [fuse]: "0.2.0" }, "Only a stable record carries tested versions"],
    [
      stable,
      { [fuse]: "0.1.9" },
      "Tested versions name @acme/fuse 0.1.9, but this release is @acme/fuse 0.2.0",
    ],
  ])(
    "refuses to create a record that breaks the tested rule before any request",
    async (intent, tested, reason) => {
      const github = fakeGitHub();
      await expect(run(github.store(fuse).create(intent, tested))).rejects.toThrow(reason);
      expect(github.requests).toEqual([]);
      expect(github.releases).toEqual([]);
    }
  );
});

describe("release asset classification", () => {
  it.each([
    [{ draft: false, assets: [starterArchive(2)] }, "Unsupported starter release asset"],
    [
      { assets: [{ id: 2, name: "release.tgz", state: "open", size: 0 }] },
      "Unsupported release asset state open",
    ],
    [
      { assets: [{ id: 2, name: "release.tgz", state: "uploaded", size: 0 }] },
      "Uploaded release asset has no bytes",
    ],
  ])("rejects %j", async (fields, reason) => {
    const github = fakeGitHub({ releases: [legacyStable(fields)], refs });
    await expect(run(github.store(fuse).findByTag(tag("v0.2.0")))).rejects.toThrow(reason);
  });
});

describe("release record ownership in the GitHub store", () => {
  it("ignores a foreign human release on a non-record tag during discovery", async () => {
    const github = fakeGitHub({
      releases: [
        release(3, "weekly-notes", { draft: false, body: "Human release notes." }),
        release(4, `canary-${commit}`, {
          name: `${fuse} 0.2.0-canary.12`,
          body: unmarkedBody("0.2.0-canary.12"),
        }),
      ],
    });
    expect(await run(github.store(fuse).reservedCanaryVersions())).toEqual(["0.2.0-canary.12"]);
    expect(mutations(github.requests)).toEqual([]);
  });

  it("fails a foreign occupant of an exact legacy tag without mutation, but does not let it block the scoped tag", async () => {
    const github = fakeGitHub({
      releases: [release(8, "v0.2.0", { name: "release 0.2.0", draft: false, body: "Human release notes." })],
      refs,
    });
    const store = github.store(fuse);
    await expect(run(store.findByTag(tag("v0.2.0")))).rejects.toThrow(
      "A foreign GitHub release occupies release record v0.2.0"
    );
    expect(mutations(github.requests)).toEqual([]);
    const created = await run(store.create(stable, undefined));
    expect(created.tag).toEqual({
      generation: "scoped",
      packageName: fuse,
      channel: "stable",
      version: "0.2.0",
    });
    expect(github.release("v0.2.0")?.body).toBe("Human release notes.");
  });

  it("fails a foreign occupant of the scoped tag without mutation", async () => {
    const github = fakeGitHub({
      releases: [release(8, "@acme/fuse@v0.2.0", { name: `${fuse} 0.2.0`, body: unmarkedBody("0.2.0") })],
    });
    const store = github.store(fuse);
    await expect(run(store.create(stable, undefined))).rejects.toThrow(
      "A foreign GitHub release occupies release record @acme/fuse@v0.2.0"
    );
    await expect(run(store.findByTag(tag("@acme/fuse@v0.2.0")))).rejects.toThrow("foreign GitHub release");
    expect(mutations(github.requests)).toEqual([]);
  });

  it("fails a malformed unmarked schema-1 candidate instead of treating it as foreign", async () => {
    const github = fakeGitHub({
      releases: [legacyStable({ body: `{"schema":1,"channel":"stable","version":"0.2.0"}` })],
    });
    const store = github.store(fuse);
    await expect(run(store.findByTag(tag("v0.2.0")))).rejects.toThrow(
      "Release record v0.2.0 is damaged: release intent is invalid"
    );
    await expect(run(store.create(stable, undefined))).rejects.toThrow("release intent is invalid");
    expect(mutations(github.requests)).toEqual([]);
  });

  it("names an unsupported schema under a scoped tag as damaged", async () => {
    const body = `{"schema":3,"owner":"elmera-release","package":"${fuse}","channel":"stable","version":"0.2.0","commit":"${commit}"}`;
    const github = fakeGitHub({ releases: [release(8, "@acme/fuse@v0.2.0", { body })] });
    await expect(run(github.store(fuse).create(stable, undefined))).rejects.toThrow(
      "Release record @acme/fuse@v0.2.0 is damaged: release record is invalid"
    );
  });

  it("reads unmarked schema-1 records without rewriting them", async () => {
    const github = fakeGitHub({ releases: [legacyStable()], refs });
    expect(
      await run(github.store(fuse).findRecord({ channel: "stable", version: stableVersion }))
    ).toMatchObject({ id: 1, tag: { generation: "legacy" }, intent: stable, asset: { state: "missing" } });
    expect(mutations(github.requests)).toEqual([]);
  });
});

describe("records of several packages in one repository", () => {
  const version = assertStableReleaseVersion("1.2.0");

  it("gives two packages at the same stable version their own tags", async () => {
    const github = fakeGitHub();
    const intent = releaseIntent("1.2.0");
    await run(github.store(fuse).create(intent, undefined));
    await run(github.store(effect).create(intent, undefined));
    expect(github.releases.map((created) => [created.tag_name, created.name])).toEqual([
      ["@acme/fuse@v1.2.0", "@acme/fuse 1.2.0"],
      ["@acme/fuse-effect@v1.2.0", "@acme/fuse-effect 1.2.0"],
    ]);
    expect([...github.refs.keys()]).toEqual(["@acme/fuse@v1.2.0", "@acme/fuse-effect@v1.2.0"]);
    expect(await run(github.store(effect).findRecord({ channel: "stable", version }))).toMatchObject({
      tag: { packageName: effect },
    });
  });

  it("reserves canary numbers per package", async () => {
    const github = fakeGitHub({
      releases: [
        release(1, `@acme/fuse@canary-${newerCommit}`, {
          body: scopedBody(fuse, "0.4.0-canary.2", newerCommit),
        }),
        release(2, `canary-${commitSha("d")}`, {
          name: `${fuse} 0.4.0-canary.1`,
          body: unmarkedBody("0.4.0-canary.1", commitSha("d")),
        }),
      ],
    });
    expect(await run(github.store(fuse).reservedCanaryVersions())).toEqual([
      "0.4.0-canary.2",
      "0.4.0-canary.1",
    ]);
    expect(await run(github.store(effect).reservedCanaryVersions())).toEqual([]);
  });

  it("attributes a legacy record by its title: its package's, absent for a sibling", async () => {
    const github = fakeGitHub({ releases: [legacyStable({ assets: [uploadedArchive(2, archive)] })], refs });
    expect(
      await run(github.store(fuse).findRecord({ channel: "stable", version: stableVersion }))
    ).toMatchObject({
      packageName: fuse,
    });
    const sibling = github.store(effect);
    expect(await run(sibling.findRecord({ channel: "stable", version: stableVersion }))).toBeUndefined();
    await expect(run(sibling.findByTag(tag("v0.2.0")))).rejects.toThrow(
      "Record tag v0.2.0 belongs to @acme/fuse, not @acme/fuse-effect"
    );
  });

  it("fails a retry of another package's scoped tag before any request", async () => {
    const github = fakeGitHub();
    await expect(run(github.store(effect).findByTag(tag("@acme/fuse@v0.2.0")))).rejects.toThrow(
      "Record tag @acme/fuse@v0.2.0 belongs to @acme/fuse, not @acme/fuse-effect"
    );
    expect(github.requests).toEqual([]);
  });

  it("keeps a catalog usable when only a sibling's scoped record is damaged, and fails the sibling", async () => {
    const github = fakeGitHub({
      releases: [
        release(1, `@acme/fuse@canary-${commit}`, { body: scopedBody(fuse, "0.2.0-canary.0", newerCommit) }),
        release(2, `@acme/fuse-effect@canary-${newerCommit}`, {
          body: scopedBody(effect, "0.3.1-canary.4", newerCommit),
        }),
      ],
    });
    expect(await run(github.store(effect).reservedCanaryVersions())).toEqual(["0.3.1-canary.4"]);
    await expect(run(github.store(fuse).reservedCanaryVersions())).rejects.toThrow(
      `Release record @acme/fuse@canary-${commit} is damaged: Release tag does not match its intent`
    );
    await expect(run(github.store(fuse).findRecord({ channel: "canary", commit }))).rejects.toThrow(
      "is damaged"
    );
  });

  it("fails this package's damaged legacy canary in its reservations", async () => {
    const github = fakeGitHub({
      releases: [
        release(1, `canary-${commit}`, {
          name: `${fuse} 0.2.0-canary.0`,
          body: `{"schema":1,"channel":"canary","version":"0.2.0-canary.0","commit":"main"}`,
        }),
      ],
    });
    await expect(run(github.store(fuse).reservedCanaryVersions())).rejects.toThrow(
      `Release record canary-${commit} is damaged`
    );
    expect(await run(github.store(effect).reservedCanaryVersions())).toEqual([]);
  });

  it("fails closed on a legacy record whose title names no package", async () => {
    const untitledCanary = release(1, `canary-${commit}`, { body: unmarkedBody("0.2.0-canary.3") });
    const github = fakeGitHub({
      releases: [untitledCanary, legacyStable({ id: 2, name: "Release 0.2.0" })],
      refs,
    });
    const unattributed = 'does not name its package: its GitHub release title must be "<package> <version>"';
    for (const packageName of [fuse, effect]) {
      const store = github.store(packageName);
      await expect(run(store.reservedCanaryVersions())).rejects.toThrow(`canary-${commit} ${unattributed}`);
      await expect(run(store.findRecord({ channel: "canary", commit }))).rejects.toThrow(unattributed);
      await expect(run(store.findRecord({ channel: "stable", version: stableVersion }))).rejects.toThrow(
        `v0.2.0 ${unattributed}`
      );
      await expect(run(store.findByTag(tag("v0.2.0")))).rejects.toThrow(`v0.2.0 ${unattributed}`);
    }
  });

  it("fails every package's canary reservations on an unattributed damaged legacy canary", async () => {
    const github = fakeGitHub({
      releases: [
        release(1, `canary-${commit}`, {
          name: "Release 0.2.0-canary.3",
          body: `{"schema":1,"channel":"canary","version":"0.2.0-canary.3","commit":"main"}`,
        }),
      ],
    });
    for (const packageName of [fuse, effect]) {
      await expect(run(github.store(packageName).reservedCanaryVersions())).rejects.toThrow(
        `Release record canary-${commit} is damaged: Expected a full commit SHA; received main. Its title does not name its package either`
      );
    }
  });

  it("fails closed on an unattributed damaged legacy record", async () => {
    const github = fakeGitHub({
      releases: [legacyStable({ name: null, body: "not json", assets: [starterArchive(2)] })],
    });
    const store = github.store(fuse);
    await expect(run(store.create(stable, undefined))).rejects.toThrow(
      "Release record v0.2.0 is damaged: release intent is not valid JSON. Its title does not name its package either"
    );
    await expect(run(store.findByTag(tag("v0.2.0")))).rejects.toThrow("v0.2.0 is damaged");
    expect(mutations(github.requests)).toEqual([]);
  });

  it("retries an unattributed legacy record only once its archive is uploaded", async () => {
    const github = fakeGitHub({
      releases: [legacyStable({ name: "Release 0.2.0", assets: [uploadedArchive(2, archive)] })],
      refs,
    });
    expect(await found(github.store(fuse), "v0.2.0")).toMatchObject({
      packageName: undefined,
      intent: stable,
    });
  });

  it("fails closed when one release has both a legacy and a scoped record", async () => {
    const github = fakeGitHub({
      releases: [
        legacyStable({ assets: [uploadedArchive(2, archive)] }),
        release(3, "@acme/fuse@v0.2.0", {
          body: scopedBody(fuse, "0.2.0"),
          assets: [uploadedArchive(4, archive)],
        }),
      ],
      refs: { ...refs, "@acme/fuse@v0.2.0": commit },
    });
    const store = github.store(fuse);
    const duplicate = "@acme/fuse has two records for one release: @acme/fuse@v0.2.0 and v0.2.0";
    await expect(run(store.findRecord({ channel: "stable", version: stableVersion }))).rejects.toThrow(
      duplicate
    );
    await expect(run(store.create(stable, undefined))).rejects.toThrow(duplicate);
    await expect(run(store.findByTag(tag("@acme/fuse@v0.2.0")))).rejects.toThrow(duplicate);
    await expect(run(store.findByTag(tag("v0.2.0")))).rejects.toThrow(
      `@acme/fuse has two records for one release: v0.2.0 and @acme/fuse@v0.2.0. v0.2.0 is a draft holding an uploaded release.tgz; @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz. Delete neither. 1. Download a copy of every release.tgz involved (from v0.2.0 and @acme/fuse@v0.2.0) and of any other uploaded asset. ${compareWithNpm} ${moveAside}`
    );
  });

  it("lets an exact retry ignore a sibling's or a foreign release on the counterpart tag", async () => {
    const github = fakeGitHub({
      releases: [
        legacyStable({ name: `${effect} 0.2.0` }),
        release(3, "@acme/fuse@v0.2.0", {
          body: scopedBody(fuse, "0.2.0"),
          assets: [uploadedArchive(4, archive)],
        }),
        release(5, `canary-${commit}`, { body: "Human release notes." }),
        release(6, `@acme/fuse@canary-${commit}`, {
          body: scopedBody(fuse, "0.2.1-canary.0"),
          assets: [uploadedArchive(7, archive)],
        }),
      ],
      refs: { "@acme/fuse@v0.2.0": commit, [`@acme/fuse@canary-${commit}`]: commit },
    });
    const store = github.store(fuse);
    expect(await found(store, "@acme/fuse@v0.2.0")).toMatchObject({ id: 3 });
    expect(await found(store, `@acme/fuse@canary-${commit}`)).toMatchObject({ id: 6 });
  });

  it.each([
    [
      "foreign",
      { body: "Human release notes." },
      "@acme/fuse has two records for one release: v0.2.0 and @acme/fuse@v0.2.0. @acme/fuse@v0.2.0 is a foreign GitHub release. v0.2.0 is a draft holding an uploaded release.tgz; @acme/fuse@v0.2.0 is a draft with no uploaded assets. Do not delete @acme/fuse@v0.2.0: move it to a tag outside the record namespace (any tag other than v<version>, canary-<commit>, <package>@v<version> or <package>@canary-<commit>), such as retired/@acme/fuse@v0.2.0; the store ignores non-record tags, which unblocks v0.2.0",
    ],
    [
      "damaged",
      { body: scopedBody(fuse, "0.2.1") },
      "@acme/fuse has two records for one release: v0.2.0 and @acme/fuse@v0.2.0. @acme/fuse@v0.2.0 is damaged: Release tag does not match its intent. v0.2.0 is a draft holding an uploaded release.tgz; @acme/fuse@v0.2.0 is a draft with no uploaded assets. Delete the draft @acme/fuse@v0.2.0 and its tag, which unblocks v0.2.0",
    ],
  ])(
    "blocks a retry of either tag and planning alike when the scoped counterpart is %s, naming that release as the one to fix",
    async (_label, fields, message) => {
      const github = fakeGitHub({
        releases: [
          legacyStable({ assets: [uploadedArchive(2, archive)] }),
          release(3, "@acme/fuse@v0.2.0", fields),
        ],
        refs,
      });
      const store = github.store(fuse);
      const retry = await Effect.runPromise(Effect.flip(store.findByTag(tag("v0.2.0"))));
      expect(retry.message).toBe(message);
      const blockedRetry = await Effect.runPromise(Effect.flip(store.findByTag(tag("@acme/fuse@v0.2.0"))));
      expect(blockedRetry.message).toBe(message);
      const planning = await Effect.runPromise(
        Effect.flip(store.findRecord({ channel: "stable", version: stableVersion }))
      );
      expect(planning.message).toBe(message);
    }
  );

  it("blocks planning on this package's damaged legacy record beside its scoped one, as the retry does", async () => {
    const github = fakeGitHub({
      releases: [
        legacyStable({ body: `{"schema":1,"channel":"stable","version":"0.2.0","commit":"main"}` }),
        release(3, "@acme/fuse@v0.2.0", {
          body: scopedBody(fuse, "0.2.0"),
          assets: [uploadedArchive(4, archive)],
        }),
      ],
      refs: { "@acme/fuse@v0.2.0": commit },
    });
    const store = github.store(fuse);
    const message =
      "@acme/fuse has two records for one release: @acme/fuse@v0.2.0 and v0.2.0. v0.2.0 is damaged: Expected a full commit SHA; received main. @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz; v0.2.0 is a draft with no uploaded assets. Delete the draft v0.2.0 and its tag, which unblocks @acme/fuse@v0.2.0";
    const planning = await Effect.runPromise(
      Effect.flip(store.findRecord({ channel: "stable", version: stableVersion }))
    );
    expect(planning.message).toBe(message);
    const retry = await Effect.runPromise(Effect.flip(store.findByTag(tag("@acme/fuse@v0.2.0"))));
    expect(retry.message).toBe(message);
  });

  it("fails closed on a scoped record tag holding two releases, only for its package", async () => {
    const github = fakeGitHub({
      releases: [
        release(2, `@acme/fuse@canary-${commit}`, { body: scopedBody(fuse, "0.4.0-canary.5") }),
        release(1, `@acme/fuse@canary-${commit}`, { body: scopedBody(fuse, "0.4.0-canary.4") }),
        release(3, `@acme/fuse-effect@canary-${newerCommit}`, {
          body: scopedBody(effect, "0.3.1-canary.0", newerCommit),
        }),
      ],
    });
    const duplicate = `Record tag @acme/fuse@canary-${commit} holds 2 GitHub releases, so no lookup can tell which is the record: release 2 is a record of @acme/fuse 0.4.0-canary.5, a draft with no uploaded assets; release 1 is a record of @acme/fuse 0.4.0-canary.4, a draft with no uploaded assets. Delete none of them. Decide which release is the record, keep it on @acme/fuse@canary-${commit}, and move every other release to a tag outside the record namespace (any tag other than v<version>, canary-<commit>, <package>@v<version> or <package>@canary-<commit>), such as retired/@acme/fuse@canary-${commit}; the store ignores non-record tags`;
    const store = github.store(fuse);
    await expect(run(store.reservedCanaryVersions())).rejects.toThrow(duplicate);
    await expect(run(store.findRecord({ channel: "canary", commit }))).rejects.toThrow(duplicate);
    await expect(run(store.findByTag(tag(`@acme/fuse@canary-${commit}`)))).rejects.toThrow(duplicate);
    expect(await run(github.store(effect).reservedCanaryVersions())).toEqual(["0.3.1-canary.0"]);
  });

  it("reads one release listed on two pages as one release", async () => {
    // GitHub lists releases newest first, so a release created between two page requests pushes
    // the last release of page 1 onto page 2: the listing serves release 101 twice.
    const notes = Array.from({ length: 99 }, (_, index) =>
      release(200 - index, `notes-${String(200 - index)}`, { body: "Human release notes." })
    );
    const shifted = release(101, `@acme/fuse@canary-${commit}`, { body: scopedBody(fuse, "0.4.0-canary.5") });
    const github = fakeGitHub({
      releases: [
        ...notes,
        shifted,
        shifted,
        release(100, `@acme/fuse@canary-${newerCommit}`, {
          body: scopedBody(fuse, "0.4.0-canary.4", newerCommit),
        }),
      ],
    });
    expect(await run(github.store(fuse).reservedCanaryVersions())).toEqual([
      "0.4.0-canary.5",
      "0.4.0-canary.4",
    ]);
  });

  it("fails closed on a legacy record tag holding several releases, except for a package owning none of them", async () => {
    const legacyCanary = `canary-${commitSha("d")}`;
    const github = fakeGitHub({
      releases: [
        release(4, legacyCanary, {
          name: `${effect} 0.3.0-canary.1`,
          body: unmarkedBody("0.3.0-canary.1", commitSha("d")),
        }),
        release(5, legacyCanary, {
          name: `${effect} 0.3.0-canary.2`,
          body: unmarkedBody("0.3.0-canary.2", commitSha("d")),
          assets: [uploadedArchive(6, archive)],
        }),
        // A foreign release is not a record, so it does not make the tag this package's either.
        release(7, legacyCanary, { body: "Human release notes." }),
      ],
    });
    expect(await run(github.store(fuse).reservedCanaryVersions())).toEqual([]);
    await expect(run(github.store(effect).reservedCanaryVersions())).rejects.toThrow(
      `Record tag ${legacyCanary} holds 3 GitHub releases, so no lookup can tell which is the record: release 4 is a record of @acme/fuse-effect 0.3.0-canary.1, a draft with no uploaded assets; release 5 is a record of @acme/fuse-effect 0.3.0-canary.2, a draft holding an uploaded release.tgz; release 7 is a foreign GitHub release, a draft with no uploaded assets. Delete none of them. Download a copy of every uploaded asset, then decide which release is the record`
    );
  });

  it.each([
    [
      [uploadedArchive(2, archive)],
      [],
      "v0.2.0 is a draft holding an uploaded release.tgz; @acme/fuse@v0.2.0 is a draft with no uploaded assets. Delete the draft @acme/fuse@v0.2.0 and its tag, which unblocks v0.2.0",
    ],
    [
      [],
      [uploadedArchive(4, archive)],
      "v0.2.0 is a draft with no uploaded assets; @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz. Delete the draft v0.2.0 and its tag, then use @acme/fuse@v0.2.0",
    ],
    [
      [],
      [],
      "v0.2.0 is a draft with no uploaded assets; @acme/fuse@v0.2.0 is a draft with no uploaded assets. Delete the draft @acme/fuse@v0.2.0 and its tag, which unblocks v0.2.0",
    ],
  ])(
    "offers for deletion only an owned draft without uploaded assets",
    async (legacyAssets, scopedAssets, advice) => {
      const github = fakeGitHub({
        releases: [
          legacyStable({ assets: legacyAssets }),
          release(3, "@acme/fuse@v0.2.0", { body: scopedBody(fuse, "0.2.0"), assets: scopedAssets }),
        ],
        refs: { ...refs, "@acme/fuse@v0.2.0": commit },
      });
      const failure = await Effect.runPromise(Effect.flip(github.store(fuse).findByTag(tag("v0.2.0"))));
      expect(failure.message).toBe(
        `@acme/fuse has two records for one release: v0.2.0 and @acme/fuse@v0.2.0. ${advice}`
      );
    }
  );

  it("resumes an incomplete legacy draft against its legacy ref without creating a scoped one", async () => {
    const github = fakeGitHub({ releases: [legacyStable({ assets: [starterArchive(2)] })], refs });
    const store = github.store(fuse);
    const resumed = await run(store.create(stable, { [fuse]: "0.2.0" }));
    expect(resumed.tag).toEqual({ generation: "legacy", channel: "stable", version: "0.2.0" });
    const uploaded = await run(store.upload(resumed, archive));
    expect(uploaded.asset.state).toBe("uploaded");
    expect([...github.refs.keys()]).toEqual(["v0.2.0"]);
    expect(github.requests.some((request) => request.includes("/git/refs"))).toBe(false);
    expect(github.release("v0.2.0")?.body).toBe(unmarkedBody("0.2.0"));
  });
});

describe("upload revalidation against a record changed while packing", () => {
  const remapped = `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"stable","version":"0.2.0","commit":"${commit}","tested":{"@acme/fuse":"0.2.0"}}`;

  it.each([
    [
      "a resumed legacy draft retitled to a sibling",
      [legacyStable({ assets: [starterArchive(2)] })],
      { name: `${effect} 0.2.0` },
      "v0.2.0",
    ],
    [
      "a new draft retagged",
      [],
      { tag_name: "@acme/fuse@v0.2.1", body: scopedBody(fuse, "0.2.1") },
      "@acme/fuse@v0.2.0",
    ],
    ["a new draft re-mapped", [], { body: remapped }, "@acme/fuse@v0.2.0"],
  ])("fails an upload to %s before touching its assets", async (_label, seeded, change, selectedTag) => {
    const github = fakeGitHub({ releases: seeded, refs });
    const store = github.store(fuse);
    const selected = await run(store.create(stable, undefined));
    const record = github.releases.find((candidate) => candidate.id === selected.id);
    if (record === undefined) throw new Error("expected the selected record");
    const assetsBefore = [...record.assets];
    Object.assign(record, change);
    github.refs.set(record.tag_name, commit);
    await expect(run(store.upload(selected, archive))).rejects.toThrow(
      `Release record ${selectedTag} changed while its archive was packed`
    );
    expect(record.assets).toEqual(assetsBefore);
    expect(mutations(github.requests).filter((request) => request.includes("assets"))).toEqual([]);
  });

  // Without its draft state and its archive, neither retrying nor rebuilding is safe: the operator
  // reads the status on GitHub first.
  const readByIdWithoutDraft = (request: string) => /^GET \S+\/releases\/\d+$/u.test(request);
  const statusUnknown = (selectedTag: string) =>
    `GitHub does not report whether release record ${selectedTag} is a draft, and it holds no uploaded release.tgz. Check the release on GitHub: rerun the original Merge job for a draft, or attach the original release.tgz, such as npm's tarball of 0.2.0, to a published release before retrying it`;

  it.each([
    [
      "a new draft published",
      [],
      undefined,
      "missing",
      "@acme/fuse@v0.2.0",
      "Release record @acme/fuse@v0.2.0 is published without its archive. Attach the original release.tgz, such as npm's tarball of 0.2.0, before retrying it",
    ],
    [
      "a new draft read back without its draft state",
      [],
      readByIdWithoutDraft,
      "missing",
      "@acme/fuse@v0.2.0",
      statusUnknown("@acme/fuse@v0.2.0"),
    ],
    [
      "a resumed draft holding a starter archive read back without its draft state",
      [legacyStable({ assets: [starterArchive(2)] })],
      readByIdWithoutDraft,
      "starter",
      "v0.2.0",
      statusUnknown("v0.2.0"),
    ],
  ])(
    "fails an upload to %s since it was selected, before touching its assets",
    async (_label, seeded, omitDraft, assetState, selectedTag, reason) => {
      const github = fakeGitHub({ releases: seeded, refs, omitDraft });
      const store = github.store(fuse);
      const selected = await run(store.create(stable, undefined));
      expect(selected).toMatchObject({
        status: "draft",
        tag: tag(selectedTag),
        asset: { state: assetState },
      });
      const record = github.release(selectedTag);
      if (record === undefined) throw new Error("expected the selected draft");
      const assetsBefore = [...record.assets];
      if (omitDraft === undefined) record.draft = false;
      const failure = await Effect.runPromise(Effect.flip(store.upload(selected, archive)));
      expect(failure.message).toBe(reason);
      expect(record.assets).toEqual(assetsBefore);
      expect(mutations(github.requests).filter((request) => request.includes("assets"))).toEqual([]);
    }
  );

  it("rejects an upload to a draft moved between its legacy and scoped tags, and relists afterwards", async () => {
    const github = fakeGitHub({ releases: [legacyStable({ assets: [starterArchive(2)] })], refs });
    const store = github.store(fuse);
    const selected = await run(store.create(stable, undefined));
    expect(selected.tag.generation).toBe("legacy");
    const record = github.release("v0.2.0");
    if (record === undefined) throw new Error("expected the legacy draft");
    // Same intent, same package, no tested versions: only the tag differs.
    Object.assign(record, { tag_name: "@acme/fuse@v0.2.0", body: scopedBody(fuse, "0.2.0") });
    github.refs.set("@acme/fuse@v0.2.0", commit);
    await expect(run(store.upload(selected, archive))).rejects.toThrow(
      "Release record v0.2.0 changed while its archive was packed"
    );
    expect(record.assets).toEqual([starterArchive(2)]);
    expect(await run(store.findRecord({ channel: "stable", version: stableVersion }))).toMatchObject({
      id: 1,
      tag: { generation: "scoped", packageName: fuse },
    });
  });
});

describe("operator guidance never deletes history or an uploaded archive", () => {
  async function failure<A>(effectToFail: Effect.Effect<A, ReleaseError>): Promise<string> {
    return (await Effect.runPromise(Effect.flip(effectToFail))).message;
  }

  const scopedWithArchive = release(3, "@acme/fuse@v0.2.0", {
    body: scopedBody(fuse, "0.2.0"),
    assets: [uploadedArchive(4, archive)],
  });
  const bothRefs = { ...refs, "@acme/fuse@v0.2.0": commit };

  it.each([
    ["no assets", [], "a published release with no uploaded assets"],
    [
      "an unrelated asset",
      [{ id: 5, name: "reference-data.zip", state: "uploaded", size: 9 }],
      "a published release holding uploaded assets but no release.tgz",
    ],
  ])(
    "never calls a published counterpart with %s a draft or offers it for deletion",
    async (_label, assets, state) => {
      const github = fakeGitHub({
        releases: [legacyStable({ draft: false, assets }), scopedWithArchive],
        refs: bothRefs,
      });
      expect(await failure(github.store(fuse).findByTag(tag("@acme/fuse@v0.2.0")))).toBe(
        `@acme/fuse has two records for one release: @acme/fuse@v0.2.0 and v0.2.0. @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz; v0.2.0 is ${state}. Delete neither. 1. Download a copy of every release.tgz involved (from @acme/fuse@v0.2.0) and of any other uploaded asset. ${compareWithNpm} ${moveAside}`
      );
    }
  );

  it("moves aside, not deletes, a damaged counterpart that holds an archive", async () => {
    const github = fakeGitHub({
      releases: [
        legacyStable({ assets: [uploadedArchive(2, archive)] }),
        release(3, "@acme/fuse@v0.2.0", {
          body: scopedBody(fuse, "0.2.1"),
          assets: [uploadedArchive(4, archive)],
        }),
      ],
      refs,
    });
    const message = `@acme/fuse has two records for one release: v0.2.0 and @acme/fuse@v0.2.0. @acme/fuse@v0.2.0 is damaged: Release tag does not match its intent. v0.2.0 is a draft holding an uploaded release.tgz; @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz. Delete neither. 1. Download a copy of every release.tgz involved (from v0.2.0 and @acme/fuse@v0.2.0) and of any other uploaded asset. ${compareWithNpm} ${moveAside}`;
    const store = github.store(fuse);
    expect(await failure(store.findByTag(tag("v0.2.0")))).toBe(message);
    expect(await failure(store.findRecord({ channel: "stable", version: stableVersion }))).toBe(message);
  });

  it("moves aside, not deletes, an unmarked scoped release that holds the only archive", async () => {
    const unmarked = `{"schema":2,"package":"${fuse}","channel":"stable","version":"0.2.0","commit":"${commit}"}`;
    const github = fakeGitHub({
      releases: [
        legacyStable(),
        release(3, "@acme/fuse@v0.2.0", { body: unmarked, assets: [uploadedArchive(4, archive)] }),
      ],
      refs,
    });
    expect(await failure(github.store(fuse).findByTag(tag("v0.2.0")))).toBe(
      `@acme/fuse has two records for one release: v0.2.0 and @acme/fuse@v0.2.0. @acme/fuse@v0.2.0 is a foreign GitHub release. v0.2.0 is a draft with no uploaded assets; @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz. Delete neither. 1. Download a copy of every release.tgz involved (from @acme/fuse@v0.2.0) and of any other uploaded asset. ${compareWithNpm} ${moveAside}`
    );
  });

  it("asks to retitle, not delete, an unattributed legacy counterpart whose archive may be a sibling's", async () => {
    const github = fakeGitHub({
      releases: [
        legacyStable({ name: "Release 0.2.0", assets: [uploadedArchive(2, archive)] }),
        scopedWithArchive,
      ],
      refs: bothRefs,
    });
    expect(await failure(github.store(fuse).findByTag(tag("@acme/fuse@v0.2.0")))).toBe(
      `@acme/fuse has two records for one release: @acme/fuse@v0.2.0 and v0.2.0. v0.2.0 does not name its package in its title. @acme/fuse@v0.2.0 is a draft holding an uploaded release.tgz; v0.2.0 is a draft holding an uploaded release.tgz. v0.2.0 may be another package's record, so keep both. Read the package name from the package/package.json of its release.tgz and retitle v0.2.0 "<package> <version>", or download a copy of its uploaded assets, then ${retireAside("v0.2.0")}`
    );
  });

  it.each([
    [
      "an unattributed legacy record holding an archive is retried beside this package's empty scoped draft",
      [uploadedArchive(10, archive)],
      [],
      `canary-${commit}`,
      `@acme/fuse has two records for one release: canary-${commit} and @acme/fuse@canary-${commit}. canary-${commit} does not name its package in its title. canary-${commit} is a draft holding an uploaded release.tgz; @acme/fuse@canary-${commit} is a draft with no uploaded assets. canary-${commit} may be another package's record, so keep both. Read the package name from the package/package.json of its release.tgz and retitle canary-${commit} "<package> <version>", or download a copy of its uploaded assets, then ${retireAside(`canary-${commit}`)}`,
    ],
    [
      "this package's scoped record is retried beside an empty unattributed legacy draft",
      [],
      [uploadedArchive(10, archive)],
      `@acme/fuse@canary-${commit}`,
      `@acme/fuse has two records for one release: @acme/fuse@canary-${commit} and canary-${commit}. canary-${commit} does not name its package in its title. @acme/fuse@canary-${commit} is a draft holding an uploaded release.tgz; canary-${commit} is a draft with no uploaded assets. canary-${commit} may be another package's record, so keep both. Retitle canary-${commit} "<package> <version>" with the package it belongs to, or ${retireAside(`canary-${commit}`)}`,
    ],
  ])(
    "asks to retitle, never delete, when %s",
    async (_label, legacyAssets, scopedAssets, requested, message) => {
      const github = fakeGitHub({
        releases: [
          release(1, `canary-${commit}`, {
            name: "Release 0.3.1-canary.0",
            body: unmarkedBody("0.3.1-canary.0"),
            assets: legacyAssets,
          }),
          release(2, `@acme/fuse@canary-${commit}`, {
            body: scopedBody(fuse, "0.4.0-canary.5"),
            assets: scopedAssets,
          }),
        ],
      });
      expect(await failure(github.store(fuse).findByTag(tag(requested)))).toBe(message);
    }
  );

  it("asks to repair, not delete, a damaged record that holds an archive on the requested tag", async () => {
    const github = fakeGitHub({
      releases: [
        release(3, "@acme/fuse@v0.2.0", {
          body: scopedBody(fuse, "0.2.1"),
          assets: [uploadedArchive(4, archive)],
        }),
      ],
    });
    expect(await failure(github.store(fuse).findRecord({ channel: "stable", version: stableVersion }))).toBe(
      "Release record @acme/fuse@v0.2.0 is damaged: Release tag does not match its intent. It is a draft holding an uploaded release.tgz: download a copy of its uploaded assets, then repair its body or title. Do not delete it"
    );
  });

  it.each([
    [
      "a readable record",
      unmarkedBody("0.2.0"),
      `Release record v0.2.0 does not name its package: its GitHub release title must be "<package> <version>". It is a draft with no uploaded assets, and it may be another package's record: retitle it "<package> <version>" with the package it belongs to, or ${retireAside("v0.2.0")}. Do not delete it`,
    ],
    [
      "a damaged record",
      "not json",
      `Release record v0.2.0 is damaged: release intent is not valid JSON. Its title does not name its package either: it must be "<package> <version>". It is a draft with no uploaded assets, and it may be another package's record: repair its body and retitle it "<package> <version>" with the package it belongs to, or ${retireAside("v0.2.0")}. Do not delete it`,
    ],
  ])(
    "never offers to delete an empty draft whose title names no package: %s",
    async (_label, body, message) => {
      const github = fakeGitHub({
        releases: [legacyStable({ name: "Release 0.2.0", body, assets: [starterArchive(2)] })],
      });
      expect(
        await failure(github.store(fuse).findRecord({ channel: "stable", version: stableVersion }))
      ).toBe(message);
    }
  );

  it("may suggest deleting a damaged owned draft with no uploaded assets", async () => {
    const github = fakeGitHub({
      releases: [
        release(3, "@acme/fuse@v0.2.0", { body: scopedBody(fuse, "0.2.1"), assets: [starterArchive(4)] }),
      ],
    });
    expect(await failure(github.store(fuse).findRecord({ channel: "stable", version: stableVersion }))).toBe(
      "Release record @acme/fuse@v0.2.0 is damaged: Release tag does not match its intent. It is a draft with no uploaded assets: repair its body or title, or delete that draft release and its tag"
    );
  });

  it("unblocks the retry once the blocking release moves to a non-record tag", async () => {
    const github = fakeGitHub({
      releases: [legacyStable({ draft: false }), scopedWithArchive],
      refs: bothRefs,
    });
    await expect(run(github.store(fuse).findByTag(tag("@acme/fuse@v0.2.0")))).rejects.toThrow(
      "Delete neither"
    );
    const blocking = github.release("v0.2.0");
    if (blocking === undefined) throw new Error("expected the published legacy release");
    blocking.tag_name = "retired/v0.2.0";
    expect(await found(github.store(fuse), "@acme/fuse@v0.2.0")).toMatchObject({
      id: 3,
      asset: { state: "uploaded" },
    });
  });

  it("lists GitHub again after rejecting a draft GitHub created, so the same store sees it", async () => {
    const github = fakeGitHub({
      answerCreate: (created) => ({
        ...created,
        body: `{"schema":2,"owner":"elmera-release","package":"${fuse}","channel":"stable","version":"0.2.0","commit":"${commit}","tested":{"${effect}":"0.3.1"}}`,
      }),
    });
    const store = github.store(fuse);
    await expect(run(store.create(stable, { [effect]: "0.3.0" }))).rejects.toThrow(
      "Created release record @acme/fuse@v0.2.0 differs from the requested @acme/fuse@v0.2.0"
    );
    expect(await run(store.findByTag(tag("@acme/fuse@v0.2.0")))).toMatchObject({
      tag: { generation: "scoped", packageName: fuse },
      tested: { [effect]: "0.3.1" },
    });
  });
});
