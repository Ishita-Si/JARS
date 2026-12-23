import { create } from "zustand";
import type { ExecutionTrace, LanguageId, TraceStep } from "@/lib/trace/types";
import { runInSandbox, warmUp } from "@/lib/engine/runner";
import { analyze, Analysis } from "@/lib/analysis/analyze";
import { LANGUAGES } from "@/lib/languages/registry";

interface ExecutionState {
  language: LanguageId;
  code: string;
  stdin: string;
  /** Unsaved code per language, so switching languages does not lose work. */
  drafts: Partial<Record<LanguageId, { code: string; stdin: string }>>;
  trace: ExecutionTrace | null;
  analysis: Analysis | null;
  /** Code the current trace was produced from (editor edits after a run make it stale). */
  tracedCode: string | null;
  running: boolean;
  status: string | null;
  currentIndex: number;
  playing: boolean;
  speedMs: number;
  /** Editor lines the user marked; playback and "continue" stop on them. */
  breakpoints: number[];

  setLanguage: (lang: LanguageId) => void;
  setCode: (code: string) => void;
  setStdin: (stdin: string) => void;
  loadExample: (lang: LanguageId, index: number) => void;
  /** Loads a program from a share link (language + code + stdin). */
  loadProgram: (lang: LanguageId, code: string, stdin: string) => void;
  runCode: () => Promise<void>;
  goTo: (index: number) => void;
  next: () => void;
  prev: () => void;
  restart: () => void;
  toEnd: () => void;
  play: () => void;
  pause: () => void;
  toggleBreakpoint: (line: number) => void;
  clearBreakpoints: () => void;
  /** Next step in the same or an outer frame (skips over calls). */
  stepOver: () => void;
  /** Next step after the current function returns. */
  stepOut: () => void;
  /** Previous step in the same or an outer frame. */
  stepBackOver: () => void;
  /** Jump forward to the next step on a breakpoint line (or the end). */
  continueToBreakpoint: () => void;
  setSpeed: (ms: number) => void;
  currentStep: () => TraceStep | null;
}

let playTimer: ReturnType<typeof setInterval> | null = null;

export const useExecutionStore = create<ExecutionState>((set, get) => ({
  language: "python",
  code: "",
  stdin: "",
  drafts: {},
  trace: null,
  analysis: null,
  tracedCode: null,
  running: false,
  status: null,
  currentIndex: 0,
  playing: false,
  speedMs: 700,
  breakpoints: [],

  setLanguage: (lang) => {
    const { language, code, stdin, drafts } = get();
    if (lang === language) return;
    get().pause();
    const saved = { ...drafts, [language]: { code, stdin } };
    const next = saved[lang] ?? { code: LANGUAGES[lang].examples[0].code, stdin: LANGUAGES[lang].examples[0].stdin ?? "" };
    set({ language: lang, drafts: saved, code: next.code, stdin: next.stdin, trace: null, analysis: null, tracedCode: null, currentIndex: 0, status: null, breakpoints: [] });
    warmUp(lang);
  },

  setCode: (code) => set({ code }),
  setStdin: (stdin) => set({ stdin }),

  loadExample: (lang, index) => {
    const ex = LANGUAGES[lang].examples[index];
    if (!ex) return;
    if (lang !== get().language) get().setLanguage(lang);
    get().pause();
    set({ code: ex.code, stdin: ex.stdin ?? "", trace: null, analysis: null, tracedCode: null, currentIndex: 0, breakpoints: [] });
  },

  loadProgram: (lang, code, stdin) => {
    if (lang !== get().language) get().setLanguage(lang);
    get().pause();
    set({ code, stdin, trace: null, analysis: null, tracedCode: null, currentIndex: 0, breakpoints: [] });
  },

  runCode: async () => {
    const { code, stdin, language, running } = get();
    if (running) return;
    get().pause();
    set({ running: true, status: language === "python" ? "Starting Python…" : "Running…" });
    const trace = await runInSandbox({ language, code, stdin }, (status) => set({ status }));
    // the user may have switched language while we waited
    if (get().language !== language) {
      set({ running: false, status: null });
      return;
    }
    const analysis = analyze(trace, code);
    // open on the failing step when the program crashed, otherwise at the start
    const startAt = trace.error && trace.error.kind !== "syntax" && trace.steps.length > 0 ? trace.steps.length - 1 : 0;
    set({ trace, analysis, tracedCode: code, currentIndex: startAt, running: false, status: null });
  },

  goTo: (index) => {
    const { trace } = get();
    if (!trace || trace.steps.length === 0) return;
    set({ currentIndex: Math.max(0, Math.min(trace.steps.length - 1, index)) });
  },
  next: () => get().goTo(get().currentIndex + 1),
  prev: () => get().goTo(get().currentIndex - 1),
  restart: () => {
    get().pause();
    set({ currentIndex: 0 });
  },
  toEnd: () => {
    get().pause();
    get().goTo(Number.MAX_SAFE_INTEGER);
  },

  play: () => {
    const { trace } = get();
    if (!trace || trace.steps.length === 0) return;
    if (get().currentIndex >= trace.steps.length - 1) set({ currentIndex: 0 });
    set({ playing: true });
    if (playTimer) clearInterval(playTimer);
    playTimer = setInterval(() => {
      const { currentIndex, trace: t, breakpoints } = get();
      if (!t || currentIndex >= t.steps.length - 1) {
        get().pause();
        return;
      }
      const next = currentIndex + 1;
      set({ currentIndex: next });
      // pause when arriving on a breakpoint line
      const line = t.steps[next].line;
      if (line !== null && breakpoints.includes(line) && t.steps[currentIndex].line !== line) get().pause();
    }, get().speedMs);
  },

  pause: () => {
    if (playTimer) clearInterval(playTimer);
    playTimer = null;
    set({ playing: false });
  },

  toggleBreakpoint: (line) => {
    const bp = get().breakpoints;
    set({ breakpoints: bp.includes(line) ? bp.filter((l) => l !== line) : [...bp, line].sort((a, b) => a - b) });
  },
  clearBreakpoints: () => set({ breakpoints: [] }),

  stepOver: () => {
    const { trace, currentIndex } = get();
    if (!trace) return;
    const depth = trace.steps[currentIndex]?.callStack.length ?? 0;
    const i = trace.steps.findIndex((s, k) => k > currentIndex && s.callStack.length <= depth);
    get().goTo(i < 0 ? trace.steps.length - 1 : i);
  },
  stepOut: () => {
    const { trace, currentIndex } = get();
    if (!trace) return;
    const depth = trace.steps[currentIndex]?.callStack.length ?? 0;
    const i = trace.steps.findIndex((s, k) => k > currentIndex && s.callStack.length < depth);
    get().goTo(i < 0 ? trace.steps.length - 1 : i);
  },
  stepBackOver: () => {
    const { trace, currentIndex } = get();
    if (!trace) return;
    const depth = trace.steps[currentIndex]?.callStack.length ?? 0;
    for (let k = currentIndex - 1; k >= 0; k--) {
      if (trace.steps[k].callStack.length <= depth) return get().goTo(k);
    }
    get().goTo(0);
  },
  continueToBreakpoint: () => {
    const { trace, currentIndex, breakpoints } = get();
    if (!trace) return;
    get().pause();
    const cur = trace.steps[currentIndex]?.line;
    const i = trace.steps.findIndex((s, k) => k > currentIndex && s.line !== null && breakpoints.includes(s.line) && (s.line !== cur || trace.steps[k - 1].line !== cur));
    get().goTo(i < 0 ? trace.steps.length - 1 : i);
  },

  setSpeed: (ms) => {
    set({ speedMs: ms });
    if (get().playing) get().play();
  },

  currentStep: () => {
    const { trace, currentIndex } = get();
    if (!trace || trace.steps.length === 0) return null;
    return trace.steps[currentIndex] ?? null;
  },
}));

/** Previous step (for change highlighting), or null at the start. */
export function usePrevStep(): TraceStep | null {
  return useExecutionStore((s) => (s.trace && s.currentIndex > 0 ? s.trace.steps[s.currentIndex - 1] ?? null : null));
}
