import { describe, expect, it } from "vitest";

import { assertCommit } from "../src/intent.ts";
import type { VerifiedRelease } from "../src/intent.ts";
import type { Registry } from "../src/npm.ts";
import { decideCanary, distTagFor, planPublication } from "../src/policy.ts";
import type { CommitAncestry } from "../src/policy.ts";
import { assertCanaryReleaseVersion, assertStableReleaseVersion } from "../src/version.ts";
import { commit, newerCommit, unrelatedCommit, verifiedRelease } from "./lib/release-fixtures.ts";

const canary: VerifiedRelease = verifiedRelease("0.2.0-canary.11");
const stable: VerifiedRelease = verifiedRelease("0.1.9");

function registry(): Registry {
  return { versions: new Map(), tags: new Map() };
}

const isAncestor: CommitAncestry = (ancestor, descendant) =>
  ancestor === commit && descendant === newerCommit;

type CanaryDecisionOptions = {
  current?: string;
  commit?: string;
  registry?: Registry;
  reserved?: readonly string[];
  plannedBase?: string;
  ancestry?: CommitAncestry;
};

function decision(options: CanaryDecisionOptions = {}) {
  return decideCanary(
    {
      commit: assertCommit(options.commit ?? commit),
      current: assertStableReleaseVersion(options.current ?? "0.1.9"),
      base: assertStableReleaseVersion(options.plannedBase ?? "0.2.0"),
    },
    options.registry ?? registry(),
    (options.reserved ?? []).map(assertCanaryReleaseVersion),
    options.ancestry ?? isAncestor
  );
}

function cut(version: string) {
  return { cut: version };
}

const skips = {
  canary: { skip: "canary-superseded", reason: "Skipping a commit superseded by a published canary" },
  stable: { skip: "stable-superseded", reason: "Skipping a commit superseded by a stable release" },
  base: { skip: "regressed-base", reason: "Skipping a commit superseded by a canary on a newer base" },
} as const;

function publicationPlan(release: VerifiedRelease, published: Registry, ancestry = isAncestor) {
  return planPublication(release, published, ancestry);
}

describe("fresh canary decision", () => {
  it("cuts a fresh canary when no record exists", () => {
    expect(decision()).toEqual(cut("0.2.0-canary.0"));
  });

  it("skips when a published stable is greater than the checked-out manifest version", () => {
    const published = registry();
    published.versions.set("0.1.2", { commit: newerCommit, integrity: "stable" });
    expect(decision({ current: "0.1.1", registry: published })).toEqual(skips.stable);
    expect(
      decision({
        current: "0.1.1",
        registry: {
          versions: new Map([
            ["0.1.1", { integrity: "stable" }],
            ["0.1.1-canary.9", { integrity: "canary" }],
          ]),
          tags: new Map(),
        },
      })
    ).toEqual(cut("0.2.0-canary.0"));
    expect(
      decision({
        current: "0.1.1",
        registry: { versions: new Map([["0.1.0", { integrity: "stable" }]]), tags: new Map() },
      })
    ).toEqual(cut("0.2.0-canary.0"));
  });

  it("reuses the same ancestry skip before numbering a new canary", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    expect(decision({ registry: published })).toEqual(skips.canary);
    expect(() => decision({ commit: newerCommit, registry: published })).toThrow("record is missing");
  });

  it("ignores published canaries that have no source commit", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.1", { integrity: "legacy" });
    expect(decision({ registry: published })).toEqual(cut("0.2.0-canary.2"));
  });

  it("throws on mixed descendant and divergent canaries regardless of map order", () => {
    const descendantFirst = registry();
    descendantFirst.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    descendantFirst.versions.set("0.2.0-canary.13", { commit: unrelatedCommit, integrity: "unrelated" });
    const divergentFirst = registry();
    divergentFirst.versions.set("0.2.0-canary.13", { commit: unrelatedCommit, integrity: "unrelated" });
    divergentFirst.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    for (const published of [descendantFirst, divergentFirst]) {
      expect(() => decision({ registry: published })).toThrow("diverged");
      expect(() => publicationPlan(canary, published)).toThrow("diverged");
    }
  });

  it("supersedes when any descendant exists and the rest of history is linear", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    published.versions.set("0.2.0-canary.14", { commit: newerCommit, integrity: "also-newer" });
    expect(decision({ registry: published })).toEqual(skips.canary);
    expect(publicationPlan(canary, published)).toEqual({ kind: "superseded" });
  });
});

describe("recorded canary retry", () => {
  it("skips once a published stable is greater than or equal to the recorded canary base", () => {
    const covers = registry();
    covers.versions.set("0.2.0", { integrity: "stable" });
    expect(publicationPlan(canary, covers)).toEqual({ kind: "superseded" });
    const older = registry();
    older.versions.set("0.1.9", { integrity: "stable" });
    expect(publicationPlan(canary, older).kind).not.toBe("superseded");
    const later = registry();
    later.versions.set("0.2.1", { integrity: "stable" });
    expect(publicationPlan(canary, later)).toEqual({ kind: "superseded" });
    const sibling = registry();
    sibling.versions.set("0.1.9", { integrity: "stable" });
    sibling.versions.set("0.2.0-canary.12", { integrity: "canary" });
    expect(publicationPlan(canary, sibling).kind).not.toBe("superseded");
  });

  it("uses the published version for this commit when checking ancestry on retry", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    expect(publicationPlan(canary, published)).toEqual({ kind: "superseded" });
    expect(publicationPlan(verifiedRelease("0.2.0-canary.12", newerCommit, "newer"), published)).toEqual({
      kind: "publish",
      upload: false,
      promote: true,
    });
  });
});

describe("descendant stable supersession", () => {
  const recorded: VerifiedRelease = verifiedRelease("0.3.0-canary.0");

  it("supersedes when a lower stable is from a descendant commit and the canary is absent", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: newerCommit, integrity: "stable" });
    expect(publicationPlan(recorded, published)).toEqual({ kind: "superseded" });
  });

  it("keeps a pending matching canary without uploading or promoting", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: newerCommit, integrity: "stable" });
    published.versions.set(recorded.version, { commit, integrity: recorded.integrity });
    expect(publicationPlan(recorded, published)).toEqual({
      kind: "publish",
      upload: false,
      promote: false,
    });
  });

  it("still rejects a same-version identity mismatch", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: newerCommit, integrity: "stable" });
    published.versions.set(recorded.version, { commit, integrity: "sha512-other" });
    expect(() => publicationPlan(recorded, published)).toThrow("does not match");
    published.versions.set(recorded.version, { commit: newerCommit, integrity: recorded.integrity });
    expect(() => publicationPlan(recorded, published)).toThrow("does not match");
  });

  it("does not supersede via ancestry for an unrelated published stable below the base", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: unrelatedCommit, integrity: "stable" });
    expect(publicationPlan(recorded, published)).toEqual({
      kind: "publish",
      upload: true,
      promote: true,
    });
  });

  it("supersedes fresh cuts and recorded retries from an ancestor of a published stable", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: newerCommit, integrity: "stable" });
    expect(planPublication(recorded, published, isAncestor)).toEqual({ kind: "superseded" });
    expect(decision({ current: "0.2.0", plannedBase: "0.3.0", registry: published })).toEqual(skips.stable);
    expect(
      decision({ commit: newerCommit, current: "0.2.0", plannedBase: "0.3.0", registry: published })
    ).toEqual(cut("0.3.0-canary.0"));
  });
});

describe("publication plan", () => {
  it("lets a stable retry upload without moving latest backward", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: newerCommit, integrity: "newer" });
    published.tags.set("latest", "0.2.0");
    expect(publicationPlan(stable, published)).toEqual({ kind: "publish", upload: true, promote: false });
  });

  it("does not upload a new canary once its stable base has shipped", () => {
    const published = registry();
    published.versions.set("0.2.0", { commit: newerCommit, integrity: "stable" });
    expect(publicationPlan(canary, published)).toEqual({ kind: "superseded" });
  });

  it("does not upload a new canary superseded by a later published canary commit", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    expect(publicationPlan(canary, published)).toEqual({ kind: "superseded" });
  });

  it("uploads and advances when the canary still owns the channel", () => {
    expect(publicationPlan(canary, registry())).toEqual({ kind: "publish", upload: true, promote: true });
  });

  it("allows the first stable release to replace the legacy canary on latest", () => {
    const published = registry();
    published.tags.set("latest", "0.1.1-canary.1");
    expect(publicationPlan(verifiedRelease("0.1.2"), published)).toEqual({
      kind: "publish",
      upload: true,
      promote: true,
    });
    published.tags.set("latest", "0.1.3");
    expect(publicationPlan(verifiedRelease("0.1.2"), published)).toEqual({
      kind: "publish",
      upload: true,
      promote: false,
    });
  });

  it("lets the first stable replace the placeholder npm tags latest with under staged publishing", () => {
    // npm's staged publishing creates a new name with a public `0.0.0-stage` stub on `latest`
    // (observed on @elmeragroup/intl, 2026-11-30); the stub is neither a stable nor a canary.
    const published = registry();
    published.versions.set("0.0.0-stage", { integrity: "stub" });
    published.tags.set("latest", "0.0.0-stage");
    expect(publicationPlan(verifiedRelease("0.1.0"), published)).toEqual({
      kind: "publish",
      upload: true,
      promote: true,
    });
  });

  it("refuses a stable retry over a prerelease on latest that this engine never cuts", () => {
    // README (Choosing a stable release): a stable retry may publish an older version without
    // moving `latest` backward; only the `0.0.0-stage` placeholder yields unconditionally.
    const retried = verifiedRelease("1.2.0");
    const published = registry();
    published.versions.set(retried.version, { commit: retried.commit, integrity: retried.integrity });
    published.versions.set("2.0.0-rc.1", { integrity: "registry-rc" });
    published.tags.set("latest", "2.0.0-rc.1");
    expect(() => publicationPlan(retried, published, () => false)).toThrow("2.0.0-rc.1");
  });

  it("only advances a legacy canary without commit metadata", () => {
    const published = registry();
    published.tags.set("canary", "0.1.1-canary.1");
    expect(publicationPlan(canary, published)).toEqual({ kind: "publish", upload: true, promote: true });
    published.tags.set("canary", "0.3.0-canary.1");
    expect(publicationPlan(canary, published)).toEqual({ kind: "publish", upload: true, promote: false });
  });

  it("advances a canary tag whose current version has a source commit", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.10", { commit, integrity: "older" });
    published.tags.set("canary", "0.2.0-canary.10");
    const later = verifiedRelease("0.2.0-canary.9", newerCommit);
    expect(publicationPlan(later, published)).toEqual({ kind: "publish", upload: true, promote: true });
  });

  it("rejects divergent source history", () => {
    const published = registry();
    published.tags.set("canary", "0.2.0-canary.10");
    published.versions.set("0.2.0-canary.10", { commit: newerCommit, integrity: "other" });
    expect(() => publicationPlan(canary, published, () => false)).toThrow("diverged");
  });

  it("rejects a retry whose recorded version differs from the published canary for that commit", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.12", { commit, integrity: "published" });
    expect(() => publicationPlan(canary, published)).toThrow("different canary version");
  });

  it("promotes an already uploaded version that does not yet own the channel tag", () => {
    const published = registry();
    published.versions.set(canary.version, { commit, integrity: canary.integrity });
    expect(publicationPlan(canary, published)).toEqual({ kind: "publish", upload: false, promote: true });
  });

  it("is a noop when the version is already on npm and already owns the tag", () => {
    const published = registry();
    published.versions.set(canary.version, { commit, integrity: canary.integrity });
    published.tags.set("canary", canary.version);
    expect(publicationPlan(canary, published)).toEqual({ kind: "publish", upload: false, promote: false });
  });

  it("rejects an existing version with a conflicting identity", () => {
    const published = registry();
    published.versions.set(canary.version, { commit, integrity: "sha512-other" });
    expect(() => publicationPlan(canary, published)).toThrow("does not match");
    published.versions.set(canary.version, { commit: newerCommit, integrity: canary.integrity });
    expect(() => publicationPlan(canary, published)).toThrow("does not match");
  });

  it("maps channel names onto npm dist-tags", () => {
    expect(distTagFor("canary")).toBe("canary");
    expect(distTagFor("stable")).toBe("latest");
  });
});

describe("promotion decision", () => {
  it("promotes a new release that takes its channel tag", () => {
    expect(planPublication(canary, registry(), isAncestor)).toEqual({
      kind: "publish",
      upload: true,
      promote: true,
    });
    expect(planPublication(stable, registry(), isAncestor)).toEqual({
      kind: "publish",
      upload: true,
      promote: true,
    });
  });

  it("does not promote an already-published canary that no longer owns the channel", () => {
    const descendantStable = registry();
    descendantStable.versions.set(canary.version, { commit, integrity: canary.integrity });
    descendantStable.versions.set("0.2.0", { commit: newerCommit, integrity: "stable" });
    const higherStable = registry();
    higherStable.versions.set(canary.version, { commit, integrity: canary.integrity });
    higherStable.versions.set("0.3.0", { integrity: "stable" });
    for (const published of [descendantStable, higherStable]) {
      expect(planPublication(canary, published, isAncestor)).toEqual({
        kind: "publish",
        upload: false,
        promote: false,
      });
    }
  });

  it("does not promote a canary that is superseded and absent from npm", () => {
    const published = registry();
    published.versions.set("0.2.0-canary.12", { commit: newerCommit, integrity: "newer" });
    expect(planPublication(canary, published, isAncestor)).toEqual({ kind: "superseded" });
  });

  it("does not promote a stable that already owns latest", () => {
    const published = registry();
    published.versions.set(stable.version, { commit, integrity: stable.integrity });
    published.tags.set("latest", stable.version);
    expect(planPublication(stable, published, isAncestor)).toEqual({
      kind: "publish",
      upload: false,
      promote: false,
    });
  });
});

describe("canary numbering policy", () => {
  it("refuses a planned base that does not advance the checked-out version", () => {
    expect(() => decision({ current: "0.2.0", plannedBase: "0.2.0" })).toThrow(
      "must advance the stable version"
    );
  });

  it("skips a planned base that is older than an already published canary", () => {
    const published = registry();
    published.versions.set("0.3.0-canary.0", { integrity: "published" });
    expect(decision({ registry: published })).toEqual(skips.base);
  });

  it("skips a planned base that is older than a reserved canary", () => {
    expect(decision({ reserved: ["0.3.0-canary.0"] })).toEqual(skips.base);
  });

  it("skips a stable release that already reaches the planned base", () => {
    const published = registry();
    published.versions.set("0.2.0", { integrity: "published" });
    expect(decision({ registry: published })).toEqual(skips.stable);
  });

  it("skips a later published stable instead of numbering against it", () => {
    const published = registry();
    published.versions.set("0.3.0", { integrity: "published" });
    expect(decision({ current: "0.2.0", plannedBase: "0.2.1", registry: published })).toEqual(skips.stable);
  });

  it("numbers after the policy accepts the base, counting reservations as taken", () => {
    const published = registry();
    published.versions.set("0.1.9", { integrity: "stable" });
    published.versions.set("0.2.0-canary.12", { integrity: "canary" });
    expect(decision({ registry: published, reserved: ["0.2.0-canary.13"] })).toEqual(cut("0.2.0-canary.14"));
  });

  it("increments only matching canary suffixes and skips larger bases", () => {
    const published = registry();
    for (const version of [
      "0.1.9",
      "0.2.0-canary.9",
      "0.2.0-canary.10",
      "0.2.0-canary.2",
      "0.2.0-canary.12",
    ]) {
      published.versions.set(version, { integrity: version });
    }
    expect(decision({ registry: published })).toEqual(cut("0.2.0-canary.13"));
    expect(decision({ current: "0.2.0", plannedBase: "0.3.0", reserved: ["0.2.0-canary.99"] })).toEqual(
      cut("0.3.0-canary.0")
    );
    expect(decision({ reserved: ["0.3.0-canary.0", "0.2.0-canary.4"] })).toEqual(skips.base);
  });

  it("does not round large canary counters", () => {
    expect(
      decision({ current: "0.9.0", plannedBase: "1.0.0", reserved: ["1.0.0-canary.9007199254740993"] })
    ).toEqual(cut("1.0.0-canary.9007199254740994"));
  });
});
