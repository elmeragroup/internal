import type { ReactElement, ReactNode, RefObject } from 'react';

/**
 * Workspace-authored fixture for the object-of-components shape:
 * `export const Menu = { Root, Item }` is a module value with React component
 * members. The model describes it as an object whose component members are
 * components, and whose other members are ordinary properties, instead of
 * degrading the whole value to `any`.
 */

export interface MenuRootProps {
	/** Whether the menu starts open. */
	open?: boolean;
	children?: ReactNode;
}

export interface MenuItemProps {
	value: string;
	disabled?: boolean;
}

/** The root of the menu compound. */
function MenuRoot(props: MenuRootProps): ReactElement {
	return <div data-open={props.open}>{props.children}</div>;
}

function MenuItem({ value, disabled = false }: MenuItemProps): ReactElement {
	return <div data-disabled={disabled}>{value}</div>;
}

function helper(): number {
	return 1;
}

export const Menu = {
	Root: MenuRoot,
	Item: MenuItem,
};

/** Returns whether the nearest menu is open. */
function useMenu(): { open: boolean } {
	return { open: false };
}

/** A lookup keyed by `symbol`, which the model's index-signature slot cannot carry. */
type SymbolLookup = {
	[key: symbol]: string;
	size: number;
};

declare const symbolLookup: SymbolLookup;

/**
 * A component namespace that also carries a hook and plain values, as Base
 * UI's `Toast` carries `useToastManager`. The component member stays a
 * component; every other member is an ordinary property.
 */
export const Toast = {
	Root: MenuRoot,
	/** Default toast settings. */
	Defaults: { limit: 3 },
	Lookup: symbolLookup,
	useMenu,
};

/**
 * A module value with no component member keeps the upstream fallback, and
 * the capitalized `Lookup` candidate it rejects leaves no warning behind.
 */
export const plain = {
	Lookup: symbolLookup,
	count: helper(),
};

/**
 * A union at the export root is ordinary structure: only the export's own type
 * is the anonymous module value, so an arm keeps its members as resolved
 * functions instead of re-entering the object-of-components treatment.
 */
export const MenuUnion = Math.random() > 0.5 ? Menu : { Item: MenuItem };

/** A namespace whose `secret` member a `shouldInclude` callback can exclude. */
export const UI = {
	Root: MenuRoot,
	secret: symbolLookup,
};

declare const panelRef: RefObject<HTMLDivElement | null>;

/**
 * The same value under a capitalized and a lowercase member name: neither is a
 * component, so both are ordinary properties of the same type.
 */
export const Cased = {
	Root: MenuRoot,
	Ref: panelRef,
	ref: panelRef,
};

/** A namespace whose component is an object-literal method, not a property. */
export const MethodMenu = {
	Root(props: MenuRootProps): ReactElement {
		return <div data-open={props.open}>{props.children}</div>;
	},
};

const shape = {
	Root: MenuRoot,
	Lookup: symbolLookup,
};

/** A type-only export of a value's type is not the export's own value. */
export type Snapshot = typeof shape;

type SettingsShape = {
	density: number;
};

declare const settingsValue: SettingsShape;

/** The same named shape under a capitalized and a lowercase key. */
export const Configured = {
	Root: MenuRoot,
	Settings: settingsValue,
	settings: settingsValue,
};

declare const indexKey: string;

/** A namespace with a string index signature beside its members. */
export const Indexed = {
	Root: MenuRoot,
	flag: true,
	[indexKey]: 'other',
};

/** A 40-entry table: expanding it costs at least one compiler request per entry. */
type Table = {
	e0: { v: number };
	e1: { v: number };
	e2: { v: number };
	e3: { v: number };
	e4: { v: number };
	e5: { v: number };
	e6: { v: number };
	e7: { v: number };
	e8: { v: number };
	e9: { v: number };
	e10: { v: number };
	e11: { v: number };
	e12: { v: number };
	e13: { v: number };
	e14: { v: number };
	e15: { v: number };
	e16: { v: number };
	e17: { v: number };
	e18: { v: number };
	e19: { v: number };
	e20: { v: number };
	e21: { v: number };
	e22: { v: number };
	e23: { v: number };
	e24: { v: number };
	e25: { v: number };
	e26: { v: number };
	e27: { v: number };
	e28: { v: number };
	e29: { v: number };
	e30: { v: number };
	e31: { v: number };
	e32: { v: number };
	e33: { v: number };
	e34: { v: number };
	e35: { v: number };
	e36: { v: number };
	e37: { v: number };
	e38: { v: number };
	e39: { v: number };
};

declare const tableValue: Table;

/** A namespace beside a capitalized member that has no call signature. */
export const Budget = {
	Root: MenuRoot,
	Table: tableValue,
};

/** The same namespace with the table under a lowercase key. */
export const BudgetLower = {
	Root: MenuRoot,
	table: tableValue,
};

/** An ordinary value whose only member is an object-literal method. */
export const helpers = {
	helper(): number {
		return 1;
	},
};

declare function makeKit(): {
	new (): object;
	Root: typeof MenuRoot;
	flag: boolean;
};

/** A namespace value from a factory whose anonymous type is also constructible. */
export const Kit = makeKit();
