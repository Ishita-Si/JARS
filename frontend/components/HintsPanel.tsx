"use client";

import { useState } from "react";
import { useExecutionStore } from "@/store/useExecutionStore";
import { Panel } from "@/components/VariableInspector";
import type { Diagnostic } from "@/lib/trace/types";

const SEV_STYLE: Record<Diagnostic["severity"], string> = {
  error: "border-coral/60 bg-coral/5",
  warning: "border-amber/50 bg-amber/5",
  info: "border-border bg-bg-2",
};
const SEV_DOT: Record<Diagnostic["severity"], string> = { error: "bg-coral", warning: "bg-amber", info: "bg-cyan" };

/**
 * Patterns the run exhibited and hints. Every hint says whether it was
 * *observed* while running (confirmed) or is a *possible* issue from reading
 * the source. Hints explain and point; they never rewrite the code.
 */
export default function HintsPanel() {
  const analysis = useExecutionStore((s) => s.analysis);
  const trace = useExecutionStore((s) => s.trace);
  const goTo = useExecutionStore((s) => s.goTo);
  const [open, setOpen] = useState<number | null>(0);
  if (!analysis || !trace) return null;
  const { patterns, hints, stats } = analysis;

  const jump = (h: Diagnostic) => {
    if (h.stepIndex !== undefined) return goTo(h.stepIndex);
    if (h.line !== null) {
      const i = trace.steps.findIndex((s) => s.line === h.line);
      if (i >= 0) goTo(i);
    }
  };

  return (
    <Panel title={`Insights${hints.length ? ` · ${hints.length}` : ""}`}>
      {patterns.length > 0 && (
        <div className="flex gap-1.5 flex-wrap mb-3">
          {patterns.map((p) => (
            <span key={p.name} title={p.evidence} className="font-mono text-[0.62rem] px-2 py-1 rounded-full bg-indigo-soft border border-indigo/40 text-[#c9c4ff] cursor-help">
              {p.name}
            </span>
          ))}
        </div>
      )}
      {stats.steps > 0 && (
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5 mb-3" title="Counted from this run">
          <Stat label="steps" value={stats.steps} />
          <Stat label="calls" value={stats.calls} />
          <Stat label="max depth" value={stats.maxDepth} />
          <Stat label="checks" value={stats.checks} hint="if / loop condition evaluations" />
          <Stat label="writes" value={stats.writes} hint="assignments and mutations" />
          {stats.allocations > 0 ? (
            <Stat label="alloc / free" value={`${stats.allocations}/${stats.frees}`} />
          ) : (
            <Stat label="hottest loop" value={stats.hottestLoop ? `L${stats.hottestLoop.line}×${stats.hottestLoop.iterations}` : "—"} hint="loop condition evaluations on that line" />
          )}
        </div>
      )}
      {hints.length === 0 && <div className="font-mono text-xs text-ink-faint">{trace.error ? "" : "No problems observed in this run."}</div>}
      <div className="space-y-1.5">
        {hints.map((h, i) => (
          <div key={i} className={`rounded-md border ${SEV_STYLE[h.severity]}`}>
            <button onClick={() => setOpen(open === i ? null : i)} className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left">
              <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${SEV_DOT[h.severity]}`} />
              <span className="text-xs text-ink font-semibold flex-1">{h.title}</span>
              <span className={`font-mono text-[0.55rem] uppercase tracking-wider px-1.5 py-0.5 rounded ${h.confirmed ? "text-coral bg-coral/10" : "text-ink-dim bg-surface-2"}`}>
                {h.confirmed ? "observed" : "possible"}
              </span>
              {h.line !== null && <span className="font-mono text-[0.6rem] text-ink-faint">L{h.line}</span>}
            </button>
            {open === i && (
              <div className="px-2.5 pb-2 space-y-1.5">
                <p className="text-xs text-ink-dim whitespace-pre-wrap leading-relaxed">{h.detail}</p>
                {h.hint && <p className="text-xs text-ink leading-relaxed"><span className="text-purple font-semibold">Look at: </span>{h.hint}</p>}
                {(h.stepIndex !== undefined || h.line !== null) && trace.steps.length > 0 && (
                  <button onClick={() => jump(h)} className="font-mono text-[0.62rem] text-cyan hover:underline">
                    jump to {h.stepIndex !== undefined ? `step ${h.stepIndex + 1}` : `line ${h.line}`} →
                  </button>
                )}
              </div>
            )}
          </div>
        ))}
      </div>
    </Panel>
  );
}

function Stat({ label, value, hint }: { label: string; value: number | string; hint?: string }) {
  return (
    <div className="rounded-md border border-border-soft bg-bg-2 px-2 py-1 min-w-0" title={hint}>
      <div className="font-mono text-[0.75rem] text-ink font-semibold tabular-nums truncate">{value}</div>
      <div className="font-mono text-[0.55rem] uppercase tracking-wider text-ink-faint truncate">{label}</div>
    </div>
  );
}
