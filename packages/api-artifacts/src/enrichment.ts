import type { ExtractionResult, PropertyNode, SemanticType } from "@elmeragroup/api-extractor";

import { dedupeDocumentation, readPartPropFact, shortTypeOf } from "./checker.ts";
import type { ComponentApi, LibraryProject } from "./checker.ts";
import type { ApiArtifactDiagnostic, ApiPart, ApiProp, UndocumentedDependencyPropWarning } from "./model.ts";
import { compareUtf16CodeUnits } from "./ordering.ts";

function propertiesOf(type: SemanticType): readonly PropertyNode[] {
  switch (type.kind) {
    case "component":
      return type.props;
    case "object":
      return type.properties;
    case "intersection":
      return [...type.properties, ...type.types.flatMap(propertiesOf)];
    case "union":
      return type.types.flatMap(propertiesOf);
    default:
      return [];
  }
}

function selectedProps(
  result: ExtractionResult,
  rootName: string,
  partName: string
): { properties: readonly PropertyNode[]; ownerPath: readonly string[] } | undefined {
  let type = result.module.exports.find((entry) => entry.name === rootName)?.type;
  const ownerPath = [rootName];
  if (partName !== rootName) {
    const memberName = partName.slice(rootName.length + 1);
    type =
      type?.kind === "object" ? type.properties.find((entry) => entry.name === memberName)?.type : undefined;
    ownerPath.push("properties", memberName);
  }
  if (type === undefined) return undefined;
  if (type.kind === "function") {
    const parameter = type.callSignatures[0]?.parameters[0];
    if (parameter === undefined) return undefined;
    return {
      properties: propertiesOf(parameter.type),
      ownerPath: [...ownerPath, "callSignatures", "0", "parameters", parameter.name, "properties"],
    };
  }
  return { properties: propertiesOf(type), ownerPath: [...ownerPath, "props"] };
}

/** One part after enrichment, with the selected props it skipped for lack of a description. */
type EnrichedPart = {
  readonly part: ApiPart;
  readonly warnings: readonly UndocumentedDependencyPropWarning[];
};

function undocumentedDependencyProp(
  part: string,
  prop: string,
  packageName: string,
  filePath: string
): UndocumentedDependencyPropWarning {
  return {
    code: "undocumented-dependency-prop",
    message: `${part}.${prop}: ${packageName} declares the prop without a JSDoc description, so it has no row and stays in forwardedCount; redeclare it with JSDoc to publish it`,
    filePath,
    part,
    prop,
    packageName,
  };
}

/**
 * One occurrence per prop name, in first-seen order. `propertiesOf` repeats a prop for
 * each intersection member and union arm; a documented occurrence wins over an
 * undocumented one.
 */
function occurrencesByName(properties: readonly PropertyNode[]): ReadonlyMap<string, PropertyNode> {
  const occurrences = new Map<string, PropertyNode>();
  for (const property of properties) {
    const existing = occurrences.get(property.name);
    if (
      existing === undefined ||
      (dedupeDocumentation(existing.documentation?.description) === "" &&
        dedupeDocumentation(property.documentation?.description) !== "")
    )
      occurrences.set(property.name, property);
  }
  return occurrences;
}

function enrichPart(
  context: LibraryProject,
  component: ComponentApi,
  current: ApiPart,
  result: ExtractionResult,
  roots: readonly string[],
  packages: readonly string[],
  problems: string[]
): EnrichedPart {
  const unchanged = { part: current, warnings: [] };
  const root = roots.find((name) => current.name === name || current.name.startsWith(`${name}.`));
  const facts = component.partApis.find((part) => part.name === current.name);
  if (root === undefined || facts === undefined) return unchanged;
  const source = facts.source;
  // A published part always has its source, so one without is never enriched.
  // Forwarded values accept only dependency-declared props and are never enriched.
  if (source === null || source.origin === "forwarded") return unchanged;
  const selected = selectedProps(result, root, current.name);
  if (selected === undefined) return unchanged;
  const authored = new Set(current.props.map((prop) => prop.name));
  const additions: ApiProp[] = [];
  const warnings: UndocumentedDependencyPropWarning[] = [];
  for (const [name, occurrence] of occurrencesByName(selected.properties)) {
    if (authored.has(name)) continue;
    const propPath = [...selected.ownerPath, name];
    const provenance = result.provenance.find(
      (entry) =>
        entry.path.length === propPath.length &&
        entry.path.every((segment, index) => segment === propPath[index])
    );
    if (
      provenance?.synthesized === true ||
      provenance?.declarations.some((declaration) => declaration.owner?.kind === "project")
    )
      continue;
    const owners = [
      ...new Set(
        provenance?.declarations.flatMap((declaration) =>
          declaration.owner?.kind === "dependency" ? [declaration.owner.packageName] : []
        ) ?? []
      ),
    ];
    const packageName = owners.length === 1 ? owners[0] : undefined;
    if (packageName === undefined || !packages.includes(packageName)) continue;
    const fact = readPartPropFact(context, facts, name);
    if (fact === undefined) continue;
    const extracted = dedupeDocumentation(occurrence.documentation?.description);
    // Extraction can drop a description, such as when it merges a props union whose
    // first arm is undocumented. The checker's declarations then decide, but only when
    // the selected package declares every one of them: otherwise another package's
    // JSDoc would be published, or its silence or unprintable type reported, under
    // this package, so the prop is skipped as before.
    if (extracted === "" && fact.soleOwner !== packageName) continue;
    if (fact.type === null) {
      problems.push(`${current.name}.${name}: selected dependency prop has an unresolvable type`);
      continue;
    }
    const recovered = extracted === "";
    const description = recovered ? fact.description : extracted;
    if (description === "") {
      warnings.push(undocumentedDependencyProp(current.name, name, packageName, source.filePath));
      continue;
    }
    const addition: ApiProp = {
      name,
      origin: { packageName },
      type: fact.type,
      shortType: shortTypeOf(name, fact.type),
      // The implementation's destructuring default wins; a recovered description
      // brings the checker's `@default` with it.
      defaultValue:
        source.defaults.get(name) ??
        occurrence.documentation?.defaultValue ??
        (recovered ? fact.defaultValue : null),
      description,
      required: fact.required,
    };
    if (fact.values !== null) addition.values = fact.values;
    if (fact.requires !== null) addition.requires = fact.requires;
    additions.push(addition);
  }
  if (additions.length > current.forwardedCount) {
    problems.push(`${current.name}: selected props exceed forwarded prop count`);
    return unchanged;
  }
  return {
    part: {
      ...current,
      // The published order is a contract over the merged set, not each run:
      // authored and enriched props interleave by UTF-16 name order.
      props: [...current.props, ...additions].sort((left, right) =>
        compareUtf16CodeUnits(left.name, right.name)
      ),
      forwardedCount: current.forwardedCount - additions.length,
    },
    warnings: warnings.sort((left, right) => compareUtf16CodeUnits(left.prop, right.prop)),
  };
}

/**
 * Components after dependency enrichment, together with the diagnostics they produced: each
 * component's extraction warnings, then its `undocumented-dependency-prop` warnings in part walk
 * order and, within a part, in UTF-16 prop name order.
 */
export type EnrichedLibraryApi = {
  readonly components: readonly ComponentApi[];
  readonly diagnostics: readonly ApiArtifactDiagnostic[];
};

/**
 * Merges documented dependency props into parts that accept them. A part only gains
 * props whose provenance names exactly one selected `packages` entry, that the part
 * accepts, and whose type the checker can print. A prop the project authors or
 * synthesizes, or one from an unselected or ambiguous owner, is skipped silently. When
 * extraction carries no description, the checker's JSDoc for the accepted prop decides,
 * provided the selected package declares every declaration of it; a prop from a shared
 * declaration set is skipped silently, before its type is read. A selected prop with no
 * description in either
 * stays in `forwardedCount` and is reported once per part as an
 * `undocumented-dependency-prop` diagnostic, which the caller filters through
 * `allowedWarningCodes`. Problems that make the merged API wrong (any other unresolvable
 * selected prop, documented or not, or a forwarded count that cannot absorb the additions) are
 * recorded on `problems` and reported by the caller as an `ApiArtifactsError`.
 */
export function enrichComponents(
  context: LibraryProject,
  results: readonly ExtractionResult[],
  model: readonly ComponentApi[],
  packages: readonly string[],
  problems: string[]
): EnrichedLibraryApi {
  const diagnostics: ApiArtifactDiagnostic[] = [];
  const components = model.map((component, index) => {
    const result = results[index];
    // `results` and `model` are built from one request list, so a missing entry is a
    // generation defect rather than a project problem the user can fix.
    if (result === undefined) throw new Error(`Missing extraction for ${component.slug}`);
    diagnostics.push(...result.warnings.map((warning) => ({ component: component.slug, warning })));
    const parts = component.parts.map((part) =>
      enrichPart(context, component, part, result, component.exportNames, packages, problems)
    );
    for (const { warnings } of parts)
      diagnostics.push(...warnings.map((warning) => ({ component: component.slug, warning })));
    return { ...component, parts: parts.map(({ part }) => part) };
  });
  return { components, diagnostics };
}
