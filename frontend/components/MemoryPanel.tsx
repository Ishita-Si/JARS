"use client";

import { useExecutionStore } from "@/store/useExecutionStore";
import { formatValue } from "@/lib/trace/display";

/** C/C++ heap: every malloc/new block, whether it is still alive, and who points at it. */
export default function MemoryPanel() {
  const step = useExecutionStore((s) => s.currentStep());
  const heap = step?.heap ?? [];
  if (heap.length === 0) return null;
  // which variables currently reference each block (by __id)
  const refs = new Map<number, string[]>();
  for (const [name, v] of Object.entries(step!.scope)) {
    if (v && typeof v === "object" && typeof (v as { __id?: unknown }).__id === "number") {
      const id = (v as { __id: number }).__id;
      (refs.get(id) ?? refs.set(id, []).get(id)!).push(name);
    }
  }
  const alive = heap.filter((c) => !c.freed).length;
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <div className="flex items-center gap-2">
        <span className="font-mono text-[0.72rem] text-ink font-semibold">heap memory</span>
        <span className="font-mono text-[0.6rem] text-ink-faint">
          {alive} live block{alive === 1 ? "" : "s"} · {heap.length - alive} freed
        </span>
      </div>
      <div className="flex gap-2 flex-wrap justify-center max-w-3xl">
        {heap.map((c) => (
          <div
            key={c.id}
            className={`rounded-lg border px-2.5 py-1.5 font-mono text-[0.68rem] min-w-[7rem] max-w-[15rem] transition-all ${
              c.freed ? "border-dashed border-border-soft opacity-50 line-through decoration-coral/60" : "border-border bg-surface-2"
            }`}
            title={c.line ? `allocated on line ${c.line}` : undefined}
          >
            <div className="flex justify-between gap-2">
              <span className="text-purple">#{c.id}</span>
              <span className="text-ink-faint">{c.type}</span>
            </div>
            <div className="text-ink truncate">{formatValue(c.value)}</div>
            <div className="text-[0.58rem] text-cyan truncate">{c.freed ? "freed" : refs.get(c.id)?.join(", ") ?? ""}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
