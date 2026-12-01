import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readJson } from "../src/json.ts";
import { changesetBaseBranch, plannedCanaryBase, readReleasePlan } from "../src/plan.ts";
import type { PlannedRelease } from "../src/plan.ts";
import {
  assertCanaryReleaseVersion,
  assertReleaseVersion,
  assertStableReleaseVersion,
} from "../src/version.ts";
import { commitBaseline, withGitWorkspace, workspaceTimeout } from "./lib/git-workspace.ts";
import type { WorkspaceHead } from "./lib/git-workspace.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const packageName = "@elmeragroup/internal";

function writeChangeset(workspace: string, id: string, name: string, bump: string): void {
  writeFileSync(join(workspace, ".changeset", `${id}.md`), `---\n"${name}": ${bump}\n---\n\nplan-test\n`);
}

function writeWorkspaceFixture(workspace: string): void {
  const rootManifest = readJson(
    join(repoRoot, "package.json"),
    Schema.Struct({ name: Schema.String, packageManager: Schema.String })
  );
  writeFileSync(
    join(workspace, "package.json"),
    `${JSON.stringify(
      {
        name: rootManifest.name,
        private: true,
        packageManager: rootManifest.packageManager,
      },
      null,
      2
    )}\n`
  );
  writeFileSync(join(workspace, "pnpm-workspace.yaml"), readFileSync(join(repoRoot, "pnpm-workspace.yaml")));
  for (const name of [
    "internal",
    "api-artifacts",
    "api-extractor",
    "oxlint-plugin",
    "oxlint-anti-slop",
    "oxlint-test-rules",
    "release",
  ]) {
    mkdirSync(join(workspace, "packages", name), { recursive: true });
    writeFileSync(
      join(workspace, "packages", name, "package.json"),
      readFileSync(join(repoRoot, "packages", name, "package.json"))
    );
  }
  const changesetConfig = readJson(
    join(repoRoot, ".changeset/config.json"),
    Schema.Record(Schema.String, Schema.Json)
  );
  mkdirSync(join(workspace, ".changeset"));
  writeFileSync(
    join(workspace, ".changeset/config.json"),
    `${JSON.stringify({ ...changesetConfig, changelog: false }, null, 2)}\n`
  );
  symlinkSync(join(repoRoot, "node_modules"), join(workspace, "node_modules"));
}

function writeFakeChangesets(workspace: string, bin: string): void {
  writeFileSync(join(workspace, "package.json"), `${JSON.stringify({ name: "plan-fixture" })}\n`);
  mkdirSync(join(workspace, "node_modules/@changesets/cli"), { recursive: true });
  writeFileSync(
    join(workspace, "node_modules/@changesets/cli/package.json"),
    `${JSON.stringify({ name: "@changesets/cli", version: "0.0.0" })}\n`
  );
  writeFileSync(join(workspace, "node_modules/@changesets/cli/bin.js"), bin);
}

function withPlannerWorkspace(run: (workspace: string) => void, head: WorkspaceHead = "branch"): void {
  withGitWorkspace("elmera-release-plan-", (workspace) => {
    writeWorkspaceFixture(workspace.path);
    commitBaseline(workspace, head);
    run(workspace.path);
  });
}

function plannedPublicReleases(workspace: string): PlannedRelease[] {
  return readReleasePlan(workspace).filter((release) => release.type !== "none");
}

function plannedVersion(releases: readonly PlannedRelease[]): string {
  expect(releases).toHaveLength(1);
  const release = releases[0];
  expect(release?.name).toBe(packageName);
  if (release?.newVersion === undefined) throw new Error("expected a planned release version");
  const version = assertReleaseVersion(release.newVersion);
  expect(() => assertCanaryReleaseVersion(version)).toThrow(/Canary publication requires/);
  return version;
}

describe("changesets umbrella release plan", () => {
  it(
    "plans only the umbrella release",
    () => {
      withPlannerWorkspace((workspace) => {
        writeChangeset(workspace, "patch-one", packageName, "patch");
        plannedVersion(plannedPublicReleases(workspace));
      });
    },
    workspaceTimeout
  );

  it.each([
    "@elmeragroup/api-extractor",
    "@elmeragroup/api-artifacts",
    "@elmeragroup/oxlint-plugin",
    "@elmeragroup/oxlint-plugin-anti-slop",
    "@elmeragroup/oxlint-test-rules",
    "@elmeragroup/release",
  ])(
    "does not release private changes to %s",
    (name) => {
      withPlannerWorkspace((workspace) => {
        writeChangeset(workspace, "private-patch", name, "patch");
        expect(plannedPublicReleases(workspace)).toEqual([]);
        writeChangeset(workspace, "public-patch", packageName, "patch");
        plannedVersion(plannedPublicReleases(workspace));
      });
    },
    workspaceTimeout
  );

  it(
    "plans one version for mixed patch and minor changesets",
    () => {
      withPlannerWorkspace((workspace) => {
        writeChangeset(workspace, "patch-internal", packageName, "patch");
        writeChangeset(workspace, "minor-internal", packageName, "minor");
        plannedVersion(plannedPublicReleases(workspace));
      });
    },
    workspaceTimeout
  );
});

describe("changeset planning failures", () => {
  it(
    "reports the Changesets stderr and keeps the original cause",
    () => {
      withGitWorkspace("elmera-release-plan-", (workspace) => {
        writeFakeChangesets(
          workspace.path,
          'process.stderr.write("changesets could not resolve the base branch\\n");\nprocess.exit(1);\n'
        );
        let caught: unknown;
        try {
          readReleasePlan(workspace.path);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        if (!(caught instanceof Error)) throw new Error("expected a thrown error");
        expect(caught.message).toContain("changesets could not resolve the base branch");
        expect(caught.cause).toBeInstanceOf(Error);
      });
    },
    workspaceTimeout
  );

  it(
    "rejects a planned public release without a new version",
    () => {
      withGitWorkspace("elmera-release-plan-", (workspace) => {
        const plan = { releases: [{ name: packageName, type: "minor", changesets: ["minor-internal"] }] };
        writeFakeChangesets(
          workspace.path,
          `require("node:fs").writeFileSync(process.argv[process.argv.indexOf("--output") + 1], ${JSON.stringify(JSON.stringify(plan))});\n`
        );
        expect(() =>
          Effect.runSync(plannedCanaryBase(assertStableReleaseVersion("0.2.9"), packageName, workspace.path))
        ).toThrow(`The release plan for ${packageName} has no newVersion`);
      });
    },
    workspaceTimeout
  );
});

describe("changeset planning credentials", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // The publish job's write token, the OIDC request pair npm exchanges for a publish token, and the
  // npm tokens. Planning reads only the checkout, so the Changesets child must see none of them.
  const publishCredentials = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "NODE_AUTH_TOKEN",
    "NPM_TOKEN",
  ];

  it(
    "runs Changesets without the publish job's credentials",
    () => {
      withGitWorkspace("elmera-release-plan-", (workspace) => {
        for (const name of publishCredentials) vi.stubEnv(name, "test-credential");
        // A variable the child needs nothing from, to show the environment still reaches it.
        vi.stubEnv("ELMERA_PLAN_TEST_KEPT", "kept");
        // The fake records the variable names it sees and writes an empty plan; the test judges them.
        writeFakeChangesets(
          workspace.path,
          [
            'const fs = require("node:fs");',
            'fs.writeFileSync("child-env.json", JSON.stringify(Object.keys(process.env)));',
            'fs.writeFileSync(process.argv[process.argv.indexOf("--output") + 1], JSON.stringify({ releases: [] }));',
            "",
          ].join("\n")
        );
        expect(readReleasePlan(workspace.path)).toEqual([]);
        const seen = readJson(join(workspace.path, "child-env.json"), Schema.Array(Schema.String));
        expect(seen).toContain("ELMERA_PLAN_TEST_KEPT");
        expect(seen.filter((name) => publishCredentials.includes(name))).toEqual([]);
        // The scrub copies the environment: later npm commands in this process still need the credentials.
        for (const name of publishCredentials) expect(process.env[name]).toBe("test-credential");
      });
    },
    workspaceTimeout
  );
});

describe("changeset base branch", () => {
  it(
    "rejects a local branch that is not a remote-tracking ref",
    () => {
      withGitWorkspace("elmera-release-plan-", (workspace) => {
        mkdirSync(join(workspace.path, ".changeset"));
        writeFileSync(
          join(workspace.path, ".changeset/config.json"),
          `${JSON.stringify({ baseBranch: "main" }, null, 2)}\n`
        );
        expect(() => changesetBaseBranch(workspace.path)).toThrow(
          "Changesets baseBranch must be a remote-tracking ref (origin/<branch>)"
        );
      });
    },
    workspaceTimeout
  );
});

describe("canary base planning in the publisher's checkout", () => {
  it(
    "reads the planned version from a detached single-commit checkout",
    () => {
      withPlannerWorkspace((workspace) => {
        expect(existsSync(join(workspace, ".git/refs/heads/main"))).toBe(false);
        writeChangeset(workspace, "minor-internal", packageName, "minor");
        const planned = plannedVersion(plannedPublicReleases(workspace));
        expect(
          Effect.runSync(plannedCanaryBase(assertStableReleaseVersion("0.0.1"), packageName, workspace))
        ).toBe(planned);
      }, "detached");
    },
    workspaceTimeout
  );

  it(
    "plans past a private workspace package without a version",
    () => {
      withPlannerWorkspace((workspace) => {
        const manifestPath = join(workspace, "packages/internal/package.json");
        const manifest = readJson(manifestPath, Schema.Record(Schema.String, Schema.Json));
        writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version: "0.4.2" }, null, 2)}\n`);
        // Changesets lists this dependent with `type: "none"` and, lacking a `version`, no `newVersion`.
        mkdirSync(join(workspace, "packages/docs"));
        writeFileSync(
          join(workspace, "packages/docs/package.json"),
          `${JSON.stringify({ name: "docs", private: true, dependencies: { [packageName]: "workspace:*" } })}\n`
        );
        writeChangeset(workspace, "minor-internal", packageName, "minor");
        expect(
          Effect.runSync(plannedCanaryBase(assertStableReleaseVersion("0.2.9"), packageName, workspace))
        ).toBe("0.5.0");
      }, "detached");
    },
    workspaceTimeout
  );

  it(
    "falls back to the next patch when no changeset is pending",
    () => {
      withPlannerWorkspace((workspace) => {
        expect(
          Effect.runSync(plannedCanaryBase(assertStableReleaseVersion("0.2.9"), packageName, workspace))
        ).toBe("0.2.10");
      }, "detached");
    },
    workspaceTimeout
  );

  it(
    "leaves no plan file behind in the workspace or the repository",
    () => {
      const before = readdirSync(repoRoot);
      withPlannerWorkspace((workspace) => {
        writeChangeset(workspace, "patch-one", packageName, "patch");
        expect(plannedPublicReleases(workspace)).toHaveLength(1);
        expect(readdirSync(join(workspace, ".artifacts"))).toEqual([]);
      }, "detached");
      expect(readdirSync(repoRoot)).toEqual(before);
    },
    workspaceTimeout
  );
});
