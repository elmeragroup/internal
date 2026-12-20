import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { CheckedCommitDeps, PackAndVerify, ReleaseDeps } from "../src/engine.ts";
import {
  createReleaseOperations,
  executeCheckedCommit,
  executeRetry,
  releaseCheckedCommit,
  retryRelease,
} from "../src/engine.ts";
import { ReleaseError } from "../src/errors.ts";
import type { ReleasePackage } from "../src/files.ts";
import type { ReleaseLine } from "../src/gate.ts";
import type { GitPort } from "../src/git.ts";
import { releaseAssetId, releaseId } from "../src/github.ts";
import type { ReleaseEnvironment } from "../src/github.ts";
import type { CommitSha, ReleaseIntent, VerifiedRelease } from "../src/intent.ts";
import type { Registry } from "../src/npm.ts";
import type { ReleaseOutcome } from "../src/outcome.ts";
import type { CommitAncestry } from "../src/policy.ts";
import type { RecordLookup } from "../src/record-tag.ts";
import type { ReleaseStore, SavedRelease } from "../src/store.ts";
import type { TestedVersions } from "../src/tested-versions.ts";
import { assertStableReleaseVersion } from "../src/version.ts";
import { withMissingGitHubCredentials } from "./lib/environment.ts";
import { commit, commitSha, newerCommit, releaseIntent } from "./lib/release-fixtures.ts";

const packedArchive = new Uint8Array([1, 2, 3]);
const storedArchive = new Uint8Array([7, 8, 9]);

const pkg: ReleasePackage = {
  checkoutRoot: "/checkout",
  packageDirectory: "/checkout/packages/app",
  packageName: "@acme/app",
};

const stableLine: ReleaseLine = { channel: "stable", version: assertStableReleaseVersion("0.2.0") };
const canaryLine: ReleaseLine = { channel: "canary", current: assertStableReleaseVersion("0.1.9") };

const linearHistory: CommitAncestry = (ancestor, descendant) =>
  ancestor === descendant || (ancestor === commit && descendant === newerCommit);

const emptyRegistry = (): Registry => ({ versions: new Map(), tags: new Map() });

type Outcome = {
  created: ReleaseIntent[];
  createdTested: (TestedVersions | undefined)[];
  storeCalls: number;
  verified: { intent: ReleaseIntent; bytes: Uint8Array }[];
  uploaded: Uint8Array[];
  completed: number[];
  published: string[];
  promoted: { version: string; tag: string }[];
  logs: string[];
};

type HarnessOptions = {
  line?: ReleaseLine;
  base?: string;
  registry?: Registry;
  seed?: readonly SavedRelease[];
  isAncestor?: CommitAncestry;
  git?: Partial<GitPort>;
};

/** The logical key the harness store files a record under, whatever its tag. */
function logicalKey(lookup: RecordLookup): string {
  return lookup.channel === "stable" ? `stable:${lookup.version}` : `canary:${lookup.commit}`;
}

/** A record of `pkg` under its scoped tag, as the harness store holds it; a draft unless stated. */
function savedRecord(
  id: number,
  intent: ReleaseIntent,
  asset: SavedRelease["asset"],
  status: SavedRelease["status"] = "draft"
): SavedRelease {
  const tag =
    intent.channel === "stable"
      ? ({
          generation: "scoped",
          packageName: pkg.packageName,
          channel: "stable",
          version: intent.version,
        } as const)
      : ({
          generation: "scoped",
          packageName: pkg.packageName,
          channel: "canary",
          commit: intent.commit,
        } as const);
  return { id: releaseId(id), tag, packageName: pkg.packageName, intent, tested: undefined, status, asset };
}

/**
 * The policy and sequencing harness: an in-memory store keyed by logical record, not by tag. Tag
 * naming, attribution, and record bodies are the real store's, proven over a fake GitHub in
 * `store.test.ts` and `multi-package.test.ts`.
 */
function harness(options: HarnessOptions = {}) {
  const registry = options.registry ?? emptyRegistry();
  const byKey = new Map<string, SavedRelease>(
    (options.seed ?? []).map((saved) => [logicalKey(saved.intent), saved])
  );
  const outcome: Outcome = {
    created: [],
    createdTested: [],
    storeCalls: 0,
    verified: [],
    uploaded: [],
    completed: [],
    published: [],
    promoted: [],
    logs: [],
  };
  let verified: VerifiedRelease | undefined;

  const store: ReleaseStore = {
    findByTag: (tag) =>
      Effect.sync(() => {
        outcome.storeCalls += 1;
        return byKey.get(logicalKey(tag));
      }),
    findRecord: (lookup) =>
      Effect.sync(() => {
        outcome.storeCalls += 1;
        return byKey.get(logicalKey(lookup));
      }),
    create: (intent, tested) =>
      Effect.sync(() => {
        outcome.storeCalls += 1;
        const existing = byKey.get(logicalKey(intent));
        if (existing !== undefined) return existing;
        outcome.created.push(intent);
        outcome.createdTested.push(tested);
        const saved = { ...savedRecord(byKey.size + 1, intent, { state: "missing" }), tested };
        byKey.set(logicalKey(intent), saved);
        return saved;
      }),
    upload: (release, bytes) =>
      Effect.sync(() => {
        outcome.uploaded.push(bytes);
        const saved: SavedRelease = { ...release, asset: { state: "uploaded", id: releaseAssetId(9) } };
        byKey.set(logicalKey(saved.intent), saved);
        return saved;
      }),
    download: (release) =>
      release.asset.state === "uploaded"
        ? Effect.succeed(storedArchive)
        : Effect.fail(
            new ReleaseError({
              message:
                "Release preparation is incomplete; rerun its original Merge job before retrying publication",
            })
          ),
    complete: (release) =>
      Effect.sync(() => {
        outcome.completed.push(release.id);
      }),
    reservedCanaryVersions: () =>
      Effect.sync(() => {
        outcome.storeCalls += 1;
        return [...byKey.values()].flatMap((saved) =>
          saved.intent.channel === "canary" ? [saved.intent.version] : []
        );
      }),
  };

  const npm = {
    publish: (_archive: string) =>
      Effect.sync(() => {
        if (verified === undefined) throw new Error("expected a verified release");
        outcome.published.push(verified.version);
        registry.versions.set(verified.version, { commit: verified.commit, integrity: verified.integrity });
      }),
    promote: (version: string, tag: string) =>
      Effect.sync(() => {
        outcome.promoted.push({ version, tag });
        registry.tags.set(tag, version);
      }),
  };

  const git: GitPort = {
    head: () => Effect.succeed(commit),
    baseBranchTip: () => Effect.succeed(commit),
    isClean: () => Effect.succeed(true),
    stableVersionAt: () => Effect.succeed(assertStableReleaseVersion("0.1.9")),
    ...options.git,
  };

  const deps: CheckedCommitDeps = {
    git,
    ancestry: options.isAncestor ?? linearHistory,
    store,
    readRegistry: () => Effect.succeed(registry),
    npm,
    confirmationInterval: 0,
    confirmationWindow: 0,
    stableGate: () => Effect.succeed(options.line ?? canaryLine),
    plannedCanaryBase: () => Effect.succeed(assertStableReleaseVersion(options.base ?? "0.2.0")),
    verifyArchive: (intent, bytes) => {
      outcome.verified.push({ intent, bytes });
      verified = { ...intent, archive: "/verified/release.tgz", integrity: "sha512-test" };
      return Effect.succeed(verified);
    },
    log: (message) => {
      outcome.logs.push(message);
    },
  };

  const adapter: PackAndVerify = { pack: () => packedArchive };
  return { deps, adapter, outcome, store, registry };
}

function runMain(
  target: CommitSha,
  deps: CheckedCommitDeps,
  adapter: PackAndVerify,
  tested?: TestedVersions
): Promise<ReleaseOutcome> {
  return Effect.runPromise(
    executeCheckedCommit(pkg, adapter, target, deps, tested === undefined ? {} : { tested }).pipe(
      Effect.scoped
    )
  );
}

function runRetry(tag: string, deps: ReleaseDeps): Promise<ReleaseOutcome> {
  return Effect.runPromise(executeRetry(pkg, tag, deps).pipe(Effect.scoped));
}

describe("main release preconditions", () => {
  it("refuses a checkout that is not the checked commit and names both commits", async () => {
    const { deps, adapter, outcome } = harness({ git: { head: () => Effect.succeed(newerCommit) } });
    await expect(runMain(commit, deps, adapter)).rejects.toThrow(
      `Checkout ${newerCommit} differs from the checked commit ${commit}`
    );
    expect(outcome.created).toEqual([]);
  });

  it("refuses a commit that is not an ancestor of the tracked branch tip", async () => {
    const { deps, adapter, outcome } = harness({ isAncestor: () => false });
    await expect(runMain(commit, deps, adapter)).rejects.toThrow(
      `Release source ${commit} is not an ancestor of the tracked branch tip ${commit}`
    );
    expect(outcome.created).toEqual([]);
  });

  it("refuses a dirty checkout", async () => {
    const { deps, adapter, outcome } = harness({ git: { isClean: () => Effect.succeed(false) } });
    await expect(runMain(commit, deps, adapter)).rejects.toThrow("Release requires a clean checkout");
    expect(outcome.created).toEqual([]);
  });
});

describe("main release plan execution", () => {
  it("records, uploads, publishes, and promotes a stable release", async () => {
    const { deps, adapter, outcome } = harness({ line: stableLine });
    await expect(runMain(commit, deps, adapter)).resolves.toEqual({
      _tag: "Published",
      packageName: "@acme/app",
      tag: "@acme/app@v0.2.0",
      intent: { channel: "stable", version: "0.2.0", commit },
    });
    expect(outcome.created).toEqual([{ channel: "stable", version: "0.2.0", commit }]);
    expect(outcome.uploaded).toEqual([packedArchive]);
    expect(outcome.published).toEqual(["0.2.0"]);
    expect(outcome.promoted).toEqual([{ version: "0.2.0", tag: "latest" }]);
    expect(outcome.completed).toEqual([1]);
  });

  it("prefers a stable version bump over a canary record for the same commit", async () => {
    const canary = releaseIntent("0.2.0-canary.11");
    const { deps, adapter, outcome } = harness({
      line: stableLine,
      seed: [savedRecord(4, canary, { state: "uploaded", id: releaseAssetId(2) })],
    });
    await runMain(commit, deps, adapter);
    expect(outcome.created).toEqual([{ channel: "stable", version: "0.2.0", commit }]);
    expect(outcome.published).toEqual(["0.2.0"]);
    expect(outcome.uploaded).toEqual([packedArchive]);
  });

  it("resumes a saved canary record from its downloaded archive", async () => {
    const intent = releaseIntent("0.2.0-canary.11");
    const { deps, adapter, outcome } = harness({
      seed: [savedRecord(4, intent, { state: "uploaded", id: releaseAssetId(2) })],
    });
    await runMain(commit, deps, adapter);
    expect(outcome.created).toEqual([]);
    expect(outcome.verified).toEqual([{ intent, bytes: storedArchive }]);
    expect(outcome.uploaded).toEqual([]);
    expect(outcome.published).toEqual(["0.2.0-canary.11"]);
    expect(outcome.completed).toEqual([4]);
  });

  it.each([
    [
      "canary-superseded",
      ["0.2.0-canary.12", { commit: newerCommit, integrity: "newer" }],
      "Skipping a commit superseded by a published canary",
    ],
    [
      "stable-superseded",
      ["0.2.0", { commit: newerCommit, integrity: "stable" }],
      "Skipping a commit superseded by a stable release",
    ],
    [
      "regressed-base",
      ["0.3.0-canary.0", { integrity: "published" }],
      "Skipping a commit superseded by a canary on a newer base",
    ],
  ] as const)("skips a planned canary as %s", async (reason, [version, published], sentence) => {
    const { deps, adapter, outcome } = harness({
      registry: { versions: new Map([[version, published]]), tags: new Map() },
    });
    await expect(runMain(commit, deps, adapter)).resolves.toEqual({
      _tag: "Skipped",
      packageName: "@acme/app",
      commit,
      reason,
      record: undefined,
    });
    expect(outcome.created).toEqual([]);
    expect(outcome.published).toEqual([]);
    expect(outcome.logs).toContain(sentence);
  });

  it("numbers after reserved canary versions", async () => {
    const reserved = savedRecord(8, releaseIntent("0.2.0-canary.13", commitSha("d")), { state: "missing" });
    const { deps, adapter, outcome } = harness({
      seed: [reserved],
      registry: {
        versions: new Map([["0.2.0-canary.12", { integrity: "legacy" }]]),
        tags: new Map(),
      },
    });
    await runMain(commit, deps, adapter);
    expect(outcome.created).toEqual([releaseIntent("0.2.0-canary.14")]);
    expect(outcome.uploaded).toEqual([packedArchive]);
    expect(outcome.published).toEqual(["0.2.0-canary.14"]);
  });

  it("surfaces a pack failure without publishing", async () => {
    const { deps, adapter, outcome } = harness({ line: stableLine });
    const failure = new Error("build failed");
    adapter.pack = () => {
      throw failure;
    };
    const error = await Effect.runPromise(
      Effect.flip(executeCheckedCommit(pkg, adapter, commit, deps).pipe(Effect.scoped))
    );
    expect(error).toMatchObject({ _tag: "ReleaseError", message: "build failed" });
    expect(error.cause).toBe(failure);
    expect(outcome.published).toEqual([]);
  });
});

describe("a checked commit whose record lacks its archive", () => {
  it("refuses to repack a published record and leaves it as it is", async () => {
    const intent = releaseIntent("0.2.0");
    const { deps, adapter, outcome } = harness({
      line: stableLine,
      seed: [savedRecord(4, intent, { state: "missing" }, "completed")],
    });
    const packed: ReleaseIntent[] = [];
    adapter.pack = (packing) => {
      packed.push(packing);
      return packedArchive;
    };
    await expect(runMain(commit, deps, adapter)).rejects.toThrow(
      "Release record @acme/app@v0.2.0 is published without its archive"
    );
    expect(packed).toEqual([]);
    expect(outcome.uploaded).toEqual([]);
    expect(outcome.published).toEqual([]);
    expect(outcome.promoted).toEqual([]);
    expect(outcome.completed).toEqual([]);
  });

  // A draft that lacks its archive is resumed by packing it again. npm decides whether the rebuild
  // may be attached: bytes npm already holds from this commit are the release; anything else
  // would leave a record whose archive npm contradicts. Preparing with npm lacking the version is
  // the ordinary path the first test of "main release plan execution" covers.
  it.each([
    ["these bytes from this commit", { commit, integrity: "sha512-test" }, "attaches"],
    ["other bytes", { commit, integrity: "sha512-other" }, "refuses"],
    ["another commit", { commit: newerCommit, integrity: "sha512-test" }, "refuses"],
  ] as const)(
    "checks npm before resuming a draft whose version npm holds from %s",
    async (_label, onNpm, verdict) => {
      const intent = releaseIntent("0.2.0");
      const { deps, adapter, outcome } = harness({
        line: stableLine,
        seed: [savedRecord(4, intent, { state: "missing" })],
        registry: { versions: new Map([["0.2.0", onNpm]]), tags: new Map() },
      });
      if (verdict === "attaches") {
        await expect(runMain(commit, deps, adapter)).resolves.toMatchObject({ _tag: "Published" });
        expect(outcome.uploaded).toEqual([packedArchive]);
        expect(outcome.completed).toEqual([4]);
      } else {
        await expect(runMain(commit, deps, adapter)).rejects.toThrow(
          "npm 0.2.0 does not match the recorded archive and commit"
        );
        expect(outcome.uploaded).toEqual([]);
        expect(outcome.completed).toEqual([]);
      }
      expect(outcome.published).toEqual([]);
    }
  );
});

describe("tested versions on a checked commit", () => {
  it.each([
    [{}, "Tested versions must name at least one package"],
    [{ Fuse: "0.2.0" }, "Tested versions name an invalid package Fuse"],
    [{ "@acme/app": "0.2.0-canary.1" }, "Tested version of @acme/app must be a stable x.y.z version"],
  ])("rejects %j before the checkout is checked or the store is read", async (tested, reason) => {
    const { deps, adapter, outcome } = harness({ git: { head: () => Effect.succeed(newerCommit) } });
    await expect(runMain(commit, deps, adapter, tested)).rejects.toThrow(reason);
    expect(outcome.storeCalls).toBe(0);
  });

  it("rejects a map that names the releasing package at another version before reserving", async () => {
    const { deps, adapter, outcome } = harness({ line: stableLine });
    await expect(runMain(commit, deps, adapter, { "@acme/app": "0.1.9" })).rejects.toThrow(
      "Tested versions name @acme/app 0.1.9, but this release is @acme/app 0.2.0"
    );
    expect(outcome.created).toEqual([]);
  });

  it("hands a stable record its map", async () => {
    const { deps, adapter, outcome } = harness({ line: stableLine });
    await runMain(commit, deps, adapter, { "@acme/app-effect": "0.3.0", "@acme/app": "0.2.0" });
    expect(outcome.createdTested).toEqual([{ "@acme/app": "0.2.0", "@acme/app-effect": "0.3.0" }]);
  });

  it("writes no map on a canary record and says so once", async () => {
    const { deps, adapter, outcome } = harness();
    await runMain(commit, deps, adapter, { "@acme/app": "0.1.9" });
    expect(outcome.created).toEqual([releaseIntent("0.2.0-canary.0")]);
    expect(outcome.createdTested).toEqual([undefined]);
    expect(outcome.logs.filter((message) => message.startsWith("Tested versions"))).toEqual([
      `Tested versions are recorded only on stable records; canary 0.2.0-canary.0 pairs with its siblings by source commit ${commit}`,
    ]);
  });
});

describe("retry and finish", () => {
  it("refuses retry of an incomplete record", async () => {
    const intent = releaseIntent("0.2.0");
    const { deps, outcome } = harness({
      seed: [savedRecord(1, intent, { state: "missing" })],
    });
    await expect(runRetry("@acme/app@v0.2.0", deps)).rejects.toThrow("original Merge job");
    expect(outcome.verified).toEqual([]);
    expect(outcome.published).toEqual([]);
    expect(outcome.completed).toEqual([]);
  });

  it("finishes a prepared record from its downloaded archive", async () => {
    const intent = releaseIntent("0.2.0-canary.11");
    const { deps, outcome } = harness({
      seed: [savedRecord(4, intent, { state: "uploaded", id: releaseAssetId(2) })],
    });
    await runRetry(`@acme/app@canary-${commit}`, deps);
    expect(outcome.verified).toEqual([{ intent, bytes: storedArchive }]);
    expect(outcome.uploaded).toEqual([]);
    expect(outcome.published).toEqual(["0.2.0-canary.11"]);
    expect(outcome.completed).toEqual([4]);
  });

  it.each([
    ["canary-superseded", "0.2.0-canary.12"],
    ["stable-superseded", "0.2.0"],
  ] as const)(
    "does not complete a recorded canary that npm never received once it is %s",
    async (reason, newer) => {
      const intent = releaseIntent("0.2.0-canary.11");
      const { deps, outcome } = harness({
        seed: [savedRecord(4, intent, { state: "uploaded", id: releaseAssetId(2) })],
        registry: {
          versions: new Map([[newer, { commit: newerCommit, integrity: "newer" }]]),
          tags: new Map(),
        },
      });
      await expect(runRetry(`@acme/app@canary-${commit}`, deps)).resolves.toEqual({
        _tag: "Skipped",
        packageName: "@acme/app",
        reason,
        record: {
          tag: `@acme/app@canary-${commit}`,
          intent: { channel: "canary", version: "0.2.0-canary.11", commit },
        },
      });
      expect(outcome.published).toEqual([]);
      expect(outcome.completed).toEqual([]);
      expect(outcome.logs).toContain(
        "Skipping superseded canary 0.2.0-canary.11; its release record remains reserved"
      );
    }
  );

  it("reports a draft record whose version npm already holds as published and completes it", async () => {
    const intent = releaseIntent("0.2.0");
    const { deps, outcome } = harness({
      seed: [savedRecord(4, intent, { state: "uploaded", id: releaseAssetId(2) })],
      registry: {
        versions: new Map([["0.2.0", { commit, integrity: "sha512-test" }]]),
        tags: new Map([["latest", "0.2.0"]]),
      },
    });
    await expect(runRetry("@acme/app@v0.2.0", deps)).resolves.toEqual({
      _tag: "Published",
      packageName: "@acme/app",
      tag: "@acme/app@v0.2.0",
      intent: { channel: "stable", version: "0.2.0", commit },
    });
    expect(outcome.published).toEqual([]);
    expect(outcome.completed).toEqual([4]);
  });

  it.each([
    [
      "completed",
      {
        _tag: "Skipped",
        packageName: "@acme/app",
        reason: "already-released",
        record: { tag: "@acme/app@v0.2.0", intent: { channel: "stable", version: "0.2.0", commit } },
      },
      [],
    ],
    [
      "draft",
      {
        _tag: "Published",
        packageName: "@acme/app",
        tag: "@acme/app@v0.2.0",
        intent: { channel: "stable", version: "0.2.0", commit },
      },
      [4],
    ],
  ] as const)(
    "counts a rejected upload of a version npm then shows as already on npm for a %s record",
    async (status, expected, completed) => {
      const intent = releaseIntent("0.2.0");
      const { deps, outcome, registry } = harness({
        seed: [savedRecord(4, intent, { state: "uploaded", id: releaseAssetId(2) }, status)],
      });
      // The first registry read missed a version an earlier run uploaded, so npm refuses the upload.
      deps.npm.publish = () =>
        Effect.suspend(() => {
          registry.versions.set("0.2.0", { commit, integrity: "sha512-test" });
          return Effect.fail(
            new ReleaseError({
              message:
                "npm failed with status 1: npm error 403 You cannot publish over the previously published versions: 0.2.0.",
            })
          );
        });
      await expect(runRetry("@acme/app@v0.2.0", deps)).resolves.toEqual(expected);
      expect(outcome.completed).toEqual(completed);
    }
  );

  it("publishes a finished record whose version npm lacks without completing it again", async () => {
    const intent = releaseIntent("0.2.0");
    const { deps, outcome } = harness({
      seed: [savedRecord(4, intent, { state: "uploaded", id: releaseAssetId(2) }, "completed")],
    });
    await expect(runRetry("@acme/app@v0.2.0", deps)).resolves.toEqual({
      _tag: "Published",
      packageName: "@acme/app",
      tag: "@acme/app@v0.2.0",
      intent: { channel: "stable", version: "0.2.0", commit },
    });
    expect(outcome.published).toEqual(["0.2.0"]);
    expect(outcome.completed).toEqual([]);
  });

  it.each(["release-0.2.0", "@acme/app@0.2.0", "a@b@v0.2.0", "v0.2.0-canary.0"])(
    "refuses %s, which is not a record tag, before reading the store",
    async (tag) => {
      const { deps, outcome } = harness();
      await expect(runRetry(tag, deps)).rejects.toThrow(
        `Expected a release record tag (<package>@v<version>, <package>@canary-<commit>, v<version> or canary-<commit>); received ${tag}`
      );
      expect(outcome.storeCalls).toBe(0);
    }
  );

  it("refuses a record tag that has no prepared release and names the tag", async () => {
    const { deps, outcome } = harness();
    await expect(runRetry("v9.9.9", deps)).rejects.toThrow(
      "No prepared release exists for record tag v9.9.9"
    );
    expect(outcome.verified).toEqual([]);
  });
});

const missingCheckout: ReleasePackage = {
  checkoutRoot: "/missing-checkout",
  packageDirectory: "/missing-checkout/packages/app",
  packageName: "@acme/app",
};

describe("shipped live operations", () => {
  it("constructs retryRelease without credentials and fails with ReleaseError when executed", async () => {
    await withMissingGitHubCredentials(async () => {
      const effect = retryRelease(missingCheckout, "v0.2.0");
      await expect(Effect.runPromise(effect)).rejects.toMatchObject({
        _tag: "ReleaseError",
        message: "GitHub repository and token are required",
      });
    });
  });

  it("constructs releaseCheckedCommit without credentials and fails with ReleaseError when executed", async () => {
    await withMissingGitHubCredentials(async () => {
      const effect = releaseCheckedCommit(missingCheckout, { pack: () => packedArchive }, commit);
      await expect(Effect.runPromise(effect)).rejects.toMatchObject({
        _tag: "ReleaseError",
        message: "GitHub repository and token are required",
      });
    });
  });

  it("threads an injected environment into the live transport", async () => {
    const root = mkdtempSync(join(tmpdir(), "elmera-release-environment-"));
    try {
      mkdirSync(join(root, ".changeset"), { recursive: true });
      writeFileSync(join(root, ".changeset/config.json"), JSON.stringify({ baseBranch: "origin/main" }));
      const requested: string[] = [];
      const environment: ReleaseEnvironment = {
        repository: "acme/app",
        token: Redacted.make("test-token"),
        fetch: (url) => {
          requested.push(url);
          return Promise.resolve(new Response("", { status: 404 }));
        },
      };
      const pkg: ReleasePackage = {
        checkoutRoot: root,
        packageDirectory: root,
        packageName: "@acme/app",
      };
      const operations = createReleaseOperations(Effect.succeed(environment));
      await expect(Effect.runPromise(operations.retryRelease(pkg, "v0.2.0"))).rejects.toThrow(
        "GitHub GET failed: 404"
      );
      expect(requested[0]).toContain("/releases?per_page=100");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries a prepared record without the Changesets config that retry does not read", async () => {
    const root = mkdtempSync(join(tmpdir(), "elmera-release-retry-"));
    try {
      const requested: string[] = [];
      const environment: ReleaseEnvironment = {
        repository: "acme/app",
        token: Redacted.make("test-token"),
        fetch: (url) => {
          requested.push(url);
          return Promise.resolve(new Response("", { status: 404 }));
        },
      };
      const pkg: ReleasePackage = {
        checkoutRoot: root,
        packageDirectory: root,
        packageName: "@acme/app",
      };
      const operations = createReleaseOperations(Effect.succeed(environment));
      await expect(Effect.runPromise(operations.retryRelease(pkg, "v0.2.0"))).rejects.toThrow(
        "GitHub GET failed: 404"
      );
      expect(requested[0]).toContain("/releases?per_page=100");
      await expect(
        Effect.runPromise(operations.releaseCheckedCommit(pkg, { pack: () => packedArchive }, commit))
      ).rejects.toThrow(".changeset/config.json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
