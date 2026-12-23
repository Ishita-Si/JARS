import { beforeAll, describe, expect, it } from "vitest";
import { loadPyodide } from "pyodide";
import path from "node:path";
import { runPythonTrace, PyodideLike } from "@/lib/languages/python/runPython";

let py: PyodideLike;
beforeAll(async () => {
  py = (await loadPyodide({ indexURL: path.resolve(__dirname, "../node_modules/pyodide") + path.sep })) as unknown as PyodideLike;
}, 120000);

const run = (code: string, stdin = "", stepLimit?: number) => runPythonTrace(py, { code, stdin, stepLimit });

describe("Python tracer (real CPython via Pyodide)", () => {
  it("traces recursion with call args and return values", () => {
    const t = run(`def fib(n):\n    if n <= 1:\n        return n\n    return fib(n - 1) + fib(n - 2)\n\nprint(fib(5))\n`);
    expect(t.error).toBeNull();
    expect(t.output).toEqual(["5"]);
    const calls = t.steps.filter((s) => s.type === "call");
    expect(calls.length).toBe(15);
    expect(calls[0].args).toEqual([5]);
    expect(t.steps.some((s) => s.type === "return" && s.returnValue === 5)).toBe(true);
  });

  it("snapshots lists, dicts, sets, objects, and types", () => {
    const t = run(`from collections import deque
class Node:
    def __init__(self, val):
        self.val = val
        self.next = None
head = Node(1)
head.next = Node(2)
d = {"a": 1, 2: "b"}
s = {3, 1, 2}
q = deque([1, 2])
inf = float("inf")
`);
    expect(t.error).toBeNull();
    const scope = t.steps[t.steps.length - 1].scope as any;
    expect(scope.head.__class).toBe("Node");
    expect(scope.head.next.val).toBe(2);
    expect(scope.d).toMatchObject({ __kind: "map", entries: [["a", 1], [2, "b"]] });
    expect(scope.s).toMatchObject({ __kind: "set", items: [1, 2, 3] });
    expect(scope.q).toEqual([1, 2]);
    expect(scope.inf).toBe(Infinity);
    expect(t.steps[t.steps.length - 1].types?.q).toBe("deque");
  });

  it("describes variable changes in step messages", () => {
    const t = run(`x = 1\nx = x + 41\n`);
    expect(t.steps.some((s) => s.message.startsWith("x = 42"))).toBe(true);
  });

  it("reports syntax errors with a line", () => {
    const t = run(`def f(:\n    pass\n`);
    expect(t.error?.kind).toBe("syntax");
    expect(t.error?.line).toBe(1);
  });

  it("reports runtime errors with the user line", () => {
    const t = run(`a = [1, 2, 3]\nfor i in range(4):\n    print(a[i])\n`);
    expect(t.output).toEqual(["1", "2", "3"]);
    expect(t.error).toMatchObject({ kind: "runtime", line: 3 });
    expect(t.error?.message).toMatch(/IndexError: list index out of range/);
    expect(t.steps[t.steps.length - 1].type).toBe("error");
  });

  it("feeds stdin to input()", () => {
    const t = run(`n = int(input())\nprint(n * 2)\nname = input("who? ")\nprint("hi", name)\n`, "21\nAda\n");
    expect(t.error).toBeNull();
    expect(t.output).toEqual(["42", "who? hi Ada"]);
  });

  it("stops infinite loops at the step limit", () => {
    const t = run(`i = 0\nwhile True:\n    i += 1\n`, "", 300);
    expect(t.error?.kind).toBe("limit");
    expect(t.truncated).toBe(true);
  });

  it("blocks the js bridge module from user code", () => {
    const t = run(`import js\n`);
    expect(t.error?.message).toMatch(/not available in the JARS sandbox/);
  });

  it("handles cyclic object graphs", () => {
    const t = run(`class N:\n    def __init__(s, v):\n        s.v = v\n        s.prev = None\n        s.next = None\na = N(1)\nb = N(2)\na.next = b\nb.prev = a\n`);
    expect(t.error).toBeNull();
    const a = t.steps[t.steps.length - 1].scope.a as any;
    expect(a.next.prev).toMatchObject({ __kind: "ref", id: a.__id });
  });
});
