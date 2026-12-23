"use client";

import { useMemo } from "react";
import { isMapDisplay, isObjectDisplay, isSetDisplay } from "@/lib/trace/display";
import { keyedEntries } from "@/lib/visualization/detect";
import { cellText, pointerColor, StructHeader, ViewProps } from "./common";

interface Edge {
  from: string;
  to: string;
  w?: string;
}
interface Graph {
  nodes: string[];
  edges: Edge[];
  directed: boolean;
  weighted: boolean;
  source: "list" | "matrix";
}

const INF_LIKE = (v: unknown) => v === null || v === undefined || v === false || v === 0 || v === "inf" || v === "__inf__" || (typeof v === "number" && (Math.abs(v) >= 1e9 || !Number.isFinite(v)));

function edgeOf(from: string, it: unknown): Edge | null {
  if (Array.isArray(it)) return it.length ? { from, to: cellText(it[0]), w: it.length > 1 ? cellText(it[1]) : undefined } : null;
  if (isObjectDisplay(it)) {
    if (it.__class === "pair") return { from, to: cellText(it.first), w: cellText(it.second) };
    const to = it.to ?? it.node ?? it.v ?? it.dest ?? it.target ?? it.id;
    const w = it.w ?? it.weight ?? it.cost ?? it.dist;
    return to === undefined ? null : { from, to: cellText(to), w: w === undefined ? undefined : cellText(w) };
  }
  return { from, to: cellText(it) };
}

function toGraph(v: unknown, name: string): Graph | null {
  const nodes: string[] = [];
  const edges: Edge[] = [];
  const addNode = (n: string) => !nodes.includes(n) && nodes.push(n);
  let source: Graph["source"] = "list";
  const es = keyedEntries(v);
  if (es) {
    for (const [k, items] of es) {
      const from = cellText(k);
      addNode(from);
      const list = Array.isArray(items) ? items : isSetDisplay(items) ? items.items : isMapDisplay(items) ? items.entries.map(([t, w]) => [t, w]) : [];
      for (const it of list) {
        const e = edgeOf(from, it);
        if (e) edges.push(e);
      }
    }
  } else if (Array.isArray(v)) {
    const rows = v as unknown[][];
    const square = rows.every((r) => r.length === rows.length);
    const flat = rows.flat();
    const scalar = flat.every((x) => typeof x === "number" || typeof x === "boolean" || x === null);
    const binary = flat.every((x) => x === 0 || x === 1 || x === true || x === false);
    const notIndices = flat.some((x) => typeof x !== "number" || !Number.isInteger(x) || x < 0 || x >= rows.length);
    const isMatrix = square && rows.length > 0 && scalar && (/matrix|mat$|adjm/i.test(name) || binary || notIndices);
    rows.forEach((_, i) => addNode(String(i)));
    if (isMatrix) {
      source = "matrix";
      rows.forEach((r, i) =>
        r.forEach((x, j) => {
          if (!INF_LIKE(x) && !(i === j && (x === 0 || x === true))) edges.push({ from: String(i), to: String(j), w: x === 1 || x === true ? undefined : cellText(x) });
        }),
      );
    } else {
      rows.forEach((r, i) => r.forEach((it) => {
        const e = edgeOf(String(i), it);
        if (e) edges.push(e);
      }));
    }
  } else return null;
  for (const e of edges) addNode(e.to);
  if (nodes.length === 0 || nodes.length > 60) return null;
  const key = (a: string, b: string) => `${a}\u0000${b}`;
  const set = new Set(edges.map((e) => key(e.from, e.to)));
  const directed = edges.some((e) => !set.has(key(e.to, e.from)));
  const weighted = edges.some((e) => e.w !== undefined);
  // undirected: draw each pair once
  const once = new Set<string>();
  const drawn = directed
    ? edges
    : edges.filter((e) => {
        if (once.has(key(e.to, e.from)) || once.has(key(e.from, e.to))) return false;
        once.add(key(e.from, e.to));
        return true;
      });
  return { nodes, edges: drawn, directed, weighted, source };
}

/** Deterministic force-directed layout; positions depend only on the node/edge set so they stay put while stepping. */
function layout(g: Graph, W: number, H: number): Map<string, { x: number; y: number }> {
  const n = g.nodes.length;
  const pos = g.nodes.map((_, i) => ({ x: W / 2 + Math.cos((2 * Math.PI * i) / n) * W * 0.36, y: H / 2 + Math.sin((2 * Math.PI * i) / n) * H * 0.36 }));
  if (n > 2) {
    const idx = new Map(g.nodes.map((v, i) => [v, i]));
    const k = Math.sqrt((W * H) / n) * 0.75;
    for (let it = 0; it < 220; it++) {
      const t = 18 * (1 - it / 220) + 0.5;
      const disp = pos.map(() => ({ x: 0, y: 0 }));
      for (let a = 0; a < n; a++)
        for (let b = a + 1; b < n; b++) {
          const dx = pos[a].x - pos[b].x;
          const dy = pos[a].y - pos[b].y;
          const d = Math.max(0.01, Math.hypot(dx, dy));
          const f = (k * k) / d;
          disp[a].x += (dx / d) * f;
          disp[a].y += (dy / d) * f;
          disp[b].x -= (dx / d) * f;
          disp[b].y -= (dy / d) * f;
        }
      for (const e of g.edges) {
        const a = idx.get(e.from)!;
        const b = idx.get(e.to)!;
        if (a === b) continue;
        const dx = pos[a].x - pos[b].x;
        const dy = pos[a].y - pos[b].y;
        const d = Math.max(0.01, Math.hypot(dx, dy));
        const f = (d * d) / k;
        disp[a].x -= (dx / d) * f;
        disp[a].y -= (dy / d) * f;
        disp[b].x += (dx / d) * f;
        disp[b].y += (dy / d) * f;
      }
      for (let a = 0; a < n; a++) {
        const d = Math.max(0.01, Math.hypot(disp[a].x, disp[a].y));
        pos[a].x = Math.min(W - 26, Math.max(26, pos[a].x + (disp[a].x / d) * Math.min(d, t)));
        pos[a].y = Math.min(H - 26, Math.max(26, pos[a].y + (disp[a].y / d) * Math.min(d, t)));
      }
    }
  }
  return new Map(g.nodes.map((v, i) => [v, pos[i]]));
}

function membership(v: unknown): (node: string) => boolean {
  if (isSetDisplay(v)) {
    const s = new Set(v.items.map((x) => cellText(x)));
    return (n) => s.has(n);
  }
  if (Array.isArray(v)) {
    if (v.every((x) => typeof x === "boolean" || x === 0 || x === 1)) return (n) => Boolean(v[Number(n)]);
    const s = new Set(v.map((x) => cellText(Array.isArray(x) ? x[x.length - 1] : x)));
    return (n) => s.has(n);
  }
  const es = keyedEntries(v);
  if (es) {
    const m = new Map(es.map(([k, x]) => [cellText(k), x]));
    return (n) => Boolean(m.get(n));
  }
  return () => false;
}

function lookup(v: unknown): (node: string) => string | null {
  if (Array.isArray(v)) return (n) => (v[Number(n)] === undefined ? null : cellText(v[Number(n)]));
  const es = keyedEntries(v);
  if (es) {
    const m = new Map(es.map(([k, x]) => [cellText(k), cellText(x)]));
    return (n) => m.get(n) ?? null;
  }
  return () => null;
}

/** Graphs from adjacency maps, adjacency lists (vector<vector<int>>, List<List<Integer>>) and adjacency matrices. */
export default function GraphView({ s }: ViewProps) {
  const g = useMemo(() => toGraph(s.value, s.name), [s.value, s.name]);
  const W = Math.min(560, 200 + (g?.nodes.length ?? 0) * 34);
  const H = Math.min(380, 160 + (g?.nodes.length ?? 0) * 22);
  const sig = g ? `${g.nodes.join(",")}|${g.edges.map((e) => `${e.from}>${e.to}`).join(",")}` : "";
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const pos = useMemo(() => (g ? layout(g, W, H) : new Map()), [sig, W, H]);
  if (!g) return null;

  const visited = s.meta.visited !== undefined ? membership(s.meta.visited) : () => false;
  const inFrontier = s.meta.frontier !== undefined ? membership(s.meta.frontier) : () => false;
  const dist = s.meta.dist !== undefined ? lookup(s.meta.dist) : () => null;
  const current = new Map<string, string>();
  for (const p of s.pointers) if (!current.has(String(p.target))) current.set(String(p.target), p.name);

  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader
        s={s}
        extra={
          <span className="font-mono text-[0.6rem] text-ink-faint">
            {g.nodes.length} vertices · {g.edges.length} edges · {g.directed ? "directed" : "undirected"}
            {g.weighted ? " · weighted" : ""} · {g.source === "matrix" ? "adjacency matrix" : "adjacency list"}
          </span>
        }
      />
      <div className="w-full flex justify-center">
        <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block max-w-full h-auto">
          <defs>
            <marker id={`arrow-${s.key}`} viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="#4a4a5c" />
            </marker>
          </defs>
          {g.edges.map((e, i) => {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) return null;
            if (e.from === e.to) return <circle key={i} cx={a.x} cy={a.y - 22} r={9} fill="none" stroke="#4a4a5c" />;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const d = Math.hypot(dx, dy) || 1;
            const x2 = b.x - (dx / d) * 19;
            const y2 = b.y - (dy / d) * 19;
            const x1 = a.x + (dx / d) * 19;
            const y1 = a.y + (dy / d) * 19;
            const active = (current.has(e.from) && current.has(e.to)) || (visited(e.from) && visited(e.to));
            return (
              <g key={i}>
                <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={active ? "#35d39988" : "#3a3a4a"} strokeWidth={1.5} markerEnd={g.directed ? `url(#arrow-${s.key})` : undefined} />
                {e.w !== undefined && (
                  <text x={(a.x + b.x) / 2 + (dy / d) * 9} y={(a.y + b.y) / 2 - (dx / d) * 9 + 3} textAnchor="middle" fill="#f2b544" fontSize={10} fontFamily="var(--font-jetbrains-mono)">
                    {e.w}
                  </text>
                )}
              </g>
            );
          })}
          {g.nodes.map((n) => {
            const p = pos.get(n)!;
            const cur = current.get(n);
            const vis = visited(n);
            const fr = inFrontier(n);
            const d = dist(n);
            const stroke = cur ? pointerColor(cur) : fr ? "#f2b544" : vis ? "#35d399" : "#57575f";
            return (
              <g key={n}>
                <circle cx={p.x} cy={p.y} r={17} fill={vis ? "rgba(53,211,153,0.12)" : fr ? "rgba(242,181,68,0.12)" : "#17171f"} stroke={stroke} strokeWidth={cur || fr ? 2.2 : 1.3} />
                <text x={p.x} y={p.y + 4} textAnchor="middle" fill="#e9e9ef" fontSize={n.length > 3 ? 9 : 12} fontWeight={600} fontFamily="var(--font-jetbrains-mono)">
                  {n.length > 6 ? n.slice(0, 5) + "…" : n}
                </text>
                {cur && (
                  <text x={p.x} y={p.y - 22} textAnchor="middle" fill={pointerColor(cur)} fontSize={9} fontWeight={700} fontFamily="var(--font-jetbrains-mono)">
                    {cur}
                  </text>
                )}
                {d !== null && (
                  <text x={p.x} y={p.y + 31} textAnchor="middle" fill="#4fd6e8" fontSize={9} fontFamily="var(--font-jetbrains-mono)">
                    {d === "__inf__" || d === "Infinity" || Number(d) >= 1e9 ? "∞" : d}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <div className="flex gap-3 font-mono text-[0.58rem] text-ink-faint flex-wrap justify-center">
        {s.meta.visited !== undefined && <span><span className="text-emerald">●</span> visited</span>}
        {s.meta.frontier !== undefined && <span><span className="text-amber">●</span> in queue / frontier</span>}
        {s.meta.dist !== undefined && <span><span className="text-cyan">n</span> distance</span>}
      </div>
    </div>
  );
}
