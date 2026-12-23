import { beforeAll, describe, expect, it } from "vitest";
import path from "node:path";
import { loadPyodide } from "pyodide";
import { EXAMPLES } from "@/lib/languages/examples";
import { runJavaScript } from "@/lib/languages/javascript/interpreter";
import { runCFamily } from "@/lib/languages/cfamily/interpreter";
import { runPythonTrace, PyodideLike } from "@/lib/languages/python/runPython";

let py: PyodideLike;
beforeAll(async () => {
  py = (await loadPyodide({ indexURL: path.resolve(__dirname, "../node_modules/pyodide") + path.sep })) as unknown as PyodideLike;
}, 120000);

const EXPECTED_OUTPUT: Record<string, string[]> = {
  "javascript/Recursive Fibonacci": ["fib(5) = 5"],
  "javascript/Bubble Sort": ["sorted: [1, 2, 3, 5, 8, 9]"],
  "javascript/Two Sum (Map)": ["[0, 1]"],
  "javascript/Linked List class": ["4 3"],
  "javascript/Graph BFS": ["bfs: [\"A\", \"B\", \"C\", \"D\"]"],
  "javascript/Unique Paths (DP)": ["paths: 10"],
  "javascript/Balanced Brackets (Stack)": ["true false"],
  "python/Binary Search": ["5"],
  "python/Insertion Sort": ["[1, 3, 4, 5, 7]"],
  "python/BFS on a Graph": ["[0, 1, 2, 3, 4]"],
  "python/Min-Heap (heapq)": ["[1, 2, 3]"],
  "python/Coin Change (DP)": ["2"],
  "python/Union-Find": ["True False"],
  "python/Read input": ["sum: 14 max: 5"],
  "c/Linked List (malloc/free)": ["30 20 10 "],
  "c/Bubble Sort (arrays)": ["1 2 4 5 8 "],
  "c/Pointers: swap": ["x=7 y=3"],
  "c/Reverse a string": ["kcats"],
  "c/Factorial (recursion)": ["5! = 120"],
  "cpp/BFS (vector + queue)": ["0 1 1 2 3 "],
  "cpp/Dijkstra (priority_queue)": ["dist to 3 = 4"],
  "cpp/BST with new": ["20 30 40 50 60 70 "],
  "cpp/Word frequency (map)": ["be: 2", "not: 1", "or: 1", "to: 2"],
  "cpp/Stack class": ["9 4 1 "],
  "java/BST insert + inorder": ["1 3 6 8 10 14"],
  "java/Two Sum (HashMap)": ["[0, 1]"],
  "java/BFS (ArrayDeque)": ["0 1 2 3 4 "],
  "java/Balanced parentheses (Stack)": ["true false"],
  "java/Fibonacci memo (DP)": ["fib(10) = 55"],
};

describe("every bundled example runs on its real engine", () => {
  for (const [lang, list] of Object.entries(EXAMPLES)) {
    for (const ex of list) {
      it(`${lang}: ${ex.name}`, () => {
        const t =
          lang === "javascript" ? runJavaScript(ex.code)
          : lang === "python" ? runPythonTrace(py, { code: ex.code, stdin: ex.stdin })
          : runCFamily(ex.code, lang as "c" | "cpp" | "java", { stdin: ex.stdin });
        expect(t.error, t.error ? `${t.error.message} @${t.error.line}` : "").toBeNull();
        expect(t.steps.length).toBeGreaterThan(3);
        const want = EXPECTED_OUTPUT[`${lang}/${ex.name}`];
        if (want) expect(t.output).toEqual(want);
      });
    }
  }
});
