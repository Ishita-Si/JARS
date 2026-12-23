"use client";

import type { ReactNode } from "react";
import type { DisplayValue, TraceStep } from "@/lib/trace/types";
import { buildIdIndex, formatValue, isRecord } from "@/lib/trace/display";
import type { Pointer, Structure } from "@/lib/visualization/detect";

export interface ViewProps {
  s: Structure;
  step: TraceStep;
  prev: TraceStep | null;
  /** Value of the same variable path in the previous step (for change highlights). */
  prevValue: DisplayValue | undefined;
  /** id → object index over the whole current scope (resolves `{__kind:"ref"}`). */
  ids: Map<number, Record<string, DisplayValue>>;
  /** Cells referenced in this step's message, e.g. arr[j] in "arr[j] > arr[j+1]". */
  touched: Set<number> | undefined;
}

export const POINTER_COLORS = ["#8f6bff", "#4fd6e8", "#f2b544", "#35d399", "#f2555f", "#a578ff"];

export function pointerColor(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return POINTER_COLORS[h % POINTER_COLORS.length];
}

export function PointerTag({ name }: { name: string }) {
  const c = pointerColor(name);
  return (
    <span className="font-mono text-[0.58rem] font-bold px-1.5 py-0.5 rounded whitespace-nowrap leading-none" style={{ color: c, background: `${c}22` }}>
      {name}
    </span>
  );
}

export function pointersAt(ptrs: Pointer[], target: number | string): Pointer[] {
  return ptrs.filter((p) => p.target === target || String(p.target) === String(target));
}

const KIND_LABEL: Record<string, string> = {
  "linked-list": "linked list",
  tree: "binary tree",
  "nary-tree": "tree",
  graph: "graph",
  grid: "2-D array",
  heap: "heap",
  stack: "stack",
  queue: "queue",
  "union-find": "union-find",
  "segment-tree": "segment tree",
  fenwick: "Fenwick tree",
  array: "array",
  string: "string",
  hashmap: "hash map",
  set: "set",
  object: "object",
};

export function StructHeader({ s, extra }: { s: Structure; extra?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 flex-wrap justify-center">
      <span className="font-mono text-[0.72rem] text-ink font-semibold">{s.name}</span>
      <span className="font-mono text-[0.6rem] uppercase tracking-wider text-ink-faint">{s.typeName ?? KIND_LABEL[s.kind]}</span>
      {extra}
    </div>
  );
}

export function cellText(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v.startsWith("ƒ ") ? "ƒ" : v;
  if (typeof v === "number" || typeof v === "boolean" || v === null) return String(v);
  return formatValue(v);
}

export function idsOf(scope: Record<string, DisplayValue>) {
  const ids = new Map<number, Record<string, DisplayValue>>();
  for (const v of Object.values(scope)) buildIdIndex(v, ids);
  return ids;
}

/** Shallow signature of a node's primitive fields, for "did this node change" checks. */
export function nodeSig(v: unknown): string {
  if (!isRecord(v)) return String(v);
  return Object.entries(v)
    .filter(([k, x]) => !k.startsWith("__") && (x === null || typeof x !== "object"))
    .map(([k, x]) => `${k}=${String(x)}`)
    .join("|");
}

export function resolvePath(scope: Record<string, DisplayValue>, key: string): DisplayValue | undefined {
  const parts = key.split(".");
  let cur: unknown = scope[parts[0]];
  for (const p of parts.slice(1)) {
    if (!isRecord(cur)) return undefined;
    cur = cur[p];
  }
  return cur;
}
