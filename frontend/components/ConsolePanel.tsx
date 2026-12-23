"use client";

import { useEffect, useRef } from "react";
import { useExecutionStore } from "@/store/useExecutionStore";
import type { TraceStep } from "@/lib/trace/types";

const STEP_STYLE: Partial<Record<TraceStep["type"], string>> = {
  error: "text-coral",
  exception: "text-coral",
  call: "text-purple",
  return: "text-emerald",
  branch: "text-cyan",
  "loop-check": "text-cyan",
  alloc: "text-amber",
  free: "text-amber",
};

/** What happened at this step (plain text — never HTML) and program output so far. */
export function StepMessage() {
  const step = useExecutionStore((s) => s.currentStep());
  const trace = useExecutionStore((s) => s.trace);
  const stale = useExecutionStore((s) => s.trace !== null && s.tracedCode !== s.code);
  if (!trace) return null;
  return (
    <div className="font-mono text-xs min-h-[20px] px-1 flex items-start gap-2">
      {step ? (
        <>
          {step.line && <span className="text-ink-faint shrink-0">L{step.line}</span>}
          <span className={`${STEP_STYLE[step.type] ?? "text-ink"} break-words`}>{step.message}</span>
        </>
      ) : null}
      {stale && <span className="ml-auto shrink-0 text-amber text-[0.62rem]">code edited, run again</span>}
    </div>
  );
}

export default function ConsolePanel() {
  const trace = useExecutionStore((s) => s.trace);
  const step = useExecutionStore((s) => s.currentStep());
  const ref = useRef<HTMLDivElement>(null);
  const n = step?.outputLength ?? 0;
  const lines = trace ? trace.output.slice(0, n) : [];
  if (step?.outputTail !== undefined && lines.length) lines[lines.length - 1] = lines[lines.length - 1].slice(0, step.outputTail);
  const atEnd = trace && step && trace.steps[trace.steps.length - 1] === step;

  useEffect(() => {
    ref.current?.scrollTo({ top: ref.current.scrollHeight });
  }, [n]);

  return (
    <div className="bg-surface-2 border border-border-soft rounded-lg p-3 min-w-0">
      <div className="font-mono text-[0.62rem] uppercase tracking-wider text-ink-faint mb-1 flex justify-between">
        <span>Output</span>
        {trace && <span className="normal-case tracking-normal">{lines.length} line{lines.length === 1 ? "" : "s"}</span>}
      </div>
      <div ref={ref} className="max-h-32 overflow-y-auto">
        {lines.length === 0 && <div className="font-mono text-xs text-ink-faint">{trace ? "No output yet at this step" : "Program output appears here"}</div>}
        {lines.map((line, i) => (
          <div key={i} className="font-mono text-xs text-emerald whitespace-pre-wrap break-all">
            {line || "\u00a0"}
          </div>
        ))}
        {atEnd && trace?.error && trace.error.kind !== "syntax" && (
          <div className="font-mono text-xs text-coral whitespace-pre-wrap mt-1">{trace.error.message}</div>
        )}
      </div>
    </div>
  );
}

export function StdinBox() {
  const stdin = useExecutionStore((s) => s.stdin);
  const setStdin = useExecutionStore((s) => s.setStdin);
  return (
    <div className="bg-surface-2 border border-border-soft rounded-lg p-3 min-w-0">
      <label htmlFor="jars-stdin" className="font-mono text-[0.62rem] uppercase tracking-wider text-ink-faint mb-1 block">
        Input (stdin)
      </label>
      <textarea
        id="jars-stdin"
        value={stdin}
        onChange={(e) => setStdin(e.target.value)}
        rows={2}
        spellCheck={false}
        placeholder="Values read by input() / scanf / cin / Scanner, one per line or space-separated"
        className="w-full bg-bg-2 border border-border rounded-md px-2 py-1.5 font-mono text-xs outline-none focus:border-indigo transition resize-y"
      />
    </div>
  );
}
