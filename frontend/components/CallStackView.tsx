"use client";

import { useExecutionStore } from "@/store/useExecutionStore";
import { Empty, Panel } from "@/components/VariableInspector";

export default function CallStackView() {
  const step = useExecutionStore((s) => s.currentStep());
  const stack = step?.callStack ?? [];
  const lines = step?.frames?.map((f) => f.line) ?? [];
  return (
    <Panel title={`Call stack${stack.length > 1 ? ` · depth ${stack.length}` : ""}`}>
      <div className="flex flex-col-reverse gap-1 max-h-48 overflow-auto">
        {stack.map((frame, i) => (
          <div
            key={i}
            className={`font-mono text-xs px-2 py-1 rounded-md border flex justify-between gap-2 ${i === stack.length - 1 ? "bg-indigo-soft border-indigo text-ink" : "border-border-soft text-ink-dim"}`}
          >
            <span className="truncate">{frame.startsWith("<") ? frame : `${frame}()`}</span>
            {lines[i] ? <span className="text-ink-faint text-[0.6rem]">L{lines[i]}</span> : null}
          </div>
        ))}
        {stack.length === 0 && <Empty>—</Empty>}
      </div>
    </Panel>
  );
}
