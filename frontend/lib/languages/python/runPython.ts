import { PYTHON_TRACER_SOURCE } from "./tracer";
import { DEFAULT_STEP_LIMIT, ExecutionTrace, RunRequest } from "@/lib/trace/types";

/** The subset of the Pyodide API we use (keeps this file testable in Node). */
export interface PyodideLike {
  runPython(code: string): unknown;
  globals: { get(name: string): any };
}

const installed = new WeakSet<object>();

function revive(_key: string, value: unknown) {
  if (value === "__inf__") return Infinity;
  if (value === "__-inf__") return -Infinity;
  if (value === "__nan__") return NaN;
  return value;
}

/** Runs user Python inside an already-loaded Pyodide instance and returns the trace. */
export function runPythonTrace(py: PyodideLike, req: Pick<RunRequest, "code" | "stdin" | "stepLimit">): ExecutionTrace {
  if (!installed.has(py)) {
    py.runPython(PYTHON_TRACER_SOURCE);
    installed.add(py);
  }
  const fn = py.globals.get("_jars_run");
  let json: string;
  try {
    json = fn(req.code, req.stdin ?? "", req.stepLimit ?? DEFAULT_STEP_LIMIT);
  } finally {
    fn.destroy?.();
  }
  const raw = JSON.parse(json, revive);
  return {
    language: "python",
    steps: raw.steps,
    output: raw.output,
    error: raw.error,
    diagnostics: [],
    truncated: raw.error?.kind === "limit",
  };
}
