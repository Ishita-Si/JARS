"use client";

import { useState } from "react";
import { useExecutionStore, usePrevStep } from "@/store/useExecutionStore";
import { formatValue } from "@/lib/trace/display";

/** Variables per stack frame (innermost first), with declared types when the language has them. */
export default function VariableInspector() {
  const step = useExecutionStore((s) => s.currentStep());
  const prev = usePrevStep();
  const [allFrames, setAllFrames] = useState(false);
  if (!step) return <Panel title="Variables"><Empty>No variables yet</Empty></Panel>;

  const frames = step.frames && step.frames.length ? [...step.frames].reverse() : [{ name: step.callStack[step.callStack.length - 1] ?? "global", line: step.line, locals: step.scope }];
  const shown = allFrames ? frames : frames.slice(0, 1);
  const prevScope = prev?.scope ?? {};
  const sameFrame = prev && prev.callStack.length === step.callStack.length;

  return (
    <Panel
      title="Variables"
      action={
        frames.length > 1 ? (
          <button onClick={() => setAllFrames(!allFrames)} className="font-mono text-[0.6rem] text-ink-faint hover:text-ink">
            {allFrames ? "current frame" : `all ${frames.length} frames`}
          </button>
        ) : null
      }
    >
      <div className="space-y-3">
        {shown.map((f, fi) => {
          const entries = Object.entries(f.locals);
          return (
            <div key={fi}>
              {(allFrames || frames.length > 1) && <div className="font-mono text-[0.6rem] text-purple mb-1">{f.name}</div>}
              {entries.length === 0 && <Empty>—</Empty>}
              <div className="space-y-0.5">
                {entries.map(([k, v]) => {
                  const text = formatValue(v);
                  const changed = fi === 0 && sameFrame && (!(k in prevScope) || formatValue(prevScope[k]) !== text);
                  const ty = fi === 0 ? step.types?.[k] : undefined;
                  return (
                    <div key={k} className={`flex justify-between gap-3 font-mono text-xs rounded px-1 -mx-1 ${changed ? "bg-amber/10" : ""}`}>
                      <span className="text-ink-dim truncate shrink-0 max-w-[45%]">
                        {k}
                        {ty && <span className="text-ink-faint text-[0.6rem]"> : {ty}</span>}
                      </span>
                      <span className={`font-semibold truncate ${changed ? "text-amber" : "text-ink"}`} title={text}>
                        {text}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </Panel>
  );
}

export function Panel({ title, action, children, className = "" }: { title: string; action?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={`bg-surface-2 border border-border-soft rounded-lg p-3 min-w-0 ${className}`}>
      <div className="flex items-center justify-between mb-2">
        <div className="font-mono text-[0.62rem] uppercase tracking-wider text-ink-faint">{title}</div>
        {action}
      </div>
      {children}
    </div>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="font-mono text-xs text-ink-faint">{children}</div>;
}
