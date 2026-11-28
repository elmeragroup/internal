import type { BackendSymbolHandle, BackendWarningFact } from "../backend/contracts.ts";
import type { PropertyNode } from "../model.ts";
import { defaultExtractorOptions } from "../options.ts";
import type { ProvenanceEntry } from "../provenance.ts";
import { componentNode } from "./component.ts";
import type { ResolveSemanticType, ResolverContext } from "./contracts.ts";
import {
  declarationProvenance,
  isComponentCandidate,
  memberTypeOf,
  objectPropertyDeclaration,
  objectPropertyNode,
  propertyTypeNode,
  recordProvenance,
  resolveObjectProperty,
} from "./object-resolver.ts";
import type { ModuleValueDescriber } from "./object-resolver.ts";
import { componentPropSemanticPathFromProvenancePath, objectPropertySemanticPath } from "./semantic-paths.ts";

type Context = ResolverContext;

/**
 * One described member, with the provenance and warnings its resolution
 * produced. Both stay buffered until the object qualifies, so a rejected
 * object leaves no trace of members that never reach the model.
 */
type DescribedMember = {
  readonly property: PropertyNode;
  readonly isComponent: boolean;
  readonly provenance: readonly ProvenanceEntry[];
  readonly warnings: readonly BackendWarningFact[];
};

/**
 * Describes the members of `export const Toast = { Root, Provider,
 * useToastManager }`: a module value with at least one capitalized React
 * component member. Upstream degrades such a value to `any` because an
 * anonymous module value has no authored shape to anchor; here the members ARE
 * the shape, so the value becomes an object. A component member is described as
 * a component. Every other member, lowercase or capitalized but not a
 * component, is the ordinary object property `resolveObjectProperty` describes,
 * so no member is dropped and a member's type does not depend on the case of
 * its name. Returns `undefined` when no member is a component, which keeps the
 * upstream fallback for ordinary values.
 *
 * `resolveObjectNode` calls this only for the export's own anonymous value and
 * passes only the members its namespace policy admits, after
 * `shouldResolveObject` and `shouldInclude`. Recognition reads the resolved
 * return type's name, so a member cannot be classified without resolving it.
 * Each capitalized member with a call signature is therefore probed first with
 * the caller's callbacks suppressed and every effect discarded; any other
 * member can never be a component and skips the probe. Then each member is resolved once with
 * the caller's callbacks on its final path: a component at the namespace's own
 * depth, as before members other than components were kept, and any other
 * member as an ordinary property one level deeper. Provenance and warnings are
 * recorded only when the object qualifies.
 */
export const componentObjectNode: ModuleValueDescriber = (members, context, resolve) => {
  const named = members.map((symbol) => {
    const name = context.operations.symbolFacts(symbol).name;
    return {
      symbol,
      name,
      probedComponent:
        isComponentCandidate(symbol, context) && probesAsComponent(symbol, name, context, resolve),
    };
  });
  if (!named.some((member) => member.probedComponent)) return undefined;
  const described = named.map(({ symbol, name, probedComponent }) =>
    probedComponent
      ? componentMember(symbol, name, context, resolve)
      : ordinaryMember(symbol, context, resolve)
  );
  if (!described.some((member) => member.isComponent)) return undefined;
  for (const member of described) {
    context.warnings.push(...member.warnings);
    for (const entry of member.provenance) recordProvenance(context, entry);
  }
  return described.map((member) => member.property);
};

/** The context a capitalized member resolves in as a component candidate. */
function candidateContext(name: string, context: Context): Context {
  return {
    ...context,
    provenancePath: objectPropertySemanticPath(context.provenancePath, name),
    provenancePropertyContainer: "object",
    symbolStack: [...context.symbolStack, `property: ${name}`],
  };
}

/**
 * Whether a capitalized member resolves to a component, with the caller's
 * callbacks replaced by the defaults. The resolution and its effects are
 * discarded.
 */
function probesAsComponent(
  member: BackendSymbolHandle,
  name: string,
  context: Context,
  resolve: ResolveSemanticType
): boolean {
  const resolved = resolve(
    memberTypeOf(member, context.operations),
    propertyTypeNode(member, context),
    member,
    {
      ...candidateContext(name, context),
      options: {
        ...context.options,
        shouldInclude: undefined,
        shouldResolveObject: defaultExtractorOptions.shouldResolveObject,
      },
      warnings: [],
      provenance: [],
    }
  );
  return componentNode(resolved, name, []).type.kind === "component";
}

/**
 * Resolves a probed member as a component, with its props' provenance
 * re-anchored under it. When, with the caller's callbacks, it is not a
 * component after all, the same resolution is kept as an ordinary property, so
 * the callbacks never see the member resolved twice.
 */
function componentMember(
  member: BackendSymbolHandle,
  name: string,
  context: Context,
  resolve: ResolveSemanticType
): DescribedMember {
  const memberProvenance: ProvenanceEntry[] = [];
  const warnings: BackendWarningFact[] = [];
  const candidate = candidateContext(name, context);
  const resolved = resolve(
    memberTypeOf(member, context.operations),
    propertyTypeNode(member, context),
    member,
    {
      ...candidate,
      warnings,
      provenance: memberProvenance,
    }
  );
  const component = componentNode(resolved, name, []).type;
  if (component.kind !== "component") {
    const declared = objectPropertyDeclaration(member, candidate.provenancePath, context);
    return {
      property: objectPropertyNode(member, resolved, declared.optional, context),
      isComponent: false,
      provenance: [declared.provenance, ...memberProvenance],
      warnings,
    };
  }
  const info = context.operations.symbolFacts(member);
  const propNames = new Set(component.props.map((prop) => prop.name));
  const provenance: ProvenanceEntry[] = [
    { path: candidate.provenancePath, ...declarationProvenance(info, context) },
  ];
  for (const entry of memberProvenance) {
    const propPath = componentPropSemanticPathFromProvenancePath(
      entry.path,
      candidate.provenancePath,
      propNames
    );
    if (propPath !== undefined) provenance.push({ ...entry, path: propPath });
  }
  const property: PropertyNode = { name, type: component, optional: info.flags.includes("optional") };
  const docs = context.operations.documentationOfSymbol(member);
  if (docs !== undefined) Object.assign(property, { documentation: docs });
  return { property, isComponent: true, provenance, warnings };
}

/** Resolves a member through the ordinary object-property path, buffering its effects. */
function ordinaryMember(
  member: BackendSymbolHandle,
  context: Context,
  resolve: ResolveSemanticType
): DescribedMember {
  const provenance: ProvenanceEntry[] = [];
  const warnings: BackendWarningFact[] = [];
  const property = resolveObjectProperty(member, { ...context, provenance, warnings }, resolve);
  return { property, isComponent: false, provenance, warnings };
}
