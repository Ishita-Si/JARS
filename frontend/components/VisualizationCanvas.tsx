"use client";

import { useMemo, useState } from "react";
import { useExecutionStore, usePrevStep } from "@/store/useExecutionStore";
import { detectStructures, referencedCells } from "@/lib/visualization/detect";
import { hasInterestingCalls } from "@/lib/visualization/buildRecursionTree";
import { idsOf, resolvePath } from "@/components/viz/common";
import { VIEWS } from "@/components/viz/registry";
import ArrayView from "@/components/viz/ArrayView";
import RecursionTree from "@/components/RecursionTree";
import MemoryPanel from "@/components/MemoryPanel";

/**
 * Stacks one renderer per structure found in the current step's scope.
 * Purely shape-driven: nothing here knows which algorithm or language ran.
 */
export default function VisualizationCanvas() {
  const trace = useExecutionStore((s) => s.trace);
  const running = useExecutionStore((s) => s.running);
  const status = useExecutionStore((s) => s.status);
  const step = useExecutionStore((s) => s.currentStep());
  const prev = usePrevStep();
  // structures the user hid (by variable path); kept across steps and runs
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const toggle = (key: string) =>
    setHidden((h) => {
      const n = new Set(h);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });

  const showCalls = useMemo(() => (trace ? hasInterestingCalls(trace.steps) : false), [trace]);
  const structures = useMemo(() => (step ? detectStructures(step) : []), [step]);
  const ids = useMemo(() => (step ? idsOf(step.scope) : new Map()), [step]);
  const touched = useMemo(() => (step ? referencedCells(step) : new Map<string, Set<number>>()), [step]);

  if (running) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-3 text-ink-dim font-mono text-xs">
        <div className="w-6 h-6 rounded-full border-2 border-indigo border-t-transparent animate-spin" />
        {status ?? "Running…"}
      </div>
    );
  }
  if (!trace) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 text-ink-faint font-mono text-xs text-center px-6">
        <div>Press Run to execute your code and see it visualized here.</div>
        <div className="text-[0.65rem]">Ctrl/⌘ + Enter runs · ← → step · Space plays</div>
      </div>
    );
  }
  if (trace.steps.length === 0 || !step) {
    return (
      <div className="flex-1 flex items-center justify-center text-ink-faint font-mono text-xs px-6 text-center">
        {trace.error ? "Nothing ran: see the error below the editor." : "The program finished without any steps to show."}
      </div>
    );
  }

  const all = [...structures].sort((a, b) => VIEWS[a.kind].order - VIEWS[b.kind].order);
  const sorted = all.filter((s) => !hidden.has(s.key));
  const callsHidden = hidden.has("__calls");
  const hasHeap = (step.heap?.length ?? 0) > 0;

  return (
    <div className="flex-1 flex flex-col items-stretch justify-start py-3 px-4 overflow-auto [&>*+*]:mt-6 [&>*+*]:border-t [&>*+*]:border-border-soft [&>*+*]:pt-6">
      {(all.length + (showCalls ? 1 : 0) > 2 || hidden.size > 0) && (
        <div className="flex gap-1.5 flex-wrap justify-center" aria-label="Show or hide structures">
          {showCalls && <Chip label="call tree" on={!callsHidden} onClick={() => toggle("__calls")} />}
          {all.map((s) => (
            <Chip key={s.key} label={s.name} on={!hidden.has(s.key)} onClick={() => toggle(s.key)} />
          ))}
        </div>
      )}
      {showCalls && !callsHidden && <RecursionTree />}
      {sorted.map((s) => {
        const View = VIEWS[s.kind].view;
        const props = { s, step, prev, prevValue: prev ? resolvePath(prev.scope, s.key) : undefined, ids, touched: touched.get(s.name) };
        return (
          <div key={s.key} className="flex flex-col items-center gap-4">
            <View {...props} />
            {(s.kind === "heap" || s.kind === "segment-tree") && Array.isArray(s.value) && s.value.length > 0 && <ArrayView {...props} s={{ ...s, kind: "array", name: `${s.name} (array)` }} />}
          </div>
        );
      })}
      {hasHeap && <MemoryPanel />}
      {!showCalls && sorted.length === 0 && !hasHeap && (
        <div className="text-center text-ink-faint font-mono text-xs px-6 py-10">
          No data structures in scope at this step — only scalar values, which are listed in the Variables panel.
        </div>
      )}
    </div>
  );
}

function Chip({ label, on, onClick }: { label: string; on: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      title={on ? "Hide" : "Show"}
      className={`font-mono text-[0.62rem] px-2 py-0.5 rounded-full border transition ${on ? "border-indigo/50 bg-indigo-soft text-ink" : "border-border-soft text-ink-faint line-through"}`}
    >
      {label}
    </button>
  );
}
