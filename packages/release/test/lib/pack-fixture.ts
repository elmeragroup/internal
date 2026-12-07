import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ReleaseIntent } from "../../src/intent.ts";

/**
 * Packs a minimal npm archive whose `package/package.json` carries `packageName`, the intent's
 * version, and its `elmeraRelease` source commit and channel: the packed identity the engine
 * verifies before recording or publishing an archive.
 */
export function packFixtureArchive(packageName: string, intent: ReleaseIntent): Uint8Array {
  const directory = mkdtempSync(join(tmpdir(), "elmera-release-pack-"));
  try {
    mkdirSync(join(directory, "package"));
    writeFileSync(
      join(directory, "package/package.json"),
      JSON.stringify({
        name: packageName,
        version: intent.version,
        elmeraRelease: { commit: intent.commit, channel: intent.channel },
      })
    );
    const archive = join(directory, "package.tgz");
    execFileSync("tar", ["-czf", archive, "-C", directory, "package"]);
    return new Uint8Array(readFileSync(archive));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
