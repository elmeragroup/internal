import * as Effect from "effect/Effect";

import type { ReleaseError } from "../../src/errors.ts";
import { decodeRecordTag } from "../../src/record-tag.ts";
import type { RecordTag } from "../../src/record-tag.ts";
import type { ReleaseStore, SavedRelease } from "../../src/store.ts";
import type { FakeRelease } from "./fake-github.ts";
import { commit } from "./release-fixtures.ts";

/** The package whose records the store suites read and write. */
export const fuse = "@acme/fuse";

/** The bytes of a recorded archive. */
export const archive = new Uint8Array([4, 5, 6]);

/** The tag refs a legacy `v0.2.0` record needs: its tag at the release commit. */
export const refs = { "v0.2.0": commit };

/** A schema-1 body as engines before scoped records wrote it, without the owner marker. */
export function unmarkedBody(version: string, target: string = commit): string {
  const channel = version.includes("-canary.") ? "canary" : "stable";
  return `{"schema":1,"channel":"${channel}","version":"${version}","commit":"${target}"}`;
}

/** A draft GitHub release `id` on `tag`, with `fields` replacing its defaults. */
export function release(id: number, tag: string, fields: Partial<FakeRelease> = {}): FakeRelease {
  return { id, tag_name: tag, name: null, body: "", draft: true, assets: [], ...fields };
}

/** A legacy stable `v0.2.0` record of `fuse`, titled as the store has always titled records. */
export function legacyStable(fields: Partial<FakeRelease> = {}): FakeRelease {
  return release(1, "v0.2.0", { name: `${fuse} 0.2.0`, body: unmarkedBody("0.2.0"), ...fields });
}

/** The record tag `text` names. */
export function tag(text: string): RecordTag {
  const parsed = decodeRecordTag(text);
  if (parsed === undefined) throw new Error(`${text} is not a record tag`);
  return parsed;
}

/** Runs a store operation, rejecting with its `ReleaseError`. */
export function run<A>(effect: Effect.Effect<A, ReleaseError>): Promise<A> {
  return Effect.runPromise(effect);
}

/** The record `store` finds under `text`; throws when there is none. */
export async function found(store: ReleaseStore, text: string): Promise<SavedRelease> {
  const saved = await run(store.findByTag(tag(text)));
  if (saved === undefined) throw new Error(`No saved release for ${text}`);
  return saved;
}

/** The requests in `requests` that may change GitHub: everything but a `GET`. */
export function mutations(requests: readonly string[]): string[] {
  return requests.filter((request) => !request.startsWith("GET "));
}
