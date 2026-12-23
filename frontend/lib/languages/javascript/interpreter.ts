import * as babelParser from "@babel/parser";
import { Environment, BindingKind } from "./environment";
import { StepLimitError, TraceRecorder } from "@/lib/trace/recorder";
import { DEFAULT_STEP_LIMIT, ExecutionTrace, Frame, StepType, TraceError } from "@/lib/trace/types";
import { formatValue } from "@/lib/trace/display";

/*
 * A tree-walking interpreter for a practical subset of JavaScript / TypeScript.
 *
 * It parses the user's code with @babel/parser and *executes* it against a
 * sandboxed environment — user code never touches the host's real globals —
 * recording a TraceStep at every meaningful point.
 *
 * Supported: var/let/const, functions (declarations, expressions, arrows,
 * default + rest params, destructuring params), closures, recursion, classes
 * (fields, methods, getters/setters, static members, extends/super, #private),
 * new, this, if/else, switch, for, for-of, for-in, while, do-while, labels,
 * break/continue, try/catch/finally/throw, destructuring, spread, optional
 * chaining, template literals, Map, Set, Error types, common Array / String /
 * Math / Number / Object / JSON built-ins, console.log.
 *
 * Regular expressions use the host RegExp engine (inside the worker, so a
 * catastrophic pattern is stopped by the worker timeout).
 *
 * Not supported (reported clearly, never silently wrong): generators,
 * async/await, getters on object literals, Symbol, Proxy, modules.
 */

// ---------- control-flow signals ----------
class ReturnSignal {
  constructor(public value: unknown, public line: number | null) {}
}
class BreakSignal {
  constructor(public label: string | null) {}
}
class ContinueSignal {
  constructor(public label: string | null) {}
}
/** A JS exception travelling through user code (catchable by try/catch). */
export class JSThrow {
  constructor(public value: unknown, public line: number | null, public stack: string[]) {}
}
export class UnsupportedError extends Error {
  constructor(message: string, public line: number | null) {
    super(message);
  }
}

// ---------- runtime value kinds ----------
class JSFunction {
  constructor(
    public name: string,
    public node: any,
    public closure: Environment,
    public isArrow: boolean,
    public homeClass: JSClass | null = null
  ) {}
}
class JSClass {
  methods = new Map<string, JSFunction>();
  getters = new Map<string, JSFunction>();
  setters = new Map<string, JSFunction>();
  statics: Record<string, unknown> = {};
  fieldNodes: any[] = [];
  ctor: JSFunction | null = null;
  constructor(public name: string, public superClass: JSClass | null, public closure: Environment, public builtinError = false) {}
}
class BoundMethod {
  constructor(public fn: JSFunction, public thisArg: unknown) {}
}
class NativeFn {
  constructor(
    public name: string,
    public fn: ((...a: any[]) => any) | null,
    public props: Record<string, unknown> = {},
    public construct?: (args: any[]) => any
  ) {}
}

interface StackFrame {
  name: string;
  fnEnv: Environment;
  env: Environment;
  line: number | null;
  thisValue: unknown;
  homeClass: JSClass | null;
}

const MAX_CALL_DEPTH = 500;
const SNAPSHOT_BUDGET = 3000;

const ARRAY_METHODS = new Set([
  "push", "pop", "shift", "unshift", "slice", "splice", "indexOf", "lastIndexOf", "includes", "join",
  "map", "filter", "reduce", "reduceRight", "forEach", "sort", "reverse", "find", "findIndex", "findLast",
  "findLastIndex", "concat", "some", "every", "flat", "flatMap", "fill", "at", "keys", "values", "entries",
  "toString", "copyWithin",
]);
const ARRAY_MUTATORS = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"]);
const STRING_METHODS = new Set([
  "charAt", "charCodeAt", "codePointAt", "indexOf", "lastIndexOf", "includes", "startsWith", "endsWith",
  "slice", "substring", "substr", "toUpperCase", "toLowerCase", "trim", "trimStart", "trimEnd", "split",
  "replace", "replaceAll", "repeat", "padStart", "padEnd", "concat", "at", "localeCompare", "toString",
  "match", "search", "normalize",
]);
const REGEXP_METHODS = new Set(["test", "exec", "toString"]);
const REGEXP_PROPS = new Set(["source", "flags", "global", "ignoreCase", "multiline", "sticky", "unicode", "lastIndex"]);
const MAP_METHODS = new Set(["get", "set", "has", "delete", "clear", "forEach", "keys", "values", "entries"]);
const SET_METHODS = new Set(["add", "has", "delete", "clear", "forEach", "values", "keys", "entries"]);
const COLLECTION_MUTATORS = new Set(["set", "add", "delete", "clear"]);
const NUMBER_METHODS = new Set(["toFixed", "toString", "toPrecision"]);

const SHORT = Symbol("optional-short-circuit");

/** Own enumerable keys a program should see (hides #private fields). */
const userKeys = (o: object) => (o === null || o === undefined ? [] : Object.keys(o).filter((k) => !k.startsWith("#")));

export interface JSRunOptions {
  stepLimit?: number;
}

export class Interpreter {
  private rec: TraceRecorder;
  private frames: StackFrame[] = [];
  private globalEnv = new Environment(null, "global", true);
  private instanceClass = new WeakMap<object, JSClass>();
  private objectIds = new WeakMap<object, number>();
  private nextObjectId = 1;
  private budget = 0;
  private curLine: number | null = null;
  private curCol: number | null = null;
  private errorClasses: Record<string, JSClass> = {};
  private lastThrowStack: string[] = [];

  constructor(private code: string, opts: JSRunOptions = {}) {
    this.rec = new TraceRecorder("javascript", opts.stepLimit ?? DEFAULT_STEP_LIMIT);
    this.installBuiltins();
  }

  // =====================================================================
  // entry point
  // =====================================================================

  /** Parses and executes the program, returning the full trace. Never throws. */
  run(): ExecutionTrace {
    let ast: any;
    try {
      ast = babelParser.parse(this.code, { sourceType: "module", plugins: ["typescript"], errorRecovery: false });
    } catch (e: any) {
      const line = e.loc?.line ?? null;
      const msg = String(e.message ?? e).replace(/\s*\(\d+:\d+\)\s*$/, "");
      return this.rec.finish({ kind: "syntax", message: `SyntaxError: ${msg}`, line });
    }

    this.frames.push({
      name: "<main>",
      fnEnv: this.globalEnv,
      env: this.globalEnv,
      line: null,
      thisValue: undefined,
      homeClass: null,
    });

    let error: TraceError | null = null;
    try {
      this.execBody(ast.program.body, this.globalEnv);
    } catch (e: any) {
      error = this.toTraceError(e);
      try {
        this.rec.push({
          type: "error",
          line: error.line,
          column: null,
          message: error.message,
          callStack: e instanceof JSThrow ? e.stack : this.frames.map((f) => f.name),
          scope: this.safeScope(),
          frames: undefined,
        });
      } catch {
        /* recorder full — the error itself is still reported on the trace */
      }
    }
    return this.rec.finish(error);
  }

  private toTraceError(e: unknown): TraceError {
    if (e instanceof StepLimitError) return { kind: "limit", message: e.message, line: this.curLine };
    if (e instanceof UnsupportedError) return { kind: "unsupported", message: e.message, line: e.line };
    if (e instanceof JSThrow) return { kind: "runtime", message: `Uncaught ${this.describeThrown(e.value)}`, line: e.line };
    if (e instanceof ReturnSignal) return { kind: "syntax", message: "SyntaxError: 'return' outside of a function", line: e.line };
    if (e instanceof BreakSignal || e instanceof ContinueSignal)
      return { kind: "syntax", message: "SyntaxError: break/continue outside of a loop", line: this.curLine };
    const err = e as Error;
    return { kind: "internal", message: `Internal interpreter error: ${err?.message ?? String(e)}`, line: this.curLine };
  }

  private describeThrown(v: unknown): string {
    if (v && typeof v === "object" && "message" in (v as any) && "name" in (v as any)) {
      return `${(v as any).name}: ${(v as any).message}`;
    }
    return formatValue(this.display(v));
  }

  private safeScope(): Record<string, unknown> {
    try {
      return this.snapshotScope();
    } catch {
      return {};
    }
  }

  // =====================================================================
  // builtins (all sandboxed: user code can only reach what is defined here)
  // =====================================================================

  private installBuiltins() {
    const g = this.globalEnv;
    const def = (name: string, v: unknown) => g.define(name, v, "builtin");

    const log = (...args: unknown[]) => {
      const text = args.map((a) => (typeof a === "string" ? a : formatValue(this.display(a)))).join(" ");
      this.rec.writeLine(text);
      this.record("output", null, `console.log → ${text}`);
    };
    def("console", new NativeFn("console", null, { log, error: log, warn: log, info: log, debug: log }));

    const mathProps: Record<string, unknown> = {};
    for (const k of Object.getOwnPropertyNames(Math)) mathProps[k] = (Math as any)[k];
    def("Math", new NativeFn("Math", null, mathProps));

    def("Infinity", Infinity);
    def("NaN", NaN);
    def("undefined", undefined);
    def("parseInt", parseInt);
    def("parseFloat", parseFloat);
    def("isNaN", isNaN);
    def("isFinite", isFinite);
    def(
      "Number",
      new NativeFn("Number", (x: unknown) => Number(x), {
        isInteger: Number.isInteger, isFinite: Number.isFinite, isNaN: Number.isNaN, isSafeInteger: Number.isSafeInteger,
        parseInt, parseFloat, MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER, MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
        MAX_VALUE: Number.MAX_VALUE, MIN_VALUE: Number.MIN_VALUE, EPSILON: Number.EPSILON,
        POSITIVE_INFINITY: Infinity, NEGATIVE_INFINITY: -Infinity,
      })
    );
    def("String", new NativeFn("String", (x: unknown) => this.toStr(x), { fromCharCode: String.fromCharCode }));
    def("Boolean", new NativeFn("Boolean", (x: unknown) => Boolean(x)));
    const makeRegExp = (p: unknown, f?: unknown) => {
      try {
        return new RegExp(p instanceof RegExp ? p : this.toStr(p), f === undefined ? undefined : this.toStr(f));
      } catch (e) {
        this.throwJS("SyntaxError", (e as Error).message);
      }
    };
    def("RegExp", new NativeFn("RegExp", makeRegExp, {}, (args) => makeRegExp(args[0], args[1])));
    const makeArray = (...args: any[]) => (args.length === 1 && typeof args[0] === "number" ? new Array(args[0]) : args);
    def(
      "Array",
      new NativeFn("Array", makeArray, {
        isArray: Array.isArray,
        of: (...a: unknown[]) => a,
        from: (src: any, mapFn?: any) => {
          if (src && typeof src === "object" && !Array.isArray(src) && typeof src.length === "number" && !(Symbol.iterator in src)) {
            const out = Array.from({ length: src.length });
            return mapFn ? out.map((_, i) => mapFn(undefined, i)) : out;
          }
          return mapFn ? Array.from(src, mapFn) : Array.from(src);
        },
      }, (args) => makeArray(...args))
    );
    def(
      "Object",
      new NativeFn("Object", null, {
        keys: (o: object) => userKeys(o),
        values: (o: any) => userKeys(o).map((k) => o[k]),
        entries: (o: any) => userKeys(o).map((k) => [k, o[k]]),
        assign: (t: any, ...s: any[]) => Object.assign(t, ...s),
        freeze: (o: any) => o,
        fromEntries: (e: any) => Object.fromEntries(e),
      })
    );
    def(
      "JSON",
      new NativeFn("JSON", null, {
        stringify: (v: unknown, _r?: unknown, sp?: number) => JSON.stringify(this.plain(v), null, sp),
        parse: (s: string) => JSON.parse(s),
      })
    );
    def("Map", new NativeFn("Map", null, {}, (args) => new Map(args[0] ?? undefined)));
    def("Set", new NativeFn("Set", null, {}, (args) => new Set(args[0] ?? undefined)));

    for (const name of ["Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError"]) {
      const cls = new JSClass(name, name === "Error" ? null : null, g, true);
      this.errorClasses[name] = cls;
      def(name, cls);
    }
    for (const name of ["TypeError", "RangeError", "ReferenceError", "SyntaxError"]) this.errorClasses[name].superClass = this.errorClasses.Error;
  }

  /** Converts interpreter values to plain data for JSON.stringify. */
  private plain(v: unknown): unknown {
    const d = this.display(v);
    const strip = (x: any): any => {
      if (Array.isArray(x)) return x.map(strip);
      if (x && typeof x === "object") {
        if (x.__kind === "map") return Object.fromEntries(x.entries);
        if (x.__kind === "set") return x.items.map(strip);
        const o: any = {};
        for (const k of Object.keys(x)) if (!k.startsWith("__")) o[k] = strip(x[k]);
        return o;
      }
      return x;
    };
    return strip(d);
  }

  private toStr(x: unknown): string {
    if (x instanceof JSFunction || x instanceof BoundMethod || x instanceof NativeFn) return "function";
    if (x && typeof x === "object" && this.instanceClass.has(x) && this.instanceClass.get(x)!.builtinError) {
      return `${(x as any).name}: ${(x as any).message}`;
    }
    return String(x);
  }

  // =====================================================================
  // recording + snapshots
  // =====================================================================

  private get top(): StackFrame {
    return this.frames[this.frames.length - 1];
  }

  private setPos(node: any) {
    const loc = node?.loc?.start;
    if (loc) {
      this.curLine = loc.line;
      this.curCol = loc.column;
      if (this.top) this.top.line = loc.line;
    }
  }

  private record(type: StepType, node: any, message: string, extra: { args?: unknown[]; returnValue?: unknown; line?: number | null } = {}) {
    const line = extra.line !== undefined ? extra.line : node?.loc?.start?.line ?? this.curLine;
    const frames: Frame[] = this.frames.map((f) => ({ name: f.name, line: f.line, locals: this.envLocals(f.env, f.fnEnv) }));
    this.rec.push({
      type,
      line,
      column: node?.loc?.start?.column ?? null,
      message,
      callStack: this.frames.map((f) => f.name),
      frames,
      scope: this.snapshotScope(),
      args: extra.args,
      returnValue: extra.returnValue,
    });
  }

  /** Visible bindings from `env` up to and including `stop`, inner shadowing outer. */
  private envLocals(env: Environment, stop: Environment | null): Record<string, unknown> {
    const chain: Environment[] = [];
    let e: Environment | null = env;
    while (e) {
      chain.unshift(e);
      if (e === stop) break;
      e = e.parent;
    }
    const out: Record<string, unknown> = {};
    for (const c of chain) for (const [k, v] of c.visibleEntries()) out[k] = this.displayRoot(v);
    return out;
  }

  private snapshotScope(): Record<string, unknown> {
    return this.envLocals(this.top?.env ?? this.globalEnv, null);
  }

  private displayRoot(v: unknown): unknown {
    this.budget = SNAPSHOT_BUDGET;
    return this.display(v, new Set());
  }

  private idOf(o: object): number {
    let id = this.objectIds.get(o);
    if (!id) {
      id = this.nextObjectId++;
      this.objectIds.set(o, id);
    }
    return id;
  }

  /** Converts a live value to the display-value format (see lib/trace/types.ts). */
  private display(v: unknown, path: Set<object> = new Set(), depth = 0): unknown {
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === "number" || t === "string" || t === "boolean") return v;
    if (t === "bigint") return String(v);
    if (v instanceof JSFunction) return `\u0192 ${v.name}()`;
    if (v instanceof BoundMethod) return `\u0192 ${v.fn.name}()`;
    if (v instanceof JSClass) return `\u0192 class ${v.name}`;
    if (v instanceof NativeFn) return `\u0192 ${v.name}`;
    if (t === "function") return `\u0192 native()`;
    if (t !== "object") return String(v);
    if (v instanceof RegExp) return String(v);
    const o = v as object;
    if (depth > 40 || this.budget-- <= 0) return "…";
    if (path.has(o)) return Array.isArray(o) ? "[↺]" : { __kind: "ref", id: this.idOf(o) };
    path.add(o);
    try {
      if (Array.isArray(o)) {
        const out = new Array(o.length);
        for (let i = 0; i < o.length; i++) out[i] = this.display(o[i], path, depth + 1);
        return out;
      }
      if (o instanceof Map) {
        return { __kind: "map", __id: this.idOf(o), entries: [...o.entries()].map(([k, x]) => [this.display(k, path, depth + 1), this.display(x, path, depth + 1)]) };
      }
      if (o instanceof Set) {
        return { __kind: "set", __id: this.idOf(o), items: [...o].map((x) => this.display(x, path, depth + 1)) };
      }
      if (typeof (o as any).next === "function" && Symbol.iterator in o) return "[iterator]";
      const out: Record<string, unknown> = { __id: this.idOf(o) };
      const cls = this.instanceClass.get(o);
      if (cls) out.__class = cls.name;
      for (const k of Object.keys(o)) out[k] = this.display((o as any)[k], path, depth + 1);
      return out;
    } finally {
      path.delete(o);
    }
  }

  // =====================================================================
  // errors
  // =====================================================================

  private makeError(type: string, message: string): object {
    const cls = this.errorClasses[type] ?? this.errorClasses.Error;
    const obj: any = { name: type, message };
    this.instanceClass.set(obj, cls);
    return obj;
  }

  /** Throws a JS exception from the interpreter (a TypeError etc.), recording where it happened. */
  private throwJS(type: string, message: string): never {
    this.throwValue(this.makeError(type, message));
  }

  private throwValue(value: unknown): never {
    const stack = this.frames.map((f) => f.name);
    this.record("exception", null, `throw ${this.describeThrown(value)}`);
    throw new JSThrow(value, this.curLine, stack);
  }

  private unsupported(what: string, node: any): never {
    throw new UnsupportedError(
      `${what} is not supported by the JavaScript visualizer yet (line ${node?.loc?.start?.line ?? "?"}).`,
      node?.loc?.start?.line ?? null
    );
  }

  // =====================================================================
  // statements
  // =====================================================================

  private hoist(body: any[], env: Environment) {
    const fnScope = env.functionScope();
    const scanVars = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) return n.forEach(scanVars);
      if (n.type === "VariableDeclaration" && n.kind === "var") {
        for (const d of n.declarations) for (const name of this.patternNames(d.id)) if (!fnScope.lookup(name)) fnScope.define(name, undefined, "var");
      }
      if (/Function|Class/.test(n.type)) return;
      for (const key of ["body", "consequent", "alternate", "block", "handler", "finalizer", "cases", "init", "left"]) if (n[key]) scanVars(n[key]);
    };
    scanVars(body);
    for (const stmt of body) {
      if (stmt.type === "FunctionDeclaration" && stmt.id) env.define(stmt.id.name, this.makeFunction(stmt, env), "hidden");
      if (stmt.type === "ExportNamedDeclaration" && stmt.declaration?.type === "FunctionDeclaration") {
        env.define(stmt.declaration.id.name, this.makeFunction(stmt.declaration, env), "hidden");
      }
    }
  }

  private patternNames(p: any): string[] {
    if (!p) return [];
    switch (p.type) {
      case "Identifier": return [p.name];
      case "ArrayPattern": return p.elements.flatMap((e: any) => this.patternNames(e));
      case "ObjectPattern": return p.properties.flatMap((pr: any) => this.patternNames(pr.type === "RestElement" ? pr.argument : pr.value));
      case "AssignmentPattern": return this.patternNames(p.left);
      case "RestElement": return this.patternNames(p.argument);
      default: return [];
    }
  }

  private execBody(body: any[], env: Environment) {
    this.hoist(body, env);
    for (const stmt of body) this.execStatement(stmt, env);
  }

  private inEnv<T>(env: Environment, fn: () => T): T {
    const frame = this.top;
    const prev = frame.env;
    frame.env = env;
    try {
      return fn();
    } finally {
      frame.env = prev;
    }
  }

  private execStatement(node: any, env: Environment, label: string | null = null): void {
    this.setPos(node);
    switch (node.type) {
      case "VariableDeclaration": {
        const target = node.kind === "var" ? env.functionScope() : env;
        const names: string[] = [];
        for (const decl of node.declarations) {
          const value = decl.init ? this.evalExpr(decl.init, env, this.patternNames(decl.id)[0]) : undefined;
          this.bindPattern(decl.id, value, env, node.kind, target);
          names.push(...this.patternNames(decl.id));
        }
        const shown = names.map((n) => `${n} = ${formatValue(this.displayRoot(target.lookup(n)?.value ?? env.lookup(n)?.value))}`);
        this.record("declare", node, `${node.kind} ${shown.join(", ")}`);
        return;
      }
      case "ExpressionStatement":
        this.evalExpr(node.expression, env);
        return;
      case "IfStatement": {
        const test = this.evalExpr(node.test, env);
        this.record("branch", node, `if (${this.src(node.test)}) → ${test ? "true" : "false"}`);
        if (test) this.execStatement(node.consequent, env);
        else if (node.alternate) this.execStatement(node.alternate, env);
        return;
      }
      case "BlockStatement": {
        const blockEnv = new Environment(env, "block");
        this.inEnv(blockEnv, () => this.execBody(node.body, blockEnv));
        return;
      }
      case "EmptyStatement":
      case "TSInterfaceDeclaration":
      case "TSTypeAliasDeclaration":
      case "TSDeclareFunction":
      case "ImportDeclaration":
        return;
      case "ExportNamedDeclaration":
        if (node.declaration) this.execStatement(node.declaration, env);
        return;
      case "FunctionDeclaration":
        return; // hoisted
      case "ClassDeclaration": {
        const cls = this.makeClass(node, env);
        env.define(node.id.name, cls, "hidden");
        return;
      }
      case "ForStatement":
        return this.execFor(node, env, label);
      case "WhileStatement":
        return this.execWhile(node, env, label, false);
      case "DoWhileStatement":
        return this.execWhile(node, env, label, true);
      case "ForOfStatement":
      case "ForInStatement":
        return this.execForEach(node, env, label);
      case "SwitchStatement":
        return this.execSwitch(node, env, label);
      case "LabeledStatement":
        try {
          this.execStatement(node.body, env, node.label.name);
        } catch (e) {
          if (e instanceof BreakSignal && e.label === node.label.name) return;
          throw e;
        }
        return;
      case "ReturnStatement": {
        const value = node.argument ? this.evalExpr(node.argument, env) : undefined;
        throw new ReturnSignal(value, node.loc?.start?.line ?? null);
      }
      case "BreakStatement":
        throw new BreakSignal(node.label?.name ?? null);
      case "ContinueStatement":
        throw new ContinueSignal(node.label?.name ?? null);
      case "ThrowStatement": {
        const value = this.evalExpr(node.argument, env);
        this.setPos(node);
        this.throwValue(value);
      }
      // eslint-disable-next-line no-fallthrough
      case "TryStatement":
        return this.execTry(node, env);
      case "TSEnumDeclaration": {
        const obj: Record<string, unknown> = {};
        let next = 0;
        for (const m of node.members) {
          const key = m.id.type === "Identifier" ? m.id.name : m.id.value;
          const val = m.initializer ? this.evalExpr(m.initializer, env) : next;
          obj[key] = val;
          if (typeof val === "number") next = val + 1;
        }
        env.define(node.id.name, obj, "const");
        return;
      }
      default:
        this.unsupported(`Statement type ${node.type}`, node);
    }
  }

  /** Runs a loop body, translating break/continue. Returns false when the loop should stop. */
  private loopBody(body: any, env: Environment, label: string | null): boolean {
    try {
      this.execStatement(body, env);
    } catch (e) {
      if (e instanceof BreakSignal && (e.label === null || e.label === label)) return false;
      if (e instanceof ContinueSignal && (e.label === null || e.label === label)) return true;
      throw e;
    }
    return true;
  }

  private execFor(node: any, env: Environment, label: string | null) {
    const forEnv = new Environment(env, "for");
    this.inEnv(forEnv, () => {
      if (node.init) {
        if (node.init.type === "VariableDeclaration") this.execStatement(node.init, forEnv);
        else this.evalExpr(node.init, forEnv);
      }
      for (;;) {
        const ok = node.test ? Boolean(this.evalExpr(node.test, forEnv)) : true;
        this.setPos(node);
        this.record("loop-check", node, `for: ${node.test ? this.src(node.test) : "true"} → ${ok}`);
        if (!ok) break;
        if (!this.loopBody(node.body, forEnv, label)) break;
        if (node.update) this.evalExpr(node.update, forEnv);
      }
    });
  }

  private execWhile(node: any, env: Environment, label: string | null, isDo: boolean) {
    let first = isDo;
    for (;;) {
      if (!first) {
        const ok = Boolean(this.evalExpr(node.test, env));
        this.setPos(node.test);
        this.record("loop-check", node.test, `${isDo ? "do…while" : "while"}: ${this.src(node.test)} → ${ok}`);
        if (!ok) break;
      }
      first = false;
      if (!this.loopBody(node.body, env, label)) break;
    }
  }

  private execForEach(node: any, env: Environment, label: string | null) {
    const iterable = this.evalExpr(node.right, env);
    let items: unknown[];
    if (node.type === "ForInStatement") {
      if (iterable === null || iterable === undefined) items = [];
      else if (Array.isArray(iterable) || typeof iterable === "string") items = Object.keys(iterable as object);
      else items = Object.keys(iterable as object).filter((k) => !k.startsWith("__"));
    } else {
      items = this.iterate(iterable, node.right);
    }
    const kw = node.type === "ForInStatement" ? "in" : "of";
    for (const item of items) {
      const iterEnv = new Environment(env, "for");
      const stop = this.inEnv(iterEnv, () => {
        if (node.left.type === "VariableDeclaration") {
          this.bindPattern(node.left.declarations[0].id, item, iterEnv, node.left.kind, node.left.kind === "var" ? env.functionScope() : iterEnv);
        } else {
          this.bindPattern(node.left, item, iterEnv, null, iterEnv);
        }
        this.setPos(node);
        this.record("loop-check", node, `for (${this.src(node.left)} ${kw} ${this.src(node.right)}) → ${formatValue(this.displayRoot(item))}`);
        return !this.loopBody(node.body, iterEnv, label);
      });
      if (stop) return;
    }
    this.setPos(node);
    this.record("loop-check", node, `for…${kw} ${this.src(node.right)} finished`);
  }

  private iterate(v: unknown, node: any): unknown[] {
    if (Array.isArray(v)) return [...v];
    if (typeof v === "string") return [...v];
    if (v instanceof Map || v instanceof Set) return [...v];
    if (v && typeof v === "object" && Symbol.iterator in (v as object) && typeof (v as any).next === "function") return [...(v as any)];
    this.throwJS("TypeError", `${this.src(node)} is not iterable`);
  }

  private execSwitch(node: any, env: Environment, label: string | null) {
    const disc = this.evalExpr(node.discriminant, env);
    const switchEnv = new Environment(env, "switch");
    this.inEnv(switchEnv, () => {
      let start = -1;
      for (let i = 0; i < node.cases.length; i++) {
        const c = node.cases[i];
        if (c.test && this.evalExpr(c.test, switchEnv) === disc) {
          start = i;
          break;
        }
      }
      if (start === -1) start = node.cases.findIndex((c: any) => !c.test);
      this.setPos(node);
      this.record(
        "branch",
        node,
        `switch (${this.src(node.discriminant)}) → ${start === -1 ? "no match" : node.cases[start].test ? `case ${this.src(node.cases[start].test)}` : "default"}`
      );
      if (start === -1) return;
      try {
        for (let i = start; i < node.cases.length; i++) for (const s of node.cases[i].consequent) this.execStatement(s, switchEnv);
      } catch (e) {
        if (e instanceof BreakSignal && (e.label === null || e.label === label)) return;
        throw e;
      }
    });
  }

  private execTry(node: any, env: Environment) {
    let runFinally = true;
    try {
      try {
        this.execStatement(node.block, env);
      } catch (e) {
        if (!(e instanceof JSThrow) || !node.handler) throw e;
        const catchEnv = new Environment(env, "catch");
        this.inEnv(catchEnv, () => {
          if (node.handler.param) this.bindPattern(node.handler.param, e.value, catchEnv, "let", catchEnv);
          this.setPos(node.handler);
          this.record("branch", node.handler, `catch → ${this.describeThrown(e.value)}`);
          this.execBody(node.handler.body.body, catchEnv);
        });
      }
    } catch (e) {
      if (e instanceof StepLimitError || e instanceof UnsupportedError) runFinally = false;
      throw e;
    } finally {
      if (runFinally && node.finalizer) this.execStatement(node.finalizer, env);
    }
  }

  // =====================================================================
  // binding / assignment
  // =====================================================================

  /**
   * Binds a pattern. `kind` null means plain assignment (x = …, [a, b] = …);
   * otherwise declares into `target` (the right scope for var vs let/const).
   */
  private bindPattern(p: any, value: unknown, env: Environment, kind: string | null, target: Environment): void {
    switch (p.type) {
      case "Identifier":
        if (kind === null) this.setVar(p.name, value, env, p);
        else target.define(p.name, value, (kind === "param" ? "param" : kind) as BindingKind);
        return;
      case "AssignmentPattern":
        return this.bindPattern(p.left, value === undefined ? this.evalExpr(p.right, env) : value, env, kind, target);
      case "ArrayPattern": {
        const items = value === null || value === undefined ? this.throwJS("TypeError", `${value} is not iterable`) : this.iterate(value, p);
        p.elements.forEach((el: any, i: number) => {
          if (!el) return;
          if (el.type === "RestElement") this.bindPattern(el.argument, items.slice(i), env, kind, target);
          else this.bindPattern(el, items[i], env, kind, target);
        });
        return;
      }
      case "ObjectPattern": {
        if (value === null || value === undefined) this.throwJS("TypeError", `Cannot destructure '${value}'`);
        const used: string[] = [];
        for (const prop of p.properties) {
          if (prop.type === "RestElement") {
            const rest: Record<string, unknown> = {};
            for (const k of Object.keys(value as object)) if (!used.includes(k) && !k.startsWith("__")) rest[k] = (value as any)[k];
            this.bindPattern(prop.argument, rest, env, kind, target);
            continue;
          }
          const key = prop.computed ? String(this.evalExpr(prop.key, env)) : prop.key.type === "Identifier" ? prop.key.name : String(prop.key.value);
          used.push(key);
          this.bindPattern(prop.value, this.getMember(value, key, prop), env, kind, target);
        }
        return;
      }
      case "MemberExpression":
      case "OptionalMemberExpression":
        this.resolveRef(p, env).set(value);
        return;
      case "TSParameterProperty":
        return this.bindPattern(p.parameter, value, env, kind, target);
      case "TSAsExpression":
      case "TSNonNullExpression":
        return this.bindPattern(p.expression, value, env, kind, target);
      default:
        this.unsupported(`Binding pattern ${p.type}`, p);
    }
  }

  private setVar(name: string, value: unknown, env: Environment, node: any) {
    const b = env.lookup(name);
    if (!b) this.throwJS("ReferenceError", `${name} is not defined`);
    if (b.kind === "const") this.throwJS("TypeError", `Assignment to constant variable '${name}'.`);
    if (b.kind === "builtin") this.throwJS("TypeError", `Cannot reassign built-in '${name}' in the visualizer.`);
    b.value = value;
    void node;
  }

  /** A reference (l-value) that can be read and written exactly once-evaluated. */
  private resolveRef(node: any, env: Environment): { get: () => unknown; set: (v: unknown) => void; name: string } {
    if (node.type === "Identifier") {
      return {
        name: node.name,
        get: () => this.lookupVar(node, env),
        set: (v) => this.setVar(node.name, v, env, node),
      };
    }
    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      const obj = this.evalExpr(node.object, env);
      const key = this.memberKey(node, env);
      return {
        name: this.src(node),
        get: () => this.getMember(obj, key, node),
        set: (v) => this.setMember(obj, key, v, node),
      };
    }
    if (node.type === "TSAsExpression" || node.type === "TSNonNullExpression") return this.resolveRef(node.expression, env);
    this.throwJS("SyntaxError", "Invalid assignment target");
  }

  private memberKey(node: any, env: Environment): any {
    if (node.computed) return this.evalExpr(node.property, env);
    if (node.property.type === "PrivateName") return "#" + node.property.id.name;
    return node.property.name;
  }

  private lookupVar(node: any, env: Environment): unknown {
    const b = env.lookup(node.name);
    if (!b) this.throwJS("ReferenceError", `${node.name} is not defined`);
    return b.value;
  }

  // =====================================================================
  // member access (the sandbox boundary)
  // =====================================================================

  private getMember(obj: any, key: any, node: any): any {
    if (obj === null || obj === undefined) {
      this.throwJS("TypeError", `Cannot read properties of ${obj} (reading '${String(key)}')${node ? ` — ${this.src(node.object ?? node)} is ${obj}` : ""}`);
    }
    if (typeof key === "symbol") return undefined;
    const k = typeof key === "number" ? key : String(key);

    if (Array.isArray(obj)) {
      if (k === "length") return obj.length;
      if (typeof k === "string" && ARRAY_METHODS.has(k)) return (Array.prototype as any)[k];
      const idx = typeof k === "number" ? k : /^-?\d+$/.test(k) ? Number(k) : NaN;
      if (!Number.isNaN(idx)) {
        if ((idx < 0 || idx >= obj.length) && node) {
          const line = node.loc?.start?.line ?? this.curLine;
          this.rec.diagnose(`oob:${line}`, {
            severity: "warning",
            confirmed: true,
            line,
            title: "Array index out of range",
            detail: `${this.src(node)} read index ${idx}, but ${this.src(node.object)} has length ${obj.length} — JavaScript silently returned undefined.`,
            hint: "Check the loop bound and index arithmetic on this line (an off-by-one such as <= vs < is a common cause).",
            source: "runtime",
          });
        }
        return obj[idx];
      }
      return undefined;
    }
    if (typeof obj === "string") {
      if (k === "length") return obj.length;
      if (typeof k === "string" && STRING_METHODS.has(k)) return (String.prototype as any)[k];
      if (k === "matchAll") return function (this: string, re: RegExp) { return Array.from(String.prototype.matchAll.call(this, re)); };
      const idx = Number(k);
      return Number.isInteger(idx) ? obj[idx] : undefined;
    }
    if (typeof obj === "number") return typeof k === "string" && NUMBER_METHODS.has(k) ? (Number.prototype as any)[k] : undefined;
    if (typeof obj === "boolean") return undefined;
    if (obj instanceof Map) {
      if (k === "size") return obj.size;
      return typeof k === "string" && MAP_METHODS.has(k) ? (Map.prototype as any)[k] : undefined;
    }
    if (obj instanceof RegExp) {
      if (typeof k === "string" && REGEXP_METHODS.has(k)) return (RegExp.prototype as any)[k];
      if (typeof k === "string" && REGEXP_PROPS.has(k)) return (obj as any)[k];
      return undefined;
    }
    if (obj instanceof Set) {
      if (k === "size") return obj.size;
      return typeof k === "string" && SET_METHODS.has(k) ? (Set.prototype as any)[k] : undefined;
    }
    if (obj instanceof NativeFn) return Object.prototype.hasOwnProperty.call(obj.props, k) ? obj.props[k as string] : k === "name" ? obj.name : undefined;
    if (obj instanceof JSClass) {
      if (k === "name") return obj.name;
      for (let c: JSClass | null = obj; c; c = c.superClass) if (Object.prototype.hasOwnProperty.call(c.statics, k)) return c.statics[k as string];
      return undefined;
    }
    if (obj instanceof JSFunction || obj instanceof BoundMethod || typeof obj === "function") {
      return k === "name" ? (obj as any).name ?? (obj as any).fn?.name : undefined;
    }
    if (typeof obj === "object") {
      if (Object.prototype.hasOwnProperty.call(obj, k)) return obj[k];
      for (let c = this.instanceClass.get(obj) ?? null; c; c = c.superClass) {
        const getter = c.getters.get(k as string);
        if (getter) return this.callFunction(getter, [], obj);
        const m = c.methods.get(k as string);
        if (m) return new BoundMethod(m, obj);
      }
      if (k === "hasOwnProperty") return new NativeFn("hasOwnProperty", (p: string) => Object.prototype.hasOwnProperty.call(obj, p));
      if (k === "toString") return new NativeFn("toString", () => this.toStr(obj));
      return undefined;
    }
    return undefined;
  }

  private setMember(obj: any, key: any, value: unknown, node: any) {
    if (obj === null || obj === undefined) {
      this.throwJS("TypeError", `Cannot set properties of ${obj} (setting '${String(key)}') — ${this.src(node.object)} is ${obj}`);
    }
    const k = typeof key === "number" ? key : String(key);
    if (k === "__proto__" || k === "constructor" || k === "prototype") this.throwJS("TypeError", `Setting '${k}' is not allowed in the visualizer sandbox.`);
    if (Array.isArray(obj)) {
      if (k === "length") {
        obj.length = Number(value);
        return;
      }
      const idx = typeof k === "number" ? k : Number(k);
      if (Number.isInteger(idx) && idx > obj.length) {
        const line = node.loc?.start?.line ?? this.curLine;
        this.rec.diagnose(`hole:${line}`, {
          severity: "warning",
          confirmed: true,
          line,
          title: "Array write past the end",
          detail: `${this.src(node)} wrote index ${idx} while the array had length ${obj.length}, leaving empty slots (holes).`,
          hint: "If you meant to append, check the index; if the array should have a fixed size, initialise it first.",
          source: "runtime",
        });
      }
      obj[idx as number] = value;
      return;
    }
    if (typeof obj !== "object" || obj instanceof Map || obj instanceof Set) {
      if (obj instanceof JSClass) {
        obj.statics[k as string] = value;
        return;
      }
      this.throwJS("TypeError", `Cannot set property '${String(k)}' on ${typeof obj}`);
    }
    for (let c = this.instanceClass.get(obj) ?? null; c; c = c.superClass) {
      const setter = c.setters.get(k as string);
      if (setter) {
        this.callFunction(setter, [value], obj);
        return;
      }
    }
    obj[k] = value;
  }

  // =====================================================================
  // functions, classes, calls
  // =====================================================================

  private makeFunction(node: any, closure: Environment, homeClass: JSClass | null = null, name?: string): JSFunction {
    if (node.generator) this.unsupported("Generator functions", node);
    if (node.async) this.unsupported("async functions", node);
    return new JSFunction(name ?? node.id?.name ?? "anonymous", node, closure, node.type === "ArrowFunctionExpression", homeClass);
  }

  private makeClass(node: any, env: Environment): JSClass {
    let superClass: JSClass | null = null;
    if (node.superClass) {
      const sc = this.evalExpr(node.superClass, env);
      if (!(sc instanceof JSClass)) this.throwJS("TypeError", `Class extends value ${this.src(node.superClass)} is not a class`);
      superClass = sc;
    }
    const cls = new JSClass(node.id?.name ?? "AnonymousClass", superClass, env);
    const classEnv = new Environment(env, "class");
    if (node.id) classEnv.define(node.id.name, cls, "hidden");
    for (const m of node.body.body) {
      const key = m.key?.type === "PrivateName" ? "#" + m.key.id.name : m.computed ? String(this.evalExpr(m.key, env)) : m.key?.name ?? m.key?.value;
      if (m.type === "ClassMethod" || m.type === "ClassPrivateMethod") {
        const fn = this.makeFunction(m, classEnv, cls, m.kind === "constructor" ? `${cls.name}` : `${cls.name}.${key}`);
        if (m.kind === "constructor") cls.ctor = fn;
        else if (m.static) cls.statics[key] = fn;
        else if (m.kind === "get") cls.getters.set(key, fn);
        else if (m.kind === "set") cls.setters.set(key, fn);
        else cls.methods.set(key, fn);
      } else if (m.type === "ClassProperty" || m.type === "ClassPrivateProperty") {
        if (m.static) cls.statics[key] = m.value ? this.evalExpr(m.value, classEnv) : undefined;
        else cls.fieldNodes.push({ key, node: m });
      } else if (m.type === "TSIndexSignature" || m.type === "TSDeclareMethod") {
        continue;
      } else {
        this.unsupported(`Class member ${m.type}`, m);
      }
    }
    return cls;
  }

  private initFields(cls: JSClass, obj: any) {
    for (const f of cls.fieldNodes) {
      obj[f.key] = f.node.value ? this.callWithThis(cls, obj, () => this.evalExpr(f.node.value, cls.ctor?.closure ?? cls.closure)) : undefined;
    }
  }

  private callWithThis<T>(cls: JSClass, obj: unknown, fn: () => T): T {
    const env = new Environment(cls.closure, "field-init", true);
    env.define("this", obj, "hidden");
    const prev = this.top.env;
    this.top.env = env;
    try {
      return fn();
    } finally {
      this.top.env = prev;
    }
  }

  private construct(callee: unknown, args: unknown[], node: any): unknown {
    if (callee instanceof JSClass) {
      const obj: any = {};
      this.instanceClass.set(obj, callee);
      this.runConstructor(callee, obj, args);
      return obj;
    }
    if (callee instanceof NativeFn && callee.construct) return this.callNative(() => callee.construct!(args.map((a) => this.wrapCallback(a))));
    if (callee instanceof JSFunction && !callee.isArrow) {
      const obj: any = {};
      const r = this.callFunction(callee, args, obj);
      return r && typeof r === "object" ? r : obj;
    }
    this.throwJS("TypeError", `${this.src(node.callee)} is not a constructor`);
  }

  private runConstructor(cls: JSClass, obj: any, args: unknown[]) {
    if (cls.builtinError) {
      obj.name = cls.name;
      obj.message = args[0] === undefined ? "" : this.toStr(args[0]);
      return;
    }
    if (!cls.ctor) {
      if (cls.superClass) this.runConstructor(cls.superClass, obj, args);
      this.initFields(cls, obj);
      return;
    }
    if (!cls.superClass) this.initFields(cls, obj);
    this.callFunction(cls.ctor, args, obj, cls, `new ${cls.name}`);
  }

  private callFunction(fn: JSFunction, args: unknown[], thisArg: unknown, ctorClass: JSClass | null = null, frameName?: string): unknown {
    if (this.frames.length > MAX_CALL_DEPTH) {
      this.throwJS("RangeError", `Maximum call stack size exceeded — ${fn.name} recursed more than ${MAX_CALL_DEPTH} levels deep.`);
    }
    const node = fn.node;
    const fnEnv = new Environment(fn.closure, fn.name, true);
    if (!fn.isArrow) {
      fnEnv.define("arguments", args, "hidden");
      // `this` is shown in the Variables panel for methods/constructors (it holds the object's fields).
      fnEnv.define("this", thisArg, thisArg !== null && typeof thisArg === "object" ? "param" : "hidden");
    }
    const frame: StackFrame = {
      name: frameName ?? fn.name,
      fnEnv,
      env: fnEnv,
      line: node.loc?.start?.line ?? null,
      thisValue: fn.isArrow ? this.top.thisValue : thisArg,
      homeClass: fn.homeClass ?? (fn.isArrow ? this.top.homeClass : null),
    };
    (frame as any).ctorClass = ctorClass;
    this.frames.push(frame);
    try {
      node.params.forEach((param: any, i: number) => {
        if (param.type === "RestElement") this.bindPattern(param.argument, args.slice(i), fnEnv, "param", fnEnv);
        else if (param.type === "TSParameterProperty") {
          const v = args[i] === undefined && param.parameter.type === "AssignmentPattern" ? this.evalExpr(param.parameter.right, fnEnv) : args[i];
          this.bindPattern(param.parameter, v, fnEnv, "param", fnEnv);
          const name = this.patternNames(param.parameter)[0];
          if (thisArg && typeof thisArg === "object") (thisArg as any)[name] = v;
        } else this.bindPattern(param, args[i], fnEnv, "param", fnEnv);
      });
      const shownArgs = args.map((a) => this.displayRoot(a));
      this.setPos(node);
      this.record("call", node, `call ${frame.name}(${shownArgs.map((a) => formatValue(a)).join(", ")})`, { args: shownArgs });

      let result: unknown;
      let retLine: number | null = null;
      try {
        if (node.body.type === "BlockStatement") {
          this.execBody(node.body.body, fnEnv);
          result = undefined;
          retLine = node.body.loc?.end?.line ?? null;
        } else {
          result = this.evalExpr(node.body, fnEnv);
          retLine = node.body.loc?.start?.line ?? null;
        }
      } catch (e) {
        if (!(e instanceof ReturnSignal)) throw e;
        result = e.value;
        retLine = e.line;
      }
      const shown = this.displayRoot(result);
      this.curLine = retLine;
      if (ctorClass) this.record("return", null, `${frame.name} → instance created`, { line: retLine, returnValue: this.displayRoot(thisArg) });
      else this.record("return", null, `return from ${frame.name} → ${formatValue(shown)}`, { line: retLine, returnValue: shown });
      return result;
    } finally {
      this.frames.pop();
    }
  }

  private wrapCallback(a: unknown): unknown {
    if (a instanceof JSFunction || a instanceof BoundMethod || (a instanceof NativeFn && a.fn)) return (...xs: unknown[]) => this.invoke(a, xs, undefined, null);
    return a;
  }

  /** Calls into host JS (Array.prototype.*, Math.*, ...) converting host errors to catchable JS errors. */
  private callNative<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof JSThrow || e instanceof StepLimitError || e instanceof UnsupportedError || e instanceof ReturnSignal) throw e;
      const err = e as Error;
      const name = err?.name ?? "Error";
      this.throwJS(name in this.errorClasses ? name : "Error", err?.message ?? String(e));
    }
  }

  private invoke(fn: unknown, args: unknown[], thisArg: unknown, node: any): unknown {
    if (fn instanceof JSFunction) return this.callFunction(fn, args, fn.isArrow ? undefined : thisArg);
    if (fn instanceof BoundMethod) return this.callFunction(fn.fn, args, fn.thisArg);
    if (fn instanceof JSClass) this.throwJS("TypeError", `Class constructor ${fn.name} cannot be invoked without 'new'`);
    if (fn instanceof NativeFn) {
      if (!fn.fn) this.throwJS("TypeError", `${fn.name} is not a function`);
      return this.callNative(() => fn.fn!(...args.map((a) => this.wrapCallback(a))));
    }
    if (typeof fn === "function") return this.callNative(() => (fn as Function).apply(thisArg, args.map((a) => this.wrapCallback(a))));
    this.throwJS("TypeError", `${node ? this.src(node.callee ?? node) : "value"} is not a function`);
  }

  private evalArgs(nodes: any[], env: Environment): unknown[] {
    const out: unknown[] = [];
    for (const a of nodes) {
      if (a.type === "SpreadElement") out.push(...this.iterate(this.evalExpr(a.argument, env), a.argument));
      else out.push(this.evalExpr(a, env));
    }
    return out;
  }

  private evalCall(node: any, env: Environment): unknown {
    const callee = node.callee;
    if (callee.type === "Super") {
      const frame = this.top;
      const cls: JSClass | null = (frame as any).ctorClass ?? frame.homeClass;
      if (!cls?.superClass) this.throwJS("SyntaxError", "'super' keyword unexpected here");
      const args = this.evalArgs(node.arguments, env);
      const self = env.lookup("this")?.value;
      this.runConstructor(cls.superClass, self, args);
      this.initFields(cls, self);
      return undefined;
    }
    if (callee.type === "Import") this.unsupported("Dynamic import()", node);

    let thisArg: unknown;
    let fn: unknown;
    let memberKey: any = null;
    if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") {
      if (callee.object.type === "Super") {
        const home = this.top.homeClass;
        const key = this.memberKey(callee, env);
        thisArg = env.lookup("this")?.value;
        for (let c = home?.superClass ?? null; c && !fn; c = c.superClass) fn = c.methods.get(key);
        if (!fn) this.throwJS("TypeError", `super.${key} is not a function`);
      } else {
        thisArg = this.evalChainPart(callee.object, env);
        if (thisArg === SHORT) return SHORT;
        if (callee.optional && (thisArg === null || thisArg === undefined)) return SHORT;
        memberKey = this.memberKey(callee, env);
        fn = this.getMember(thisArg, memberKey, callee);
      }
    } else {
      fn = this.evalChainPart(callee, env);
      if (fn === SHORT) return SHORT;
    }
    if (node.optional && (fn === null || fn === undefined)) return SHORT;
    const args = this.evalArgs(node.arguments, env);
    const result = this.invoke(fn, args, thisArg, node);

    // Mutating calls on arrays / maps / sets get their own step so stacks, queues
    // and hash maps visibly change at the moment they're modified.
    if (memberKey !== null && typeof memberKey === "string") {
      const isMut =
        (Array.isArray(thisArg) && ARRAY_MUTATORS.has(memberKey)) ||
        ((thisArg instanceof Map || thisArg instanceof Set) && COLLECTION_MUTATORS.has(memberKey));
      if (isMut) {
        this.setPos(node);
        const shown = result === thisArg ? "" : ` → ${formatValue(this.displayRoot(result))}`;
        this.record("update", node, `${this.src(node)}${shown}`);
      }
    }
    return result;
  }

  // =====================================================================
  // expressions
  // =====================================================================

  private src(node: any): string {
    if (!node || node.start == null) return "?";
    const s = this.code.slice(node.start, node.end);
    return s.length > 80 ? s.slice(0, 77) + "…" : s;
  }

  /** Evaluates part of an optional chain, propagating the short-circuit sentinel. */
  private evalChainPart(node: any, env: Environment): any {
    if (node.type === "OptionalMemberExpression") {
      const obj = this.evalChainPart(node.object, env);
      if (obj === SHORT) return SHORT;
      if (node.optional && (obj === null || obj === undefined)) return SHORT;
      return this.getMember(obj, this.memberKey(node, env), node);
    }
    if (node.type === "OptionalCallExpression") return this.evalCall(node, env);
    return this.evalExpr(node, env);
  }

  private evalExpr(node: any, env: Environment, nameHint?: string): any {
    switch (node.type) {
      case "NumericLiteral":
      case "StringLiteral":
      case "BooleanLiteral":
        return node.value;
      case "NullLiteral":
        return null;
      case "BigIntLiteral":
        this.unsupported("BigInt literals", node);
      // eslint-disable-next-line no-fallthrough
      case "RegExpLiteral":
        try {
          return new RegExp(node.pattern, node.flags);
        } catch (e) {
          this.throwJS("SyntaxError", (e as Error).message);
        }
      // eslint-disable-next-line no-fallthrough
      case "Identifier":
        if (node.name === "undefined") return undefined;
        return this.lookupVar(node, env);
      case "ThisExpression":
        return env.lookup("this")?.value;
      case "ArrayExpression": {
        const out: unknown[] = [];
        for (const el of node.elements) {
          if (!el) out.length++;
          else if (el.type === "SpreadElement") out.push(...this.iterate(this.evalExpr(el.argument, env), el.argument));
          else out.push(this.evalExpr(el, env));
        }
        return out;
      }
      case "ObjectExpression": {
        const obj: Record<string, unknown> = {};
        for (const prop of node.properties) {
          if (prop.type === "SpreadElement") {
            const src = this.evalExpr(prop.argument, env);
            if (src && typeof src === "object") for (const k of Object.keys(src)) if (!k.startsWith("__")) obj[k] = (src as any)[k];
            continue;
          }
          if (prop.type === "ObjectMethod") {
            if (prop.kind !== "method") this.unsupported("Getters/setters in object literals", prop);
            const key = prop.computed ? String(this.evalExpr(prop.key, env)) : prop.key.name ?? String(prop.key.value);
            obj[key] = this.makeFunction(prop, env, null, key);
            continue;
          }
          const key = prop.computed ? String(this.evalExpr(prop.key, env)) : prop.key.type === "Identifier" ? prop.key.name : String(prop.key.value);
          if (key === "__proto__") this.throwJS("TypeError", "Setting '__proto__' is not allowed in the visualizer sandbox.");
          obj[key] = this.evalExpr(prop.value, env, key);
        }
        return obj;
      }
      case "TemplateLiteral": {
        let out = "";
        node.quasis.forEach((q: any, i: number) => {
          out += q.value.cooked;
          if (i < node.expressions.length) out += this.toStr(this.evalExpr(node.expressions[i], env));
        });
        return out;
      }
      case "BinaryExpression": {
        if (node.left.type === "PrivateName") {
          const obj = this.evalExpr(node.right, env);
          return obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, "#" + node.left.id.name);
        }
        const l = this.evalExpr(node.left, env);
        const r = this.evalExpr(node.right, env);
        return this.applyBinary(node.operator, l, r, node);
      }
      case "LogicalExpression": {
        const l = this.evalExpr(node.left, env);
        if (node.operator === "&&") return l ? this.evalExpr(node.right, env) : l;
        if (node.operator === "||") return l ? l : this.evalExpr(node.right, env);
        return l ?? this.evalExpr(node.right, env);
      }
      case "UnaryExpression": {
        if (node.operator === "typeof" && node.argument.type === "Identifier" && !env.lookup(node.argument.name)) return "undefined";
        if (node.operator === "delete") {
          const arg = node.argument;
          if (arg.type !== "MemberExpression") return true;
          const obj = this.evalExpr(arg.object, env);
          const key = this.memberKey(arg, env);
          if (obj && typeof obj === "object") delete (obj as any)[key];
          this.setPos(node);
          this.record("update", node, `delete ${this.src(arg)}`);
          return true;
        }
        const arg = this.evalExpr(node.argument, env);
        switch (node.operator) {
          case "-": return -arg;
          case "+": return +arg;
          case "!": return !arg;
          case "~": return ~arg;
          case "void": return undefined;
          case "typeof":
            if (arg instanceof JSFunction || arg instanceof BoundMethod || arg instanceof JSClass || arg instanceof NativeFn) return arg instanceof NativeFn && !arg.fn && !arg.construct ? "object" : "function";
            return typeof arg;
          default: this.unsupported(`Unary operator ${node.operator}`, node);
        }
      }
      // eslint-disable-next-line no-fallthrough
      case "UpdateExpression": {
        const ref = this.resolveRef(node.argument, env);
        const oldVal = Number(ref.get());
        const newVal = node.operator === "++" ? oldVal + 1 : oldVal - 1;
        ref.set(newVal);
        this.setPos(node);
        this.record("update", node, `${ref.name}${node.operator} → ${newVal}`);
        return node.prefix ? newVal : oldVal;
      }
      case "AssignmentExpression": {
        if (node.left.type === "ArrayPattern" || node.left.type === "ObjectPattern") {
          const value = this.evalExpr(node.right, env);
          this.bindPattern(node.left, value, env, null, env);
          this.setPos(node);
          this.record("assign", node, `${this.src(node.left)} = ${formatValue(this.displayRoot(value))}`);
          return value;
        }
        const ref = this.resolveRef(node.left, env);
        let value: unknown;
        const op = node.operator;
        if (op === "=") value = this.evalExpr(node.right, env, ref.name);
        else if (op === "&&=" || op === "||=" || op === "??=") {
          const cur = ref.get();
          const take = op === "&&=" ? Boolean(cur) : op === "||=" ? !cur : cur === null || cur === undefined;
          if (!take) return cur;
          value = this.evalExpr(node.right, env);
        } else value = this.applyBinary(op.slice(0, -1), ref.get(), this.evalExpr(node.right, env), node);
        ref.set(value);
        this.setPos(node);
        this.record("assign", node, `${ref.name} = ${formatValue(this.displayRoot(value))}`);
        return value;
      }
      case "ConditionalExpression":
        return this.evalExpr(node.test, env) ? this.evalExpr(node.consequent, env) : this.evalExpr(node.alternate, env);
      case "SequenceExpression": {
        let result;
        for (const e of node.expressions) result = this.evalExpr(e, env);
        return result;
      }
      case "MemberExpression": {
        if (node.object.type === "Super") {
          const key = this.memberKey(node, env);
          for (let c = this.top.homeClass?.superClass ?? null; c; c = c.superClass) {
            const m = c.methods.get(key);
            if (m) return new BoundMethod(m, env.lookup("this")?.value);
          }
          return undefined;
        }
        const obj = this.evalExpr(node.object, env);
        this.setPos(node);
        return this.getMember(obj, this.memberKey(node, env), node);
      }
      case "OptionalMemberExpression":
      case "OptionalCallExpression": {
        const v = this.evalChainPart(node, env);
        return v === SHORT ? undefined : v;
      }
      case "CallExpression": {
        this.setPos(node);
        const v = this.evalCall(node, env);
        return v === SHORT ? undefined : v;
      }
      case "NewExpression": {
        this.setPos(node);
        const callee = this.evalExpr(node.callee, env);
        return this.construct(callee, this.evalArgs(node.arguments, env), node);
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return this.makeFunction(node, env, null, node.id?.name ?? nameHint);
      case "ClassExpression":
        return this.makeClass(node, env);
      case "ParenthesizedExpression":
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
        return this.evalExpr(node.expression, env);
      case "AwaitExpression":
        this.unsupported("await", node);
      // eslint-disable-next-line no-fallthrough
      case "YieldExpression":
        this.unsupported("yield", node);
      // eslint-disable-next-line no-fallthrough
      case "TaggedTemplateExpression":
        this.unsupported("Tagged templates", node);
      // eslint-disable-next-line no-fallthrough
      default:
        this.unsupported(`Expression type ${node.type}`, node);
    }
  }

  private applyBinary(op: string, l: any, r: any, node: any): any {
    let result: any;
    switch (op) {
      case "+": result = (typeof l === "object" && l !== null) || (typeof r === "object" && r !== null) ? this.toStr(l) + this.toStr(r) : l + r; break;
      case "-": result = l - r; break;
      case "*": result = l * r; break;
      case "/": result = l / r; break;
      case "%": result = l % r; break;
      case "**": result = l ** r; break;
      case "==": return l == r;
      case "===": return l === r;
      case "!=": return l != r;
      case "!==": return l !== r;
      case "<": return l < r;
      case "<=": return l <= r;
      case ">": return l > r;
      case ">=": return l >= r;
      case "&": return l & r;
      case "|": return l | r;
      case "^": return l ^ r;
      case "<<": return l << r;
      case ">>": return l >> r;
      case ">>>": return l >>> r;
      case "in": {
        if (r === null || typeof r !== "object") this.throwJS("TypeError", `Cannot use 'in' operator to search for '${String(l)}' in ${String(r)}`);
        if (r instanceof Map || r instanceof Set) return false;
        if (Object.prototype.hasOwnProperty.call(r, l)) return true;
        for (let c = this.instanceClass.get(r) ?? null; c; c = c.superClass) if (c.methods.has(String(l))) return true;
        return false;
      }
      case "instanceof": {
        if (r instanceof JSClass) {
          for (let c = (l && typeof l === "object" && this.instanceClass.get(l)) || null; c; c = c.superClass) if (c === r) return true;
          return false;
        }
        if (r instanceof NativeFn) {
          if (r.name === "Map") return l instanceof Map;
          if (r.name === "Set") return l instanceof Set;
          if (r.name === "Array") return Array.isArray(l);
          if (r.name === "Object") return l !== null && typeof l === "object";
        }
        return false;
      }
      default:
        this.unsupported(`Operator ${op}`, node);
    }
    if (typeof result === "number" && Number.isNaN(result) && !Number.isNaN(l) && !Number.isNaN(r) && node) {
      const line = node.loc?.start?.line ?? this.curLine;
      this.rec.diagnose(`nan:${line}`, {
        severity: "warning",
        confirmed: true,
        line,
        title: "Arithmetic produced NaN",
        detail: `${this.src(node)} evaluated ${formatValue(this.displayRoot(l))} ${op} ${formatValue(this.displayRoot(r))} = NaN.`,
        hint: "One operand is probably undefined or not a number — e.g. reading past the end of an array or a missing object key.",
        source: "runtime",
      });
    }
    return result;
  }
}

/** Convenience wrapper used by the worker and tests. */
export function runJavaScript(code: string, opts: JSRunOptions = {}): ExecutionTrace {
  return new Interpreter(code, opts).run();
}
