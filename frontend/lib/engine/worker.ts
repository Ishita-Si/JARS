/// <reference lib="webworker" />
/**
 * Execution sandbox. Every run happens inside this dedicated Web Worker:
 *  - user code never runs on the server and never touches the page's DOM, cookies or storage;
 *  - the main thread can terminate() the worker at any time (hard timeout for runaway code);
 *  - JS and C/C++/Java are interpreted (no eval / new Function), Python runs in Pyodide's
 *    WebAssembly CPython with the js/pyodide bridge modules blocked.
 */
import type { ExecutionTrace, RunRequest } from "@/lib/trace/types";
import { runJavaScript } from "@/lib/languages/javascript/interpreter";
import { runCFamily } from "@/lib/languages/cfamily/interpreter";
import { runPythonTrace, PyodideLike } from "@/lib/languages/python/runPython";

declare const self: DedicatedWorkerGlobalScope;

export type WorkerRequest = { id: number; type: "run"; req: RunRequest } | { id: number; type: "warmup"; language: RunRequest["language"] };
export type WorkerResponse =
  | { id: number; type: "result"; trace: ExecutionTrace }
  | { id: number; type: "status"; message: string }
  | { id: number; type: "failure"; message: string };

let pyodide: Promise<PyodideLike> | null = null;

function loadPython(id: number): Promise<PyodideLike> {
  if (!pyodide) {
    post({ id, type: "status", message: "Loading Python runtime (first run only)…" });
    const base = `${self.location.origin}/pyodide/`;
    pyodide = (import(/* webpackIgnore: true */ `${base}pyodide.mjs`) as Promise<{ loadPyodide: (o: object) => Promise<unknown> }>)
      .then((m) => m.loadPyodide({ indexURL: base, stdout: () => {}, stderr: () => {} }))
      .then((py) => py as PyodideLike)
      .catch((e) => {
        pyodide = null;
        throw new Error(`Could not load the Python runtime from /pyodide/ (${e instanceof Error ? e.message : String(e)}). Run "npm install" so scripts/copy-pyodide.mjs can copy it.`);
      });
  }
  return pyodide;
}

function post(msg: WorkerResponse) {
  self.postMessage(msg);
}

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === "warmup") {
      if (msg.language === "python") await loadPython(msg.id);
      post({ id: msg.id, type: "status", message: "ready" });
      return;
    }
    const { req } = msg;
    let trace: ExecutionTrace;
    switch (req.language) {
      case "javascript":
        trace = runJavaScript(req.code, { stepLimit: req.stepLimit });
        break;
      case "python": {
        const py = await loadPython(msg.id);
        post({ id: msg.id, type: "status", message: "Running…" });
        trace = runPythonTrace(py, { code: req.code, stdin: req.stdin, stepLimit: req.stepLimit });
        break;
      }
      case "c":
      case "cpp":
      case "java":
        trace = runCFamily(req.code, req.language, { stdin: req.stdin, stepLimit: req.stepLimit });
        break;
      default:
        throw new Error(`Unknown language ${(req as RunRequest).language}`);
    }
    post({ id: msg.id, type: "result", trace });
  } catch (e) {
    post({ id: msg.id, type: "failure", message: e instanceof Error ? e.message : String(e) });
  }
};
