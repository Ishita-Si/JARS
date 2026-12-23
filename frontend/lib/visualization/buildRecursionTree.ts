import type { TraceStep } from "@/lib/trace/types";

export interface RecursionNode {
  id: number;
  name: string;
  args: unknown[];
  callStepIndex: number;
  returnStepIndex: number | null;
  returnValue?: unknown;
  /** true when the call ended by an exception / error instead of returning */
  threw: boolean;
  children: RecursionNode[];
  /** Same function with the same primitive arguments was called earlier (overlapping subproblem). */
  repeat: boolean;
  /** A repeat that returned without recursing although the first such call did — i.e. a cache/memo hit. */
  cacheHit: boolean;
}

/** Signature over primitive arguments only (a memo table / array passed along is ignored). */
function callSig(n: RecursionNode): string {
  const prim = n.args.map((a) => (a === null || typeof a !== "object" ? JSON.stringify(a) ?? "undefined" : "·"));
  return `${n.name}(${prim.join(",")})`;
}

function markRepeats(roots: RecursionNode[]) {
  const first = new Map<string, RecursionNode>();
  const all: RecursionNode[] = [];
  const walk = (n: RecursionNode) => {
    all.push(n);
    n.children.forEach(walk);
  };
  roots.forEach(walk);
  all.sort((a, b) => a.callStepIndex - b.callStepIndex);
  for (const n of all) {
    if (n.args.length === 0) continue;
    const sig = callSig(n);
    const orig = first.get(sig);
    if (!orig) {
      first.set(sig, n);
      continue;
    }
    n.repeat = true;
    n.cacheHit = n.children.length === 0 && orig.children.length > 0;
  }
}

export type NodeStatus = "pending" | "active" | "done";

/** Rebuilds the call tree by replaying call/return steps with a stack (one pass). */
export function buildRecursionTree(steps: TraceStep[]): RecursionNode[] {
  const roots: RecursionNode[] = [];
  const stack: RecursionNode[] = [];
  // frames that exist without a call step (JS "<main>", Python "<module>")
  const firstCall = steps.find((s) => s.type === "call");
  const base = firstCall ? firstCall.callStack.length - 1 : 0;
  const unwind = (depth: number, index: number) => {
    // frames that disappeared without a return step were unwound by an exception
    while (stack.length + base > depth) {
      const n = stack.pop()!;
      n.threw = true;
      n.returnStepIndex = index;
    }
  };
  steps.forEach((step, index) => {
    if (step.type === "call") {
      unwind(step.callStack.length - 1, index);
      const node: RecursionNode = {
        id: step.id,
        name: step.callStack[step.callStack.length - 1] ?? "fn",
        args: step.args ?? [],
        callStepIndex: index,
        returnStepIndex: null,
        threw: false,
        children: [],
        repeat: false,
        cacheHit: false,
      };
      if (stack.length > 0) stack[stack.length - 1].children.push(node);
      else roots.push(node);
      stack.push(node);
    } else if (step.type === "return") {
      unwind(step.callStack.length, index);
      const node = stack.pop();
      if (node) {
        node.returnStepIndex = index;
        node.returnValue = step.returnValue;
      }
    } else {
      unwind(step.callStack.length, index);
    }
  });
  // C/C++/Java record main() itself as a call: show what main called instead
  const shown = roots.length === 1 && /(^|\.)main$/.test(roots[0].name) && roots[0].children.length > 0 ? roots[0].children : roots;
  markRepeats(shown);
  return shown;
}

/** A call tree is worth drawing when some function calls itself or there are several user calls. */
export function hasInterestingCalls(steps: TraceStep[]): boolean {
  let calls = 0;
  for (const s of steps) {
    if (s.type !== "call") continue;
    calls++;
    const fn = s.callStack[s.callStack.length - 1];
    if (s.callStack.indexOf(fn) !== s.callStack.length - 1) return true;
  }
  return calls >= 3;
}

export function nodeStatus(node: RecursionNode, currentIndex: number): NodeStatus {
  if (currentIndex < node.callStepIndex) return "pending";
  if (node.returnStepIndex !== null && currentIndex >= node.returnStepIndex) return "done";
  return "active";
}

export function countNodes(nodes: RecursionNode[]): number {
  return nodes.reduce((n, x) => n + 1 + countNodes(x.children), 0);
}
