"use client";

import { useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useExecutionStore } from "@/store/useExecutionStore";
import { useAuthStore } from "@/store/useAuthStore";
import Timeline from "@/components/Timeline";
import VariableInspector from "@/components/VariableInspector";
import CallStackView from "@/components/CallStackView";
import ConsolePanel, { StdinBox, StepMessage } from "@/components/ConsolePanel";
import HintsPanel from "@/components/HintsPanel";
import VisualizationCanvas from "@/components/VisualizationCanvas";
import AuthModal from "@/components/AuthModal";
import SessionsPanel from "@/components/SessionsPanel";
import AskJarsPanel from "@/components/AskJarsPanel";
import ResizableSplit from "@/components/ResizableSplit";
import { detectLanguage, LANGUAGE_ORDER, LANGUAGES } from "@/lib/languages/registry";
import { decodeShareFromLocation, encodeShare } from "@/lib/share";

// Monaco touches window/navigator — must load client-side only.
const CodeEditor = dynamic(() => import("@/components/CodeEditor"), {
  ssr: false,
  loading: () => <div className="h-full flex items-center justify-center font-mono text-xs text-ink-faint">Loading editor…</div>,
});

function useIsDesktop() {
  const [desktop, setDesktop] = useState(true);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const on = () => setDesktop(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return desktop;
}

function LanguageTabs() {
  const language = useExecutionStore((s) => s.language);
  const setLanguage = useExecutionStore((s) => s.setLanguage);
  return (
    <div role="tablist" aria-label="Language" className="flex items-center gap-1 bg-bg-2 border border-border-soft rounded-lg p-0.5 overflow-x-auto">
      {LANGUAGE_ORDER.map((id) => (
        <button
          key={id}
          role="tab"
          aria-selected={language === id}
          onClick={() => setLanguage(id)}
          className={`font-mono text-[0.72rem] px-2.5 py-1 rounded-md transition whitespace-nowrap ${
            language === id ? "bg-indigo-soft text-ink border border-indigo/50" : "text-ink-dim hover:text-ink border border-transparent"
          }`}
        >
          {LANGUAGES[id].label}
        </button>
      ))}
    </div>
  );
}

function ExamplesMenu() {
  const language = useExecutionStore((s) => s.language);
  const loadExample = useExecutionStore((s) => s.loadExample);
  const examples = LANGUAGES[language].examples;
  return (
    <select
      aria-label="Load an example"
      value=""
      onChange={(e) => e.target.value !== "" && loadExample(language, Number(e.target.value))}
      className="font-mono text-[0.72rem] bg-surface-2 text-ink-dim border border-border rounded-lg px-2 py-1.5 cursor-pointer hover:border-indigo transition max-w-[11rem]"
    >
      <option value="">Examples…</option>
      {examples.map((ex, i) => (
        <option key={ex.name} value={i}>
          {ex.topic} · {ex.name}
        </option>
      ))}
    </select>
  );
}

function EngineInfo() {
  const language = useExecutionStore((s) => s.language);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const info = LANGUAGES[language];
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [open]);
  return (
    <div ref={ref} className="relative">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="w-7 h-7 rounded-md border border-border text-ink-faint hover:text-ink hover:border-indigo text-xs transition" title="How this language runs">
        i
      </button>
      {open && (
        <div className="absolute right-0 top-9 z-30 w-72 rounded-lg border border-border bg-surface p-3 shadow-2xl text-xs space-y-2">
          <div className="text-ink">{info.engine}</div>
          <div>
            <div className="font-mono text-[0.6rem] uppercase tracking-wider text-ink-faint mb-1">Not supported yet</div>
            <ul className="list-disc pl-4 text-ink-dim space-y-0.5">
              {info.limitations.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
          <div className="text-ink-faint text-[0.65rem]">Code runs in a sandboxed Web Worker in your browser and is never executed on a server.</div>
        </div>
      )}
    </div>
  );
}

/** Nudges when the pasted code looks like a different language than the selected one. */
function LanguageMismatch() {
  const code = useExecutionStore((s) => s.code);
  const language = useExecutionStore((s) => s.language);
  const setLanguage = useExecutionStore((s) => s.setLanguage);
  const setCode = useExecutionStore((s) => s.setCode);
  const guess = detectLanguage(code);
  if (!guess || guess === language) return null;
  return (
    <div className="px-4 py-1.5 border-b border-border-soft bg-amber/5 font-mono text-[0.68rem] text-amber flex items-center gap-2 flex-wrap">
      This looks like {LANGUAGES[guess].label}.
      <button
        className="underline hover:text-ink"
        onClick={() => {
          const keep = code;
          setLanguage(guess);
          setCode(keep);
        }}
      >
        Switch to {LANGUAGES[guess].label}
      </button>
    </div>
  );
}

/** Syntax / unsupported errors stop the run before any step exists: show them under the editor. */
function ErrorBanner() {
  const trace = useExecutionStore((s) => s.trace);
  if (!trace?.error || trace.steps.length > 0) return null;
  const label = trace.error.kind === "syntax" ? "Syntax error" : trace.error.kind === "unsupported" ? "Not supported" : trace.error.kind === "timeout" ? "Stopped" : "Error";
  return (
    <div className="border-t border-coral/40 bg-coral/5 px-4 py-2 font-mono text-xs text-coral whitespace-pre-wrap">
      <span className="font-semibold">{label}{trace.error.line ? ` (line ${trace.error.line})` : ""}: </span>
      {trace.error.message}
    </div>
  );
}

function ShareButton() {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const share = async () => {
    const { language, code, stdin } = useExecutionStore.getState();
    try {
      const url = await encodeShare({ language, code, stdin });
      history.replaceState(null, "", url);
      await navigator.clipboard.writeText(url);
      setState("copied");
    } catch {
      setState("failed");
    }
    setTimeout(() => setState("idle"), 2000);
  };
  return (
    <button
      onClick={share}
      title="Copy a link containing this code (the code is stored in the link itself, not on a server)"
      className="font-mono text-[0.72rem] px-2.5 py-1.5 rounded-md border border-border text-ink-dim hover:text-ink hover:border-indigo transition whitespace-nowrap"
    >
      {state === "copied" ? "link copied" : state === "failed" ? "copy failed" : "share"}
    </button>
  );
}

function RunButton() {
  const runCode = useExecutionStore((s) => s.runCode);
  const running = useExecutionStore((s) => s.running);
  return (
    <button
      onClick={runCode}
      disabled={running}
      title="Run (Ctrl/⌘ + Enter)"
      className="font-sans font-semibold text-sm px-4 sm:px-5 py-2 rounded-lg bg-gradient-to-br from-indigo to-[#8f6bff] text-white shadow-lg shadow-indigo/30 enabled:hover:-translate-y-0.5 transition disabled:opacity-60 whitespace-nowrap"
    >
      {running ? "Running…" : "▶ Run & Visualize"}
    </button>
  );
}

function EditorPane() {
  return (
    <div className="h-full flex flex-col border-r border-border-soft min-h-0">
      <LanguageMismatch />
      <div className="flex-1 min-h-0">
        <CodeEditor />
      </div>
      <ErrorBanner />
    </div>
  );
}

function DetailsPane() {
  return (
    <div className="h-full p-3 sm:p-4 flex flex-col gap-3 overflow-auto">
      <StepMessage />
      <div className="grid gap-3 grid-cols-1 xl:grid-cols-2">
        <ConsolePanel />
        <StdinBox />
      </div>
      <div className="grid gap-3 grid-cols-1 md:grid-cols-[2fr_1fr]">
        <VariableInspector />
        <CallStackView />
      </div>
      <HintsPanel />
      <AskJarsPanel />
    </div>
  );
}

export default function VisualizerPage() {
  const code = useExecutionStore((s) => s.code);
  const language = useExecutionStore((s) => s.language);
  const loadExample = useExecutionStore((s) => s.loadExample);
  const hydrate = useAuthStore((s) => s.hydrate);
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const authReady = useAuthStore((s) => s.ready);
  const expired = useAuthStore((s) => s.expired);
  const dismissExpired = useAuthStore((s) => s.dismissExpired);
  const [authOpen, setAuthOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const desktop = useIsDesktop();

  useEffect(() => {
    if (!code) loadExample(language, 0);
    // a share link (#s=...) replaces the starter example
    decodeShareFromLocation().then((p) => p && useExecutionStore.getState().loadProgram(p.language, p.code, p.stdin));
    hydrate();
    // Ctrl/Cmd+Enter anywhere on the page runs the code
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        useExecutionStore.getState().runCode();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main className="min-h-screen relative z-10">
      {(authOpen || expired) && (
        <AuthModal
          onClose={() => {
            setAuthOpen(false);
            dismissExpired();
          }}
        />
      )}
      {sessionsOpen && user && <SessionsPanel onClose={() => setSessionsOpen(false)} />}

      <nav className="border-b border-border-soft sticky top-0 z-20 backdrop-blur-lg bg-bg/70">
        <div className="max-w-[1500px] mx-auto px-4 sm:px-7 py-3 flex items-center justify-between gap-4">
          <Link href="/" className="font-display font-bold text-lg flex items-center gap-2 shrink-0">
            <span className="w-6 h-6 rounded-md bg-gradient-to-br from-indigo to-purple flex items-center justify-center text-xs font-mono font-semibold">J</span>
            JARS
          </Link>
          {user ? (
            <div className="flex items-center gap-3 shrink-0">
              <button
                onClick={() => setSessionsOpen(true)}
                className="font-mono text-[0.72rem] px-3 py-1.5 rounded-md border border-border bg-surface-2 text-ink-dim hover:text-ink hover:border-indigo transition"
              >
                My Sessions
              </button>
              <span className="text-xs text-ink-faint font-mono hidden md:inline">{user.email}</span>
              <button onClick={logout} className="text-xs text-ink-faint hover:text-coral transition">
                Log out
              </button>
            </div>
          ) : (
            <button
              onClick={() => setAuthOpen(true)}
              // hidden (but still taking up space) until we know if a saved session exists
              className={`font-semibold text-sm px-4 py-1.5 rounded-lg bg-surface-2 border border-border hover:border-indigo transition shrink-0 ${authReady ? "" : "invisible"}`}
            >
              Sign in
            </button>
          )}
        </div>
      </nav>

      <div className="max-w-[1500px] mx-auto px-2 sm:px-7 py-4 sm:py-6">
        <div className="rounded-2xl border border-border bg-gradient-to-b from-surface to-bg-2 overflow-hidden shadow-2xl">
          <div className="flex items-center justify-between gap-2 px-3 sm:px-5 py-2.5 border-b border-border-soft flex-wrap">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <LanguageTabs />
              <ExamplesMenu />
              <span className="font-mono text-xs text-ink-faint hidden sm:inline">{LANGUAGES[language].fileName}</span>
            </div>
            <div className="flex items-center gap-2">
              <EngineInfo />
              <ShareButton />
              <RunButton />
            </div>
          </div>

          {desktop ? (
            <div className="h-[calc(100vh-190px)] min-h-[560px]">
              <ResizableSplit
                direction="horizontal"
                defaultSize={42}
                min={25}
                max={70}
                first={<EditorPane />}
                second={
                  <ResizableSplit
                    direction="vertical"
                    defaultSize={58}
                    min={20}
                    max={85}
                    first={
                      <div className="h-full bg-bg-2/40 flex">
                        <VisualizationCanvas />
                      </div>
                    }
                    second={<DetailsPane />}
                  />
                }
              />
            </div>
          ) : (
            <div className="flex flex-col">
              <div className="h-[45vh] min-h-[280px]">
                <EditorPane />
              </div>
              <div className="sticky top-[57px] z-10 bg-surface border-y border-border-soft">
                <Timeline />
              </div>
              <div className="min-h-[320px] bg-bg-2/40 flex border-b border-border-soft">
                <VisualizationCanvas />
              </div>
              <DetailsPane />
            </div>
          )}

          {desktop && <Timeline />}
        </div>

        <p className="text-center text-ink-faint font-mono text-[0.68rem] mt-4 px-4">
          Your code really runs: JavaScript and C/C++/Java on JARS&apos;s own interpreters, Python on CPython (WebAssembly), all inside a sandboxed worker in your browser.
        </p>
      </div>
    </main>
  );
}
