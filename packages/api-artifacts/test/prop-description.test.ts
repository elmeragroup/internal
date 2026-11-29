import { describe, expect, it } from "vitest";

import { generateApiArtifacts } from "../src/index.ts";
import { artifactOptions as options, projectFixtures } from "./support/project-fixture.ts";

const fixture = projectFixtures({ prefix: "api-artifacts-description-", include: ["*.tsx"] });

/** Two dependency props types whose `id` carries each dependency's own JSDoc, as Base UI's do. */
const dependencyFiles = {
  "node_modules/fixture-dependency/package.json": JSON.stringify({
    name: "fixture-dependency",
    version: "1.0.0",
    types: "index.d.ts",
  }),
  "node_modules/fixture-dependency/index.d.ts": `export type ExternalProps = {
  /** The id of the component. */
  id?: string;
};
export type SecondExternalProps = {
  /** The id a second dependency documents. */
  id?: string;
};
export type VariantExternalProps = {
  /** The variant a dependency documents. */
  variant?: "solid" | "ghost";
};
`,
};

async function buttonProps(propsType: string) {
  const root = await fixture({
    ...dependencyFiles,
    "button-variants.tsx": `export type ButtonVariantProps = {
  /** The project's axis text. */
  variant?: "solid" | "ghost";
};
`,
    "button.tsx": `import type { ComponentProps } from "react";
import type { ExternalProps, SecondExternalProps, VariantExternalProps } from "fixture-dependency";
import type { ButtonVariantProps } from "./button-variants";

/** Redeclares \`id\` with no comment; the checker inherits ExternalProps' JSDoc through \`extends\`. */
interface NarrowProps extends ExternalProps {
  id: string;
}
type DocumentedProps = {
  /** Project id. */
  id: string;
};
type LinkedProps = {
  /** See {@link DocumentedProps}. */
  target: string;
  /** See {@link DocumentedProps | details}. */
  labelled: string;
};
type StackedProps = {
  /** Obsolete label. */
  /** Current. */
  label: string;
};
type TagOnlyProps = ExternalProps & {
  /** Obsolete. */
  /** @deprecated */
  id: string;
};

export type Props = ${propsType};
export function Button(_props: Props) { return null; }
`,
  });
  const result = await generateApiArtifacts(
    options(root, [
      {
        slug: "button",
        entryFile: "button.tsx",
        exportNames: ["Button"],
        outputFile: "docs/button/api.json",
      },
    ])
  );
  return result.components[0]?.parts[0]?.props.map(({ name, origin, description }) => ({
    name,
    origin,
    description,
  }));
}

describe("declared prop descriptions", () => {
  it("publishes only the project's JSDoc when it redeclares a documented inherited prop", async () => {
    const props = await buttonProps(`ComponentProps<"button"> & ExternalProps & {
  /** Fuse's own label text. */
  "aria-label": string;
  /** The id the page trigger pushes. */
  id: string;
} & {
  /** The Root's stack holds it. */
  id: string;
}`);
    expect(props).toEqual([
      { name: "aria-label", origin: "declared", description: "Fuse's own label text." },
      // Several project declarations still join, in declaration order, without the inherited text.
      {
        name: "id",
        origin: "declared",
        description: "The id the page trigger pushes. The Root's stack holds it.",
      },
    ]);
  });

  it("falls back to the inherited JSDoc when the project's redeclaration documents nothing", async () => {
    const props = await buttonProps(`ComponentProps<"button"> & ExternalProps & {
  id: string;
}`);
    expect(props).toEqual([{ name: "id", origin: "declared", description: "The id of the component." }]);
  });

  it.each([
    ["beside the dependency declaration", "ExternalProps & NarrowProps & DocumentedProps"],
    ["with only project declarations", "NarrowProps & DocumentedProps"],
  ])(
    "ignores JSDoc a project redeclaration inherits through extends, %s",
    async (_declarations, propsType) => {
      expect(await buttonProps(propsType)).toEqual([
        { name: "id", origin: "declared", description: "Project id." },
      ]);
    }
  );

  it("falls back to every declaration's JSDoc, inherited included, when no project declaration has its own", async () => {
    // SecondExternalProps' JSDoc, then the JSDoc NarrowProps' undocumented \`id\` inherits from ExternalProps.
    expect(await buttonProps("SecondExternalProps & NarrowProps")).toEqual([
      {
        name: "id",
        origin: "declared",
        description: "The id a second dependency documents. The id of the component.",
      },
    ]);
  });

  it("renders inline links as the checker does: the label when given, else the target name", async () => {
    expect(await buttonProps("LinkedProps")).toEqual([
      { name: "labelled", origin: "declared", description: "See details." },
      { name: "target", origin: "declared", description: "See DocumentedProps." },
    ]);
  });

  it.each([
    ["a later block replaces an earlier one", "StackedProps", "label", "Current."],
    // The tag-only last block documents nothing, so the inherited JSDoc describes the row.
    ["a tag-only later block falls back", "TagOnlyProps", "id", "The id of the component."],
  ])("reads only the last JSDoc block of a declaration: %s", async (_case, propsType, name, description) => {
    expect(await buttonProps(propsType)).toEqual([{ name, origin: "declared", description }]);
  });

  it("keeps every declaration's JSDoc on a recipe axis that intersects a documented dependency member", async () => {
    expect(await buttonProps("VariantExternalProps & ButtonVariantProps")).toEqual([
      {
        name: "variant",
        origin: "recipe-axis",
        description: "The variant a dependency documents. The project's axis text.",
      },
    ]);
  });
});
