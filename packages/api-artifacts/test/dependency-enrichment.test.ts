import path from "node:path";
import { describe, expect, it } from "vitest";

import { generateApiArtifacts } from "../src/index.ts";
import { artifactOptions as options, projectFixtures } from "./support/project-fixture.ts";

const fixture = projectFixtures({
  prefix: "api-artifacts-enrichment-",
  include: ["src/**/*.ts", "src/**/*.tsx"],
});

/**
 * A selected dependency shaped like Base UI 1.9.0's `ToggleGroupProps`: `disabled` has a
 * description, `orientation` only a `@default` tag.
 */
const dependencyFiles = {
  "node_modules/fixture-dependency/package.json": JSON.stringify({
    name: "fixture-dependency",
    version: "1.0.0",
    types: "index.d.ts",
  }),
  "node_modules/fixture-dependency/index.d.ts": `export type ToggleGroupProps = {
  /** Whether the group ignores interaction. */
  disabled?: boolean;
  /**
   * @default 'horizontal'
   */
  orientation?: "horizontal" | "vertical";
};
`,
};

const toggleGroupFile = "src/toggle-group.tsx";

const toggleGroup = {
  slug: "toggle-group",
  entryFile: toggleGroupFile,
  exportNames: ["ToggleGroup"],
  outputFile: "docs/toggle-group/api.json",
};

/** `ToggleGroup.Root` accepts the dependency's props through an intersection. */
const toggleGroupSource = `import type { ReactNode } from "react";
import type { ToggleGroupProps } from "fixture-dependency";

export type RootProps = ToggleGroupProps & {
  /** Toggles in the group. */
  children?: ReactNode;
};

function Root(props: RootProps): ReactNode {
  return props.children;
}

export const ToggleGroup = { Root };
`;

describe("dependency props without a JSDoc description (issue #43)", () => {
  it("fails generation with the undocumented prop when its code is not allowed", async () => {
    const root = await fixture({ ...dependencyFiles, [toggleGroupFile]: toggleGroupSource });
    await expect(
      generateApiArtifacts({ ...options(root, [toggleGroup]), includeExternalTypes: ["fixture-dependency"] })
    ).rejects.toMatchObject({
      _tag: "ApiArtifactsError",
      problems: [
        expect.stringMatching(
          /^toggle-group: undocumented-dependency-prop: ToggleGroup\.Root\.orientation: fixture-dependency /u
        ),
      ],
    });
  });

  it("keeps the undocumented prop forwarded and returns one diagnostic when its code is allowed", async () => {
    const root = await fixture({ ...dependencyFiles, [toggleGroupFile]: toggleGroupSource });
    const result = await generateApiArtifacts({
      ...options(root, [toggleGroup]),
      includeExternalTypes: ["fixture-dependency"],
      allowedWarningCodes: ["undocumented-dependency-prop"],
    });
    const part = result.components[0]?.parts[0];
    expect(part?.name).toBe("ToggleGroup.Root");
    // `disabled` gains a row; `orientation` gets none and stays one of the forwarded props.
    expect(part?.props.map((prop) => [prop.name, prop.origin])).toEqual([
      ["children", "declared"],
      ["disabled", { packageName: "fixture-dependency" }],
    ]);
    expect(part?.forwardedCount).toBe(1);
    const [diagnostic, ...others] = result.diagnostics;
    expect(others).toEqual([]);
    const { message, ...fields } = diagnostic?.warning ?? { message: "" };
    expect({ component: diagnostic?.component, ...fields }).toEqual({
      component: "toggle-group",
      code: "undocumented-dependency-prop",
      // The authored implementation module, where a redeclaration with JSDoc belongs.
      filePath: path.join(root, toggleGroupFile),
      part: "ToggleGroup.Root",
      prop: "orientation",
      packageName: "fixture-dependency",
    });
    expect(message).toMatch(/^ToggleGroup\.Root\.orientation: fixture-dependency /u);
  });
});

describe("dependency props a component reads through a union or from two packages (issue #43)", () => {
  it("publishes a prop that only the second arm of a props union documents", async () => {
    const root = await fixture({
      ...dependencyFiles,
      "node_modules/fixture-dependency/arms.d.ts": `export type Plain = { size?: "sm" | "lg" };
export type Described = {
  /**
   * How large the control renders.
   * @default "lg"
   */
  size?: "sm" | "lg";
};
`,
      [toggleGroupFile]: `import type { ReactNode } from "react";
import type { Described, Plain } from "fixture-dependency/arms";

/** The undocumented arm comes first, so the merged component prop has no description. */
export type RootProps = Plain | Described;

function Root(props: RootProps): ReactNode {
  return props.size;
}

export const ToggleGroup = { Root };
`,
    });
    const result = await generateApiArtifacts({
      ...options(root, [toggleGroup]),
      includeExternalTypes: ["fixture-dependency"],
    });
    expect(result.diagnostics).toEqual([]);
    expect(
      result.components[0]?.parts[0]?.props.map((prop) => [prop.name, prop.description, prop.defaultValue])
    ).toEqual([["size", "How large the control renders.", '"lg"']]);
  });

  it("lists the props a selected prop's value needs, from the arms of the accepted props union", async () => {
    // The compiler rejects `{ size: "icon" }` without `aria-label`, so the row says `icon` needs it,
    // as it does for the same union declared in the project.
    const root = await fixture({
      ...dependencyFiles,
      "node_modules/fixture-dependency/button.d.ts": `export type ButtonProps =
  | {
      /** Size of the button. */
      size: "icon";
      /** Name of an icon-only button. */
      "aria-label": string;
    }
  | {
      /** Size of the button. */
      size: "text";
      /** Name of an icon-only button. */
      "aria-label"?: string;
    };
`,
      "src/button.ts": `import type { ButtonProps } from "fixture-dependency/button";

export function Button(props: ButtonProps): string {
  return props.size;
}
`,
    });
    const result = await generateApiArtifacts({
      ...options(root, [
        { slug: "button", entryFile: "src/button.ts", exportNames: ["Button"], outputFile: "docs/api.json" },
      ]),
      includeExternalTypes: ["fixture-dependency"],
    });
    const props = new Map(result.components[0]?.parts[0]?.props.map((prop) => [prop.name, prop]));
    expect(props.get("size")).toMatchObject({
      origin: { packageName: "fixture-dependency" },
      values: ["icon", "text"],
      requires: { icon: [["aria-label"]] },
    });
    expect(props.get("aria-label")).toMatchObject({ origin: { packageName: "fixture-dependency" } });
    expect(props.get("aria-label")).not.toHaveProperty("requires");
  });

  it("does not blame the selected package for a prop that an unselected package also declares", async () => {
    const root = await fixture({
      ...dependencyFiles,
      "node_modules/other-dependency/package.json": JSON.stringify({
        name: "other-dependency",
        version: "1.0.0",
        types: "index.d.ts",
      }),
      "node_modules/other-dependency/index.d.ts": `export type OtherProps = {
  /** Lays the control out in a row or a column. */
  orientation?: "horizontal" | "vertical";
};
`,
      [toggleGroupFile]: `import type { ReactNode } from "react";
import type { ToggleGroupProps } from "fixture-dependency";
import type { OtherProps } from "other-dependency";

export type RootProps = ToggleGroupProps & OtherProps & {
  /** Toggles in the group. */
  children?: ReactNode;
};

function Root(props: RootProps): ReactNode {
  return props.children;
}

export const ToggleGroup = { Root };
`,
    });
    const result = await generateApiArtifacts({
      ...options(root, [toggleGroup]),
      includeExternalTypes: ["fixture-dependency"],
      allowedWarningCodes: ["undocumented-dependency-prop"],
    });
    // Two packages declare `orientation`, so it has no single selected owner:
    // it is neither published under fixture-dependency nor reported against it.
    const part = result.components[0]?.parts[0];
    expect(part?.props.map((prop) => prop.name)).toEqual(["children", "disabled"]);
    expect(result.diagnostics).toEqual([]);
  });
  it("skips an undocumented prop whose unselected co-declaration has an unresolvable type", async () => {
    const root = await fixture({
      ...dependencyFiles,
      "node_modules/fixture-dependency/value.d.ts": `export type ValueProps = { value?: string };
`,
      "node_modules/other-dependency/package.json": JSON.stringify({
        name: "other-dependency",
        version: "1.0.0",
        types: "index.d.ts",
      }),
      "node_modules/other-dependency/index.d.ts": `export type OtherProps = { value?: MissingType };
`,
      [toggleGroupFile]: `import type { ReactNode } from "react";
import type { ValueProps } from "fixture-dependency/value";
import type { OtherProps } from "other-dependency";

export type RootProps = ValueProps & OtherProps & {
  /** Toggles in the group. */
  children?: ReactNode;
};

function Root(props: RootProps): ReactNode {
  return props.children;
}

export const ToggleGroup = { Root };
`,
    });
    const result = await generateApiArtifacts({
      ...options(root, [toggleGroup]),
      includeExternalTypes: ["fixture-dependency"],
    });
    // Two packages declare `value`, so the selected one cannot be blamed for its
    // missing description or the other's unprintable type: it is skipped.
    expect(result.diagnostics).toEqual([]);
    expect(result.components[0]?.parts[0]?.props.map((prop) => prop.name)).toEqual(["children"]);
  });
});

describe("component namespaces with members that are not components (issue #43)", () => {
  it("enriches the component parts of a namespace that also carries a hook", async () => {
    const root = await fixture({
      ...dependencyFiles,
      "src/toast.tsx": `import type { ReactNode } from "react";
import type { ToggleGroupProps } from "fixture-dependency";

export type ProviderProps = Pick<ToggleGroupProps, "disabled"> & {
  /** Toasts and the app around them. */
  children?: ReactNode;
};

function Provider(props: ProviderProps): ReactNode {
  return props.children;
}

/** Reads the nearest toast manager. */
function useToastManager(): { count: number } {
  return { count: 0 };
}

export const Toast = { Provider, useToastManager };
`,
    });
    const result = await generateApiArtifacts({
      ...options(root, [
        {
          slug: "toast",
          entryFile: "src/toast.tsx",
          exportNames: ["Toast"],
          outputFile: "docs/toast/api.json",
        },
      ]),
      includeExternalTypes: ["fixture-dependency"],
    });
    // The hook no longer turns `Toast` into `any`: nothing falls back, and
    // `Toast.Provider` gains the dependency's documented prop.
    expect(result.diagnostics).toEqual([]);
    const provider = result.components[0]?.parts.find((part) => part.name === "Toast.Provider");
    expect(provider?.props.map((prop) => [prop.name, prop.origin])).toEqual([
      ["children", "declared"],
      ["disabled", { packageName: "fixture-dependency" }],
    ]);
    expect(provider?.forwardedCount).toBe(0);
  });
});
