"use client";

import { useMemo } from "react";
import { useExecutionStore } from "@/store/useExecutionStore";
import { buildRecursionTree, countNodes, nodeStatus, RecursionNode } from "@/lib/visualization/buildRecursionTree";
import { formatValue } from "@/lib/trace/display";

const MAX_NODES = 160;
const ROW = 58;
const GAP = 10;

interface Placed {
  n: RecursionNode;
  x: number;
  y: number;
  w: number;
  label: string;
}

const short = (v: unknown) => {
  const s = formatValue(v);
  return s.length > 14 ? s.slice(0, 13) + "…" : s;
};

/** Call tree for recursive / multi-call programs. Click a node to jump to that call. */
export default function RecursionTree() {
  const trace = useExecutionStore((s) => s.trace);
  const currentIndex = useExecutionStore((s) => s.currentIndex);
  const goTo = useExecutionStore((s) => s.goTo);

  const { placed, edges, W, H, total, repeats, hits } = useMemo(() => {
    const roots = trace ? buildRecursionTree(trace.steps) : [];
    const total = countNodes(roots);
    const placed: Placed[] = [];
    const edges: [Placed, Placed][] = [];
    let cursor = 0;
    let count = 0;
    const place = (n: RecursionNode, depth: number): Placed | null => {
      if (count >= MAX_NODES) return null;
      count++;
      const label = `${n.name.replace(/^.*\./, "")}(${n.args.map(short).join(", ")})`;
      const w = Math.max(54, label.length * 6.6 + 16);
      const start = cursor;
      const mark = placed.length;
      const kids = n.children.map((c) => place(c, depth + 1)).filter(Boolean) as Placed[];
      let x: number;
      if (kids.length === 0) {
        x = cursor + w / 2;
        cursor += w + GAP;
      } else {
        x = (kids[0].x + kids[kids.length - 1].x) / 2;
        // a parent wider than its children's span must not overlap the previous subtree
        if (x - w / 2 < start) {
          const d = start - (x - w / 2);
          for (let i = mark; i < placed.length; i++) placed[i].x += d;
          x += d;
          cursor += d;
        }
        cursor = Math.max(cursor, x + w / 2 + GAP);
      }
      const p = { n, x, y: depth * ROW + 24, w, label };
      placed.push(p);
      kids.forEach((k) => edges.push([p, k]));
      return p;
    };
    roots.forEach((r) => place(r, 0));
    const minX = Math.min(0, ...placed.map((p) => p.x - p.w / 2));
    placed.forEach((p) => (p.x -= minX - 4));
    const W = Math.max(...placed.map((p) => p.x + p.w / 2), 0) + 8;
    const H = Math.max(...placed.map((p) => p.y), 0) + 44;
    const flat: RecursionNode[] = [];
    const walk = (n: RecursionNode) => (flat.push(n), n.children.forEach(walk));
    roots.forEach(walk);
    return { placed, edges, W, H, total, repeats: flat.filter((n) => n.repeat && !n.cacheHit).length, hits: flat.filter((n) => n.cacheHit).length };
  }, [trace]);

  if (placed.length === 0) return null;

  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[0.72rem] text-ink font-semibold">call tree</span>
        <span className="font-mono text-[0.6rem] text-ink-faint">
          {total} call{total === 1 ? "" : "s"}
          {total > MAX_NODES ? ` · showing first ${MAX_NODES}` : ""} · click a call to jump to it
        </span>
        {repeats > 0 && (
          <span className="font-mono text-[0.6rem] text-amber" title="Calls with the same arguments as an earlier call: the same subproblem is solved again">
            {repeats} repeated call{repeats === 1 ? "" : "s"}
          </span>
        )}
        {hits > 0 && (
          <span className="font-mono text-[0.6rem] text-cyan" title="Repeated calls that returned immediately (answer reused, e.g. from a memo table)">
            {hits} cache hit{hits === 1 ? "" : "s"}
          </span>
        )}
      </div>
      <div className="overflow-auto max-w-full max-h-[420px]">
        <svg width={W} height={H} className="block">
          {edges.map(([a, b], i) => {
            const st = nodeStatus(b.n, currentIndex);
            return <line key={i} x1={a.x} y1={a.y + 15} x2={b.x} y2={b.y - 15} stroke={st === "pending" ? "#1f1f29" : "#34344a"} strokeWidth={1.3} />;
          })}
          {placed.map((p) => {
            const st = nodeStatus(p.n, currentIndex);
            const isCur = p.n.callStepIndex === currentIndex || p.n.returnStepIndex === currentIndex;
            const stroke = p.n.threw && st === "done" ? "#f2555f" : st === "active" ? "#6d63ff" : st === "done" ? "#35d39988" : "#2a2a36";
            const fill = st === "active" ? "rgba(109,99,255,0.16)" : st === "done" ? "rgba(53,211,153,0.07)" : "#111116";
            return (
              <g key={p.n.id} className="cursor-pointer" onClick={() => goTo(p.n.returnStepIndex ?? p.n.callStepIndex)} opacity={st === "pending" ? 0.35 : 1}>
                <title>{`${p.label}${st === "done" && !p.n.threw ? ` → ${formatValue(p.n.returnValue)}` : ""}${p.n.cacheHit ? "\ncache hit: answered without recursing" : p.n.repeat ? "\nrepeat: same arguments as an earlier call" : ""}`}</title>
                <rect
                  x={p.x - p.w / 2}
                  y={p.y - 15}
                  width={p.w}
                  height={30}
                  rx={7}
                  fill={fill}
                  stroke={isCur ? "#4fd6e8" : p.n.cacheHit ? "#4fd6e8aa" : p.n.repeat ? "#f2b544aa" : stroke}
                  strokeWidth={isCur ? 2 : 1.2}
                  strokeDasharray={p.n.repeat && !isCur ? "4 3" : undefined}
                />
                <text x={p.x} y={p.y + (st === "done" ? -1 : 4)} textAnchor="middle" fill="#e9e9ef" fontSize={11} fontWeight={600} fontFamily="var(--font-jetbrains-mono)">
                  {p.label}
                </text>
                {st === "done" && (
                  <text x={p.x} y={p.y + 11} textAnchor="middle" fill={p.n.threw ? "#f2555f" : "#35d399"} fontSize={9} fontFamily="var(--font-jetbrains-mono)">
                    {p.n.threw ? "threw" : `→ ${short(p.n.returnValue)}`}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
