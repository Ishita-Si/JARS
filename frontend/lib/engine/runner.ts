import type { ExecutionTrace, LanguageId, RunRequest } from "@/lib/trace/types";
import type { WorkerRequest, WorkerResponse } from "./worker";

/** Wall-clock limits. Python gets extra time on its first run to download the runtime. */
const RUN_TIMEOUT_MS = 10_000;
const PYTHON_LOAD_TIMEOUT_MS = 90_000;

let worker: Worker | null = null;
let nextId = 1;
let pythonReady = false;

function getWorker(): Worker {
  if (!worker) worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
  return worker;
}

function killWorker() {
  worker?.terminate();
  worker = null;
  pythonReady = false;
}

function failedTrace(language: LanguageId, kind: "timeout" | "internal", message: string): ExecutionTrace {
  return { language, steps: [], output: [], error: { kind, message, line: null }, diagnostics: [], truncated: false };
}

/**
 * Runs code in the sandbox worker. If it does not answer in time the worker is
 * terminated (killing whatever the user code was doing) and a fresh one is used next time.
 */
export function runInSandbox(req: RunRequest, onStatus?: (message: string) => void): Promise<ExecutionTrace> {
  const w = getWorker();
  const id = nextId++;
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        cleanup();
        killWorker();
        resolve(failedTrace(req.language, "timeout", `Execution was stopped after ${Math.round(ms / 1000)} s. The program is probably stuck in a loop that never ends, or is doing far more work than can be visualized.`));
      }, ms);
    };
    const onMessage = (ev: MessageEvent<WorkerResponse>) => {
      const m = ev.data;
      if (m.id !== id) return;
      if (m.type === "status") {
        if (m.message === "Running…") {
          pythonReady = true;
          arm(RUN_TIMEOUT_MS);
        }
        onStatus?.(m.message);
        return;
      }
      cleanup();
      resolve(m.type === "result" ? m.trace : failedTrace(req.language, "internal", m.message));
    };
    const onError = (ev: ErrorEvent) => {
      cleanup();
      killWorker();
      resolve(failedTrace(req.language, "internal", `The execution sandbox crashed: ${ev.message || "unknown error"}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      w.removeEventListener("message", onMessage);
      w.removeEventListener("error", onError);
    };
    w.addEventListener("message", onMessage);
    w.addEventListener("error", onError);
    arm(req.language === "python" && !pythonReady ? PYTHON_LOAD_TIMEOUT_MS : RUN_TIMEOUT_MS);
    const msg: WorkerRequest = { id, type: "run", req };
    w.postMessage(msg);
  });
}

/** Starts loading a runtime in the background (used when the user picks Python). */
export function warmUp(language: LanguageId) {
  if (language !== "python" || pythonReady) return;
  const msg: WorkerRequest = { id: nextId++, type: "warmup", language };
  getWorker().postMessage(msg);
}
