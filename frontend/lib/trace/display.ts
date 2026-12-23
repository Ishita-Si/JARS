import type { DisplayValue } from "./types";

/** Helpers for reading the display-value format described in ./types.ts. */

export const isMetaKey = (k: string) => k.startsWith("__");

export function isFunctionMarker(v: unknown): v is string {
  return typeof v === "string" && v.startsWith("\u0192 ");
}

export function isRecord(v: unknown): v is Record<string, DisplayValue> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function kindOf(v: unknown): string | null {
  return isRecord(v) && typeof v.__kind === "string" ? (v.__kind as string) : null;
}

export interface MapDisplay {
  __kind: "map";
  entries: [DisplayValue, DisplayValue][];
  __class?: string;
}
export interface SetDisplay {
  __kind: "set";
  items: DisplayValue[];
  __class?: string;
}

export const isMapDisplay = (v: unknown): v is MapDisplay => kindOf(v) === "map";
export const isSetDisplay = (v: unknown): v is SetDisplay => kindOf(v) === "set";
export const isRefDisplay = (v: unknown): v is { __kind: "ref"; id: number } => kindOf(v) === "ref";
export const isPtrDisplay = (v: unknown): v is { __kind: "ptr"; target: string; address?: string } => kindOf(v) === "ptr";

/** A plain object / struct / class instance (not one of the special __kind wrappers). */
export function isObjectDisplay(v: unknown): v is Record<string, DisplayValue> {
  return isRecord(v) && !kindOf(v);
}

/** User-visible fields of an object display (metadata stripped). */
export function fieldsOf(v: Record<string, DisplayValue>): [string, DisplayValue][] {
  return Object.entries(v).filter(([k]) => !isMetaKey(k));
}

/** Builds an id → object index over a snapshot so `{__kind:"ref"}` can be resolved. */
export function buildIdIndex(root: unknown, index = new Map<number, Record<string, DisplayValue>>(), depth = 0) {
  if (depth > 60) return index;
  if (Array.isArray(root)) {
    for (const x of root) buildIdIndex(x, index, depth + 1);
  } else if (isRecord(root)) {
    if (typeof root.__id === "number" && !index.has(root.__id)) index.set(root.__id, root);
    if (isMapDisplay(root)) for (const [k, v] of root.entries) { buildIdIndex(k, index, depth + 1); buildIdIndex(v, index, depth + 1); }
    else if (isSetDisplay(root)) for (const x of root.items) buildIdIndex(x, index, depth + 1);
    else for (const [k, v] of Object.entries(root)) if (!isMetaKey(k)) buildIdIndex(v, index, depth + 1);
  }
  return index;
}

/** Follows a `{__kind:"ref"}` to its target, if the index knows it. */
export function deref(v: unknown, index: Map<number, Record<string, DisplayValue>>): unknown {
  if (isRefDisplay(v)) return index.get(v.id) ?? v;
  return v;
}

/** Compact one-line rendering for inspectors, badges and messages. */
export function formatValue(v: unknown, depth = 0): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "string") return isFunctionMarker(v) ? v : JSON.stringify(v);
  if (typeof v === "number") return String(v);
  if (typeof v !== "object") return String(v);
  if (depth > 3) return "…";
  if (Array.isArray(v)) {
    const parts = v.slice(0, 20).map((x) => formatValue(x, depth + 1));
    return `[${parts.join(", ")}${v.length > 20 ? ", …" : ""}]`;
  }
  const kind = kindOf(v);
  if (kind === "map") {
    const m = v as unknown as MapDisplay;
    return `{${m.entries.slice(0, 12).map(([k, x]) => `${formatValue(k, depth + 1)}: ${formatValue(x, depth + 1)}`).join(", ")}${m.entries.length > 12 ? ", …" : ""}}`;
  }
  if (kind === "set") {
    const s = v as unknown as SetDisplay;
    return `{${s.items.slice(0, 16).map((x) => formatValue(x, depth + 1)).join(", ")}${s.items.length > 16 ? ", …" : ""}}`;
  }
  if (kind === "ref") return `↺#${(v as { id: number }).id}`;
  if (kind === "uninit") return "?";
  if (kind === "ptr") return `→${(v as { target: string }).target}`;
  const rec = v as Record<string, unknown>;
  const cls = typeof rec.__class === "string" ? `${rec.__class} ` : "";
  const fields = fieldsOf(rec);
  return `${cls}{${fields.slice(0, 8).map(([k, x]) => `${k}: ${formatValue(x, depth + 1)}`).join(", ")}${fields.length > 8 ? ", …" : ""}}`;
}
