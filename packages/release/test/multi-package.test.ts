import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";

import { verifyReleaseArchive } from "../src/archive.ts";
import type { CheckedCommitDeps, PackAndVerify } from "../src/engine.ts";
import { executeCheckedCommit, executeRetry } from "../src/engine.ts";
import type { ReleasePackage } from "../src/files.ts";
import type { ReleaseLine } from "../src/gate.ts";
import type { VerifiedRelease } from "../src/intent.ts";
import type { Registry } from "../src/npm.ts";
import type { ReleaseOutcome } from "../src/outcome.ts";
import type { CommitAncestry } from "../src/policy.ts";
import type { TestedVersions } from "../src/tested-versions.ts";
import { assertStableReleaseVersion } from "../src/version.ts";
import { fakeGitHub, starterArchive, uploadedArchive } from "./lib/fake-github.ts";
import type { FakeGitHub, FakeRelease } from "./lib/fake-github.ts";
import { packFixtureArchive } from "./lib/pack-fixture.ts";
import { commit, commitSha, newerCommit, releaseIntent } from "./lib/release-fixtures.ts";

/*
 * Two packages released from one repository, each through the engine and the real GitHub record
 * store over one shared fake GitHub repository. The repository's releases, refs, and record bodies
 * are the oracle: every expected tag and body is written out literally below.
 */

const fuse: ReleasePackage = {
  checkoutRoot: "/checkout",
  packageDirectory: "/checkout/packages/fuse",
  packageName: "@acme/fuse",
};
const fuseEffect: ReleasePackage = {
  checkoutRoot: "/checkout",
  packageDirectory: "/checkout/packages/fuse-effect",
  packageName: "@acme/fuse-effect",
};

const linearHistory: CommitAncestry = (ancestor, descendant) =>
  ancestor === descendant || (ancestor === commit && descendant === newerCommit);

function stableLine(version: string): ReleaseLine {
  return { channel: "stable", version: assertStableReleaseVersion(version) };
}

function canaryLine(current: string): ReleaseLine {
  return { channel: "canary", current: assertStableReleaseVersion(current) };
}

/** npm as the engine reads it, one packument per package, and every log line of every run. */
type World = {
  github: FakeGitHub;
  registries: Map<string, Registry>;
  logs: string[];
};

function world(releases: FakeRelease[] = [], refs: Record<string, string> = {}): World {
  return { github: fakeGitHub({ releases, refs }), registries: new Map(), logs: [] };
}

function registryOf(target: World, pkg: ReleasePackage): Registry {
  let registry = target.registries.get(pkg.packageName);
  if (registry === undefined) {
    registry = { versions: new Map(), tags: new Map() };
    target.registries.set(pkg.packageName, registry);
  }
  return registry;
}

/** One release run's dependencies: a fresh real store for `pkg` over the shared repository. */
function runDeps(target: World, pkg: ReleasePackage, line: ReleaseLine, base: string): CheckedCommitDeps {
  const registry = registryOf(target, pkg);
  let verified: VerifiedRelease | undefined;
  return {
    git: {
      head: () => Effect.succeed(commit),
      baseBranchTip: () => Effect.succeed(commit),
      isClean: () => Effect.succeed(true),
      stableVersionAt: () => Effect.succeed(assertStableReleaseVersion("0.0.1")),
    },
    ancestry: linearHistory,
    store: target.github.store(pkg.packageName),
    readRegistry: () => Effect.succeed(registry),
    npm: {
      publish: () =>
        Effect.sync(() => {
          if (verified === undefined) throw new Error("expected a verified release");
          registry.versions.set(verified.version, { commit: verified.commit, integrity: verified.integrity });
        }),
      promote: (version, tag) =>
        Effect.sync(() => {
          registry.tags.set(tag, version);
        }),
    },
    confirmationInterval: 0,
    confirmationWindow: 0,
    stableGate: () => Effect.succeed(line),
    plannedCanaryBase: () => Effect.succeed(assertStableReleaseVersion(base)),
    verifyArchive: (intent, bytes) =>
      verifyReleaseArchive(intent, bytes, pkg.packageName).pipe(
        Effect.tap((release) =>
          Effect.sync(() => {
            verified = release;
          })
        )
      ),
    log: (message) => {
      target.logs.push(message);
    },
  };
}

function adapterFor(pkg: ReleasePackage): PackAndVerify {
  return { pack: (intent) => packFixtureArchive(pkg.packageName, intent) };
}

function release(
  target: World,
  pkg: ReleasePackage,
  line: ReleaseLine,
  base: string,
  tested?: TestedVersions
): Promise<ReleaseOutcome> {
  return Effect.runPromise(
    executeCheckedCommit(
      pkg,
      adapterFor(pkg),
      commit,
      runDeps(target, pkg, line, base),
      tested === undefined ? {} : { tested }
    ).pipe(Effect.scoped)
  );
}

function retry(target: World, pkg: ReleasePackage, tag: string): Promise<ReleaseOutcome> {
  return Effect.runPromise(
    executeRetry(pkg, tag, runDeps(target, pkg, canaryLine("0.0.1"), "0.0.2")).pipe(Effect.scoped)
  );
}

function published(target: World): Record<string, string[]> {
  return Object.fromEntries(
    [...target.registries].map(([name, registry]) => [name, [...registry.versions.keys()]])
  );
}

function records(
  target: World
): { tag: string; name: string | null | undefined; draft: boolean; body: string }[] {
  return target.github.releases.map((record) => ({
    tag: record.tag_name,
    name: record.name,
    draft: record.draft,
    body: record.body,
  }));
}

const olderCommit = commitSha("d");
const oldestCommit = commitSha("e");

describe("two packages released from one commit", () => {
  it("cuts each package's own canary number and record", async () => {
    // Fuse is ahead: its reservations sit on the 0.4.0 base, scoped and legacy.
    const target = world([
      {
        id: 1,
        tag_name: `@acme/fuse@canary-${olderCommit}`,
        name: "@acme/fuse 0.4.0-canary.2",
        body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"canary","version":"0.4.0-canary.2","commit":"${olderCommit}"}`,
        draft: true,
        assets: [],
      },
      {
        id: 2,
        tag_name: `canary-${oldestCommit}`,
        name: "@acme/fuse 0.4.0-canary.1",
        body: `{"schema":1,"owner":"elmera-release","channel":"canary","version":"0.4.0-canary.1","commit":"${oldestCommit}"}`,
        draft: true,
        assets: [],
      },
    ]);
    const outcomes = [
      await release(target, fuse, canaryLine("0.3.0"), "0.4.0"),
      await release(target, fuseEffect, canaryLine("0.3.0"), "0.3.1"),
    ];

    expect(outcomes).toEqual([
      {
        _tag: "Published",
        packageName: "@acme/fuse",
        tag: `@acme/fuse@canary-${commit}`,
        intent: { channel: "canary", version: "0.4.0-canary.3", commit },
      },
      {
        _tag: "Published",
        packageName: "@acme/fuse-effect",
        tag: `@acme/fuse-effect@canary-${commit}`,
        intent: { channel: "canary", version: "0.3.1-canary.0", commit },
      },
    ]);
    expect(records(target).slice(2)).toEqual([
      {
        tag: `@acme/fuse@canary-${commit}`,
        name: "@acme/fuse 0.4.0-canary.3",
        draft: false,
        body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"canary","version":"0.4.0-canary.3","commit":"${commit}"}`,
      },
      {
        tag: `@acme/fuse-effect@canary-${commit}`,
        name: "@acme/fuse-effect 0.3.1-canary.0",
        draft: false,
        body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse-effect","channel":"canary","version":"0.3.1-canary.0","commit":"${commit}"}`,
      },
    ]);
    expect(Object.fromEntries(target.github.refs)).toEqual({
      [`@acme/fuse@canary-${commit}`]: commit,
      [`@acme/fuse-effect@canary-${commit}`]: commit,
    });
    expect(published(target)).toEqual({
      "@acme/fuse": ["0.4.0-canary.3"],
      "@acme/fuse-effect": ["0.3.1-canary.0"],
    });
    expect(target.logs).toEqual([
      `Released @acme/fuse@0.4.0-canary.3 from ${commit}. Record: @acme/fuse@canary-${commit}`,
      `Released @acme/fuse-effect@0.3.1-canary.0 from ${commit}. Record: @acme/fuse-effect@canary-${commit}`,
    ]);
  });

  it("gives two packages bumped to the same stable version their own records and tested versions", async () => {
    const target = world();
    const tested = { "@acme/fuse-effect": "1.2.0", "@acme/fuse": "1.2.0" };
    const outcomes = [
      await release(target, fuse, stableLine("1.2.0"), "1.2.1", tested),
      await release(target, fuseEffect, stableLine("1.2.0"), "1.2.1", tested),
    ];

    const intent = { channel: "stable", version: "1.2.0", commit };
    expect(outcomes).toEqual([
      { _tag: "Published", packageName: "@acme/fuse", tag: "@acme/fuse@v1.2.0", intent },
      { _tag: "Published", packageName: "@acme/fuse-effect", tag: "@acme/fuse-effect@v1.2.0", intent },
    ]);

    const testedBody = `"tested":{"@acme/fuse":"1.2.0","@acme/fuse-effect":"1.2.0"}`;
    expect(records(target)).toEqual([
      {
        tag: "@acme/fuse@v1.2.0",
        name: "@acme/fuse 1.2.0",
        draft: false,
        body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"stable","version":"1.2.0","commit":"${commit}",${testedBody}}`,
      },
      {
        tag: "@acme/fuse-effect@v1.2.0",
        name: "@acme/fuse-effect 1.2.0",
        draft: false,
        body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse-effect","channel":"stable","version":"1.2.0","commit":"${commit}",${testedBody}}`,
      },
    ]);
    expect(published(target)).toEqual({ "@acme/fuse": ["1.2.0"], "@acme/fuse-effect": ["1.2.0"] });
    expect(registryOf(target, fuseEffect).tags.get("latest")).toBe("1.2.0");
  });

  it("cuts a stable for the bumped package and a canary for its unchanged sibling on one merge commit", async () => {
    const target = world();
    const tested = { "@acme/fuse": "1.2.0", "@acme/fuse-effect": "0.3.0" };
    await release(target, fuse, stableLine("1.2.0"), "1.2.1", tested);
    await release(target, fuseEffect, canaryLine("0.3.0"), "0.3.1", tested);

    expect(records(target).map((record) => [record.tag, record.body])).toEqual([
      [
        "@acme/fuse@v1.2.0",
        `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"stable","version":"1.2.0","commit":"${commit}","tested":{"@acme/fuse":"1.2.0","@acme/fuse-effect":"0.3.0"}}`,
      ],
      [
        `@acme/fuse-effect@canary-${commit}`,
        `{"schema":2,"owner":"elmera-release","package":"@acme/fuse-effect","channel":"canary","version":"0.3.1-canary.0","commit":"${commit}"}`,
      ],
    ]);
    expect(target.logs).toContain(
      `Tested versions are recorded only on stable records; canary 0.3.1-canary.0 pairs with its siblings by source commit ${commit}`
    );
  });
});

describe("tested versions on a resumed record", () => {
  it("keeps the record's own map when a later run passes another", async () => {
    const recordedBody = `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"stable","version":"1.2.0","commit":"${commit}","tested":{"@acme/fuse":"1.2.0","@acme/fuse-effect":"1.2.0"}}`;
    const target = world(
      [
        {
          id: 1,
          tag_name: "@acme/fuse@v1.2.0",
          name: "@acme/fuse 1.2.0",
          body: recordedBody,
          draft: true,
          assets: [],
        },
      ],
      { "@acme/fuse@v1.2.0": commit }
    );
    await release(target, fuse, stableLine("1.2.0"), "1.2.1", {
      "@acme/fuse": "1.2.0",
      "@acme/fuse-effect": "1.2.1",
    });
    expect(target.github.release("@acme/fuse@v1.2.0")).toMatchObject({ body: recordedBody, draft: false });
    expect(target.logs[0]).toBe(
      'Record @acme/fuse@v1.2.0 keeps its tested versions ({"@acme/fuse":"1.2.0","@acme/fuse-effect":"1.2.0"}); this run\'s tested versions differ and are not written'
    );
  });

  it("resumes a legacy draft under its legacy tag without writing a map", async () => {
    const legacyBody = `{"schema":1,"owner":"elmera-release","channel":"stable","version":"1.2.0","commit":"${commit}"}`;
    const target = world(
      [
        {
          id: 1,
          tag_name: "v1.2.0",
          name: "@acme/fuse 1.2.0",
          body: legacyBody,
          draft: true,
          assets: [starterArchive(5)],
        },
      ],
      { "v1.2.0": commit }
    );
    await release(target, fuse, stableLine("1.2.0"), "1.2.1", { "@acme/fuse": "1.2.0" });
    expect(records(target)).toEqual([
      { tag: "v1.2.0", name: "@acme/fuse 1.2.0", draft: false, body: legacyBody },
    ]);
    expect([...target.github.refs.keys()]).toEqual(["v1.2.0"]);
    expect(target.logs).toEqual([
      "Record v1.2.0 predates tested versions; the tested versions of this run are not written to it",
      `Released @acme/fuse@1.2.0 from ${commit}. Record: v1.2.0`,
    ]);
  });
});

describe("retrying records written before records were scoped", () => {
  const stable = releaseIntent("0.2.0");
  const canary = releaseIntent("0.2.0-canary.4");

  it.each([
    [
      "v0.2.0",
      `{"schema":1,"channel":"stable","version":"0.2.0","commit":"${commit}"}`,
      "@acme/fuse 0.2.0",
      stable,
      { channel: "stable", version: "0.2.0", commit },
      "latest",
    ],
    [
      `canary-${commit}`,
      `{"schema":1,"owner":"elmera-release","channel":"canary","version":"0.2.0-canary.4","commit":"${commit}"}`,
      "@acme/fuse 0.2.0-canary.4",
      canary,
      { channel: "canary", version: "0.2.0-canary.4", commit },
      "canary",
    ],
  ])(
    "finishes the schema-1 record %s from its recorded archive",
    async (tag, body, name, intent, released, distTag) => {
      const archive = packFixtureArchive("@acme/fuse", intent);
      const target = world(
        [{ id: 1, tag_name: tag, name, body, draft: true, assets: [uploadedArchive(2, archive)] }],
        {
          [tag]: commit,
        }
      );
      await expect(retry(target, fuse, tag)).resolves.toEqual({
        _tag: "Published",
        packageName: "@acme/fuse",
        tag,
        intent: released,
      });
      expect(published(target)).toEqual({ "@acme/fuse": [intent.version] });
      expect(registryOf(target, fuse).tags.get(distTag)).toBe(intent.version);
      expect(target.github.release(tag)).toMatchObject({ body, draft: false });
      expect(target.logs).toEqual([`Released @acme/fuse@${intent.version} from ${commit}. Record: ${tag}`]);
    }
  );

  it("lets the recorded archive decide an unattributed legacy record", async () => {
    const archive = packFixtureArchive("@acme/fuse", stable);
    const seeded: FakeRelease = {
      id: 1,
      tag_name: "v0.2.0",
      name: "Release 0.2.0",
      body: `{"schema":1,"channel":"stable","version":"0.2.0","commit":"${commit}"}`,
      draft: true,
      assets: [uploadedArchive(2, archive)],
    };
    const sibling = world([{ ...seeded, assets: [uploadedArchive(2, archive)] }], { "v0.2.0": commit });
    await expect(retry(sibling, fuseEffect, "v0.2.0")).rejects.toThrow(
      "Archive does not match the recorded release source"
    );
    expect(published(sibling)).toEqual({ "@acme/fuse-effect": [] });
    const owner = world([seeded], { "v0.2.0": commit });
    await retry(owner, fuse, "v0.2.0");
    expect(published(owner)).toEqual({ "@acme/fuse": ["0.2.0"] });
  });

  it("refuses another package's scoped record before any GitHub request", async () => {
    const target = world();
    await expect(retry(target, fuseEffect, "@acme/fuse@v1.2.0")).rejects.toThrow(
      "Record tag @acme/fuse@v1.2.0 belongs to @acme/fuse, not @acme/fuse-effect"
    );
    expect(target.github.requests).toEqual([]);
  });

  it("refuses another package's legacy record, naming both packages", async () => {
    const archive = packFixtureArchive("@acme/fuse", stable);
    const target = world(
      [
        {
          id: 1,
          tag_name: "v0.2.0",
          name: "@acme/fuse 0.2.0",
          body: `{"schema":1,"channel":"stable","version":"0.2.0","commit":"${commit}"}`,
          draft: true,
          assets: [uploadedArchive(2, archive)],
        },
      ],
      { "v0.2.0": commit }
    );
    await expect(retry(target, fuseEffect, "v0.2.0")).rejects.toThrow(
      "Record tag v0.2.0 belongs to @acme/fuse, not @acme/fuse-effect"
    );
    expect(published(target)).toEqual({ "@acme/fuse-effect": [] });
  });

  it("retries a scoped record once the published legacy release blocking it moves to a non-record tag", async () => {
    const intent = releaseIntent("1.2.0");
    const target = world(
      [
        {
          id: 1,
          tag_name: "v1.2.0",
          name: "@acme/fuse 1.2.0",
          body: `{"schema":1,"channel":"stable","version":"1.2.0","commit":"${commit}"}`,
          draft: false,
          assets: [{ id: 2, name: "reference-data.zip", state: "uploaded", size: 9 }],
        },
        {
          id: 3,
          tag_name: "@acme/fuse@v1.2.0",
          name: "@acme/fuse 1.2.0",
          body: `{"schema":2,"owner":"elmera-release","package":"@acme/fuse","channel":"stable","version":"1.2.0","commit":"${commit}"}`,
          draft: true,
          assets: [uploadedArchive(4, packFixtureArchive("@acme/fuse", intent))],
        },
      ],
      { "v1.2.0": commit, "@acme/fuse@v1.2.0": commit }
    );
    await expect(retry(target, fuse, "@acme/fuse@v1.2.0")).rejects.toThrow(
      "Move the release you do not keep to a tag outside the record namespace"
    );
    const blocking = target.github.release("v1.2.0");
    if (blocking === undefined) throw new Error("expected the published legacy release");
    blocking.tag_name = "retired/v1.2.0";
    await retry(target, fuse, "@acme/fuse@v1.2.0");
    expect(published(target)).toEqual({ "@acme/fuse": ["1.2.0"] });
    expect(target.github.release("@acme/fuse@v1.2.0")?.draft).toBe(false);
    expect(target.logs).toEqual([`Released @acme/fuse@1.2.0 from ${commit}. Record: @acme/fuse@v1.2.0`]);
  });
});

describe("re-running a finished release", () => {
  it.each([
    ["stable", stableLine("1.2.0"), "@acme/fuse@v1.2.0", { channel: "stable", version: "1.2.0", commit }],
    [
      "canary",
      canaryLine("0.3.0"),
      `@acme/fuse@canary-${commit}`,
      { channel: "canary", version: "0.3.1-canary.0", commit },
    ],
  ])(
    "reports a re-run and a retry of a finished %s as already released without writing to GitHub",
    async (_channel, line, tag, intent) => {
      const target = world();
      await expect(release(target, fuse, line, "0.3.1")).resolves.toEqual({
        _tag: "Published",
        packageName: "@acme/fuse",
        tag,
        intent,
      });
      const firstRun = target.github.requests.length;

      const alreadyReleased = {
        _tag: "Skipped",
        packageName: "@acme/fuse",
        reason: "already-released",
        record: { tag, intent },
      };
      await expect(release(target, fuse, line, "0.3.1")).resolves.toEqual(alreadyReleased);
      await expect(retry(target, fuse, tag)).resolves.toEqual(alreadyReleased);
      // The finished record is read and verified, never patched, tagged, or uploaded again.
      expect(target.github.requests.slice(firstRun).filter((request) => !request.startsWith("GET "))).toEqual(
        []
      );
      expect(target.github.release(tag)?.draft).toBe(false);
      expect(published(target)).toEqual({ "@acme/fuse": [intent.version] });
      expect(target.logs.slice(1)).toEqual([
        `Record ${tag} was already released; npm holds @acme/fuse@${intent.version}`,
        `Record ${tag} was already released; npm holds @acme/fuse@${intent.version}`,
      ]);
    }
  );

  it("reports a finished record whose listing leaves out draft as already released without writing to GitHub", async () => {
    const first = world();
    const tag = "@acme/fuse@v1.2.0";
    const intent = { channel: "stable", version: "1.2.0", commit };
    await expect(release(first, fuse, stableLine("1.2.0"), "0.3.1")).resolves.toMatchObject({
      _tag: "Published",
      tag,
    });
    // The same repository and npm, now listing its releases without their draft field.
    const target: World = {
      ...first,
      github: fakeGitHub({
        releases: first.github.releases,
        refs: Object.fromEntries(first.github.refs),
        omitDraft: (request) => request.includes("/releases?"),
      }),
    };

    const alreadyReleased = {
      _tag: "Skipped",
      packageName: "@acme/fuse",
      reason: "already-released",
      record: { tag, intent },
    };
    await expect(release(target, fuse, stableLine("1.2.0"), "0.3.1")).resolves.toEqual(alreadyReleased);
    await expect(retry(target, fuse, tag)).resolves.toEqual(alreadyReleased);
    expect(target.github.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
  });
});
