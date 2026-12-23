import type { Diagnostic, ExecutionTrace, LanguageId, TraceStep } from "@/lib/trace/types";
import { detectStructures, StructKind } from "@/lib/visualization/detect";
import { formatValue } from "@/lib/trace/display";

/**
 * Analysis layer. Turns a finished trace (+ the source) into:
 *  - `patterns`: algorithmic techniques the run actually exhibited, and
 *  - `hints`:    things worth looking at, each marked `confirmed` (observed while
 *                running: a crash, a loop that never progressed) or not (a
 *                heuristic suspicion from the source text that may be fine).
 *
 * Hints point at lines and explain; they never contain a rewritten program.
 */

export interface Pattern {
  name: string;
  /** Why we think so, in one short phrase. */
  evidence: string;
}

/** Counts measured from the recorded run (not estimated). */
export interface RunStats {
  steps: number;
  calls: number;
  maxDepth: number;
  /** if / while / for condition evaluations */
  checks: number;
  /** assignments and in-place mutations (push, a[i] = …, map.put …) */
  writes: number;
  allocations: number;
  frees: number;
  outputLines: number;
  /** the loop line whose condition was evaluated most often, with that count */
  hottestLoop: { line: number; iterations: number } | null;
}

export interface Analysis {
  patterns: Pattern[];
  hints: Diagnostic[];
  stats: RunStats;
}

export function computeStats(trace: ExecutionTrace): RunStats {
  const st: RunStats = { steps: trace.steps.length, calls: 0, maxDepth: 0, checks: 0, writes: 0, allocations: 0, frees: 0, outputLines: trace.output.length, hottestLoop: null };
  const loops = new Map<number, number>();
  const base = trace.steps.find((s) => s.type === "call")?.callStack.length ?? 1;
  for (const s of trace.steps) {
    st.maxDepth = Math.max(st.maxDepth, s.callStack.length - base + 1);
    switch (s.type) {
      case "call": st.calls++; break;
      case "branch": st.checks++; break;
      case "loop-check":
        st.checks++;
        if (s.line !== null) loops.set(s.line, (loops.get(s.line) ?? 0) + 1);
        break;
      case "assign": case "update": case "declare": st.writes++; break;
      case "alloc": st.allocations++; break;
      case "free": st.frees++; break;
    }
  }
  const hot = [...loops].sort((a, b) => b[1] - a[1])[0];
  if (hot) st.hottestLoop = { line: hot[0], iterations: hot[1] };
  if (st.calls === 0) st.maxDepth = 0;
  return st;
}

const STRUCT_PATTERN: Partial<Record<StructKind, string>> = {
  "linked-list": "Linked List",
  tree: "Binary Tree",
  "nary-tree": "Tree / Trie",
  graph: "Graph",
  grid: "2-D Grid / DP Table",
  heap: "Heap / Priority Queue",
  stack: "Stack",
  queue: "Queue",
  "union-find": "Union-Find",
  "segment-tree": "Segment Tree",
  fenwick: "Fenwick Tree (BIT)",
  hashmap: "Hash Map",
  set: "Hash Set",
};

function sampleSteps(steps: TraceStep[], max = 60): TraceStep[] {
  if (steps.length <= max) return steps;
  const out: TraceStep[] = [];
  const stride = steps.length / max;
  for (let i = 0; i < max; i++) out.push(steps[Math.floor(i * stride)]);
  out.push(steps[steps.length - 1]);
  return out;
}

export function detectPatterns(trace: ExecutionTrace, code: string): Pattern[] {
  const found = new Map<string, string>();
  const add = (name: string, evidence: string) => {
    if (!found.has(name)) found.set(name, evidence);
  };
  const steps = trace.steps;

  // recursion: a function that appears more than once on the live call stack
  let maxDepth = 0;
  for (const s of steps) {
    if (s.type !== "call") continue;
    const fn = s.callStack[s.callStack.length - 1];
    const depth = s.callStack.filter((f) => f === fn).length;
    if (depth > 1) {
      maxDepth = Math.max(maxDepth, depth);
      add("Recursion", `${fn}() called itself (depth ${maxDepth})`);
    }
  }
  if (found.has("Recursion")) found.set("Recursion", found.get("Recursion")!.replace(/depth \d+/, `max depth ${maxDepth}`));

  // a variable can look like one shape while it is being built (an adjacency list
  // starts as a grid of empty rows), so each variable counts with its latest kind
  const kindOf = new Map<string, StructKind>();
  for (const s of sampleSteps(steps)) for (const st of detectStructures(s)) kindOf.set(st.key, st.kind);
  for (const [key, kind] of kindOf) {
    const p = STRUCT_PATTERN[kind];
    if (p) add(p, `${key} is a ${p.toLowerCase()}`);
  }

  // memoisation: a map/array named like a cache that is read inside a recursive function
  if (found.has("Recursion") && /\b(memo|cache|dp|seen|lookup)\b/i.test(code)) add("Memoization", "recursive calls share a cache");

  // binary search: lo/hi/mid style variables all present in one step
  for (const s of sampleSteps(steps, 200)) {
    const ks = Object.keys(s.scope);
    const has = (re: RegExp) => ks.some((k) => re.test(k));
    if (has(/^(mid|m|middle)$/i) && has(/^(lo|low|l|left|start|begin)$/i) && has(/^(hi|high|r|right|end)$/i)) {
      add("Binary Search", "lo / mid / hi indices narrow a range");
      break;
    }
  }
  // two pointers / sliding window: two index variables into the same array that both move
  const ptrMoves = new Map<string, Set<number>>();
  for (const s of steps) {
    if (s.type !== "assign" && s.type !== "update") continue;
    for (const k of ["left", "right", "l", "r", "i", "j", "lo", "hi", "start", "end", "slow", "fast", "p1", "p2"]) {
      const v = s.scope[k];
      if (typeof v === "number") (ptrMoves.get(k) ?? ptrMoves.set(k, new Set()).get(k)!).add(v);
    }
  }
  const moving = [...ptrMoves].filter(([, vs]) => vs.size > 2).map(([k]) => k);
  if (!found.has("Binary Search")) {
    if (moving.includes("slow") && moving.includes("fast")) add("Fast & Slow Pointers", "slow / fast both advance");
    else if (/window|max_?len|min_?len|cur_?sum|best/i.test(code) && moving.some((k) => /^(left|l|start|lo)$/.test(k)) && moving.some((k) => /^(right|r|end|hi|i)$/.test(k))) add("Sliding Window", "left and right edges both advance");
    else if (moving.some((k) => /^(left|l|lo|start)$/.test(k)) && moving.some((k) => /^(right|r|hi|end)$/.test(k))) add("Two Pointers", "two indices move through the data");
  }
  // sorting: an array (tracked by name) whose contents were rearranged into order
  const first = new Map<string, unknown[]>();
  const latest = new Map<string, unknown[]>();
  for (const s of steps)
    for (const [k, v] of Object.entries(s.scope))
      if (Array.isArray(v) && v.length > 2) {
        if (!first.has(k)) first.set(k, v);
        latest.set(k, v);
      }
  for (const [k, init] of first) {
    const fin = latest.get(k)!;
    if (fin.length !== init.length || !fin.every((x) => typeof x === "number")) continue;
    const nums = fin as number[];
    const sorted = nums.every((x, i) => i === 0 || nums[i - 1] <= x) || nums.every((x, i) => i === 0 || nums[i - 1] >= x);
    // same values, rearranged — filling an array (dist[], dp[]) is not sorting
    const sameValues = [...(init as unknown[])].map(String).sort().join("\u0000") === [...nums].map(String).sort().join("\u0000");
    if (sorted && sameValues && init.some((x, i) => x !== fin[i])) add("Sorting", `${k} ended up in order`);
  }
  // nested loops: a loop-check whose line runs while another loop line is "open" — approximated by distinct loop lines interleaving
  const loopLines = new Set(steps.filter((s) => s.type === "loop-check").map((s) => s.line));
  if (loopLines.size >= 2) {
    let interleave = 0;
    let prev: number | null = null;
    const seq: (number | null)[] = [];
    for (const s of steps) if (s.type === "loop-check" && s.line !== prev) { seq.push(s.line); prev = s.line; }
    for (let i = 2; i < seq.length; i++) if (seq[i] === seq[i - 2] && seq[i] !== seq[i - 1]) interleave++;
    if (interleave >= 2) add("Nested Loops", "an inner loop re-runs for each outer iteration");
  }
  if (found.has("Graph") && found.has("Queue")) add("Breadth-First Search", "a queue drives the graph traversal");
  else if (found.has("Graph") && found.has("Recursion")) add("Depth-First Search", "recursion walks the graph");
  if (found.has("Graph") && found.has("Heap / Priority Queue")) add("Dijkstra / Best-First", "a priority queue orders the graph frontier");
  if (found.has("2-D Grid / DP Table") && /\bdp\b|memo|table/i.test(code)) add("Dynamic Programming", "a table is filled from earlier cells");
  else if (/\bdp\s*[=[]/.test(code)) add("Dynamic Programming", "a dp table is filled from earlier entries");
  return [...found].map(([name, evidence]) => ({ name, evidence }));
}

// ---------------------------------------------------------------- hints

interface ErrorRule {
  test: RegExp;
  title: string;
  explain: string;
  hint: string;
}

const ERROR_RULES: ErrorRule[] = [
  { test: /recursion|call stack|stack overflow|too deep/i, title: "Recursion never stopped", explain: "Each call made another call before returning, until the call stack ran out of space.", hint: "Check the base case: is there an input for which the function returns without recursing, and does every recursive call move closer to it?" },
  { test: /index.*out of (range|bounds)|out-of-bounds|IndexError|ArrayIndexOutOfBounds|StringIndexOutOfBounds|out_of_range/i, title: "Index outside the valid range", explain: "The program read or wrote a position that does not exist. Valid indices are 0 … length − 1.", hint: "Look at the loop bounds and any `+1` / `-1` around the index on this line. Step back a few steps to see the index value just before the failure." },
  { test: /NoneType|null pointer|NullPointer|NULL|nullptr|of null|of undefined|undefined is not/i, title: "Used a value that is null / None", explain: "An operation (field access, method call, dereference) was applied to null/None/undefined.", hint: "Find where this variable was last assigned. Is there a path where it is never set, or a list/tree end (next == null) that the loop does not stop at?" },
  { test: /division by zero|divide by zero|ZeroDivision|\/ by zero/i, title: "Division by zero", explain: "The divisor was 0 at this point.", hint: "Check how the divisor is computed and whether an empty input (length 0, count 0) can reach this line." },
  { test: /KeyError|key not found|not in (dict|map)/i, title: "Missing key", explain: "The program looked up a key that was never inserted.", hint: "Check the key's value at this step in the Variables panel, and whether it should be inserted first (or use a default lookup)." },
  { test: /not defined|was not declared|NameError|cannot find symbol|undeclared/i, title: "Unknown name", explain: "A variable or function is used before it is defined, or is misspelled.", hint: "Compare the spelling with the declaration, and check that it is declared in a scope visible here." },
  { test: /TypeError|not a function|is not callable|unsupported operand|cannot be applied|incompatible/i, title: "Operation on the wrong type", explain: "The values involved do not support this operation (e.g. adding a number to a list, calling a non-function).", hint: "Inspect the operands' current values in the Variables panel; one is probably not the type you expect." },
  { test: /use after free|double free|freed/i, title: "Memory used after it was freed", explain: "The heap block had already been released with free/delete.", hint: "Open the Memory panel and step back to the free/delete that released this block; make sure nothing still points at it afterwards." },
  { test: /uninitiali[sz]ed/i, title: "Uninitialized value", explain: "A variable was read before anything was stored in it.", hint: "Give it a value where it is declared, or make sure every path assigns it before this line." },
  { test: /ValueError|NumberFormatException|invalid literal|InputMismatch/i, title: "Bad value / input", explain: "A conversion received text it could not parse.", hint: "Check the stdin box and the order in which the program reads its input." },
];

function explainError(trace: ExecutionTrace): Diagnostic | null {
  const e = trace.error;
  if (!e) return null;
  const at = trace.steps.length ? trace.steps.length - 1 : undefined;
  if (e.kind === "syntax") return { severity: "error", confirmed: true, line: e.line, title: "Syntax error", detail: e.message, hint: "The code could not be parsed, so nothing ran. Look at this line and the one before it for a missing bracket, colon, semicolon or quote.", source: "parser" };
  if (e.kind === "unsupported") return { severity: "info", confirmed: true, line: e.line, title: "Not supported by the visualizer", detail: e.message, hint: "This is a limit of JARS's engine, not a bug in your code. Rewrite that part with a supported construct to visualize the rest.", source: "parser" };
  if (e.kind === "timeout") return { severity: "error", confirmed: true, line: null, title: "Program did not finish", detail: e.message, hint: "Look for a loop whose condition never becomes false, or a recursion without a reachable base case.", source: "runtime" };
  if (e.kind === "internal") return { severity: "error", confirmed: true, line: e.line, title: "Visualizer error", detail: e.message, hint: "This is a bug in JARS, not necessarily in your code.", source: "runtime" };
  if (e.kind === "limit") return null; // handled by loop analysis
  const rule = ERROR_RULES.find((r) => r.test.test(e.message));
  return {
    severity: "error",
    confirmed: true,
    line: e.line,
    title: rule?.title ?? "Runtime error",
    detail: rule ? `${e.message}\n${rule.explain}` : e.message,
    hint: rule?.hint ?? "Step backwards from the last step to see the values that led to the error.",
    stepIndex: at,
    source: "runtime",
  };
}

/** When the run hit the step limit: find the loop / recursion responsible and whether it made progress. */
function explainLimit(trace: ExecutionTrace): Diagnostic | null {
  if (!trace.truncated && trace.error?.kind !== "limit") return null;
  const steps = trace.steps;
  const tail = steps.slice(-Math.min(steps.length, 3000));
  const loopCounts = new Map<number, number>();
  for (const s of tail) if (s.type === "loop-check" && s.line) loopCounts.set(s.line, (loopCounts.get(s.line) ?? 0) + 1);
  const hot = [...loopCounts].sort((a, b) => b[1] - a[1])[0];
  const calls = tail.filter((s) => s.type === "call").length;
  if (hot && hot[1] > calls) {
    const checks = tail.filter((s) => s.type === "loop-check" && s.line === hot[0]);
    const a = checks[checks.length - 2];
    const b = checks[checks.length - 1];
    const same = a && b && JSON.stringify(a.scope) === JSON.stringify(b.scope);
    return {
      severity: "error",
      confirmed: true,
      line: hot[0],
      title: same ? "Loop is not making progress" : "Loop ran too many times",
      detail: same
        ? `The loop on line ${hot[0]} was checked ${hot[1]}+ times and every variable was identical between the last two checks, so its condition can never change.`
        : `The loop on line ${hot[0]} was still running when the ${steps.length}-step visualization limit was reached.`,
      hint: same ? "Which variable in the loop condition is supposed to change each iteration? Check that it is actually updated inside the loop body." : "If this is expected (large input), try a smaller input so the run fits in the visualizer. Otherwise check the loop's exit condition.",
      stepIndex: steps.indexOf(b ?? checks[0]),
      source: "trace",
    };
  }
  const fn = tail.filter((s) => s.type === "call").pop();
  return {
    severity: "error",
    confirmed: true,
    line: fn?.line ?? null,
    title: "Run exceeded the step limit",
    detail: `The program was still running after ${steps.length} steps${fn ? `, mostly inside ${fn.callStack[fn.callStack.length - 1]}()` : ""}.`,
    hint: "Use a smaller input, or check for a loop / recursion that does not terminate.",
    source: "trace",
  };
}

/** Recursion that keeps getting called with the very same arguments. */
function repeatedRecursion(trace: ExecutionTrace): Diagnostic | null {
  if (!trace.error || !/recursion|call stack|stack overflow|too deep/i.test(trace.error.message)) return null;
  const calls = trace.steps.filter((s) => s.type === "call").slice(-6);
  if (calls.length < 4) return null;
  const sig = (s: TraceStep) => `${s.callStack[s.callStack.length - 1]}(${(s.args ?? []).map((a) => formatValue(a)).join(", ")})`;
  const sigs = calls.map(sig);
  if (sigs.every((x) => x === sigs[0])) {
    return { severity: "error", confirmed: true, line: calls[0].line, title: "Recursive call does not change its arguments", detail: `The last calls were all ${sigs[0]} — the arguments never move toward a base case.`, hint: "Check the arguments passed in the recursive call: should one of them be smaller (n - 1, a shorter slice, a child node)?", source: "trace" };
  }
  return null;
}

/** Functions where some calls return a value and others fall off the end. */
function inconsistentReturns(trace: ExecutionTrace, language: LanguageId): Diagnostic | null {
  const byFn = new Map<string, { some: boolean; none: number; line: number | null; idx: number }>();
  trace.steps.forEach((s, i) => {
    if (s.type !== "return") return;
    const fn = s.callStack[s.callStack.length - 1];
    if (!fn || fn === "<module>" || fn === "main" || fn === "<program>" || /^(__init__|constructor)$/.test(fn)) return;
    const e = byFn.get(fn) ?? { some: false, none: 0, line: null, idx: -1 };
    if (s.returnValue === undefined || (language === "python" && s.returnValue === null)) {
      e.none++;
      if (e.line === null) {
        e.line = s.line;
        e.idx = i;
      }
    } else e.some = true;
    byFn.set(fn, e);
  });
  for (const [fn, e] of byFn) {
    if (e.some && e.none > 0) {
      return { severity: "warning", confirmed: true, line: e.line, title: `${fn}() sometimes returns nothing`, detail: `${fn}() returned a value on some calls but ${language === "python" ? "None" : "undefined"} on ${e.none} call(s).`, hint: "Check every path through the function (each if/else branch, the end of loops) for a missing return.", stepIndex: e.idx, source: "trace" };
    }
  }
  return null;
}

/** Source-level suspicions. These are *potential* issues: marked unconfirmed. */
function staticHints(code: string, language: LanguageId): Diagnostic[] {
  const out: Diagnostic[] = [];
  const lines = code.split("\n");
  lines.forEach((text, i) => {
    const line = i + 1;
    const t = text.replace(/\/\/.*$|#.*$/, "");
    if (language !== "python" && /\bfor\s*\(.*;\s*\w+\s*<=\s*[\w.]+\s*\.\s*(length|size\(\)|length\(\))\s*;/.test(t)) {
      out.push({ severity: "warning", confirmed: false, line, title: "Possible off-by-one", detail: "The loop runs while the index is <= the length, so its last iteration uses index == length, one past the last element.", hint: "If the index is used to access elements, check whether the comparison should be <.", source: "static" });
    }
    if (language === "python" && /range\(\s*len\([^)]*\)\s*\+\s*1\s*\)/.test(t)) {
      out.push({ severity: "warning", confirmed: false, line, title: "Possible off-by-one", detail: "range(len(x) + 1) yields len(x) as the last value, which is not a valid index into x.", hint: "If the loop variable indexes x, check the range bound.", source: "static" });
    }
    if ((language === "c" || language === "cpp" || language === "java" || language === "javascript") && /\b(if|while)\s*\(\s*[A-Za-z_][\w.[\]]*\s*=\s*[^=]/.test(t)) {
      out.push({ severity: "warning", confirmed: false, line, title: "Assignment inside a condition", detail: "`=` assigns; it does not compare. The condition is the assigned value.", hint: "If you meant to compare, check the operator on this line.", source: "static" });
    }
    if (language === "javascript" && /[^=!]==[^=]/.test(t) && !/===/.test(t)) {
      out.push({ severity: "info", confirmed: false, line, title: "Loose equality (==)", detail: "== converts types before comparing (\"1\" == 1 is true).", hint: "Usually fine for same-type values; === avoids surprises.", source: "static" });
    }
    if (language === "python" && /def\s+\w+\(.*=\s*(\[\]|\{\}|set\(\))\s*[,)]/.test(t)) {
      out.push({ severity: "warning", confirmed: false, line, title: "Mutable default argument", detail: "The default list/dict is created once and shared by every call that omits the argument.", hint: "Values appended in one call will still be there in the next. Check whether that is intended.", source: "static" });
    }
    if ((language === "c" || language === "cpp") && /\bgets\s*\(/.test(t)) {
      out.push({ severity: "warning", confirmed: false, line, title: "gets() cannot limit input length", detail: "gets writes past the end of the buffer if the line is longer than it.", hint: "Check the buffer size against the longest possible input.", source: "static" });
    }
  });
  return out;
}

export function analyze(trace: ExecutionTrace, code: string): Analysis {
  const hints: Diagnostic[] = [];
  const push = (d: Diagnostic | null) => {
    if (d && !hints.some((h) => h.title === d.title && h.line === d.line)) hints.push(d);
  };
  push(explainError(trace));
  push(repeatedRecursion(trace));
  push(explainLimit(trace));
  for (const d of trace.diagnostics) push(d);
  push(inconsistentReturns(trace, trace.language));
  // static suspicions only for lines that did not already get a confirmed hint
  for (const d of staticHints(code, trace.language)) if (!hints.some((h) => h.confirmed && h.line === d.line && h.severity === "error")) push(d);
  const rank = (d: Diagnostic) => (d.severity === "error" ? 0 : d.severity === "warning" ? 1 : 2) + (d.confirmed ? 0 : 0.5);
  hints.sort((a, b) => rank(a) - rank(b));
  return { patterns: trace.steps.length ? detectPatterns(trace, code) : [], hints, stats: computeStats(trace) };
}
