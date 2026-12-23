"use client";

import { useEffect, useMemo } from "react";
import { useExecutionStore } from "@/store/useExecutionStore";

const SPEEDS = [
  { label: "0.25×", ms: 2000 },
  { label: "0.5×", ms: 1200 },
  { label: "1×", ms: 700 },
  { label: "2×", ms: 350 },
  { label: "4×", ms: 150 },
  { label: "10×", ms: 50 },
];

function isTyping(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  return t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable || !!t.closest(".monaco-editor");
}

export default function Timeline() {
  const trace = useExecutionStore((s) => s.trace);
  const currentIndex = useExecutionStore((s) => s.currentIndex);
  const playing = useExecutionStore((s) => s.playing);
  const speedMs = useExecutionStore((s) => s.speedMs);
  const goTo = useExecutionStore((s) => s.goTo);
  const next = useExecutionStore((s) => s.next);
  const prev = useExecutionStore((s) => s.prev);
  const restart = useExecutionStore((s) => s.restart);
  const toEnd = useExecutionStore((s) => s.toEnd);
  const play = useExecutionStore((s) => s.play);
  const pause = useExecutionStore((s) => s.pause);
  const setSpeed = useExecutionStore((s) => s.setSpeed);
  const stepOver = useExecutionStore((s) => s.stepOver);
  const stepOut = useExecutionStore((s) => s.stepOut);
  const stepBackOver = useExecutionStore((s) => s.stepBackOver);
  const continueToBreakpoint = useExecutionStore((s) => s.continueToBreakpoint);
  const breakpoints = useExecutionStore((s) => s.breakpoints);
  const total = trace?.steps.length ?? 0;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTyping(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.shiftKey && e.key === "ArrowRight") stepOver();
      else if (e.shiftKey && e.key === "ArrowLeft") stepBackOver();
      else if (e.shiftKey && e.key === "ArrowUp") stepOut();
      else if (e.key === "c" || e.key === "C") continueToBreakpoint();
      else if (e.key === "ArrowRight") next();
      else if (e.key === "ArrowLeft") prev();
      else if (e.key === "Home") restart();
      else if (e.key === "End") toEnd();
      else if (e.key === " ") (useExecutionStore.getState().playing ? pause : play)();
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [next, prev, restart, toEnd, play, pause, stepOver, stepOut, stepBackOver, continueToBreakpoint]);

  // markers for calls that raised, errors and diagnostics
  const markers = useMemo(() => {
    if (!trace || total < 2) return [];
    const out: { at: number; color: string; title: string }[] = [];
    trace.steps.forEach((s, i) => {
      if (s.type === "error" || s.type === "exception") out.push({ at: i, color: "#f2555f", title: s.message });
    });
    for (const d of trace.diagnostics) if (d.stepIndex !== undefined) out.push({ at: d.stepIndex, color: d.severity === "error" ? "#f2555f" : "#f2b544", title: d.title });
    return out.slice(0, 60);
  }, [trace, total]);

  return (
    <div className="flex items-center gap-2 sm:gap-3 border-t border-border-soft px-3 sm:px-5 py-3 flex-wrap">
      <div className="flex items-center gap-1.5">
        <TlButton onClick={restart} title="Restart (Home)" disabled={!total}>⏮</TlButton>
        <TlButton onClick={prev} title="Previous step (←)" disabled={!total || currentIndex === 0}>◀</TlButton>
        <TlButton onClick={() => (playing ? pause() : play())} title="Play / pause (Space)" disabled={!total} primary>
          {playing ? "❚❚" : "▶"}
        </TlButton>
        <TlButton onClick={next} title="Next step (→)" disabled={!total || currentIndex >= total - 1}>▶</TlButton>
        <TlButton onClick={toEnd} title="Last step (End)" disabled={!total}>⏭</TlButton>
      </div>
      <div className="flex items-center gap-1 font-mono text-[0.65rem]">
        <TextButton onClick={stepBackOver} disabled={!total || currentIndex === 0} title="Step back over calls (Shift+←)">↶ over</TextButton>
        <TextButton onClick={stepOver} disabled={!total || currentIndex >= total - 1} title="Step over calls (Shift+→)">over ↷</TextButton>
        <TextButton onClick={stepOut} disabled={!total || currentIndex >= total - 1} title="Run until this function returns (Shift+↑)">out ↑</TextButton>
        <TextButton
          onClick={continueToBreakpoint}
          disabled={!total || breakpoints.length === 0}
          title={breakpoints.length ? "Jump to the next breakpoint (C)" : "Click the editor gutter to set a breakpoint"}
        >
          ● next bp
        </TextButton>
      </div>

      <div className="relative flex-1 min-w-[140px] flex items-center">
        <input
          type="range"
          aria-label="Step"
          min={0}
          max={Math.max(total - 1, 0)}
          value={currentIndex}
          onChange={(e) => goTo(parseInt(e.target.value, 10))}
          disabled={!total}
          className="w-full accent-cyan"
        />
        {markers.map((m, i) => (
          <button
            key={i}
            title={m.title}
            onClick={() => goTo(m.at)}
            className="absolute -top-1.5 w-1.5 h-1.5 rounded-full"
            style={{ left: `calc(${(m.at / Math.max(1, total - 1)) * 100}% - 3px)`, background: m.color }}
          />
        ))}
      </div>

      <div className="font-mono text-xs text-ink-faint whitespace-nowrap tabular-nums">
        {total ? currentIndex + 1 : 0} / {total}
        {trace?.truncated ? "+" : ""}
      </div>

      <select
        aria-label="Playback speed"
        className="font-mono text-xs bg-surface-2 text-ink-dim border border-border rounded-lg px-2 py-1.5 cursor-pointer"
        value={speedMs}
        onChange={(e) => setSpeed(parseInt(e.target.value, 10))}
      >
        {SPEEDS.map((s) => (
          <option key={s.ms} value={s.ms}>
            {s.label}
          </option>
        ))}
      </select>
    </div>
  );
}

function TlButton({ children, primary, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & { primary?: boolean }) {
  return (
    <button
      {...rest}
      className={`w-[34px] h-[34px] rounded-lg border flex items-center justify-center text-xs shrink-0 transition disabled:opacity-40 disabled:cursor-default ${
        primary ? "bg-gradient-to-br from-indigo to-purple border-transparent text-white" : "bg-surface-2 border-border text-ink enabled:hover:border-indigo"
      }`}
    >
      {children}
    </button>
  );
}

function TextButton({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button {...rest} className="px-2 h-[30px] rounded-md border border-border bg-surface-2 text-ink-dim enabled:hover:text-ink enabled:hover:border-indigo transition disabled:opacity-40 whitespace-nowrap">
      {children}
    </button>
  );
}
