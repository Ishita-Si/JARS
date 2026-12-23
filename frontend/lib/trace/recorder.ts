import type { Diagnostic, ExecutionTrace, LanguageId, TraceError, TraceStep } from "./types";

export class StepLimitError extends Error {
  constructor(limit: number) {
    super(`Stopped after ${limit} steps — this may be an infinite loop, or the input is too large to visualize step by step.`);
  }
}

/**
 * Shared bookkeeping for interpreter-style engines: numbers steps, enforces the
 * step limit, buffers program output into lines, and de-duplicates runtime
 * diagnostics. Engines decide *what* to snapshot; this decides how it's stored.
 */
export class TraceRecorder {
  readonly steps: TraceStep[] = [];
  readonly output: string[] = [];
  readonly diagnostics: Diagnostic[] = [];
  private partial = false; // last output line is still open (no trailing \n yet)
  private diagKeys = new Set<string>();

  constructor(readonly language: LanguageId, readonly limit: number) {}

  push(step: Omit<TraceStep, "id" | "outputLength">): void {
    // The final "error" step is always allowed, so a limit stop still shows where it stopped.
    if (this.steps.length >= this.limit && step.type !== "error") throw new StepLimitError(this.limit);
    const st: TraceStep = { ...step, id: this.steps.length + 1, outputLength: this.output.length };
    if (this.partial && this.output.length) st.outputTail = this.output[this.output.length - 1].length;
    this.steps.push(st);
  }

  /** Writes raw program output, splitting on newlines (printf/print(end="") friendly). */
  write(text: string): void {
    if (!text) return;
    const parts = text.split("\n");
    parts.forEach((part, i) => {
      if (i === 0 && this.partial) this.output[this.output.length - 1] += part;
      else if (i < parts.length - 1 || part !== "") this.output.push(part);
    });
    this.partial = !text.endsWith("\n");
    if (this.output.length > 5000) this.output.splice(0, this.output.length - 5000);
  }

  /** Writes one full line (console.log / println semantics). */
  writeLine(text: string): void {
    this.write(text + "\n");
  }

  /** Adds a diagnostic once per (key) — e.g. once per line for a repeated out-of-range read. */
  diagnose(key: string, d: Omit<Diagnostic, "stepIndex">): void {
    if (this.diagKeys.has(key) || this.diagnostics.length > 50) return;
    this.diagKeys.add(key);
    this.diagnostics.push({ ...d, stepIndex: Math.max(0, this.steps.length - 1) });
  }

  finish(error: TraceError | null): ExecutionTrace {
    return {
      language: this.language,
      steps: this.steps,
      output: this.output,
      error,
      diagnostics: this.diagnostics,
      truncated: error?.kind === "limit",
    };
  }
}
