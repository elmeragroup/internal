import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";

import { fakeGitHub, starterArchive, uploadedArchive } from "./lib/fake-github.ts";
import type { FakeRelease } from "./lib/fake-github.ts";
import { archive, found, fuse, legacyStable, mutations, refs, run, tag } from "./lib/store-fixtures.ts";

const patchRequest = "PATCH https://api.github.com/repos/acme/repo/releases/1";

function isListing(request: string): boolean {
  return request.startsWith("GET https://api.github.com/repos/acme/repo/releases?");
}

function isPatch(request: string): boolean {
  return request === patchRequest;
}

/** A draft `v0.2.0` record of `fuse` holding its uploaded archive. */
function uploadedDraft(): FakeRelease {
  return legacyStable({ assets: [uploadedArchive(2, archive)] });
}

describe("the status GitHub reports for a record", () => {
  it.each<[string, Partial<FakeRelease>, ((request: string) => boolean) | undefined, string]>([
    ["draft: false", { draft: false }, undefined, "completed"],
    ["draft: true", { draft: true }, undefined, "draft"],
    [
      "no draft field and a starter archive, and its release read by id reports draft: true",
      { draft: true, assets: [starterArchive(2)] },
      isListing,
      "draft",
    ],
  ])("reads a record listed with %s", async (_listed, fields, omitDraft, status) => {
    const github = fakeGitHub({ releases: [legacyStable(fields)], refs, omitDraft });
    expect((await found(github.store(fuse), "v0.2.0")).status).toBe(status);
  });

  it("fails a lookup, naming the tag, when no answer reports whether the record is a draft", async () => {
    const github = fakeGitHub({ releases: [uploadedDraft()], refs, omitDraft: () => true });
    const error = await Effect.runPromise(Effect.flip(github.store(fuse).findByTag(tag("v0.2.0"))));
    expect(error).toMatchObject({
      _tag: "ReleaseError",
      message: "GitHub does not report whether release record v0.2.0 is a draft; retry the recorded release",
    });
    expect(mutations(github.requests)).toEqual([]);
  });
});

describe("completing a release record", () => {
  it("refuses to publish a record whose archive was never uploaded", async () => {
    const github = fakeGitHub({ releases: [uploadedDraft()], refs });
    const store = github.store(fuse);
    const saved = await found(store, "v0.2.0");
    await expect(run(store.complete({ ...saved, asset: { state: "missing" } }))).rejects.toThrow(
      "without its verified archive"
    );
    await run(store.complete(saved));
    expect(github.release("v0.2.0")?.draft).toBe(false);
  });

  it.each([
    ["reports draft: false", undefined],
    ["leaves out draft, so the store reads the release again", isPatch],
  ] as const)("keeps a completion whose answer %s, without listing again", async (_answer, omitDraft) => {
    let listings = 0;
    const github = fakeGitHub({
      releases: [uploadedDraft()],
      refs,
      omitDraft,
      // A confirmed completion must not depend on a second listing, so any second listing fails.
      intercept: (request, serve) => {
        if (isListing(request)) listings += 1;
        return listings > 1 ? Promise.resolve(new Response("", { status: 502 })) : serve();
      },
    });
    const store = github.store(fuse);
    const saved = await found(store, "v0.2.0");
    expect(saved.status).toBe("draft");
    await run(store.complete(saved));
    expect(mutations(github.requests)).toEqual([patchRequest]);
    expect(await found(store, "v0.2.0")).toEqual({ ...saved, status: "completed" });
  });

  it("drops its cached record when GitHub's completion answer cannot be decoded", async () => {
    const github = fakeGitHub({
      releases: [uploadedDraft()],
      refs,
      // GitHub publishes the release, but its answer is not a release.
      intercept: async (request, serve) => {
        const answer = await serve();
        return isPatch(request) ? Response.json({ id: "1" }) : answer;
      },
    });
    const store = github.store(fuse);
    await expect(run(store.complete(await found(store, "v0.2.0")))).rejects.toThrow(
      "GitHub release is invalid"
    );
    // The next lookup lists GitHub again and sees the published release, not the cached draft.
    expect((await found(store, "v0.2.0")).status).toBe("completed");
    expect(github.requests.filter(isListing)).toHaveLength(2);
  });

  it("fails a completion that GitHub still reports as a draft when read again", async () => {
    const github = fakeGitHub({
      releases: [uploadedDraft()],
      refs,
      omitDraft: isPatch,
      answerPatch: (patched) => {
        patched.draft = true;
        return patched;
      },
    });
    const store = github.store(fuse);
    await expect(run(store.complete(await found(store, "v0.2.0")))).rejects.toThrow(
      "GitHub does not report release record v0.2.0 as published after completing it; retry the recorded release"
    );
  });

  it("fails a completion whose release was retagged, naming both tags", async () => {
    const github = fakeGitHub({
      releases: [uploadedDraft()],
      refs,
      answerPatch: (patched) => {
        patched.tag_name = "retired/v0.2.0";
        return patched;
      },
    });
    const store = github.store(fuse);
    await expect(run(store.complete(await found(store, "v0.2.0")))).rejects.toThrow(
      "Release record v0.2.0 is now GitHub release 1 tagged retired/v0.2.0; it was completed but is not reported as released"
    );
    // The stale entry is dropped: the next lookup lists GitHub again and no longer finds v0.2.0.
    await expect(run(store.findByTag(tag("v0.2.0")))).resolves.toBeUndefined();
  });

  it("fails a completion whose published release no longer holds the verified archive", async () => {
    const github = fakeGitHub({
      releases: [uploadedDraft()],
      refs,
      answerPatch: (patched) => {
        patched.assets = [];
        return patched;
      },
    });
    const store = github.store(fuse);
    await expect(run(store.complete(await found(store, "v0.2.0")))).rejects.toThrow(
      "GitHub reports release record v0.2.0 as published without its verified archive (asset 2)"
    );
  });
});
