import { describe, expect, it } from "vitest";
import { runJavaScript } from "@/lib/languages/javascript/interpreter";

const run = (code: string) => runJavaScript(code);
const lastScope = (t: ReturnType<typeof run>) => t.steps[t.steps.length - 1].scope;

describe("JS interpreter — core", () => {
  it("records block-scoped loop variables in the scope snapshot (regression)", () => {
    const t = run(`function f(arr){ for (let i = 0; i < arr.length; i++) { let x = arr[i]; } return 1; }\nlet r = f([3,4]);`);
    expect(t.error).toBeNull();
    const withI = t.steps.filter((s) => "i" in s.scope);
    const withX = t.steps.filter((s) => "x" in s.scope);
    expect(withI.length).toBeGreaterThan(0);
    expect(withX.map((s) => s.scope.x)).toContain(4);
  });

  it("runs recursion and builds call/return steps with args", () => {
    const t = run(`function fib(n){ if (n <= 1) return n; return fib(n-1) + fib(n-2); }\nconsole.log(fib(6));`);
    expect(t.error).toBeNull();
    expect(t.output).toEqual(["8"]);
    const calls = t.steps.filter((s) => s.type === "call");
    expect(calls[0].args).toEqual([6]);
    expect(calls.length).toBe(25);
    expect(t.steps.filter((s) => s.type === "return").length).toBe(25);
  });

  it("records the final failing loop check", () => {
    const t = run(`let s = 0; for (let i = 0; i < 2; i++) { s += i; }`);
    const checks = t.steps.filter((s) => s.type === "loop-check").map((s) => s.message);
    expect(checks[checks.length - 1]).toMatch(/false$/);
  });

  it("supports destructuring swap, spread, rest, defaults", () => {
    const t = run(`let a = [3, 1, 2]; [a[0], a[1]] = [a[1], a[0]];
      function sum(x = 10, ...rest) { return rest.reduce((p, c) => p + c, x); }
      const { p, q = 5, ...others } = { p: 1, r: 2, s: 3 };
      console.log(a, sum(undefined, 1, 2), p, q, others, [...a, ...[9]]);`);
    expect(t.error).toBeNull();
    expect(t.output[0]).toBe(`[1, 3, 2] 13 1 5 {r: 2, s: 3} [1, 3, 2, 9]`);
  });

  it("supports classes with fields, getters, static, extends/super", () => {
    const t = run(`class Node { constructor(val) { this.val = val; this.next = null; } }
      class Stack { #items = []; push(x) { this.#items.push(x); } pop() { return this.#items.pop(); } get size() { return this.#items.length; } static make() { return new Stack(); } }
      class Animal { constructor(n) { this.n = n; } speak() { return this.n + " makes a sound"; } }
      class Dog extends Animal { speak() { return super.speak() + " (woof)"; } }
      const s = Stack.make(); s.push(1); s.push(2); s.pop();
      const head = new Node(1); head.next = new Node(2);
      console.log(s.size, new Dog("Rex").speak(), head.next.val, s instanceof Stack);`);
    expect(t.error).toBeNull();
    expect(t.output[0]).toBe("1 Rex makes a sound (woof) 2 true");
    const scope = lastScope(t) as any;
    expect(scope.head.__class).toBe("Node");
    expect(scope.head.next.val).toBe(2);
  });

  it("supports Map, Set, for-of, for-in, switch, do-while, labels", () => {
    const t = run(`const m = new Map(); m.set("a", 1); m.set("b", 2);
      const st = new Set([1, 2, 2, 3]);
      let out = [];
      for (const [k, v] of m) out.push(k + v);
      for (const k in { x: 1, y: 2 }) out.push(k);
      let i = 0; do { i++; } while (i < 3);
      switch (i) { case 2: out.push("two"); break; case 3: out.push("three"); default: out.push("fall"); }
      outer: for (let a = 0; a < 3; a++) { for (let b = 0; b < 3; b++) { if (b === 1) continue outer; if (a === 2) break outer; out.push(a + ":" + b); } }
      console.log(out.join(","), st.size, m.get("b"));`);
    expect(t.error).toBeNull();
    expect(t.output[0]).toBe("a1,b2,x,y,three,fall,0:0,1:0 3 2");
    const scope = lastScope(t) as any;
    expect(scope.m.__kind).toBe("map");
    expect(scope.st).toMatchObject({ __kind: "set", items: [1, 2, 3] });
  });

  it("supports try/catch/finally and reports uncaught errors with a line", () => {
    const t = run(`let log = [];
try { null.x; } catch (e) { log.push(e.name); } finally { log.push("f"); }
try { throw new RangeError("bad"); } catch (e) { log.push(e.message); }
console.log(log.join(","));
let o = undefined;
o.y = 1;`);
    expect(t.output[0]).toBe("TypeError,f,bad");
    expect(t.error?.kind).toBe("runtime");
    expect(t.error?.line).toBe(6);
    expect(t.error?.message).toMatch(/TypeError: Cannot set properties of undefined/);
  });

  it("optional chaining and nullish operators", () => {
    const t = run(`const a = { b: null }; let x = a.b?.c?.d; let y = a.q?.(); let z = x ?? "dflt"; let w = 0; w ||= 7; console.log(x, y, z, w);`);
    expect(t.error).toBeNull();
    expect(t.output[0]).toBe("undefined undefined dflt 7");
  });

  it("shows cyclic structures (doubly linked list) with refs instead of crashing", () => {
    const t = run(`const a = { val: 1, prev: null, next: null }; const b = { val: 2, prev: a, next: null }; a.next = b;`);
    expect(t.error).toBeNull();
    const a = lastScope(t).a as any;
    expect(a.next.val).toBe(2);
    expect(a.next.prev).toMatchObject({ __kind: "ref", id: a.__id });
  });

  it("records array mutations as their own steps", () => {
    const t = run(`const stack = []; stack.push(1); stack.push(2); stack.pop();`);
    const updates = t.steps.filter((s) => s.type === "update").map((s) => s.message);
    expect(updates).toEqual(["stack.push(1) → 1", "stack.push(2) → 2", "stack.pop() → 2"]);
  });
});

describe("JS interpreter — errors and safety", () => {
  it("reports syntax errors with a line number", () => {
    const t = run(`let x = ;\n`);
    expect(t.error?.kind).toBe("syntax");
    expect(t.error?.line).toBe(1);
  });

  it("stops infinite loops at the step limit", () => {
    const t = runJavaScript(`let i = 0; while (true) { i++; }`, { stepLimit: 500 });
    expect(t.error?.kind).toBe("limit");
    expect(t.truncated).toBe(true);
  });

  it("stops runaway recursion with a RangeError", () => {
    const t = run(`function f(n) { return f(n + 1); } f(0);`);
    expect(t.error?.message).toMatch(/RangeError: Maximum call stack/);
  });

  it("does not expose the host Function constructor (sandbox escape)", () => {
    const t = run(`const F = "".constructor; console.log(typeof F);
const G = [].map.constructor; console.log(typeof G);
const H = (() => 1).constructor; console.log(typeof H);`);
    expect(t.error).toBeNull();
    expect(t.output).toEqual(["undefined", "undefined", "undefined"]);
  });

  it("flags out-of-range reads and NaN as confirmed runtime observations", () => {
    const t = run(`const a = [1, 2, 3]; let s = 0;
for (let i = 0; i <= a.length; i++) { s += a[i]; }`);
    const titles = t.diagnostics.map((d) => d.title);
    expect(titles).toContain("Array index out of range");
    expect(titles).toContain("Arithmetic produced NaN");
    expect(t.diagnostics.every((d) => d.confirmed && d.line === 2)).toBe(true);
  });

  it("explains unsupported syntax instead of guessing", () => {
    const t = run(`async function f() { await 1; } f();`);
    expect(t.error?.kind).toBe("unsupported");
  });

  it("supports TypeScript annotations, enums and interfaces", () => {
    const t = run(`interface P { x: number } enum Dir { Up, Down = 5, Left }
function add(a: number, b: number): number { return a + b; }
const v = add(1, 2) as number; console.log(v, Dir.Left);`);
    expect(t.error).toBeNull();
    expect(t.output[0]).toBe("3 6");
  });
});

describe("regular expressions", () => {
  it("uses literals, new RegExp and string methods", () => {
    const t = run(`const text = "The year 1999 and 2024, then 42.";
const nums = text.match(/\\d+/g).map(Number);
console.log(nums.join("|"), /^\\w+$/.test("abc_1"), text.search(/\\d/));
const re = new RegExp("(\\\\w)(\\\\d)", "g");
console.log("a1 b2 c3".replace(re, (m, l, d) => d + l));
console.log("a, b;c".split(/[,;]\\s*/).length);
let m; const r = /o/g; let count = 0;
while ((m = r.exec("foo boo")) !== null) count++;
console.log(count, String(r));`);
    expect(t.error).toBeNull();
    expect(t.output).toEqual(["1999|2024|42 true 9", "1a 2b 3c", "3", "4 /o/g"]);
  });

  it("reports an invalid pattern as a SyntaxError", () => {
    const t = run(`try { new RegExp("("); } catch (e) { console.log(e.name); }`);
    expect(t.output).toEqual(["SyntaxError"]);
  });
});
