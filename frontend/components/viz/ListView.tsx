"use client";

import type { DisplayValue } from "@/lib/trace/types";
import { buildIdIndex, deref, isRecord, kindOf } from "@/lib/trace/display";
import { nodeLabel } from "@/lib/visualization/detect";
import { nodeSig, pointersAt, PointerTag, StructHeader, ViewProps } from "./common";

const MAX_NODES = 40;

/** Singly / doubly linked lists (any object with a `next` field). Cycles are drawn as a back-arrow. */
export default function ListView({ s, prevValue, ids }: ViewProps) {
  const nodes: Record<string, DisplayValue>[] = [];
  const seen = new Map<number, number>();
  let cycleTo: number | null = null;
  let cur: unknown = s.value;
  while (isRecord(cur) && nodes.length < MAX_NODES) {
    const node = deref(cur, ids);
    if (!isRecord(node) || kindOf(node)) break; // uninit / ref / ptr end the walk
    const id = typeof node.__id === "number" ? node.__id : null;
    if (id !== null && seen.has(id)) {
      cycleTo = seen.get(id)!;
      break;
    }
    if (id !== null) seen.set(id, nodes.length);
    nodes.push(node);
    cur = node.next;
  }
  const doubly = nodes.some((n) => "prev" in n);
  const prevIds = new Map<number, string>();
  if (prevValue !== undefined) {
    const idx = buildIdIndex(prevValue);
    idx.forEach((v, k) => prevIds.set(k, nodeSig(v)));
  }
  const truncated = isRecord(cur) && nodes.length >= MAX_NODES;

  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">{nodes.length}{truncated ? "+" : ""} node{nodes.length === 1 ? "" : "s"}{doubly ? " · doubly linked" : ""}</span>} />
      <div className="flex items-end flex-wrap justify-center gap-y-3 max-w-full">
        {nodes.map((n, i) => {
          const id = typeof n.__id === "number" ? n.__id : -1;
          const ptrs = pointersAt(s.pointers, id);
          const isNew = prevValue !== undefined && id >= 0 && !prevIds.has(id);
          const changed = !isNew && prevIds.has(id) && prevIds.get(id) !== nodeSig(n);
          return (
            <div key={id >= 0 ? id : i} className="flex items-end">
              <div className="flex flex-col items-center gap-1">
                <div className="flex flex-col-reverse items-center gap-0.5 min-h-[14px]">
                  {ptrs.map((p) => (
                    <PointerTag key={p.name} name={p.name} />
                  ))}
                </div>
                <div
                  className={`min-w-[2.75rem] h-11 px-2 rounded-lg border flex items-center justify-center font-mono font-semibold text-sm transition-all duration-300 ${
                    isNew ? "bg-emerald/10 border-emerald" : changed ? "bg-amber/15 border-amber" : ptrs.length ? "bg-indigo-soft border-indigo" : "bg-surface-2 border-indigo/40"
                  }`}
                  title={n.__class ? String(n.__class) : undefined}
                >
                  {nodeLabel(n)}
                </div>
              </div>
              <span className="text-ink-faint font-mono text-sm px-1 pb-3">{doubly ? "⇄" : "→"}</span>
            </div>
          );
        })}
        {cycleTo !== null ? (
          <span className="font-mono text-xs text-coral pb-3" title="The last node's next points back into the list">
            ↺ back to node #{cycleTo} ({nodeLabel(nodes[cycleTo])})
          </span>
        ) : truncated ? (
          <span className="font-mono text-xs text-ink-faint pb-3">…</span>
        ) : (
          <span className="font-mono text-xs text-ink-faint pb-3">null</span>
        )}
      </div>
    </div>
  );
}
