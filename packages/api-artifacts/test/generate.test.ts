import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiArtifactsDriftError, ApiArtifactsError, generateApiArtifacts } from "../src/index.ts";
import type { ApiArtifactDiagnostic } from "../src/index.ts";

const roots: string[] = [];
const documentedComponent = `export type Props = {
  /** Label shown on the button. */
  label: string;
};
export function Button({ label }: Props) { return label; }
export const Compound = { Root: Button };
`;
async function fixture(
  source = `"use client";
export type Props = {
  /** Label shown on the button. */
  label: string;
  /** Whether interaction is disabled. */
  disabled?: boolean;
};
export function Button({ label, disabled = false }: Props) { return label; }
export const Compound = { Root: Button };
`
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "api-artifacts-"));
  roots.push(root);
  await writeFile(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, types: [], module: "ESNext", moduleResolution: "Bundler" },
      include: ["*.ts"],
    })
  );
  await writeFile(path.join(root, "button.ts"), source);
  return root;
}
function options(projectRoot: string) {
  return {
    projectRoot,
    tsconfigPath: "tsconfig.json",
    components: [
      {
        slug: "button",
        entryFile: "button.ts",
        exportNames: ["Button", "Compound"],
        outputFile: "docs/button/api.json",
      },
    ],
  };
}
/** The part and prop of each `undocumented-dependency-prop` diagnostic, in returned order. */
function undocumentedProps(diagnostics: readonly ApiArtifactDiagnostic[]): readonly (readonly string[])[] {
  return diagnostics.flatMap(({ warning }) =>
    warning.code === "undocumented-dependency-prop" ? [[warning.part, warning.prop]] : []
  );
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("generateApiArtifacts", () => {
  it("writes standalone and compound parts with defaults, documentation, and source status", async () => {
    const root = await fixture();
    const result = await generateApiArtifacts(options(root));
    const component = result.components[0];
    expect(component?.parts.map((part) => part.name)).toEqual(["Button", "Compound.Root"]);
    expect(component?.parts[0]).toMatchObject({ rsc: "client", sourcePath: "button.ts", forwardedCount: 0 });
    expect(component?.parts[0]?.props).toEqual([
      {
        name: "disabled",
        origin: "declared",
        type: "boolean | undefined",
        shortType: null,
        defaultValue: "false",
        description: "Whether interaction is disabled.",
        required: false,
      },
      {
        name: "label",
        origin: "declared",
        type: "string",
        shortType: null,
        defaultValue: null,
        description: "Label shown on the button.",
        required: true,
      },
    ]);
    expect(await readFile(path.join(root, "docs/button/api.json"), "utf8")).toBe(component?.text);
  });

  it("lists the string literals a finite union accepts, through aliases and recipe axes", async () => {
    const root = await fixture(`import type { ButtonVariantProps } from "./button-variants";
type IconSize = "icon" | "icon-sm";
type LabelSize = "sm" | "md" | "icon";
export type Props = ButtonVariantProps & {
  /** Size of the button. */
  size?: IconSize | LabelSize | null;
  /** Whether interaction is disabled. */
  disabled?: boolean;
  /** Width as a keyword or a CSS length. */
  width?: "auto" | number;
  /** The one supported alignment. */
  align?: "start";
};
export function Button(props: Props) { return String(props.size); }
export const Compound = { Root: Button };
`);
    await writeFile(
      path.join(root, "button-variants.ts"),
      `export type ButtonVariantProps = { variant?: "default" | "outline" | "ghost" };\n`
    );
    const component = (await generateApiArtifacts(options(root))).components[0];
    const props = new Map(component?.parts[0]?.props.map((prop) => [prop.name, prop]));
    // TypeScript 7 orders a union's string literals by value, whatever the source order.
    expect(props.get("size")?.values).toEqual(["icon", "icon-sm", "md", "sm"]);
    expect(props.get("variant")).toMatchObject({
      origin: "recipe-axis",
      values: ["default", "ghost", "outline"],
    });
    expect(props.get("disabled")).not.toHaveProperty("values");
    expect(props.get("width")).not.toHaveProperty("values");
    expect(props.get("align")).not.toHaveProperty("values");
    // A props type that is no union gives no value anything to require.
    expect(props.get("size")).not.toHaveProperty("requires");
    // The returned parts are the objects the writer serialized, so their key order is the file's.
    expect(Object.keys(props.get("size") ?? {})).toEqual([
      "name",
      "origin",
      "type",
      "shortType",
      "defaultValue",
      "description",
      "required",
      "values",
    ]);
    expect(component?.text).toContain('"values": [\n');
  });

  it("lists the props a value needs, from the arms of a props union", async () => {
    const root = await fixture(`type Shared = {
  /** Label shown on the button. */
  label: string;
};
type IconProps = Shared & {
  /** Size of the button. */
  size: "icon" | "icon-sm";
  /** Name of an icon-only button. */
  "aria-label": string;
};
type LabelProps = Shared & {
  /** Size of the button. */
  size?: "sm" | "md";
  /** Name of an icon-only button. */
  "aria-label"?: string;
};
export type Props = IconProps | LabelProps;
export function Button(props: Props) { return props.label; }
export const Compound = { Root: Button };
`);
    const props = new Map(
      (await generateApiArtifacts(options(root))).components[0]?.parts[0]?.props.map((prop) => [
        prop.name,
        prop,
      ])
    );
    expect(props.get("size")).toMatchObject({
      values: ["icon", "icon-sm", "md", "sm"],
      requires: { icon: [["aria-label"]], "icon-sm": [["aria-label"]] },
    });
    // `label` is required in every arm, so no value needs it; `aria-label` has no literal values.
    expect(props.get("aria-label")).not.toHaveProperty("requires");
    expect(props.get("label")).not.toHaveProperty("requires");
  });

  it("keeps each arm that admits a value as an alternative, minimal sets only", async () => {
    // Shaped like Carousel's naming (`aria-label` or `aria-labelledby`) and SkeletonReveal's
    // content (`loading` or `data`): every value is admitted by more than one arm.
    const root = await fixture(`type Named =
  | {
      /** Name of the region. */
      "aria-label": string;
      /** Id of the element that names the region. */
      "aria-labelledby"?: string;
    }
  | {
      /** Name of the region. */
      "aria-label"?: string;
      /** Id of the element that names the region. */
      "aria-labelledby": string;
    };
type Content =
  | {
      /** Whether the content is loading. */
      loading: boolean;
      /** Rows to reveal. */
      data?: undefined;
      /** How the content appears. */
      reveal?: "fade" | "none";
    }
  | {
      /** Whether the content is loading. */
      loading?: undefined;
      /** Rows to reveal. */
      data: readonly string[];
      /** How the content appears. */
      reveal?: "fade" | "none";
    }
  | {
      /** Whether the content is loading. */
      loading: boolean;
      /** Rows to reveal. */
      data: readonly string[];
      /** How the content appears. */
      reveal?: "fade" | "none";
    };
export type Props = Named & {
  /** Direction of the slides. */
  orientation?: "horizontal" | "vertical";
} & Content;
export function Button(props: Props) { return String(props.orientation); }
export const Compound = { Root: Button };
`);
    const props = new Map(
      (await generateApiArtifacts(options(root))).components[0]?.parts[0]?.props.map((prop) => [
        prop.name,
        prop,
      ])
    );
    // Each value passes with either set; the arm needing both `loading` and `data` is no minimal
    // alternative, and no set appears twice although the arms multiply.
    const either = [
      ["aria-label", "data"],
      ["aria-label", "loading"],
      ["aria-labelledby", "data"],
      ["aria-labelledby", "loading"],
    ];
    expect(props.get("orientation")?.requires).toEqual({ horizontal: either, vertical: either });
    expect(props.get("reveal")?.requires).toEqual({ fade: either, none: either });
  });

  it("names TypeScript's default library `typescript` wherever the compiler installed it", async () => {
    // tsrs installs its default library inside a per-platform package, such as
    // `@tsrs/linux-x64-gnu`, so an artifact naming that package would differ by the machine that
    // generated it.
    const root = await fixture(`export type Props = Intl.NumberFormatOptions & {
  /** Label shown on the button. */
  label: string;
};
export function Button({ label }: Props) { return label; }
export const Compound = { Root: Button };
`);
    const component = (await generateApiArtifacts(options(root))).components[0];
    const part = component?.parts[0];
    expect(part?.forwardedFrom).toEqual(["typescript"]);
    expect(part?.forwardedCount).toBeGreaterThan(0);
    expect(component?.text).not.toMatch(/@tsrs|@typescript\//u);
  });

  it("rejects with the typed BackendError when the native compiler binary is missing", async () => {
    const root = await fixture();
    const missingBinary = path.join(root, "missing-tsrs-binary");
    vi.stubEnv("TSRS_BINARY", missingBinary);
    let failure: unknown;
    try {
      await generateApiArtifacts(options(root));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ _tag: "BackendError", filePath: path.join(root, "tsconfig.json") });
    const serialized = JSON.stringify(failure);
    expect(serialized).toContain("native tsrs binary");
    expect(serialized).toContain(missingBinary);
  });

  it("checks without writing and preserves mtimes on unchanged generation", async () => {
    const root = await fixture();
    const input = options(root);
    const file = path.join(root, "docs/button/api.json");
    await expect(generateApiArtifacts({ ...input, mode: "check" })).rejects.toBeInstanceOf(
      ApiArtifactsDriftError
    );
    await expect(stat(path.dirname(file))).rejects.toMatchObject({ code: "ENOENT" });
    await generateApiArtifacts(input);
    const before = await stat(file);
    expect((await generateApiArtifacts(input)).components[0]?.changed).toBe(false);
    expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
    await generateApiArtifacts({ ...input, mode: "check" });
    await writeFile(file, "stale\n");
    await expect(generateApiArtifacts({ ...input, mode: "check" })).rejects.toBeInstanceOf(
      ApiArtifactsDriftError
    );
    expect(await readFile(file, "utf8")).toBe("stale\n");
  });

  it("validates all components before changing existing artifacts", async () => {
    const root = await fixture();
    const input = options(root);
    await generateApiArtifacts(input);
    const file = path.join(root, "docs/button/api.json");
    await writeFile(file, "keep me\n");
    await writeFile(
      path.join(root, "bad.ts"),
      "export function Bad(props: { undocumented: string }) { return props.undocumented; }"
    );
    await expect(
      generateApiArtifacts({
        ...input,
        components: [
          ...input.components,
          { slug: "bad", entryFile: "bad.ts", exportNames: ["Bad"], outputFile: "docs/bad/api.json" },
        ],
      })
    ).rejects.toBeInstanceOf(ApiArtifactsError);
    expect(await readFile(file, "utf8")).toBe("keep me\n");
  });

  it("rejects duplicate identities and output paths before extraction", async () => {
    const root = await fixture();
    const input = options(root);
    await expect(
      generateApiArtifacts({ ...input, components: [...input.components, ...input.components] })
    ).rejects.toThrow("duplicate component slug");
    await expect(
      generateApiArtifacts({
        ...input,
        components: [
          ...input.components,
          {
            slug: "other",
            entryFile: "button.ts",
            exportNames: ["Button"],
            outputFile: "docs/button/../button/api.json",
          },
        ],
      })
    ).rejects.toThrow("Duplicate or non-JSON output");
  });

  it("reports missing exports and supports server functions without props", async () => {
    const root = await fixture("export function Server() { return null; }");
    await expect(generateApiArtifacts(options(root))).rejects.toThrow('does not export "Button"');
    const result = await generateApiArtifacts({
      ...options(root),
      components: [
        { slug: "server", entryFile: "button.ts", exportNames: ["Server"], outputFile: "server.json" },
      ],
    });
    expect(result.components[0]?.parts[0]).toMatchObject({ name: "Server", rsc: "server", props: [] });
  });

  it("does not let artifact output overwrite the project configuration", async () => {
    const root = await fixture();
    const original = await readFile(path.join(root, "tsconfig.json"), "utf8");
    await expect(
      generateApiArtifacts({
        ...options(root),
        components: [
          { slug: "button", entryFile: "button.ts", exportNames: ["Button"], outputFile: "tsconfig.json" },
        ],
      })
    ).rejects.toThrow("tsconfig cannot be an artifact output");
    expect(await readFile(path.join(root, "tsconfig.json"), "utf8")).toBe(original);
  });

  it("selects only documented props from the named dependency", async () => {
    const root = await fixture(`import type { ExternalProps } from "fixture-dependency";
export type Props = ExternalProps & {
/** Local label. */
label: string;
};
export function Button(props: Props) { return props.label; }
export const Compound = { Root: Button };
`);
    const dependency = path.join(root, "node_modules/fixture-dependency");
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "fixture-dependency", version: "1.0.0", types: "index.d.ts" })
    );
    await writeFile(
      path.join(dependency, "index.d.ts"),
      `export type ExternalProps = {
/** External description.
 * @default false
 */
external?: boolean;
/** External placement. */
side?: "top" | "bottom";
undocumented?: string;
};`
    );
    await expect(
      generateApiArtifacts({ ...options(root), includeExternalTypes: ["fixture-dependency"] })
    ).rejects.toThrow("unsupported-type-fallback");
    const result = await generateApiArtifacts({
      ...options(root),
      includeExternalTypes: ["fixture-dependency"],
      allowedWarningCodes: ["unsupported-type-fallback", "undocumented-dependency-prop"],
    });
    expect(result.diagnostics.some(({ warning }) => warning.code === "unsupported-type-fallback")).toBe(true);
    expect(result.components[0]?.parts[0]?.props.map((prop) => prop.name)).toEqual([
      "external",
      "label",
      "side",
    ]);
    expect(result.components[0]?.parts[0]?.props[0]).toMatchObject({
      origin: { packageName: "fixture-dependency" },
      description: "External description.",
      defaultValue: "false",
      required: false,
    });
    expect(result.components[0]?.parts[0]?.props[2]).toMatchObject({
      origin: { packageName: "fixture-dependency" },
      values: ["bottom", "top"],
    });
    expect(result.components[0]?.parts[0]?.forwardedCount).toBe(1);
    // `Button` is a plain function here, so its parameter's intersection lists
    // `undocumented` twice; the part still reports it once.
    expect(undocumentedProps(result.diagnostics)).toEqual([["Button", "undocumented"]]);
  });

  it("reports an undocumented prop once across union arms and keeps a documented arm's row", async () => {
    const root = await fixture(`import type { Described, Plain } from "fixture-dependency";
export type Props = (Plain | Described) & {
/** Local label. */
label: string;
};
export function Button(props: Props) { return props.label; }
`);
    const dependency = path.join(root, "node_modules/fixture-dependency");
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "fixture-dependency", version: "1.0.0", types: "index.d.ts" })
    );
    await writeFile(
      path.join(dependency, "index.d.ts"),
      `export type Plain = { size?: string; note?: string };
export type Described = {
/** Documented size. */
size?: string;
note?: string;
};`
    );
    const result = await generateApiArtifacts({
      ...options(root),
      components: [
        {
          slug: "button",
          entryFile: "button.ts",
          exportNames: ["Button"],
          outputFile: "docs/button/api.json",
        },
      ],
      includeExternalTypes: ["fixture-dependency"],
      allowedWarningCodes: ["undocumented-dependency-prop"],
    });
    const part = result.components[0]?.parts[0];
    // `size` is undocumented in the first arm and documented in the second: the
    // documented declaration gives the row, so only `note` is reported.
    expect(part?.props.map((prop) => [prop.name, prop.description])).toEqual([
      ["label", "Local label."],
      ["size", "Documented size."],
    ]);
    expect(part?.forwardedCount).toBe(1);
    expect(undocumentedProps(result.diagnostics)).toEqual([["Button", "note"]]);
  });

  it.each([
    ["documented", "/** External description. */\n"],
    ["undocumented", ""],
  ])(
    "fails with the typed error when a %s selected dependency prop has an unresolvable type",
    async (_, doc) => {
      const root = await fixture(`import type { ExternalProps } from "fixture-dependency";
export type Props = ExternalProps & {
/** Local label. */
label: string;
};
export function Button(props: Props) { return props.label; }
`);
      const dependency = path.join(root, "node_modules/fixture-dependency");
      await mkdir(dependency, { recursive: true });
      await writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "fixture-dependency", version: "1.0.0", types: "index.d.ts" })
      );
      await writeFile(
        path.join(dependency, "index.d.ts"),
        `export type ExternalProps = {
${doc}external?: MissingType;
};`
      );
      const generation = generateApiArtifacts({
        ...options(root),
        components: [
          {
            slug: "button",
            entryFile: "button.ts",
            exportNames: ["Button"],
            outputFile: "docs/button/api.json",
          },
        ],
        includeExternalTypes: ["fixture-dependency"],
      });
      await expect(generation).rejects.toBeInstanceOf(ApiArtifactsError);
      await expect(generation).rejects.toMatchObject({
        _tag: "ApiArtifactsError",
        problems: ["Button.external: selected dependency prop has an unresolvable type"],
      });
    }
  );

  it("classifies a client module when a trailing comment follows the directive", async () => {
    const root = await fixture(`"use client"; // comment
${documentedComponent}`);
    const result = await generateApiArtifacts(options(root));
    expect(result.components[0]?.parts[0]).toMatchObject({ rsc: "client", sourcePath: "button.ts" });
  });

  it("classifies a client module when an export follows the directive on the same line", async () => {
    const root = await fixture(`"use client"; ${documentedComponent}`);
    const result = await generateApiArtifacts(options(root));
    expect(result.components[0]?.parts[0]).toMatchObject({ rsc: "client", sourcePath: "button.ts" });
  });

  it("classifies a comment-shaped string as server rather than a client directive", async () => {
    const root = await fixture(`"use /* comment */client";
${documentedComponent}`);
    const result = await generateApiArtifacts(options(root));
    expect(result.components[0]?.parts[0]).toMatchObject({ rsc: "server", sourcePath: "button.ts" });
  });
});
