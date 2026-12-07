import * as Effect from "effect/Effect";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { checkReleasePr } from "../src/engine.ts";
import { resolveReleasePackage } from "../src/files.ts";
import { commitBaseline, withGitWorkspaceAsync, workspaceTimeout } from "./lib/git-workspace.ts";

function writeStableCheckout(
  root: string,
  version: string,
  baseBranch = "origin/main",
  name = "@acme/app",
  directory = "packages/app"
): void {
  const packageDirectory = join(root, directory);
  mkdirSync(packageDirectory, { recursive: true });
  mkdirSync(join(root, ".changeset"), { recursive: true });
  writeFileSync(join(packageDirectory, "package.json"), `${JSON.stringify({ name, version }, null, 2)}\n`);
  writeFileSync(join(packageDirectory, "CHANGELOG.md"), `# changelog\n\n## ${version}\n`);
  writeFileSync(join(root, ".changeset/config.json"), `${JSON.stringify({ baseBranch }, null, 2)}\n`);
  writeFileSync(join(root, ".changeset/README.md"), "ignored\n");
}

describe("checkReleasePr", () => {
  it(
    "reads the previous version from the remote-tracking manifest",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeStableCheckout(workspace.path, "0.1.9");
        commitBaseline(workspace);
        writeStableCheckout(workspace.path, "0.2.0");
        const pkg = resolveReleasePackage(workspace.path, join(workspace.path, "packages/app"), "@acme/app");
        await Effect.runPromise(checkReleasePr(pkg));
      });
    },
    workspaceTimeout
  );

  it(
    "fails when pending changesets remain",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeStableCheckout(workspace.path, "0.1.9");
        commitBaseline(workspace);
        writeStableCheckout(workspace.path, "0.2.0");
        writeFileSync(join(workspace.path, ".changeset/pending.md"), "pending\n");
        const pkg = resolveReleasePackage(workspace.path, join(workspace.path, "packages/app"), "@acme/app");
        await expect(Effect.runPromise(checkReleasePr(pkg))).rejects.toThrow(
          "did not consume all changesets"
        );
      });
    },
    workspaceTimeout
  );

  it(
    "fails when Changesets names a local branch",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeStableCheckout(workspace.path, "0.1.9", "main");
        commitBaseline(workspace);
        const pkg = resolveReleasePackage(workspace.path, join(workspace.path, "packages/app"), "@acme/app");
        await expect(Effect.runPromise(checkReleasePr(pkg))).rejects.toThrow(
          "Changesets baseBranch must be a remote-tracking ref (origin/<branch>)"
        );
      });
    },
    workspaceTimeout
  );

  it(
    "fails a single package the release PR leaves unchanged",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeStableCheckout(workspace.path, "0.1.9");
        commitBaseline(workspace);
        const pkg = resolveReleasePackage(workspace.path, join(workspace.path, "packages/app"), "@acme/app");
        await expect(Effect.runPromise(checkReleasePr(pkg))).rejects.toThrow("Stable version must increase");
        await expect(Effect.runPromise(checkReleasePr([pkg]))).rejects.toThrow(
          "Stable version must increase"
        );
      });
    },
    workspaceTimeout
  );
});

/** `@acme/app` and `@acme/app-effect` in one checkout, committed at 0.1.9 and 0.3.0. */
function writeTwoPackages(root: string, app: string, appEffect: string): void {
  writeStableCheckout(root, app);
  writeStableCheckout(root, appEffect, "origin/main", "@acme/app-effect", "packages/app-effect");
}

function twoPackages(root: string) {
  return [
    resolveReleasePackage(root, join(root, "packages/app"), "@acme/app"),
    resolveReleasePackage(root, join(root, "packages/app-effect"), "@acme/app-effect"),
  ] as const;
}

describe("checkReleasePr over several packages", () => {
  it(
    "passes a release PR that bumps one package and leaves its sibling alone",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeTwoPackages(workspace.path, "0.1.9", "0.3.0");
        commitBaseline(workspace);
        writeStableCheckout(workspace.path, "0.2.0");
        // The sibling's changelog lacks a heading for its unchanged version; it is not read.
        writeFileSync(join(workspace.path, "packages/app-effect/CHANGELOG.md"), "# changelog\n");
        await Effect.runPromise(checkReleasePr(twoPackages(workspace.path)));
      });
    },
    workspaceTimeout
  );

  it(
    "fails a release PR that bumps none of the packages",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeTwoPackages(workspace.path, "0.1.9", "0.3.0");
        commitBaseline(workspace);
        await expect(Effect.runPromise(checkReleasePr(twoPackages(workspace.path)))).rejects.toThrow(
          "Release PR bumps none of @acme/app, @acme/app-effect"
        );
      });
    },
    workspaceTimeout
  );

  it(
    "fails a release PR that lowers a package's version",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeTwoPackages(workspace.path, "0.1.9", "0.3.0");
        commitBaseline(workspace);
        writeTwoPackages(workspace.path, "0.2.0", "0.2.9");
        await expect(Effect.runPromise(checkReleasePr(twoPackages(workspace.path)))).rejects.toThrow(
          "Stable version of @acme/app-effect must not decrease (0.3.0 to 0.2.9)"
        );
      });
    },
    workspaceTimeout
  );

  it(
    "fails while changesets remain, and when a bumped package's changelog lacks its version",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeTwoPackages(workspace.path, "0.1.9", "0.3.0");
        commitBaseline(workspace);
        writeTwoPackages(workspace.path, "0.2.0", "0.3.1");
        writeFileSync(join(workspace.path, ".changeset/pending.md"), "pending\n");
        const packages = twoPackages(workspace.path);
        await expect(Effect.runPromise(checkReleasePr(packages))).rejects.toThrow(
          "did not consume all changesets"
        );
        rmSync(join(workspace.path, ".changeset/pending.md"));
        writeFileSync(join(workspace.path, "packages/app-effect/CHANGELOG.md"), "# changelog\n\n## 0.3.0\n");
        await expect(Effect.runPromise(checkReleasePr(packages))).rejects.toThrow(
          "Stable version is missing from the changelog"
        );
      });
    },
    workspaceTimeout
  );

  it(
    "refuses an empty list, a repeated package, and packages from two checkouts",
    async () => {
      await withGitWorkspaceAsync("elmera-release-check-pr-", async (workspace) => {
        writeTwoPackages(workspace.path, "0.1.9", "0.3.0");
        commitBaseline(workspace);
        const [app, appEffect] = twoPackages(workspace.path);
        await expect(Effect.runPromise(checkReleasePr([]))).rejects.toThrow(
          "checkReleasePr needs at least one package"
        );
        await expect(Effect.runPromise(checkReleasePr([app, app]))).rejects.toThrow(
          "checkReleasePr lists @acme/app twice"
        );
        await expect(
          Effect.runPromise(
            checkReleasePr([app, { ...appEffect, checkoutRoot: join(workspace.path, "packages") }])
          )
        ).rejects.toThrow("checkReleasePr packages must share one checkout root");
      });
    },
    workspaceTimeout
  );
});
