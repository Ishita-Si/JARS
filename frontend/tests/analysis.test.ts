import { describe, expect, it } from "vitest";
import { runJavaScript } from "@/lib/languages/javascript/interpreter";
import { runCFamily } from "@/lib/languages/cfamily/interpreter";
import { detectStructures, evalIndex, referencedCells } from "@/lib/visualization/detect";
import { analyze } from "@/lib/analysis/analyze";
import { buildRecursionTree } from "@/lib/visualization/buildRecursionTree";
import { EXAMPLES } from "@/lib/languages/examples";
import type { ExecutionTrace } from "@/lib/trace/types";

const kinds = (t: ExecutionTrace, at = t.steps.length - 1) => detectStructures(t.steps[at]).map((s) => `${s.name}:${s.kind}`);
const findStep = (t: ExecutionTrace, pred: (m: string) => boolean) => t.steps.findIndex((s) => pred(s.message));

describe("structure detection", () => {
  it("linked list absorbs pointer variables into one structure", () => {
    const t = runJavaScript(EXAMPLES.javascript.find((e) => e.name === "Linked List class")!.code);
    const i = t.steps.findIndex((s) => s.type === "loop-check" && typeof s.scope.curr === "object" && s.scope.prev);
    const st = detectStructures(t.steps[i]);
    const lists = st.filter((s) => s.kind === "linked-list");
    expect(lists.length).toBeGreaterThanOrEqual(1);
    expect(lists.flatMap((l) => l.pointers.map((p) => p.name))).toEqual(expect.arrayContaining(["curr"]));
  });

  it("classifies tree, graph, dp grid, map and set", () => {
    const tree = runJavaScript(EXAMPLES.javascript.find((e) => e.name === "BST Insert")!.code);
    expect(kinds(tree)).toContain("root:tree");
    const bfs = runJavaScript(EXAMPLES.javascript.find((e) => e.name === "Graph BFS")!.code);
    const mid = bfs.steps.findIndex((s) => s.scope.visited && s.scope.queue);
    const st = detectStructures(bfs.steps[mid]);
    expect(st.map((s) => `${s.name}:${s.kind}`)).toEqual(expect.arrayContaining(["graph:graph", "visited:set", "queue:queue"]));
    expect(st.find((s) => s.kind === "graph")!.meta.visited).toBeDefined();
    const dp = runJavaScript(EXAMPLES.javascript.find((e) => e.name === "Unique Paths (DP)")!.code);
    expect(kinds(dp, dp.steps.length - 3)).toContain("dp:grid");
    const ts = runJavaScript(EXAMPLES.javascript.find((e) => e.name === "Two Sum (Map)")!.code);
    expect(ts.steps.some((s) => detectStructures(s).some((x) => x.name === "seen" && x.kind === "hashmap"))).toBe(true);
  });

  it("uses declared C++/Java types for stack, queue and heap", () => {
    const t = runCFamily(`#include <bits/stdc++.h>
using namespace std;
int main() { stack<int> s; queue<int> q; priority_queue<int> pq; vector<vector<int>> adj(3);
  s.push(1); q.push(2); pq.push(5); pq.push(9); adj[0].push_back(1); adj[1].push_back(2); adj[2].push_back(0);
  int done = 1; return 0; }`, "cpp", {});
    const k = kinds(t, findStep(t, (m) => m.startsWith("int done")));
    expect(k).toEqual(expect.arrayContaining(["s:stack", "q:queue", "pq:heap", "adj:graph"]));
  });

  it("union-find parent arrays and pointer badges on arrays", () => {
    const t = runJavaScript(`const parent = [0, 1, 2, 3]; const rank = [0, 0, 0, 0];
function find(x) { while (parent[x] !== x) x = parent[x]; return x; }
parent[1] = 0; parent[3] = 2; let i = 1; let r = find(3);`);
    const st = detectStructures(t.steps[t.steps.length - 1]);
    const uf = st.find((s) => s.name === "parent")!;
    expect(uf.kind).toBe("union-find");
    expect(uf.meta.rank).toBeDefined();
    const arr = runJavaScript(`const a = [4, 2, 7]; let lo = 0, hi = 2; let mid = 1;`);
    const s = detectStructures(arr.steps[arr.steps.length - 1]).find((x) => x.name === "a")!;
    expect(s.pointers.map((p) => `${p.name}@${p.target}`)).toEqual(expect.arrayContaining(["lo@0", "hi@2", "mid@1"]));
  });

  it("evaluates index expressions referenced in a step message", () => {
    expect(evalIndex("j+1", { j: 2 })).toBe(3);
    expect(evalIndex("(lo+hi)/2", { lo: 1, hi: 6 })).toBe(3);
    expect(evalIndex("x.y", { x: 1 })).toBeNull();
    const t = runJavaScript(`const a = [3, 1]; let j = 0; if (a[j] > a[j + 1]) { j = 5; }`);
    const br = t.steps.find((s) => s.type === "branch")!;
    expect([...(referencedCells(br).get("a") ?? [])].sort()).toEqual([0, 1]);
  });
});

describe("analysis", () => {
  it("detects recursion, memoization-free fib and sorting", () => {
    const fib = runJavaScript(EXAMPLES.javascript[0].code);
    expect(analyze(fib, EXAMPLES.javascript[0].code).patterns.map((p) => p.name)).toContain("Recursion");
    const bs = EXAMPLES.javascript.find((e) => e.name === "Bubble Sort")!.code;
    const p = analyze(runJavaScript(bs), bs).patterns.map((x) => x.name);
    expect(p).toEqual(expect.arrayContaining(["Sorting", "Nested Loops"]));
  });

  it("explains a crash as an observed error with a pointer, not a fix", () => {
    const code = `function f(n) { return f(n); }\nf(3);`;
    const a = analyze(runJavaScript(code), code);
    expect(a.hints[0]).toMatchObject({ confirmed: true, severity: "error", title: "Recursion never stopped" });
    expect(a.hints.some((h) => h.title === "Recursive call does not change its arguments")).toBe(true);
  });

  it("identifies a non-progressing infinite loop", () => {
    const code = `let i = 0;\nlet s = 0;\nwhile (i < 10) {\n  s = 1;\n}`;
    const t = runJavaScript(code, { stepLimit: 500 });
    const a = analyze(t, code);
    expect(a.hints[0]).toMatchObject({ title: "Loop is not making progress", line: 3, confirmed: true });
  });

  it("marks source-level suspicions as possible, not observed", () => {
    const code = `const a = [1, 2];\nfor (let i = 0; i <= a.length; i++) { }`;
    const a = analyze(runJavaScript(code), code);
    const h = a.hints.find((x) => x.title === "Possible off-by-one")!;
    expect(h.confirmed).toBe(false);
    expect(h.line).toBe(2);
  });

  it("flags functions that only sometimes return", () => {
    const code = `function sign(x) { if (x > 0) return 1; }\nsign(2);\nsign(-1);`;
    const a = analyze(runJavaScript(code), code);
    expect(a.hints.some((h) => h.title === "sign() sometimes returns nothing")).toBe(true);
  });
});

describe("call tree", () => {
  it("rebuilds the C call tree below main and marks unwound frames", () => {
    const t = runCFamily(`int f(int n) { if (n == 0) return 0; return f(n - 1) + 1; }\nint main() { return f(3) - 3; }`, "c", {});
    const roots = buildRecursionTree(t.steps);
    expect(roots[0].name).toBe("f");
    expect(roots[0].args).toEqual([3]);
    expect(roots[0].children[0].children[0].args).toEqual([1]);
    const j = runJavaScript(`function g(n) { if (n === 0) throw new Error("x"); return g(n - 1); }\ntry { g(2); } catch (e) {}\nlet z = 1;`);
    const r = buildRecursionTree(j.steps);
    expect(r[0].threw).toBe(true);
  });
});

describe("run stats and new structure kinds", () => {
  it("counts calls, checks and the hottest loop from the trace", async () => {
    const { runJavaScript } = await import("@/lib/languages/javascript/interpreter");
    const { computeStats } = await import("@/lib/analysis/analyze");
    const t = runJavaScript(`function f(n) { return n <= 1 ? n : f(n - 1) + f(n - 2); }\nlet s = 0;\nfor (let i = 0; i < 5; i++) s += i;\nf(4);`);
    const st = computeStats(t);
    expect(st.calls).toBe(9);
    expect(st.maxDepth).toBe(4);
    expect(st.hottestLoop).toEqual({ line: 3, iterations: 6 });
    expect(st.writes).toBeGreaterThan(5);
  });

  it("detects segment trees and Fenwick trees by name and shape", async () => {
    const { detectStructures, segmentTreeRoot } = await import("@/lib/visualization/detect");
    const step: any = { scope: { seg: [0, 10, 3, 7, 1, 2, 3, 4], bit: [0, 1, 3, 3, 10], tree: [1, 2] }, types: {}, heap: {}, callStack: [] };
    const kinds = Object.fromEntries(detectStructures(step).map((s) => [s.name, s.kind]));
    expect(kinds.seg).toBe("segment-tree");
    expect(kinds.bit).toBe("fenwick");
    expect(kinds.tree).not.toBe("segment-tree"); // too short
    expect(segmentTreeRoot([0, 10, 3, 7, 1, 2, 3, 4])).toBe(1);
    expect(segmentTreeRoot([10, 3, 7, 1, 2, 3, 4])).toBe(0);
  });
});

describe("pattern false positives", () => {
  it("BFS distances filling in order are not sorting, and the adjacency list is not a grid", async () => {
    const { runCFamily } = await import("@/lib/languages/cfamily/interpreter");
    const { analyze } = await import("@/lib/analysis/analyze");
    const code = `#include <bits/stdc++.h>
using namespace std;
int main() {
  int n = 5;
  vector<vector<int>> adj(n);
  vector<pair<int,int>> edges = {{0,1},{0,2},{1,3},{2,3},{3,4}};
  for (auto& e : edges) { adj[e.first].push_back(e.second); adj[e.second].push_back(e.first); }
  vector<int> dist(n, -1);
  queue<int> q; q.push(0); dist[0] = 0;
  while (!q.empty()) { int u = q.front(); q.pop(); for (int v : adj[u]) if (dist[v] == -1) { dist[v] = dist[u] + 1; q.push(v); } }
  return 0;
}`;
    const names = analyze(runCFamily(code, "cpp", {}), code).patterns.map((p) => p.name);
    expect(names).toContain("Breadth-First Search");
    expect(names).not.toContain("Sorting");
    expect(names).not.toContain("2-D Grid / DP Table");
  });
});
