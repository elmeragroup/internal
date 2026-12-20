import {
  chmod,
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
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

  it("keeps a value spelled `__proto__` as its own key of `requires`", async () => {
    // The compiler rejects `{ size: "__proto__" }` without `aria-label`, as it does for `"icon"`.
    const root = await fixture(`export type Props =
  | {
      /** Size of the button. */
      size: "__proto__";
      /** Name of an icon-only button. */
      "aria-label": string;
    }
  | {
      /** Size of the button. */
      size: "text";
      /** Name of an icon-only button. */
      "aria-label"?: string;
    };
export function Button(props: Props) { return props.size; }
export const Compound = { Root: Button };
`);
    const component = (await generateApiArtifacts(options(root))).components[0];
    const size = component?.parts[0]?.props.find((prop) => prop.name === "size");
    // Entries, not `toEqual`: an object literal's `__proto__` key sets the prototype instead.
    expect(Object.entries(size?.requires ?? {})).toEqual([["__proto__", [["aria-label"]]]]);
    expect(component?.text).toMatch(/"requires": \{\s*"__proto__": \[\s*\[\s*"aria-label"\s*\]\s*\]\s*\}/u);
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

  it.each([
    [
      "the native compiler binary is missing",
      (root: string) => {
        const missingBinary = path.join(root, "missing-tsrs-binary");
        vi.stubEnv("TSRS_BINARY", missingBinary);
        return Promise.resolve(["native tsrs binary", missingBinary]);
      },
    ],
    [
      // Output preflight reads the tsconfig's location before the compiler opens it.
      "the tsconfig cannot be resolved",
      async (root: string) => {
        const config = path.join(root, "tsconfig.json");
        await rm(config);
        await symlink("tsconfig.json", config);
        return ["Could not open TypeScript project", "[ELOOP]"];
      },
    ],
  ] as const)("rejects with the typed BackendError when %s", async (_label, prepare) => {
    const root = await fixture();
    const causes = await prepare(root);
    let failure: unknown;
    try {
      await generateApiArtifacts(options(root));
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ _tag: "BackendError", filePath: path.join(root, "tsconfig.json") });
    const serialized = JSON.stringify(failure);
    for (const cause of causes) expect(serialized).toContain(cause);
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

  /** A component of the default fixture named `slug`, writing to `outputFile`. */
  function component(slug: string, outputFile: string) {
    return { slug, entryFile: "button.ts", exportNames: ["Button"], outputFile };
  }

  it.each([
    [
      "an output reached through a symlinked parent, in a subdirectory neither has made yet",
      undefined,
      [component("button", "docs/new/api.json"), component("other", "mirror/new/api.json")],
      "the same file",
    ],
    [
      "the tsconfig reached through a symlink to the project root",
      undefined,
      [component("other", "alias/tsconfig.json")],
      "tsconfig cannot be an artifact output",
    ],
    [
      // Writing `generated/api.json` first would create the directory `later` points at.
      "an output reached through a symlink to a directory that does not exist yet",
      async (root: string) => {
        await symlink("generated", path.join(root, "later"));
      },
      [component("button", "generated/api.json"), component("other", "later/api.json")],
      "whose target does not exist",
    ],
    [
      "the file a symlinked tsconfig points at",
      async (root: string) => {
        await mkdir(path.join(root, "config"));
        await rename(path.join(root, "tsconfig.json"), path.join(root, "config/base.json"));
        await symlink("config/base.json", path.join(root, "tsconfig.json"));
      },
      [component("other", "config/base.json")],
      "tsconfig cannot be an artifact output",
    ],
    [
      // Writing the alias would replace the link while the tsconfig keeps resolving through it.
      "an output that is a symlink the tsconfig resolves through",
      async (root: string) => {
        await mkdir(path.join(root, "config"));
        await rename(path.join(root, "tsconfig.json"), path.join(root, "config/base.json"));
        await symlink("base.json", path.join(root, "config/alias.json"));
        await symlink("config/alias.json", path.join(root, "tsconfig.json"));
      },
      [component("other", "config/alias.json")],
      "is a symlink",
    ],
    [
      // Canonically equivalent: a precomposed é, and e followed by a combining acute accent.
      "two new outputs whose names are the same Unicode text in different normalization forms",
      undefined,
      [component("button", "docs/Caf\u00e9.json"), component("other", "docs/Cafe\u0301.json")],
      "the same file",
    ],
  ] as const)(
    "rejects %s in either mode before writing anything",
    async (_label, prepare, components, reason) => {
      const root = await fixture();
      await mkdir(path.join(root, "docs"));
      await symlink("docs", path.join(root, "mirror"));
      await symlink(".", path.join(root, "alias"));
      await prepare?.(root);
      const config = await readFile(path.join(root, "tsconfig.json"), "utf8");
      const entries = await readdir(root);
      for (const mode of ["check", "write"] as const) {
        let failure: unknown;
        try {
          await generateApiArtifacts({ ...options(root), components, mode });
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(ApiArtifactsError);
        expect(String(failure)).toContain(reason);
      }
      expect(await readFile(path.join(root, "tsconfig.json"), "utf8")).toBe(config);
      expect(await readdir(root)).toEqual(entries);
      expect(await readdir(path.join(root, "docs"))).toEqual([]);
    }
  );

  it("treats paths that differ only in letter case as one file exactly when the volume does", async () => {
    const root = await fixture();
    // `2026` has no letters, so its volume's case handling is read from an ancestor.
    await mkdir(path.join(root, "docs/2026"), { recursive: true });
    // The fixture's own volume decides: macOS volumes usually ignore case, Linux ones do not.
    const folds = await stat(path.join(root, "TSCONFIG.json")).then(
      () => true,
      () => false
    );
    const config = await readFile(path.join(root, "tsconfig.json"), "utf8");
    for (const outputs of [
      [component("button", "docs/api.json"), component("other", "DOCS/API.json")],
      [component("button", "docs/2026/api.json"), component("other", "docs/2026/API.json")],
      // Full case folding, as case-insensitive APFS applies it: `ß` folds to `ss`.
      [component("button", "docs/stra\u00dfe.json"), component("other", "docs/STRASSE.json")],
    ]) {
      const generation = generateApiArtifacts({ ...options(root), components: outputs });
      if (folds) {
        await expect(generation).rejects.toThrow("the same file");
      } else {
        for (const generated of (await generation).components) {
          expect(await readFile(generated.outputFile, "utf8")).toBe(generated.text);
        }
      }
    }
    if (folds) expect(await readdir(path.join(root, "docs"))).toEqual(["2026"]);
    // Case folding leaves the dotless `ı` its own letter, so every volume keeps `kır` and `kir` apart.
    await generateApiArtifacts({
      ...options(root),
      components: [component("button", "docs/k\u0131r.json"), component("other", "docs/kir.json")],
    });
    expect(await readdir(path.join(root, "docs"))).toEqual(
      expect.arrayContaining(["k\u0131r.json", "kir.json"])
    );
    // A spelling is the tsconfig exactly when the volume opens the tsconfig's file under it, as a
    // case-insensitive APFS volume does for the long s of `tſconfig.json`.
    const configFile = await stat(path.join(root, "tsconfig.json"));
    for (const spelling of ["TSCONFIG.json", "t\u017fconfig.json"]) {
      const aliases = await stat(path.join(root, spelling)).then(
        (entry) => entry.ino === configFile.ino,
        () => false
      );
      const generation = generateApiArtifacts({
        ...options(root),
        components: [component("other", spelling)],
      });
      if (aliases) await expect(generation).rejects.toThrow("tsconfig cannot be an artifact output");
      else expect((await generation).components).toHaveLength(1);
    }
    expect(await readFile(path.join(root, "tsconfig.json"), "utf8")).toBe(config);
  });

  it("writes into an existing directory it may search and write but not list", async () => {
    const root = await fixture();
    const docs = path.join(root, "docs");
    await mkdir(docs);
    await chmod(docs, 0o300);
    try {
      const generated = await generateApiArtifacts({
        ...options(root),
        components: [component("button", "docs/api.json")],
      });
      const [written] = generated.components;
      expect(await readFile(path.join(docs, "api.json"), "utf8")).toBe(written?.text);
    } finally {
      await chmod(docs, 0o700);
    }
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
