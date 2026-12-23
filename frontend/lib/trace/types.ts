/**
 * The language-agnostic execution-trace contract.
 *
 * Every language backend (JS interpreter, Python/Pyodide tracer, C-family
 * interpreter) produces an `ExecutionTrace` of this exact shape, and every
 * panel / canvas in the UI renders purely from it. Adding a language means
 * emitting this shape — nothing in the UI should know which language ran.
 *
 * ## Display values
 * Snapshots are plain, structured-clone-safe data ("display values"):
 *   - primitives: number | string | boolean | null | undefined
 *   - arrays: DisplayValue[]
 *   - objects / struct / class instances: `{ __id?, __class?, ...fields }`
 *   - `{ __kind: "map", entries: [key, value][] }`      (Map, dict w/ non-string keys, HashMap, unordered_map)
 *   - `{ __kind: "set", items: value[] }`               (Set, set, HashSet, unordered_set)
 *   - `{ __kind: "ref", id }`                           (an object already shown elsewhere in the same snapshot — cycles / sharing)
 *   - `{ __kind: "ptr", target, address? }`             (C/C++ pointer that does not point at a heap object)
 *   - `"ƒ name()"`                                      (functions)
 * Keys beginning with `__` are metadata and must never be rendered as fields.
 */

export type LanguageId = "javascript" | "python" | "c" | "cpp" | "java";

export type StepType =
  | "declare"
  | "assign"
  | "update"
  | "branch"
  | "loop-check"
  | "call"
  | "return"
  | "output"
  | "line"
  | "alloc"
  | "free"
  | "exception"
  | "error";

export type DisplayValue = unknown;

export interface Frame {
  name: string;
  line: number | null;
  locals: Record<string, DisplayValue>;
}

export interface HeapCell {
  /** Stable id for the allocation (also used as `__id` on the object it holds). */
  id: number;
  type: string;
  value: DisplayValue;
  freed: boolean;
  line: number | null;
}

export interface TraceStep {
  id: number;
  type: StepType;
  line: number | null;
  column: number | null;
  /** Plain text (never HTML) describing what happened at this step. */
  message: string;
  /** Function names, outermost first. */
  callStack: string[];
  /** Per-frame locals, outermost first (same length as callStack when provided). */
  frames?: Frame[];
  /** Merged visible scope of the innermost frame (inner bindings shadow outer). */
  scope: Record<string, DisplayValue>;
  /**
   * Declared / runtime type names for scope variables, when the language knows
   * them (e.g. "deque", "int[]", "Deque<Integer>", "Node*"). Lets canvases pick
   * stack/queue/heap renderings without guessing from variable names.
   */
  types?: Record<string, string>;
  /** Number of lines of program output produced up to and including this step. */
  outputLength: number;
  /** When the last output line was still open (no newline yet) at this step: its length so far. */
  outputTail?: number;
  /** For `call` steps: the argument values. */
  args?: DisplayValue[];
  /** For `return` steps: the returned value. */
  returnValue?: DisplayValue;
  /** C/C++ heap allocations alive (or freed) at this step. */
  heap?: HeapCell[];
}

export type DiagnosticSeverity = "error" | "warning" | "info";

/**
 * A hint about the user's code. `confirmed` distinguishes things the engine
 * *observed* (a real runtime error, an actual out-of-bounds read) from
 * heuristic suspicions that may be false positives.
 */
export interface Diagnostic {
  severity: DiagnosticSeverity;
  confirmed: boolean;
  line: number | null;
  title: string;
  detail: string;
  /** What the user should look at — never a rewritten solution. */
  hint?: string;
  /** Index of the step where it was observed, when known. */
  stepIndex?: number;
  source: "parser" | "runtime" | "static" | "trace";
}

export type TraceErrorKind = "syntax" | "runtime" | "limit" | "unsupported" | "timeout" | "internal";

export interface TraceError {
  kind: TraceErrorKind;
  message: string;
  line: number | null;
}

export interface ExecutionTrace {
  language: LanguageId;
  steps: TraceStep[];
  /** All program output lines; step.outputLength indexes into this. */
  output: string[];
  error: TraceError | null;
  /** Observations made by the engine while running (e.g. out-of-range reads). */
  diagnostics: Diagnostic[];
  /** True when the step limit cut the run short. */
  truncated: boolean;
}

export interface RunRequest {
  language: LanguageId;
  code: string;
  stdin?: string;
  stepLimit?: number;
}

export const DEFAULT_STEP_LIMIT = 20000;
