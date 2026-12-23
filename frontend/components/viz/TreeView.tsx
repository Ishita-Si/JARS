"use client";

import type { DisplayValue } from "@/lib/trace/types";
import { buildIdIndex, deref, isRecord, kindOf } from "@/lib/trace/display";
import { naryChildren, nodeLabel, segmentTreeRoot } from "@/lib/visualization/detect";
import { cellText, nodeSig, pointerColor, pointersAt, StructHeader, ViewProps } from "./common";

interface LNode {
  key: string;
  label: string;
  id: number | null;
  edge?: string;
  children: (LNode | null)[];
  x: number;
  y: number;
  extra?: string;
  raw?: Record<string, DisplayValue>;
}

const MAX_NODES = 127;
const DX = 46;
const DY = 62;

/** Builds a layout tree from a binary node, an n-ary/trie node or a heap array. */
function build(s: ViewProps["s"], ids: ViewProps["ids"]): { root: LNode | null; count: number } {
  let count = 0;
  const seen = new Set<number>();
  const fromNode = (v: unknown, depth: number, edge?: string): LNode | null => {
    const n = deref(v, ids);
    if (!isRecord(n) || kindOf(n) || count >= MAX_NODES || depth > 14) return null;
    const id = typeof n.__id === "number" ? n.__id : null;
    if (id !== null) {
      if (seen.has(id)) return null;
      seen.add(id);
    }
    count++;
    const node: LNode = { key: id !== null ? `n${id}` : `k${count}`, label: nodeLabel(n), id, edge, children: [], x: 0, y: depth, raw: n };
    if (s.kind === "nary-tree") {
      node.children = naryChildren(n).map(([e, c]) => fromNode(c, depth + 1, e));
      const end = n.is_end ?? n.isEnd ?? n.end ?? n.isWord ?? n.is_word ?? n.terminal ?? n.eow;
      if (end === true) node.extra = "end";
      if (node.label === "•" || node.label === String(n.__class)) node.label = edge ?? "root";
    } else {
      const l = n.left ?? null;
      const r = n.right ?? null;
      node.children = [fromNode(l, depth + 1), fromNode(r, depth + 1)];
      const h = n.height ?? n.balance ?? n.bf;
      if (typeof h === "number") node.extra = `h${h}`;
      const color = n.color ?? n.colour ?? n.red;
      if (color !== undefined) node.extra = color === true || /^r/i.test(String(color)) ? "red" : "black";
      if (!node.children[0] && !node.children[1]) node.children = [];
    }
    return node;
  };
  if (s.kind === "segment-tree") {
    const arr = s.value as number[];
    const root = segmentTreeRoot(arr);
    // a node is drawn if it or something below it holds a non-zero value
    const used = (i: number): boolean => i < arr.length && (arr[i] !== 0 || used(root === 1 ? 2 * i : 2 * i + 1) || used(root === 1 ? 2 * i + 1 : 2 * i + 2));
    const mk = (i: number, depth: number): LNode | null => {
      if (i >= arr.length || count >= MAX_NODES || depth > 7 || (depth > 0 && !used(i))) return null;
      count++;
      const l = root === 1 ? 2 * i : 2 * i + 1;
      const kids = [mk(l, depth + 1), mk(l + 1, depth + 1)];
      return { key: `s${i}`, label: cellText(arr[i]), id: i, children: kids[0] || kids[1] ? kids : [], x: 0, y: depth };
    };
    return { root: mk(root, 0), count };
  }
  if (s.kind === "heap") {
    const arr = s.value as unknown[];
    const mk = (i: number, depth: number): LNode | null => {
      if (i >= arr.length || i >= MAX_NODES) return null;
      count++;
      const kids = [mk(2 * i + 1, depth + 1), mk(2 * i + 2, depth + 1)];
      return { key: `h${i}`, label: cellText(Array.isArray(arr[i]) ? (arr[i] as unknown[]).join(",") : arr[i]), id: i, children: kids[0] || kids[1] ? kids : [], x: 0, y: depth };
    };
    return { root: mk(0, 0), count };
  }
  return { root: fromNode(s.value, 0), count };
}

function layout(root: LNode, binary: boolean) {
  let next = 0;
  const visit = (n: LNode) => {
    const kids = n.children;
    if (binary && kids.length === 2) {
      if (kids[0]) visit(kids[0]);
      else next += 0.5;
      n.x = next++;
      if (kids[1]) visit(kids[1]);
      else next += 0.5;
    } else if (kids.length === 0) {
      n.x = next++;
    } else {
      kids.forEach((k) => k && visit(k));
      const real = kids.filter(Boolean) as LNode[];
      n.x = real.length ? (real[0].x + real[real.length - 1].x) / 2 : next++;
    }
  };
  visit(root);
}

function flatten(n: LNode | null, out: LNode[] = []): LNode[] {
  if (!n) return out;
  out.push(n);
  n.children.forEach((c) => flatten(c, out));
  return out;
}

/** Binary trees (BST/AVL/RB/heaps as nodes), n-ary trees and tries, and array-backed heaps. */
export default function TreeView({ s, prevValue, ids }: ViewProps) {
  const { root, count } = build(s, ids);
  if (!root) return null;
  layout(root, s.kind !== "nary-tree");
  const all = flatten(root);
  const maxX = Math.max(...all.map((n) => n.x));
  const maxY = Math.max(...all.map((n) => n.y));
  const W = (maxX + 1) * DX + 20;
  const H = (maxY + 1) * DY + 24;
  const px = (n: LNode) => n.x * DX + DX / 2 + 10;
  const py = (n: LNode) => n.y * DY + 44;

  const prevSig = new Map<number, string>();
  if (prevValue !== undefined) {
    if (s.kind === "heap" && Array.isArray(prevValue)) prevValue.forEach((v, i) => prevSig.set(i, cellText(Array.isArray(v) ? v.join(",") : v)));
    else buildIdIndex(prevValue).forEach((v, k) => prevSig.set(k, nodeSig(v)));
  }
  const isHeap = s.kind === "heap" || s.kind === "segment-tree";

  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">{count} node{count === 1 ? "" : "s"}{isHeap ? " · drawn as a tree, stored as an array" : ""}{s.kind === "segment-tree" ? ` · root at index ${segmentTreeRoot(s.value as number[])}` : ""}</span>} />
      <div className="overflow-auto max-w-full">
        <svg width={W} height={H} className="block">
          {all.map((n) =>
            n.children.map((c) =>
              c ? (
                <g key={`${n.key}-${c.key}`}>
                  <line x1={px(n)} y1={py(n)} x2={px(c)} y2={py(c)} stroke="#2c2c3a" strokeWidth={1.5} />
                  {c.edge && s.kind === "nary-tree" && (
                    <text x={(px(n) + px(c)) / 2 - 6} y={(py(n) + py(c)) / 2} fill="#8d8d9c" fontSize={10} fontFamily="var(--font-jetbrains-mono)">
                      {c.edge}
                    </text>
                  )}
                </g>
              ) : null,
            ),
          )}
          {all.map((n) => {
            const sig = isHeap ? n.label : nodeSig(n.raw);
            const isNew = prevValue !== undefined && n.id !== null && !prevSig.has(n.id);
            const changed = !isNew && n.id !== null && prevSig.has(n.id) && prevSig.get(n.id) !== sig;
            const ptrs = n.id !== null ? pointersAt(s.pointers, n.id) : [];
            const red = n.extra === "red";
            const stroke = isNew ? "#35d399" : changed ? "#f2b544" : ptrs.length ? pointerColor(ptrs[0].name) : red ? "#f2555f" : "#a578ff";
            const fill = isNew ? "rgba(53,211,153,0.12)" : changed ? "rgba(242,181,68,0.15)" : red ? "rgba(242,85,95,0.15)" : "rgba(165,120,255,0.1)";
            return (
              <g key={n.key} style={{ transition: "transform 300ms" }}>
                <circle cx={px(n)} cy={py(n)} r={17} fill={fill} stroke={stroke} strokeWidth={ptrs.length || isNew || changed ? 2 : 1.2} />
                <text x={px(n)} y={py(n) + 4} textAnchor="middle" fill="#e9e9ef" fontSize={n.label.length > 4 ? 9 : 12} fontWeight={600} fontFamily="var(--font-jetbrains-mono)">
                  {n.label.length > 7 ? n.label.slice(0, 6) + "…" : n.label}
                </text>
                {n.extra && n.extra !== "red" && n.extra !== "black" && (
                  <text x={px(n) + 19} y={py(n) - 12} fill={n.extra === "end" ? "#35d399" : "#57575f"} fontSize={9} fontFamily="var(--font-jetbrains-mono)">
                    {n.extra === "end" ? "★" : n.extra}
                  </text>
                )}
                {isHeap && (
                  <text x={px(n)} y={py(n) + 30} textAnchor="middle" fill="#57575f" fontSize={8} fontFamily="var(--font-jetbrains-mono)">
                    [{n.id}]
                  </text>
                )}
                {ptrs.map((p, i) => (
                  <text key={p.name} x={px(n)} y={py(n) - 22 - i * 11} textAnchor="middle" fill={pointerColor(p.name)} fontSize={9} fontWeight={700} fontFamily="var(--font-jetbrains-mono)">
                    {p.name}
                  </text>
                ))}
              </g>
            );
          })}
        </svg>
      </div>
      {count >= MAX_NODES && <div className="font-mono text-[0.62rem] text-ink-faint">showing the first {MAX_NODES} nodes</div>}
    </div>
  );
}
