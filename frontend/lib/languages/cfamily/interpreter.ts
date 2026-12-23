import { CSyntaxError } from "./lexer";
import { ClassDecl, Dialect, FuncDecl, Node, parse, Program, TypeRef } from "./parser";
import {
  ArrObj, AssocIter, BOOL, CHAR, ClassInfo, compareValues, DOUBLE, elemTypeOf, END, formatG, formatJavaDouble, formatPrintf,
  HeapBlock, INT, isBoolType, isCharType, isFloating, isIntegral, isStringType, keyOf, Lambda, LONG, MapObj, NativeRef, newId,
  Obj, PQObj, Ptr, resetIds, SB, SetObj, Slot, STRING, T, typeToString, UNKNOWN, VarSlot, VOID,
} from "./runtime";
import { StepLimitError, TraceRecorder } from "@/lib/trace/recorder";
import { DEFAULT_STEP_LIMIT, ExecutionTrace, Frame, HeapCell, LanguageId, StepType, TraceError } from "@/lib/trace/types";
import { formatValue } from "@/lib/trace/display";

// ---------------------------------------------------------------- signals / errors
class ReturnSignal {
  constructor(public value: any, public line: number) {}
}
class BreakSignal {}
class ContinueSignal {}
/** A Java / C++ exception travelling through user code. */
class CThrow {
  constructor(public value: any, public line: number | null, public stack: string[]) {}
}
/** A fatal runtime error (segfault, out-of-bounds in C, use-after-free …). Not catchable. */
class CrashError extends Error {
  constructor(message: string, public line: number | null) {
    super(message);
  }
}
class UnsupportedError extends Error {
  constructor(message: string, public line: number | null) {
    super(message);
  }
}
class ExitSignal {
  constructor(public code: number) {}
}

/** Stored in variables / array cells / fields that were declared but never initialised. */
export const UNINIT = Object.freeze({ uninit: true });

interface VarEntry {
  slot: Slot;
  type: TypeRef;
}
class Scope {
  vars = new Map<string, VarEntry>();
  constructor(public parent: Scope | null) {}
  find(name: string): VarEntry | undefined {
    for (let s: Scope | null = this; s; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
    }
    return undefined;
  }
}

interface CFrame {
  name: string;
  fn: FuncDecl | null;
  scope: Scope;
  fnScope: Scope;
  thisObj: Obj | null;
  cls: ClassInfo | null;
  line: number | null;
}

class Stream {
  readonly kind = "stream";
  fail = false;
  constructor(public name: string) {}
}

const MAX_DEPTH = 400;
const JAVA_UTIL = new Set(["NoSuchElementException", "EmptyStackException", "ConcurrentModificationException", "InputMismatchException"]);
const EXCEPTION_PARENTS: Record<string, string> = {
  Throwable: "", Exception: "Throwable", Error: "Throwable", RuntimeException: "Exception", ArithmeticException: "RuntimeException",
  IndexOutOfBoundsException: "RuntimeException", ArrayIndexOutOfBoundsException: "IndexOutOfBoundsException",
  StringIndexOutOfBoundsException: "IndexOutOfBoundsException", NullPointerException: "RuntimeException",
  IllegalArgumentException: "RuntimeException", NumberFormatException: "IllegalArgumentException",
  IllegalStateException: "RuntimeException", ClassCastException: "RuntimeException", UnsupportedOperationException: "RuntimeException",
  NoSuchElementException: "RuntimeException", InputMismatchException: "NoSuchElementException", EmptyStackException: "RuntimeException",
  NegativeArraySizeException: "RuntimeException", StackOverflowError: "Error", OutOfMemoryError: "Error",
  exception: "", runtime_error: "exception", logic_error: "exception", out_of_range: "logic_error", invalid_argument: "logic_error",
  length_error: "logic_error", overflow_error: "runtime_error", underflow_error: "runtime_error", range_error: "runtime_error", bad_alloc: "exception",
};

const SIZEOF: Record<string, number> = { char: 1, bool: 1, boolean: 1, byte: 1, short: 2, int: 4, float: 4, long: 8, double: 8, size_t: 8 };

export interface CRunOptions {
  stdin?: string;
  stepLimit?: number;
}

export function runCFamily(code: string, language: "c" | "cpp" | "java", opts: CRunOptions = {}): ExecutionTrace {
  const rec = new TraceRecorder(language as LanguageId, opts.stepLimit ?? DEFAULT_STEP_LIMIT);
  let prog: Program;
  try {
    prog = parse(code, language);
  } catch (e) {
    if (e instanceof CSyntaxError) return rec.finish({ kind: "syntax", message: `Syntax error: ${e.message}`, line: e.line });
    return rec.finish({ kind: "internal", message: `Parser error: ${(e as Error).message}`, line: null });
  }
  return new CInterpreter(prog, language, rec, opts.stdin ?? "").run();
}

class CInterpreter {
  private globals = new Scope(null);
  private frames: CFrame[] = [];
  private classes = new Map<string, ClassInfo>();
  private funcs = new Map<string, FuncDecl[]>();
  private heap: HeapBlock[] = [];
  private curLine: number | null = null;
  private stdinPos = 0;
  private coutFlags = { fixed: false, precision: 6, boolalpha: false };
  private budget = 0;
  private randState = 1;
  private readonly isJava: boolean;
  private readonly isC: boolean;

  constructor(private prog: Program, private dialect: Dialect, private rec: TraceRecorder, private stdin: string) {
    this.isJava = dialect === "java";
    this.isC = dialect === "c";
    resetIds();
  }

  // =================================================================== run
  run(): ExecutionTrace {
    let error: TraceError | null = null;
    let errStack: string[] | null = null;
    try {
      this.setup();
      const entry = this.findEntry();
      const args: any[] = [];
      if (entry.params.length >= 1) args.push(this.isJava ? new ArrObj(STRING, [], "array") : 1);
      if (entry.params.length >= 2) args.push(new ArrObj(T("char", [], 1), [this.cString("program")], "array"));
      this.callFunction(entry, args, null, entry.className ? this.classes.get(entry.className)! : null, entry.line);
    } catch (e: any) {
      if (e instanceof ExitSignal) {
        if (e.code !== 0) this.rec.writeLine(`[process exited with code ${e.code}]`);
      } else {
        error = this.toTraceError(e);
        errStack = e instanceof CThrow ? e.stack : this.frames.map((f) => f.name);
      }
    }
    if (error) {
      try {
        this.rec.push({ type: "error", line: error.line, column: null, message: error.message, callStack: errStack ?? [], scope: this.safeScope(), heap: this.heapSnapshot() });
      } catch {
        /* full */
      }
    } else if (!this.isJava) {
      this.reportLeaks();
    }
    return this.rec.finish(error);
  }

  private toTraceError(e: any): TraceError {
    if (e instanceof StepLimitError) return { kind: "limit", message: e.message, line: this.curLine };
    if (e instanceof UnsupportedError) return { kind: "unsupported", message: e.message, line: e.line };
    if (e instanceof CrashError) return { kind: "runtime", message: e.message, line: e.line };
    if (e instanceof CSyntaxError) return { kind: "syntax", message: e.message, line: e.line };
    if (e instanceof CThrow) {
      const v = e.value;
      if (this.isExceptionObj(v)) {
        const msg = v.f.message;
        if (this.isJava) {
          const pkg = v.cls?.isBuiltinException ? (JAVA_UTIL.has(v.className) ? "java.util." : "java.lang.") : "";
          return { kind: "runtime", message: `Exception in thread "main" ${pkg}${v.className}${msg != null ? `: ${msg}` : ""}`, line: e.line };
        }
        return { kind: "runtime", message: `terminate called after throwing an instance of '${v.cls?.isBuiltinException ? "std::" : ""}${v.className}'  what(): ${msg ?? ""}`, line: e.line };
      }
      return { kind: "runtime", message: `Uncaught exception: ${this.str(v, UNKNOWN)}`, line: e.line };
    }
    if (e instanceof ReturnSignal || e instanceof BreakSignal || e instanceof ContinueSignal) return { kind: "syntax", message: "break/continue/return used outside of its construct", line: this.curLine };
    return { kind: "internal", message: `Internal interpreter error: ${e?.message ?? String(e)}`, line: this.curLine };
  }

  private isExceptionObj(v: any): boolean {
    if (!(v instanceof Obj)) return false;
    for (let c = v.cls; c; c = c.superCls) if (c.isBuiltinException) return true;
    return false;
  }

  private safeScope() {
    try {
      return this.snapshot().scope;
    } catch {
      return {};
    }
  }

  // =================================================================== setup
  private setup() {
    for (const decl of this.prog.classes) this.classes.set(decl.name, new ClassInfo(decl.name, decl, null));
    for (const decl of this.prog.classes) {
      const info = this.classes.get(decl.name)!;
      if (decl.superName) info.superCls = this.classes.get(decl.superName) ?? this.exceptionClass(decl.superName);
      info.interfaces = (decl.interfaces ?? []).map((i) => this.classes.get(i)).filter((x): x is ClassInfo => !!x);
    }
    const fieldsDone = new Set<string>();
    const buildFields = (info: ClassInfo) => {
      if (fieldsDone.has(info.name) || !info.decl) return;
      if (info.superCls) buildFields(info.superCls);
      info.fields = [...(info.superCls?.fields ?? [])];
      for (const f of info.decl.fields) if (!f.isStatic) info.fields.push({ name: f.name, type: f.type, init: f.init, owner: info });
      for (const m of info.decl.methods) {
        const list = info.methods.get(m.name) ?? [];
        list.push(m);
        info.methods.set(m.name, list);
      }
      info.ctors = info.decl.ctors;
      fieldsDone.add(info.name);
    };
    for (const info of this.classes.values()) buildFields(info);
    for (const f of this.prog.funcs) {
      const list = this.funcs.get(f.name) ?? [];
      list.push(f);
      this.funcs.set(f.name, list);
    }
    this.frames.push({ name: this.isJava ? "<static init>" : "<globals>", fn: null, scope: this.globals, fnScope: this.globals, thisObj: null, cls: null, line: null });
    // static fields
    for (const info of this.classes.values()) {
      if (!info.decl) continue;
      for (const f of info.decl.fields) {
        if (!f.isStatic) continue;
        this.curLine = f.line;
        const v = f.init ? this.initValue(f.type, f.init, this.globals) : this.defaultValue(f.type, true);
        info.statics[f.name] = new VarSlot(v, `${info.name}.${f.name}`);
        info.staticTypes[f.name] = f.type;
      }
    }
    // C/C++ globals
    for (const g of this.prog.globals) this.execStmt(g, this.globals, true);
    this.frames.pop();
  }

  private findEntry(): FuncDecl {
    if (this.isJava) {
      for (const info of this.classes.values()) {
        const m = info.decl?.methods.find((x) => x.name === "main" && x.isStatic && x.body);
        if (m) return m;
      }
      throw new UnsupportedError("No `public static void main(String[] args)` method found — Java programs start from main.", null);
    }
    const main = this.funcs.get("main")?.find((f) => f.body);
    if (!main) throw new UnsupportedError("No `main` function found — C/C++ programs start from int main().", null);
    return main;
  }

  private exceptionClass(name: string): ClassInfo {
    const existing = this.classes.get(name);
    if (existing) return existing;
    const parentName = EXCEPTION_PARENTS[name] ?? (name.endsWith("Error") ? "Error" : this.isJava ? "RuntimeException" : "exception");
    const parent = parentName ? this.exceptionClass(parentName) : null;
    const info = new ClassInfo(name, null, parent, true);
    this.classes.set(name, info);
    return info;
  }

  // =================================================================== recording
  private get top(): CFrame {
    return this.frames[this.frames.length - 1];
  }

  private at(line: number | null | undefined) {
    if (line) {
      this.curLine = line;
      if (this.top) this.top.line = line;
    }
  }

  private record(type: StepType, message: string, extra: { args?: any[]; returnValue?: any; line?: number | null } = {}) {
    const snap = this.snapshot();
    this.rec.push({
      type,
      line: extra.line !== undefined ? extra.line : this.curLine,
      column: null,
      message,
      callStack: this.frames.map((f) => f.name),
      frames: snap.frames,
      scope: snap.scope,
      types: snap.types,
      args: extra.args,
      returnValue: extra.returnValue,
      heap: this.heapSnapshot(),
    });
  }

  private scopeEntries(scope: Scope, stop: Scope): [string, VarEntry][] {
    const chain: Scope[] = [];
    for (let s: Scope | null = scope; s; s = s.parent) {
      chain.unshift(s);
      if (s === stop) break;
    }
    const out = new Map<string, VarEntry>();
    for (const s of chain) for (const [k, v] of s.vars) out.set(k, v);
    return [...out];
  }

  private snapshot(): { frames: Frame[]; scope: Record<string, unknown>; types: Record<string, string> } {
    const frames: Frame[] = [];
    const scope: Record<string, unknown> = {};
    const types: Record<string, string> = {};
    const add = (target: Record<string, unknown>, name: string, v: any, ty: TypeRef, withType: boolean) => {
      this.budget = 3000;
      target[name] = this.disp(v, ty, new Set(), 0);
      if (withType) types[name] = typeToString(ty);
    };
    // globals + statics of the class whose code is running
    for (const [k, e] of this.globals.vars) add(scope, k, e.slot.get(), e.type, true);
    const cls = this.top?.cls;
    if (cls) for (const [k, s] of Object.entries(cls.statics)) add(scope, k, s.get(), cls.staticTypes[k] ?? UNKNOWN, true);
    this.frames.forEach((f, i) => {
      if (f.fn === null && i === 0 && this.frames.length > 1) return;
      const locals: Record<string, unknown> = {};
      if (f.thisObj) add(locals, "this", f.thisObj, T(f.thisObj.className), false);
      if (f.fnScope !== this.globals) for (const [k, e] of this.scopeEntries(f.scope, f.fnScope)) add(locals, k, e.slot.get(), e.type, false);
      frames.push({ name: f.name, line: f.line, locals });
    });
    const topFrame = this.top;
    if (topFrame && topFrame.fnScope !== this.globals) {
      if (topFrame.thisObj) add(scope, "this", topFrame.thisObj, T(topFrame.thisObj.className), true);
      for (const [k, e] of this.scopeEntries(topFrame.scope, topFrame.fnScope)) add(scope, k, e.slot.get(), e.type, true);
    }
    return { frames, scope, types };
  }

  private heapSnapshot(): HeapCell[] | undefined {
    if (this.heap.length === 0) return undefined;
    return this.heap.slice(-150).map((b) => {
      this.budget = 600;
      return {
        id: b.obj?.id ?? b.id,
        type: b.typeName,
        value: b.obj ? this.disp(b.obj, UNKNOWN, new Set(), 0, true) : `${b.size} bytes (untyped)`,
        freed: b.freed,
        line: b.line,
      };
    });
  }

  /** Converts a runtime value to the shared display format. */
  private disp(v: any, ty: TypeRef, path: Set<any>, depth: number, inline = false): unknown {
    if (v === UNINIT) return { __kind: "uninit" };
    if (v === null || v === undefined) return null;
    if (typeof v === "number") {
      if (isCharType(ty)) return v === 0 ? "\\0" : String.fromCharCode(v);
      return v;
    }
    if (typeof v === "boolean" || typeof v === "string") return v;
    if (depth > 30 || this.budget-- <= 0) return "…";
    if (v instanceof Ptr) {
      const b = v.base;
      if (b instanceof Obj) {
        if (b.heap?.freed) return { __kind: "ptr", target: "freed memory (dangling pointer)" };
        return this.disp(b, T(b.className), path, depth, inline);
      }
      if (b instanceof ArrObj) {
        if (b.heap?.freed) return { __kind: "ptr", target: "freed memory (dangling pointer)" };
        if (b.elemType.name === "char" && b.elemType.ptr === 0 && ty.ptr > 0 && v.index === 0) return this.charsToString(b, 0);
        return { __kind: "ptr", target: `${b.label || (b.heap ? `heap#${b.heap.id}` : "array")}[${v.index}]` };
      }
      if (b instanceof HeapBlock) return { __kind: "ptr", target: `heap#${b.id} (${b.size} bytes, untyped)` };
      if (typeof b === "string") return { __kind: "ptr", target: b };
      return { __kind: "ptr", target: `&${(b as Slot).name}` };
    }
    if (path.has(v)) return Array.isArray(v) ? ["↺"] : { __kind: "ref", id: v.id };
    path.add(v);
    try {
      if (v instanceof ArrObj) {
        const et = v.elemType;
        return v.data.slice(0, 500).map((x) => this.disp(x, et, path, depth + 1));
      }
      if (v instanceof Obj) {
        const out: Record<string, unknown> = { __id: v.id, __class: v.className };
        for (const [k, x] of Object.entries(v.f)) out[k] = this.disp(x, v.types[k] ?? UNKNOWN, path, depth + 1);
        return out;
      }
      if (v instanceof MapObj) {
        const entries = [...v.m.values()];
        if (v.sorted) entries.sort((a, b) => compareValues(a[0], b[0]));
        return { __kind: "map", __id: v.id, __class: v.cls, entries: entries.slice(0, 300).map(([k, x]) => [this.disp(k, v.keyType, path, depth + 1), this.disp(x, v.valType, path, depth + 1)]) };
      }
      if (v instanceof SetObj) {
        const items = [...v.m.values()];
        if (v.sorted) items.sort(compareValues);
        return { __kind: "set", __id: v.id, __class: v.cls, items: items.slice(0, 300).map((x) => this.disp(x, v.elemType, path, depth + 1)) };
      }
      if (v instanceof PQObj) return v.data.slice(0, 300).map((x) => this.disp(x, v.elemType, path, depth + 1));
      if (v instanceof SB) return v.s;
      if (v instanceof Lambda) return "\u0192 lambda";
      if (v instanceof Stream) return `\u0192 ${v.name}`;
      if (v instanceof NativeRef) return `\u0192 ${v.name}`;
      if (v instanceof AssocIter) return v.key === END ? "end()" : `iterator → ${formatValue(this.disp(v.key, UNKNOWN, path, depth + 1))}`;
      if (v instanceof HeapBlock) return `heap#${v.id}`;
      return String(v);
    } finally {
      path.delete(v);
      void inline;
    }
  }

  private fmt(v: any, ty: TypeRef = UNKNOWN): string {
    this.budget = 400;
    return formatValue(this.disp(v, ty, new Set(), 0));
  }

  private reportLeaks() {
    const leaked = this.heap.filter((b) => !b.freed);
    if (leaked.length === 0) return;
    const bytes = leaked.reduce((s, b) => s + b.size, 0);
    this.rec.diagnose("leak", {
      severity: "warning",
      confirmed: true,
      line: leaked[0].line,
      title: "Memory leak",
      detail: `${leaked.length} heap allocation${leaked.length > 1 ? "s" : ""} (${bytes} bytes) ${leaked.length > 1 ? "were" : "was"} never freed — first allocated on line ${leaked[0].line}.`,
      hint: this.dialect === "cpp" ? "Every `new` needs a matching `delete` (or use a smart pointer / container)." : "Every malloc/calloc needs a matching free() once the memory is no longer used.",
      source: "runtime",
    });
  }

  // =================================================================== errors
  private crash(message: string): never {
    throw new CrashError(message, this.curLine);
  }

  private unsupported(what: string, line: number | null = this.curLine): never {
    throw new UnsupportedError(`${what} (line ${line ?? "?"}) is not supported by the ${this.langName()} visualizer yet.`, line);
  }

  private langName() {
    return this.isJava ? "Java" : this.isC ? "C" : "C++";
  }

  private makeException(name: string, message: string | null): Obj {
    const cls = this.exceptionClass(name);
    return new Obj(cls, name, { message }, { message: STRING });
  }

  /** Raises a language exception (Java) or crashes (C/C++ undefined behaviour). */
  private raise(javaName: string, message: string, cppCrash?: string): never {
    if (this.isJava || (!cppCrash && this.dialect === "cpp")) {
      const ex = this.makeException(javaName, message);
      this.record("exception", `throw ${javaName}: ${message}`);
      throw new CThrow(ex, this.curLine, this.frames.map((f) => f.name));
    }
    this.crash(cppCrash ?? message);
  }

  private nullDeref(what: string): never {
    if (this.isJava) this.raise("NullPointerException", `Cannot use '${what}' because it is null`);
    this.crash(`Segmentation fault: dereferenced a NULL pointer (${what})`);
  }

  private warnUninit(name: string) {
    const line = this.curLine;
    this.rec.diagnose(`uninit:${name}:${line}`, {
      severity: "warning",
      confirmed: true,
      line,
      title: "Read of an uninitialized value",
      detail: `'${name}' was read before it was given a value. ${this.isJava ? "Java would reject this at compile time." : "In C/C++ this is undefined behaviour — it holds garbage; the visualizer used 0."}`,
      hint: "Initialize the variable (or array/struct field) before using it.",
      source: "runtime",
    });
  }

  private rd(v: any, name: string): any {
    if (v === UNINIT) {
      this.warnUninit(name);
      return 0;
    }
    return v;
  }

  // =================================================================== types
  private sizeOf(ty: TypeRef): number {
    if (ty.ptr > 0) return 8;
    let base: number;
    const cls = this.classes.get(ty.name);
    if (cls?.decl) base = cls.fields.reduce((s, f) => s + this.sizeOf(f.type), 0) || 1;
    else base = SIZEOF[ty.name] ?? 8;
    for (const d of ty.dims) base *= d ? Number(this.eval(d, this.top.scope)) : 1;
    return base;
  }

  /** Static type of an expression (cached per node; scoping in C-family is lexical). */
  private typeOf(n: Node, scope: Scope): TypeRef {
    if (n._ty) return n._ty;
    const t = this.computeType(n, scope);
    if (t !== UNKNOWN && n.k !== "Ident" && n.k !== "Member") n._ty = t;
    return t;
  }

  private promote(a: TypeRef, b: TypeRef): TypeRef {
    if (isStringType(a) || isStringType(b)) return STRING;
    if (isFloating(a) || isFloating(b)) return DOUBLE;
    if (a.name === "long" || b.name === "long" || a.name === "Long" || b.name === "Long") return LONG;
    if (a.ptr > 0) return a;
    if (b.ptr > 0) return b;
    if (a === UNKNOWN || b === UNKNOWN) return UNKNOWN;
    return INT;
  }

  private computeType(n: Node, scope: Scope): TypeRef {
    switch (n.k) {
      case "Num": return n.isFloat ? DOUBLE : n.isLong ? LONG : INT;
      case "Char": return CHAR;
      case "Str": return this.isC ? T("char", [], 1) : STRING;
      case "Bool": return BOOL;
      case "Null": return T("null");
      case "Ident": {
        const v = this.lookupVar(n.name, scope);
        if (v) return v.type;
        const f = this.top?.thisObj?.types[n.name];
        if (f) return f;
        for (let c = this.top?.cls ?? null; c; c = c.superCls) if (c.staticTypes[n.name]) return c.staticTypes[n.name];
        if (this.prog.enums.has(n.name)) return INT;
        return UNKNOWN;
      }
      case "Binary": {
        if (["==", "!=", "<", "<=", ">", ">="].includes(n.op)) return BOOL;
        const l = this.typeOf(n.left, scope);
        const r = this.typeOf(n.right, scope);
        if (n.op === "<<" || n.op === ">>" || n.op === ">>>") return isIntegral(l) ? (l.name === "long" ? LONG : INT) : l;
        if (n.op === "+" && (l.ptr > 0 || l.dims.length > 0) && isIntegral(r)) return l.dims.length ? { ...l, dims: [], ptr: l.ptr + 1 } : l;
        if (n.op === "-" && l.ptr > 0 && r.ptr > 0) return LONG;
        if (n.op === "-" && l.ptr > 0) return l;
        if (["&", "|", "^"].includes(n.op) && isBoolType(l) && isBoolType(r)) return BOOL;
        return this.promote(l, r);
      }
      case "Logical":
      case "InstanceOf": return BOOL;
      case "Unary": {
        const a = this.typeOf(n.arg, scope);
        if (n.op === "!") return BOOL;
        if (n.op === "*") return elemTypeOf(a);
        if (n.op === "&") return { ...a, ptr: a.ptr + 1, ref: false };
        if (isCharType(a)) return INT;
        return a;
      }
      case "PreInc":
      case "PostInc": return this.typeOf(n.arg, scope);
      case "Assign": return this.typeOf(n.target, scope);
      case "Ternary": {
        const a = this.typeOf(n.cons, scope);
        const b = this.typeOf(n.alt, scope);
        return a.name === b.name ? a : this.promote(a, b);
      }
      case "Cast": return n.type;
      case "Sizeof": return LONG;
      case "Index": {
        const o = this.typeOf(n.obj, scope);
        if (/map|Map/.test(o.name) && o.args.length === 2) return o.args[1];
        return elemTypeOf(o);
      }
      case "Member": {
        if (n.isStatic || (n.obj.k === "Ident" && this.classes.has(n.obj.name) && !this.lookupVar(n.obj.name, scope))) {
          const cls = this.classes.get(n.obj.name);
          if (cls?.staticTypes[n.name]) return cls.staticTypes[n.name];
          if (n.obj.name === "Integer" || n.obj.name === "Long") return n.obj.name === "Long" ? LONG : INT;
          if (n.obj.name === "Double") return DOUBLE;
        }
        let o = this.typeOf(n.obj, scope);
        if (o.ptr > 0) o = elemTypeOf(o);
        if (n.name === "length" && (o.dims.length > 0 || this.isJava)) return INT;
        if (o.name === "pair" && o.args.length === 2) return n.name === "first" ? o.args[0] : o.args[1];
        const cls = this.classes.get(o.name);
        if (cls) {
          const f = cls.fields.find((x) => x.name === n.name);
          if (f) return f.type;
          if (cls.staticTypes[n.name]) return cls.staticTypes[n.name];
        }
        return UNKNOWN;
      }
      case "Call": return this.callType(n, scope);
      case "New": return this.isJava || n.temporary ? n.type : { ...n.type, ptr: n.type.ptr + 1 };
      case "NewArray": return this.isJava ? { ...n.type, dims: n.dims } : { ...n.type, ptr: n.type.ptr + 1 };
      case "This": return this.top?.thisObj ? (this.isJava ? T(this.top.thisObj.className) : T(this.top.thisObj.className, [], 1)) : UNKNOWN;
      case "Comma": return this.typeOf(n.list[n.list.length - 1], scope);
      default: return UNKNOWN;
    }
  }

  private callType(n: Node, scope: Scope): TypeRef {
    const c = n.callee;
    if (c.k === "Ident") {
      const fns = this.funcs.get(c.name);
      if (fns) return fns[0].ret;
      const m = this.top?.cls?.findMethod(c.name, n.args.length);
      if (m) return m.ret;
      switch (c.name) {
        case "sqrt": case "pow": case "fabs": case "floor": case "ceil": case "round": case "log": case "log2": case "log10": case "exp":
        case "sin": case "cos": case "tan": case "atan2": case "hypot": case "fmax": case "fmin": case "stod": case "atof": case "trunc":
          return DOUBLE;
        case "abs": case "max": case "min": {
          const ts = n.args.map((a: Node) => this.typeOf(a, scope));
          return ts.reduce((x: TypeRef, y: TypeRef) => this.promote(x, y), ts[0] ?? INT);
        }
        case "toupper": case "tolower": return this.isC ? INT : CHAR;
        case "to_string": case "substr": return STRING;
        case "strlen": case "stoi": case "atoi": case "rand": case "printf": case "scanf": case "strcmp": case "isdigit": case "isalpha": case "gcd": case "__gcd": return INT;
        case "stol": case "stoll": return LONG;
        case "make_pair": return T("pair", n.args.map((a: Node) => this.typeOf(a, scope)));
        case "accumulate": return n.args[2] ? this.typeOf(n.args[2], scope) : INT;
        case "max_element": case "min_element": case "find": case "lower_bound": case "upper_bound": {
          const t = n.args[0] ? this.typeOf(n.args[0], scope) : UNKNOWN;
          return t.ptr > 0 ? t : { ...elemTypeOf(this.typeOf(n.args[0].obj ?? n.args[0], scope)), ptr: 1 };
        }
        case "malloc": case "calloc": case "realloc": return T("void", [], 1);
      }
      return UNKNOWN;
    }
    if (c.k === "Member") {
      const name = c.name;
      if (c.obj.k === "Ident" && !this.lookupVar(c.obj.name, scope)) {
        const cn = c.obj.name;
        if (cn === "Math") {
          if (["max", "min", "abs"].includes(name)) {
            const ts = n.args.map((a: Node) => this.typeOf(a, scope));
            return ts.reduce((x: TypeRef, y: TypeRef) => this.promote(x, y), ts[0] ?? INT);
          }
          if (name === "round") return LONG;
          if (name === "floorDiv" || name === "floorMod") return INT;
          return DOUBLE;
        }
        if (cn === "Integer") return name === "toString" || name === "toBinaryString" ? STRING : INT;
        if (cn === "Long") return name === "toString" ? STRING : LONG;
        if (cn === "Double") return name === "toString" ? STRING : DOUBLE;
        if (cn === "Character") return name.startsWith("is") ? BOOL : name === "getNumericValue" ? INT : CHAR;
        if (cn === "String") return STRING;
        if (cn === "Arrays" && name === "toString") return STRING;
        if (cn === "Arrays" && name === "asList") return T("List", [this.typeOf(n.args[0], scope)]);
        if (cn === "Collections" && (name === "max" || name === "min")) return elemTypeOf(this.typeOf(n.args[0], scope));
        const cls = this.classes.get(cn);
        const m = cls?.findMethod(name, n.args.length);
        if (m) return m.ret;
      }
      let o = this.typeOf(c.obj, scope);
      if (o.ptr > 0 && c.arrow) o = elemTypeOf(o);
      const cls = this.classes.get(o.name);
      if (cls) {
        const m = cls.findMethod(name, n.args.length);
        if (m) return m.ret;
        if (["getMessage", "what", "toString"].includes(name)) return STRING;
      }
      const isMap = /map|Map/.test(o.name);
      switch (name) {
        case "size": case "length": case "indexOf": case "lastIndexOf": case "compareTo": case "compare": case "count": case "nextInt": case "hashCode":
          return isStringType(o) && name === "find" ? INT : INT;
        case "find": return isStringType(o) ? INT : o;
        case "nextLong": return LONG;
        case "nextDouble": return DOUBLE;
        case "empty": case "isEmpty": case "contains": case "containsKey": case "containsValue": case "equals": case "equalsIgnoreCase":
        case "hasNext": case "hasNextInt": case "hasNextLine": case "startsWith": case "endsWith": case "nextBoolean":
          return BOOL;
        case "add": return o.name === "ArrayList" || o.name === "List" || o.name === "LinkedList" ? BOOL : /Set/.test(o.name) ? BOOL : VOID;
        case "charAt": return CHAR;
        case "substring": case "substr": case "toUpperCase": case "toLowerCase": case "trim": case "toString": case "next": case "nextLine":
        case "repeat": case "replace": case "strip": case "concat": case "c_str": case "getSimpleName":
          return STRING;
        case "toCharArray": return T("char", [], 0, [null]);
        case "split": return T("String", [], 0, [null]);
        case "get": case "getOrDefault": case "at": case "remove": case "put": case "merge":
          if (isMap) return o.args[1] ?? UNKNOWN;
          return isStringType(o) ? CHAR : elemTypeOf(o);
        case "top": case "front": case "back": case "peek": case "poll": case "pop": case "getFirst": case "getLast": case "peekFirst":
        case "peekLast": case "pollFirst": case "pollLast": case "removeFirst": case "removeLast": case "element": case "first": case "last":
          return isStringType(o) ? CHAR : elemTypeOf(o);
        case "keySet": return T("Set", [o.args[0] ?? UNKNOWN]);
        case "values": return T("List", [o.args[1] ?? UNKNOWN]);
        case "entrySet": return T("List", [T("Entry", o.args)]);
        case "getKey": return o.args[0] ?? UNKNOWN;
        case "getValue": return o.args[1] ?? UNKNOWN;
        case "begin": case "end": return { ...elemTypeOf(o), ptr: 1 };
        case "reverse": case "append": case "insert": case "deleteCharAt": case "setCharAt": return o;
      }
      return UNKNOWN;
    }
    return UNKNOWN;
  }

  // =================================================================== values & coercion
  private cString(s: string): ArrObj {
    const arr = new ArrObj(CHAR, [...s].map((c) => c.charCodeAt(0)).concat([0]));
    arr.label = JSON.stringify(s.length > 12 ? s.slice(0, 12) + "…" : s);
    return arr;
  }

  private charsToString(arr: ArrObj, start: number): string {
    let s = "";
    for (let i = start; i < arr.data.length; i++) {
      const c = arr.data[i];
      if (c === 0 || c === UNINIT) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  /** Any C string-ish value → JS string. */
  private toJS(v: any): string {
    if (typeof v === "string") return v;
    if (v instanceof ArrObj) return this.charsToString(v, 0);
    if (v instanceof Ptr && v.base instanceof ArrObj) return this.charsToString(v.base, v.index);
    if (v instanceof SB) return v.s;
    if (v === null) return this.isJava ? "null" : "(null)";
    return String(v);
  }

  private isValueClass(ty: TypeRef): boolean {
    return !this.isJava && ty.ptr === 0 && ty.dims.length === 0 && (this.classes.has(ty.name) || ty.name === "pair");
  }

  private wrapInt(n: number, bits: number, ty: string): number {
    const min = -(2 ** (bits - 1));
    const max = 2 ** (bits - 1) - 1;
    if (n < min || n > max) {
      const line = this.curLine;
      this.rec.diagnose(`overflow:${line}`, {
        severity: "warning",
        confirmed: true,
        line,
        title: "Integer overflow",
        detail: `A value (${n}) did not fit in ${ty} (${min} … ${max}) and wrapped around.${this.isJava ? "" : " For signed types this is undefined behaviour in C/C++."}`,
        hint: "Use a wider type (long / long long) or check the arithmetic for values that grow too large.",
        source: "runtime",
      });
      if (bits === 32) return n | 0;
      const m = 2 ** bits;
      let r = ((n % m) + m) % m;
      if (r > max) r -= m;
      return r;
    }
    return n;
  }

  private coerce(v: any, ty: TypeRef): any {
    if (v === UNINIT || v === undefined) return v;
    if (v instanceof ArrObj && v.fromBrace && ty.ptr === 0) v = this.fromBraceValue(v, ty);
    if (ty.ptr > 0) {
      if (v instanceof ArrObj) return new Ptr(v, 0);
      if (v instanceof Ptr && v.base instanceof HeapBlock) return this.materialize(v.base, ty);
      if (v === 0 || v === null) return null;
      if (typeof v === "string" && ty.name === "char") return new Ptr(this.cString(v), 0);
      if (v instanceof Obj && !this.isJava) return v; // `this` in C++ methods
      return v;
    }
    if (ty.dims.length > 0) {
      if (typeof v === "string" && ty.name === "char") return this.cString(v);
      return v;
    }
    switch (ty.name) {
      case "int":
      case "Integer":
      case "short":
      case "Short":
      case "byte":
      case "Byte": {
        if (v === null) return this.isJava && /^[A-Z]/.test(ty.name) ? null : 0;
        let n = typeof v === "boolean" ? Number(v) : typeof v === "string" && v.length === 1 ? v.charCodeAt(0) : Number(v);
        if (!Number.isFinite(n)) n = 0;
        n = Math.trunc(n);
        const bits = ty.name.startsWith("s") || ty.name === "Short" ? 16 : ty.name.toLowerCase() === "byte" ? 8 : 32;
        return this.wrapInt(n, bits, ty.name);
      }
      case "long":
      case "Long": {
        if (v === null) return this.isJava && ty.name === "Long" ? null : 0;
        const n = Math.trunc(typeof v === "boolean" ? Number(v) : Number(v));
        if (!Number.isSafeInteger(n) && Number.isFinite(n)) {
          this.rec.diagnose(`precision:${this.curLine}`, {
            severity: "info",
            confirmed: true,
            line: this.curLine,
            title: "Value beyond exact range",
            detail: `${n} is larger than 2^53; the visualizer stores 64-bit integers as doubles, so the low digits may be inexact.`,
            source: "runtime",
          });
        }
        return Number.isFinite(n) ? n : 0;
      }
      case "char":
      case "Character": {
        if (v === null) return this.isJava && ty.name === "Character" ? null : 0;
        const n = typeof v === "string" ? v.charCodeAt(0) : Math.trunc(Number(v));
        return this.isJava ? n & 0xffff : n & 0xff;
      }
      case "double":
      case "float":
      case "Double":
      case "Float":
        if (v === null) return this.isJava && /^[A-Z]/.test(ty.name) ? null : 0;
        return typeof v === "boolean" ? Number(v) : Number(v);
      case "bool":
        return v instanceof Ptr ? true : Boolean(v);
      case "boolean":
      case "Boolean":
        return v;
      case "string":
        if (typeof v === "number") return String.fromCharCode(v);
        return this.toJS(v);
      case "String":
        return v instanceof ArrObj ? this.charsToString(v, 0) : v;
    }
    if (this.isValueClass(ty) && v instanceof Obj) return this.cloneValue(v);
    if (!this.isJava && !ty.ref && ((v instanceof ArrObj && v.cls !== "array") || v instanceof MapObj || v instanceof SetObj || v instanceof PQObj)) return this.adoptTypes(this.cloneValue(v), ty);
    return this.adoptTypes(v, ty);
  }

  /** Converts a deferred `{a, b}` into the type it is being stored as (pair, struct, container). */
  private fromBraceValue(v: ArrObj, ty: TypeRef): any {
    const items = v.data;
    if (ty.name === "pair") return new Obj(null, "pair", { first: this.coerce(items[0], ty.args[0] ?? UNKNOWN), second: this.coerce(items[1], ty.args[1] ?? UNKNOWN) }, { first: ty.args[0] ?? UNKNOWN, second: ty.args[1] ?? UNKNOWN });
    const cls = this.classes.get(ty.name);
    if (cls) return this.construct(cls, items, ty);
    if (ty.dims.length === 0 && ty.args.length > 0) {
      const c = this.makeContainer(ty, []);
      const et = ty.args[0];
      const conv = items.map((x) => this.coerce(x, et));
      if (c instanceof ArrObj) c.data = conv;
      else if (c instanceof PQObj) conv.forEach((x) => c.push(x));
      else if (c instanceof SetObj) this.fillSet(c, [new ArrObj(et, conv)]);
      else if (c instanceof MapObj) for (const it of items) if (it instanceof ArrObj) c.m.set(keyOf(it.data[0]), [it.data[0], it.data[1]]);
      if (c) return c;
    }
    if (ty.dims.length > 0) return new ArrObj(elemTypeOf(ty), items.map((x) => this.coerce(x, elemTypeOf(ty))));
    v.fromBrace = false;
    return v;
  }

  /** Containers created without type arguments (`new ArrayList<>()`) take them from the declaration. */
  private adoptTypes(v: any, ty: TypeRef): any {
    if (ty.args.length === 0) return v;
    if ((v instanceof ArrObj || v instanceof PQObj || v instanceof SetObj) && v.elemType === UNKNOWN) v.elemType = ty.args[0];
    if (v instanceof MapObj && v.keyType === UNKNOWN) {
      v.keyType = ty.args[0];
      v.valType = ty.args[1] ?? UNKNOWN;
    }
    return v;
  }

  /** Deep copy for C/C++ value semantics (struct assignment, passing a vector by value). */
  private cloneValue(v: any): any {
    if (v instanceof Obj) {
      const f: Record<string, any> = {};
      for (const [k, x] of Object.entries(v.f)) f[k] = this.isValueClass(v.types[k] ?? UNKNOWN) || (x instanceof ArrObj && (v.types[k]?.dims.length ?? 0) > 0) ? this.cloneValue(x) : x;
      return new Obj(v.cls, v.className, f, v.types);
    }
    if (v instanceof ArrObj) {
      const a = new ArrObj(v.elemType, v.data.map((x) => (x instanceof Obj && this.isValueClass(v.elemType)) || x instanceof ArrObj ? this.cloneValue(x) : x), v.cls);
      a.label = v.label;
      return a;
    }
    if (v instanceof MapObj) {
      const m = new MapObj(v.cls, v.keyType, v.valType, v.sorted);
      for (const [k, e] of v.m) m.m.set(k, [e[0], this.cloneIfValue(e[1])]);
      return m;
    }
    if (v instanceof SetObj) {
      const s = new SetObj(v.cls, v.elemType, v.sorted);
      for (const [k, e] of v.m) s.m.set(k, e);
      return s;
    }
    if (v instanceof PQObj) {
      const p = new PQObj(v.cls, v.elemType, v.cmp);
      p.data = [...v.data];
      return p;
    }
    return v;
  }

  private cloneIfValue(v: any) {
    return !this.isJava && (v instanceof ArrObj || v instanceof Obj) ? this.cloneValue(v) : v;
  }

  private materialize(block: HeapBlock, ty: TypeRef): Ptr {
    if (block.freed) this.crash(`Use after free: memory allocated on line ${block.line} was already freed`);
    const base = elemTypeOf(ty);
    if (!block.obj) {
      const cls = this.classes.get(base.name);
      if (cls && base.ptr === 0) {
        const o = this.newObject(cls, block.size === 0 ? "zero" : (block as any).zero ? "zero" : "uninit");
        o.heap = block;
        block.obj = o;
        block.typeName = base.name;
      } else {
        const elemSize = this.sizeOf(base) || 1;
        const n = Math.max(1, Math.floor(block.size / elemSize));
        const a = new ArrObj(base, Array.from({ length: n }, () => ((block as any).zero ? (base.ptr > 0 ? null : 0) : UNINIT)));
        a.heap = block;
        a.label = `heap#${block.id}`;
        block.obj = a;
        block.typeName = `${typeToString(base)}[${n}]`;
      }
    }
    return new Ptr(block.obj!, 0);
  }

  private defaultValue(ty: TypeRef, zero: boolean, scope?: Scope): any {
    if (ty.ptr > 0) return zero ? null : UNINIT;
    if (ty.dims.length > 0) {
      const d = ty.dims[0];
      if (d === null) return zero && this.isJava ? null : UNINIT;
      const n = Math.trunc(Number(this.eval(d, scope ?? this.top.scope)));
      if (n < 0) this.raise("NegativeArraySizeException", String(n), `Array size ${n} is negative`);
      if (n > 1e6) this.crash(`Array of ${n} elements is too large to visualize`);
      const et = elemTypeOf(ty);
      return new ArrObj(et, Array.from({ length: n }, () => this.defaultValue(et, zero, scope)));
    }
    const name = ty.name;
    if (isIntegral(ty) || isFloating(ty)) return this.isJava && /^[A-Z]/.test(name) ? null : zero ? 0 : UNINIT;
    if (name === "bool" || name === "boolean") return zero ? false : UNINIT;
    if (name === "Boolean") return null;
    if (name === "string") return "";
    if (name === "String") return zero ? null : UNINIT;
    if (this.isJava) return zero ? null : UNINIT;
    const cls = this.classes.get(name);
    if (cls) return this.construct(cls, [], ty);
    if (name === "auto") return UNINIT;
    return this.makeContainer(ty, [], scope) ?? (zero ? 0 : UNINIT);
  }

  private newObject(cls: ClassInfo, init: "zero" | "uninit" | "java"): Obj {
    const f: Record<string, any> = {};
    const types: Record<string, TypeRef> = {};
    for (const fd of cls.fields) {
      types[fd.name] = fd.type;
      f[fd.name] = this.defaultValue(fd.type, init !== "uninit");
    }
    return new Obj(cls, cls.name, f, types);
  }

  private makeContainer(ty: TypeRef, args: any[], scope?: Scope): any {
    const a0 = ty.args[0] ?? UNKNOWN;
    const a1 = ty.args[1] ?? UNKNOWN;
    switch (ty.name) {
      case "vector":
      case "list":
      case "array": {
        const arr = new ArrObj(a0, [], ty.name === "array" ? "array" : "vector");
        if (ty.name === "array" && ty.args.length === 0) return arr;
        if (args.length >= 1 && typeof args[0] === "number") {
          const fill = args.length >= 2 ? args[1] : this.defaultValue(a0, true, scope);
          arr.data = Array.from({ length: args[0] }, () => this.cloneIfValue(fill));
        } else if (args.length === 1 && args[0] instanceof ArrObj) arr.data = args[0].data.map((x: any) => this.cloneIfValue(x));
        else if (args.length === 2 && args[0] instanceof Ptr && args[1] instanceof Ptr) arr.data = (args[0].base as ArrObj).data.slice(args[0].index, args[1].index);
        return arr;
      }
      case "stack":
      case "queue":
      case "deque":
        return new ArrObj(a0, args[0] instanceof ArrObj ? [...args[0].data] : [], ty.name);
      case "priority_queue": {
        const cmpName = ty.args[2]?.name;
        let cmp = (a: any, b: any) => compareValues(b, a); // max-heap
        if (cmpName === "greater") cmp = (a, b) => compareValues(a, b);
        if (args[0] instanceof Lambda || args[0] instanceof NativeRef) {
          const fn = args[0];
          cmp = (a, b) => (this.truthy(this.callCallable(fn, [b, a])) ? -1 : this.truthy(this.callCallable(fn, [a, b])) ? 1 : 0);
        }
        const pq = new PQObj("priority_queue", a0, cmp);
        if (args[0] instanceof ArrObj) for (const x of args[0].data) pq.push(x);
        return pq;
      }
      case "map":
      case "unordered_map":
        return new MapObj(ty.name, a0, a1, ty.name === "map");
      case "set":
      case "unordered_set":
        return this.fillSet(new SetObj(ty.name, a0, ty.name === "set"), args);
      case "multiset":
      case "multimap":
        this.unsupported(`std::${ty.name}`);
      // eslint-disable-next-line no-fallthrough
      case "pair":
        return new Obj(null, "pair", { first: args[0] ?? this.defaultValue(a0, true, scope), second: args[1] ?? this.defaultValue(a1, true, scope) }, { first: a0, second: a1 });
      case "string":
        return args.length === 2 && typeof args[0] === "number" ? String.fromCharCode(args[1]).repeat(args[0]) : args.length ? this.toJS(args[0]) : "";
      // ---- Java
      case "ArrayList":
      case "LinkedList":
      case "List":
      case "Vector":
        return new ArrObj(a0, args[0] instanceof ArrObj ? [...args[0].data] : args[0] instanceof SetObj ? [...args[0].m.values()] : [], ty.name === "LinkedList" ? "LinkedList" : "ArrayList");
      case "Stack":
        return new ArrObj(a0, [], "Stack");
      case "ArrayDeque":
      case "Deque":
      case "Queue":
        return new ArrObj(a0, args[0] instanceof ArrObj ? [...args[0].data] : [], "ArrayDeque");
      case "PriorityQueue": {
        let cmp = (a: any, b: any) => compareValues(a, b);
        const c = args.find((x) => x instanceof Lambda || x instanceof NativeRef);
        if (c instanceof NativeRef && c.name === "reverseOrder") cmp = (a, b) => compareValues(b, a);
        else if (c) cmp = (a, b) => Number(this.callCallable(c, [a, b]));
        const pq = new PQObj("PriorityQueue", a0, cmp);
        if (args[0] instanceof ArrObj) for (const x of args[0].data) pq.push(x);
        return pq;
      }
      case "HashMap":
      case "Map":
      case "LinkedHashMap":
      case "TreeMap": {
        const m = new MapObj(ty.name, a0, a1, ty.name === "TreeMap");
        if (args[0] instanceof MapObj) for (const [k, e] of args[0].m) m.m.set(k, [...e] as [any, any]);
        return m;
      }
      case "HashSet":
      case "Set":
      case "LinkedHashSet":
      case "TreeSet":
        return this.fillSet(new SetObj(ty.name, a0, ty.name === "TreeSet"), args);
      case "StringBuilder":
        return new SB(args.length && typeof args[0] !== "number" ? this.toJS(args[0]) : "");
      case "Scanner":
        return new NativeRef("Scanner");
      case "Random":
        return new NativeRef("Random");
    }
    return null;
  }

  private fillSet(s: SetObj, args: any[]): SetObj {
    const src = args[0];
    const items = src instanceof ArrObj ? src.data : src instanceof SetObj ? [...src.m.values()] : [];
    for (const x of items) s.m.set(keyOf(x), x);
    return s;
  }

  /** Builds a value from `{…}` for arrays, structs, vectors, pairs, maps. */
  private fromInitList(ty: TypeRef, list: Node, scope: Scope): any {
    const items: Node[] = list.items;
    if (ty.dims.length > 0) {
      const et = elemTypeOf(ty);
      const declared = ty.dims[0] ? Math.trunc(Number(this.eval(ty.dims[0], scope))) : items.length;
      const data: any[] = [];
      for (let i = 0; i < Math.max(declared, items.length); i++) {
        if (i < items.length) data.push(items[i].k === "InitList" ? this.fromInitList(et, items[i], scope) : this.coerce(this.eval(items[i], scope), et));
        else data.push(this.defaultValue(et, true, scope));
      }
      if (items.length > declared && ty.dims[0]) this.crash(`Too many initializers for an array of size ${declared}`);
      return new ArrObj(et, data);
    }
    const cls = this.classes.get(ty.name);
    if (cls && ty.ptr === 0) {
      if (cls.ctors.length > 0 && !this.isC) return this.construct(cls, items.map((x) => this.eval(x, scope)), ty);
      const o = this.newObject(cls, "zero");
      items.forEach((it, i) => {
        if (it.k === "Designated") o.f[it.field] = this.coerce(it.value.k === "InitList" ? this.fromInitList(o.types[it.field], it.value, scope) : this.eval(it.value, scope), o.types[it.field]);
        else {
          const fd = cls.fields[i];
          if (fd) o.f[fd.name] = it.k === "InitList" ? this.fromInitList(fd.type, it, scope) : this.coerce(this.eval(it, scope), fd.type);
        }
      });
      return o;
    }
    const et = ty.args[0] ?? UNKNOWN;
    if (ty.name === "pair") return this.makeContainer(ty, items.map((x, i) => this.coerce(this.eval(x, scope), ty.args[i] ?? UNKNOWN)), scope);
    if (/map/.test(ty.name)) {
      const m = this.makeContainer(ty, [], scope) as MapObj;
      for (const it of items) {
        const [k, v] = it.items.map((x: Node) => this.eval(x, scope));
        m.m.set(keyOf(k), [k, v]);
      }
      return m;
    }
    const vals = items.map((x) => (x.k === "InitList" ? this.fromInitList(et, x, scope) : this.coerce(this.eval(x, scope), et)));
    if (/set/.test(ty.name)) return this.fillSet(this.makeContainer(ty, [], scope), [new ArrObj(et, vals)]);
    if (ty.name === "priority_queue" || ty.name === "stack" || ty.name === "queue" || ty.name === "deque" || ty.name === "vector" || ty.name === "list") {
      const c = this.makeContainer(ty, [], scope);
      if (c instanceof PQObj) vals.forEach((x) => c.push(x));
      else c.data = vals;
      return c;
    }
    if (ty.name === "auto" || ty.name === "?") {
      const a = new ArrObj(UNKNOWN, vals, "vector");
      a.fromBrace = true;
      return a;
    }
    if (isIntegral(ty) || isFloating(ty)) return vals[0] ?? 0;
    return new ArrObj(et, vals, "vector");
  }

  private initValue(ty: TypeRef, init: Node, scope: Scope): any {
    if (init.k === "InitList") return this.fromInitList(ty, init, scope);
    if (init.k === "Str" && ty.name === "char" && ty.dims.length > 0) {
      const arr = this.cString(init.value);
      if (ty.dims[0]) {
        const n = Math.trunc(Number(this.eval(ty.dims[0], scope)));
        if (arr.data.length > n) this.crash(`String "${init.value}" (${arr.data.length} chars incl. '\\0') does not fit in char[${n}]`);
        while (arr.data.length < n) arr.data.push(0);
      }
      return arr;
    }
    return this.coerce(this.eval(init, scope), ty);
  }

  // =================================================================== variables
  private lookupVar(name: string, scope: Scope): VarEntry | undefined {
    const frame = this.top;
    for (let s: Scope | null = scope; s; s = s.parent) {
      const v = s.vars.get(name);
      if (v) return v;
      if (frame && s === frame.fnScope) break;
    }
    return undefined;
  }

  /** Resolves a bare name to a slot: locals → this.fields → class statics → globals. */
  private nameSlot(name: string, scope: Scope): { slot: Slot; type: TypeRef } | null {
    const local = this.lookupVar(name, scope);
    if (local) return local;
    const self = this.top?.thisObj;
    if (self && name in self.f) return { slot: this.fieldSlot(self, name), type: self.types[name] ?? UNKNOWN };
    for (let c = this.top?.cls ?? null; c; c = c.superCls) if (c.statics[name]) return { slot: c.statics[name], type: c.staticTypes[name] ?? UNKNOWN };
    const g = this.globals.vars.get(name);
    if (g) return g;
    // lambdas capture the enclosing scope chain
    const outer = scope.find(name);
    if (outer) return outer;
    return null;
  }

  private fieldSlot(o: Obj, name: string): Slot {
    if (o.heap?.freed) this.crash(`Use after free: '${name}' read from memory freed earlier (allocated on line ${o.heap.line})`);
    if (!(name in o.f)) {
      if (o.className === "pair") this.unsupported(`pair has no member '${name}'`);
      this.crash(`'${o.className}' has no field '${name}'`);
    }
    return {
      name: `${o.className}.${name}`,
      init: true,
      get: () => o.f[name],
      set: (v) => {
        o.f[name] = this.coerce(v, o.types[name] ?? UNKNOWN);
      },
    };
  }

  private declare(scope: Scope, name: string, value: any, type: TypeRef) {
    if (value instanceof ArrObj && !value.label) value.label = name;
    scope.vars.set(name, { slot: new VarSlot(value, name, value !== UNINIT), type });
  }

  // =================================================================== statements
  private execBlock(stmts: Node[], scope: Scope) {
    const frame = this.top;
    const prev = frame.scope;
    frame.scope = scope;
    try {
      for (const s of stmts) this.execStmt(s, scope);
    } finally {
      frame.scope = prev;
    }
  }

  private execStmt(n: Node, scope: Scope, isGlobal = false): void {
    this.at(n.line);
    switch (n.k) {
      case "Block":
        return this.execBlock(n.body, new Scope(scope));
      case "Empty":
        return;
      case "VarDecl":
        for (const d of n.decls) this.execDecl(d, scope, isGlobal);
        return;
      case "ExprStmt":
        this.eval(n.expr, scope);
        return;
      case "BindDecl": {
        const v = this.eval(n.init, scope);
        const parts: [any, TypeRef][] =
          v instanceof Obj && v.className === "pair"
            ? [[v.f.first, v.types.first], [v.f.second, v.types.second]]
            : v instanceof ArrObj
              ? v.data.map((x) => [x, v.elemType] as [any, TypeRef])
              : this.unsupported("Structured binding of this value");
        n.names.forEach((nm: string, i: number) => this.declare(scope, nm, this.cloneIfValue(parts[i]?.[0]), parts[i]?.[1] ?? UNKNOWN));
        this.record("declare", `auto [${n.names.join(", ")}] = ${this.fmt(v)}`);
        return;
      }
      case "If": {
        const t = this.truthy(this.eval(n.test, scope));
        this.at(n.line);
        this.record("branch", `if (${this.src(n.test)}) → ${t}`);
        if (t) this.execStmt(n.cons, new Scope(scope));
        else if (n.alt) this.execStmt(n.alt, new Scope(scope));
        return;
      }
      case "While":
      case "DoWhile": {
        let first = n.k === "DoWhile";
        for (;;) {
          if (!first) {
            const t = this.truthy(this.eval(n.test, scope));
            this.at(n.line);
            this.record("loop-check", `${n.k === "While" ? "while" : "do…while"} (${this.src(n.test)}) → ${t}`);
            if (!t) break;
          }
          first = false;
          if (!this.loopBody(n.body, scope)) break;
        }
        return;
      }
      case "For": {
        const forScope = new Scope(scope);
        const frame = this.top;
        const prev = frame.scope;
        frame.scope = forScope;
        try {
          if (n.init) this.execStmt(n.init, forScope);
          for (;;) {
            const t = n.test ? this.truthy(this.eval(n.test, forScope)) : true;
            this.at(n.line);
            this.record("loop-check", `for: ${n.test ? this.src(n.test) : "true"} → ${t}`);
            if (!t) break;
            if (!this.loopBody(n.body, forScope)) break;
            this.at(n.line);
            if (n.update) this.eval(n.update, forScope);
          }
        } finally {
          frame.scope = prev;
        }
        return;
      }
      case "ForEach":
        return this.execForEach(n, scope);
      case "Switch":
        return this.execSwitch(n, scope);
      case "Return": {
        const v = n.arg ? this.eval(n.arg, scope) : undefined;
        throw new ReturnSignal(v, n.line);
      }
      case "Break":
        throw new BreakSignal();
      case "Continue":
        throw new ContinueSignal();
      case "Throw": {
        if (!n.arg) this.unsupported("Re-throwing with `throw;`", n.line);
        const v = this.eval(n.arg, scope);
        this.at(n.line);
        if (v === null && this.isJava) this.nullDeref("throw null");
        this.record("exception", `throw ${v instanceof Obj ? `${v.className}${v.f.message != null ? `("${v.f.message}")` : ""}` : this.fmt(v)}`);
        throw new CThrow(v, n.line, this.frames.map((f) => f.name));
      }
      case "Try":
        return this.execTry(n, scope);
      default:
        this.unsupported(`Statement '${n.k}'`, n.line);
    }
  }

  private execDecl(d: Node, scope: Scope, isGlobal: boolean) {
    this.at(d.line);
    let ty: TypeRef = d.type;
    if (ty.ref && d.init) {
      // C++ reference: alias an existing location
      const slot = this.lref(d.init, scope);
      const t = ty.name === "auto" ? this.typeOf(d.init, scope) : ty;
      scope.vars.set(d.name, { slot, type: { ...t, ref: true } });
      this.record("declare", `${typeToString(ty)} ${d.name} → alias of ${this.src(d.init)}`);
      return;
    }
    if ((ty.name === "auto" || ty.name === "var") && d.init) ty = { ...this.typeOf(d.init, scope), ref: false };
    let value: any;
    if (d.init) value = this.initValue(ty, d.init, scope);
    else if (d.ctorArgs) {
      const args = d.ctorArgs.map((a: Node) => this.eval(a, scope));
      const cls = this.classes.get(ty.name);
      if (cls && ty.ptr === 0) value = this.construct(cls, args, ty);
      else if (isIntegral(ty) || isFloating(ty) || isBoolType(ty)) value = this.coerce(args[0], ty);
      else value = this.makeContainer(ty, args, scope) ?? this.unsupported(`Constructing a ${typeToString(ty)}`);
    } else value = this.defaultValue(ty, isGlobal, scope);
    if (ty.name === "auto" && !d.init) this.crash(`'auto ${d.name}' needs an initializer`);
    this.declare(scope, d.name, value, ty);
    this.record("declare", `${typeToString(ty)} ${d.name}${value === UNINIT ? " (uninitialized)" : ` = ${this.fmt(value, ty)}`}`);
  }

  private loopBody(body: Node, scope: Scope): boolean {
    try {
      this.execStmt(body, new Scope(scope));
    } catch (e) {
      if (e instanceof BreakSignal) return false;
      if (e instanceof ContinueSignal) return true;
      throw e;
    }
    return true;
  }

  private iterItems(v: any, n: Node): { items: any[]; slots: ((i: number) => Slot) | null; elemType: TypeRef } {
    if (v instanceof ArrObj) {
      return {
        items: [...v.data],
        slots: (i) => ({ name: `${v.label}[${i}]`, init: true, get: () => v.data[i], set: (x) => (v.data[i] = this.coerce(x, v.elemType)) }),
        elemType: v.elemType,
      };
    }
    if (v instanceof MapObj) {
      const es = [...v.m.values()];
      if (v.sorted) es.sort((a, b) => compareValues(a[0], b[0]));
      const pairs = es.map(([k, x]) => {
        const p = new Obj(null, "pair", { first: k, second: x }, { first: v.keyType, second: v.valType });
        return p;
      });
      return {
        items: pairs,
        slots: (i) => ({ name: "entry", init: true, get: () => pairs[i], set: () => this.crash("Cannot assign a map entry") }),
        elemType: T("pair", [v.keyType, v.valType]),
      };
    }
    if (v instanceof SetObj) {
      const items = [...v.m.values()];
      if (v.sorted) items.sort(compareValues);
      return { items, slots: null, elemType: v.elemType };
    }
    if (typeof v === "string") return { items: [...v].map((c) => c.charCodeAt(0)), slots: null, elemType: CHAR };
    if (v instanceof PQObj) return { items: [...v.data], slots: null, elemType: v.elemType };
    if (v === null) this.nullDeref(this.src(n));
    this.crash(`${this.src(n)} is not iterable`);
  }

  private execForEach(n: Node, scope: Scope) {
    const coll = this.eval(n.iterable, scope);
    const { items, slots, elemType } = this.iterItems(coll, n.iterable);
    const declType: TypeRef = n.varType.name === "auto" || n.varType.name === "var" ? { ...elemType, ref: n.varType.ref } : n.varType;
    for (let i = 0; i < items.length; i++) {
      const s = new Scope(scope);
      const frame = this.top;
      const prev = frame.scope;
      frame.scope = s;
      try {
        if (n.names) {
          const p = items[i];
          if (p instanceof Obj) n.names.forEach((nm: string, j: number) => this.declare(s, nm, j === 0 ? p.f.first : p.f.second, j === 0 ? p.types.first : p.types.second));
          else if (p instanceof ArrObj) n.names.forEach((nm: string, j: number) => this.declare(s, nm, p.data[j], p.elemType));
          else this.unsupported("Structured binding of this element type");
        } else if (declType.ref && slots) s.vars.set(n.name, { slot: slots(i), type: declType });
        else this.declare(s, n.name, this.coerce(items[i], { ...declType, ref: false }), { ...declType, ref: false });
        this.at(n.line);
        const shown = n.names ? n.names.join(", ") : n.name;
        this.record("loop-check", `for (${shown} : ${this.src(n.iterable)}) → ${this.fmt(items[i], elemType)}`);
      } finally {
        frame.scope = prev;
      }
      if (!this.loopBody(n.body, s)) return;
    }
    this.at(n.line);
    this.record("loop-check", `for (… : ${this.src(n.iterable)}) finished`);
  }

  private execSwitch(n: Node, scope: Scope) {
    const disc = this.eval(n.disc, scope);
    let start = -1;
    for (let i = 0; i < n.cases.length && start < 0; i++) {
      const c = n.cases[i];
      if (c.tests && c.tests.some((t: Node) => this.equals(this.eval(t, scope), disc))) start = i;
    }
    if (start < 0) start = n.cases.findIndex((c: any) => !c.tests);
    this.at(n.line);
    this.record("branch", `switch (${this.src(n.disc)}) → ${start < 0 ? "no case matched" : n.cases[start].tests ? `case ${n.cases[start].tests.map((t: Node) => this.src(t)).join(", ")}` : "default"}`);
    if (start < 0) return;
    const s = new Scope(scope);
    try {
      for (let i = start; i < n.cases.length; i++) this.execBlock(n.cases[i].body, s);
    } catch (e) {
      if (e instanceof BreakSignal) return;
      throw e;
    }
  }

  private catchMatches(types: string[], v: any): boolean {
    for (const t of types) {
      if (t === "...") return true;
      if (v instanceof Obj && v.cls?.isSubclassOf(t)) return true;
      if (v instanceof Obj && (t === "Exception" || t === "Throwable") && v.cls?.isSubclassOf("Throwable")) return true;
      if (v instanceof Obj && t === "exception" && v.cls?.isBuiltinException) return true;
      if (typeof v === "number" && (isIntegral(T(t)) || isFloating(T(t)))) return true;
      if (typeof v === "string" && (t === "string" || t === "char")) return true;
    }
    return false;
  }

  private execTry(n: Node, scope: Scope) {
    let runFinally = true;
    try {
      try {
        this.execStmt(n.block, scope);
      } catch (e) {
        if (!(e instanceof CThrow)) throw e;
        const c = n.catches.find((cc: any) => this.catchMatches(cc.types, e.value));
        if (!c) throw e;
        const s = new Scope(scope);
        if (c.name) this.declare(s, c.name, e.value, T(c.types[0]));
        this.at(c.line);
        this.record("branch", `catch (${c.types.join(" | ")}) → caught ${e.value instanceof Obj ? e.value.className : this.fmt(e.value)}`);
        this.execBlock(c.body.body, s);
      }
    } catch (e) {
      if (e instanceof StepLimitError || e instanceof UnsupportedError || e instanceof CrashError || e instanceof ExitSignal) runFinally = false;
      throw e;
    } finally {
      if (runFinally && n.fin) this.execStmt(n.fin, scope);
    }
  }

  // =================================================================== functions
  private callFunction(fn: FuncDecl, args: any[], thisObj: Obj | null, cls: ClassInfo | null, callLine: number | null, argSlots?: (Slot | null)[]): any {
    if (!fn.body) this.crash(`Function '${fn.name}' is declared but never defined`);
    if (this.frames.length > MAX_DEPTH) {
      if (this.isJava) this.raise("StackOverflowError", `recursion deeper than ${MAX_DEPTH} calls in ${fn.name}`);
      this.crash(`Stack overflow: recursion deeper than ${MAX_DEPTH} calls in ${fn.name}() — is the base case reachable?`);
    }
    const fnScope = new Scope(this.globals);
    const name = fn.isCtor ? (this.isJava ? `new ${fn.name}` : `${fn.name}::${fn.name}`) : fn.className ? `${fn.className}.${fn.name}` : fn.name;
    const frame: CFrame = { name, fn, scope: fnScope, fnScope, thisObj, cls, line: fn.line };
    this.frames.push(frame);
    try {
      fn.params.forEach((p, i) => {
        if (p.type.ref && argSlots?.[i]) fnScope.vars.set(p.name, { slot: argSlots[i]!, type: p.type });
        else this.declare(fnScope, p.name, this.coerce(args[i], { ...p.type, ref: false }), { ...p.type, ref: false });
      });
      this.at(fn.line);
      const shownArgs = args.map((a, i) => {
        this.budget = 3000;
        return this.disp(a, fn.params[i]?.type ?? UNKNOWN, new Set(), 0);
      });
      this.record("call", `call ${name}(${shownArgs.map((a) => formatValue(a)).join(", ")})`, { args: shownArgs });
      if (fn.isCtor && thisObj && cls) this.runCtorPrologue(fn, thisObj, cls, fnScope);
      let result: any = undefined;
      let retLine = fn.endLine;
      try {
        const body = fn.isCtor && this.isJava && this.isSuperCall(fn.body.body[0]) ? fn.body.body.slice(1) : fn.body.body;
        this.execBlock(body, fnScope);
        if (fn.ret.name !== "void" && !fn.isCtor && fn.name !== "main") {
          this.rec.diagnose(`noreturn:${fn.name}`, {
            severity: "warning",
            confirmed: true,
            line: fn.endLine,
            title: "Function ended without returning a value",
            detail: `${fn.name}() is declared to return ${typeToString(fn.ret)}, but execution reached the closing brace without a return statement.`,
            hint: "Check that every path (including the else/default branches and the end of loops) returns a value.",
            source: "runtime",
          });
        }
        if (fn.name === "main") result = 0;
      } catch (e) {
        if (!(e instanceof ReturnSignal)) throw e;
        result = fn.ret.ref ? e.value : e.value === undefined ? undefined : this.coerce(e.value, fn.ret);
        retLine = e.line;
      }
      this.at(retLine);
      this.budget = 3000;
      const shown = fn.isCtor ? this.disp(thisObj, T(cls?.name ?? "?"), new Set(), 0) : this.disp(result, fn.ret, new Set(), 0);
      this.record("return", fn.isCtor ? `${name} → object constructed` : `return from ${name}${fn.ret.name === "void" ? "" : ` → ${formatValue(shown)}`}`, { returnValue: shown, line: retLine });
      return result;
    } finally {
      this.frames.pop();
      if (callLine) this.at(callLine);
    }
  }

  private isSuperCall(s: Node | undefined): boolean {
    return !!s && s.k === "ExprStmt" && s.expr.k === "Call" && (s.expr.callee.k === "Super" || s.expr.callee.k === "This");
  }

  /** Base-class construction + member initialization before a constructor body. */
  private runCtorPrologue(fn: FuncDecl, obj: Obj, cls: ClassInfo, scope: Scope) {
    const sup = cls.superCls;
    let superDone = false;
    if (this.isJava) {
      const first = fn.body?.body[0];
      if (this.isSuperCall(first)) {
        const call = first.expr;
        const args = call.args.map((a: Node) => this.eval(a, scope));
        if (call.callee.k === "This") {
          this.runCtor(cls, obj, args);
          return;
        }
        if (sup) this.runCtor(sup, obj, args);
        superDone = true;
      }
    } else {
      for (const init of fn.initList) {
        if (sup && init.name === sup.name) {
          this.runCtor(sup, obj, init.args.map((a: Node) => this.eval(a, scope)));
          superDone = true;
        }
      }
    }
    if (sup && !superDone) this.runCtor(sup, obj, []);
    this.initFields(cls, obj, scope);
    for (const init of fn.initList) {
      if (sup && init.name === sup.name) continue;
      const ty = obj.types[init.name];
      if (!ty) this.crash(`'${cls.name}' has no member '${init.name}' to initialize`);
      const args = init.args.map((a: Node) => this.eval(a, scope));
      const fcls = this.classes.get(ty.name);
      obj.f[init.name] = fcls && ty.ptr === 0 ? this.construct(fcls, args, ty) : args.length === 1 ? this.coerce(args[0], ty) : this.makeContainer(ty, args) ?? this.coerce(args[0], ty);
    }
  }

  private initFields(cls: ClassInfo, obj: Obj, scope: Scope) {
    for (const f of cls.fields) {
      if (f.owner !== cls || !f.init) continue;
      obj.f[f.name] = this.initValue(f.type, f.init, scope);
    }
  }

  private runCtor(cls: ClassInfo, obj: Obj, args: any[]) {
    if (cls.isBuiltinException) {
      obj.f.message = args.length ? this.toJS(args[0]) : null;
      return;
    }
    const ctor = this.pickOverload(cls.ctors, args);
    if (ctor) {
      this.callFunction(ctor, args, obj, cls, this.curLine);
      return;
    }
    if (cls.superCls) this.runCtor(cls.superCls, obj, cls.ctors.length === 0 && args.length ? args : []);
    this.initFields(cls, obj, this.top.scope);
    if (args.length > 0) {
      if (cls.ctors.length > 0) this.crash(`No constructor of ${cls.name} takes ${args.length} argument(s)`);
      // aggregate initialization: Node{1, nullptr}
      cls.fields.forEach((f, i) => {
        if (i < args.length) obj.f[f.name] = this.coerce(args[i], f.type);
      });
    }
  }

  private construct(cls: ClassInfo, args: any[], _ty: TypeRef): Obj {
    if (cls.isBuiltinException) return this.makeException(cls.name, args.length ? this.toJS(args[0]) : null);
    const obj = this.newObject(cls, this.isJava ? "java" : this.isC ? "uninit" : "uninit");
    if (this.isJava) for (const f of cls.fields) obj.f[f.name] = this.defaultValue(f.type, true);
    this.runCtor(cls, obj, args);
    return obj;
  }

  private pickOverload(fns: FuncDecl[], args: any[]): FuncDecl | null {
    const cands = fns.filter((f) => f.params.length === args.length && f.body);
    if (cands.length <= 1) return cands[0] ?? null;
    const score = (f: FuncDecl) =>
      f.params.reduce((s, p, i) => {
        const a = args[i];
        const t = p.type;
        if (typeof a === "string") return s + (isStringType(t) ? 2 : 0);
        if (typeof a === "number") return s + (Number.isInteger(a) ? (isIntegral(t) ? 2 : isFloating(t) ? 1 : 0) : isFloating(t) ? 2 : 0);
        if (typeof a === "boolean") return s + (isBoolType(t) ? 2 : 0);
        if (a instanceof Obj) return s + (t.name === a.className ? 2 : 0);
        if (a instanceof ArrObj) return s + (t.dims.length > 0 || t.args.length > 0 || t.ptr > 0 ? 2 : 0);
        return s;
      }, 0);
    return cands.reduce((best, f) => (score(f) > score(best) ? f : best));
  }

  /** How `X::name` binds: a static method, an instance method of the first argument, a constructor, or a method of an evaluated receiver. */
  private methodRefKind(n: Node, scope: Scope): "static" | "unbound" | "new" | "bound" {
    if (n.name === "new") return "new";
    if (n.target.k !== "Ident" || this.nameSlot(n.target.name, scope)) return "bound";
    const tn: string = n.target.name;
    const cls = this.classes.get(tn);
    if (cls) {
      const m = [...this.prog.classes.find((c) => c.name === tn)?.methods ?? []].find((f) => f.name === n.name);
      return m && !m.isStatic ? "unbound" : "static";
    }
    const STATIC: Record<string, string[]> = {
      Integer: ["compare", "parseInt", "valueOf", "max", "min", "sum", "signum", "bitCount", "toBinaryString", "abs"],
      Long: ["compare", "parseLong", "valueOf", "max", "min", "sum"],
      Double: ["compare", "parseDouble", "valueOf", "max", "min", "sum"],
      Character: ["isDigit", "isLetter", "isLetterOrDigit", "isUpperCase", "isLowerCase", "toUpperCase", "toLowerCase", "getNumericValue", "isWhitespace", "isAlphabetic"],
      String: ["valueOf", "join", "format"],
      Boolean: ["parseBoolean", "valueOf", "compare"],
    };
    if (tn in STATIC) return STATIC[tn].includes(n.name) ? "static" : "unbound";
    return "static"; // Math::abs, Arrays::..., Collections::..., Objects::...
  }

  private callMethodRef(fn: Lambda, args: any[]): any {
    const n = fn.body;
    const s = new Scope(fn.closure);
    const ids = args.map((a, i) => {
      this.declare(s, `__a${i}`, a, this.guessType(a));
      return { k: "Ident", name: `__a${i}`, line: n.line };
    });
    let call: Node;
    if (n.refKind === "new") call = { k: "New", type: { name: n.target.name, args: [], ptr: 0, ref: false, dims: [] }, args: ids, line: n.line };
    else if (n.refKind === "unbound") {
      if (!ids.length) this.crash(`${this.src(n.target)}::${n.name} needs an object to call ${n.name}() on`);
      call = { k: "Call", callee: { k: "Member", obj: ids[0], name: n.name, arrow: false, line: n.line }, args: ids.slice(1), line: n.line };
    } else if (n.refKind === "bound") call = { k: "Call", callee: { k: "Member", obj: { k: "Ident", name: "__recv", line: n.line }, name: n.name, arrow: false, line: n.line }, args: ids, line: n.line };
    else call = { k: "Call", callee: { k: "Member", obj: n.target, name: n.name, arrow: false, isStatic: true, line: n.line }, args: ids, line: n.line };
    return this.eval(call, s);
  }

  private nativeFn(name: string, f: (...a: any[]) => any): NativeRef {
    const r = new NativeRef(name);
    (r as any).fn = f;
    return r;
  }

  private comparatorMethod(cmp: Lambda | NativeRef, name: string, args: any[]): NativeRef {
    const base = (a: any, b: any) => Number(this.callCallable(cmp, [a, b]));
    if (name === "reversed") return this.nativeFn("reversed", (a, b) => -base(a, b));
    const next = name === "thenComparing" && args.length === 1 && this.callableArity(args[0]) === 2
      ? (a: any, b: any) => Number(this.callCallable(args[0], [a, b]))
      : (a: any, b: any) => compareValues(this.callCallable(args[0], [a]), this.callCallable(args[0], [b]));
    return this.nativeFn(name, (a, b) => base(a, b) || next(a, b));
  }

  private callableArity(f: any): number {
    if (f instanceof Lambda) return f.body.k === "MethodRef" ? (f.body.refKind === "unbound" ? 1 : -1) : f.params.length;
    return (f as any)?.fn ? 2 : -1;
  }

  private optional(v: any, present = v !== null && v !== undefined): Obj {
    return new Obj(null, "Optional", { value: present ? v : null, present }, { value: UNKNOWN, present: BOOL });
  }

  private optionalMethod(o: Obj, name: string, args: any[]): any {
    const present = o.f.present;
    switch (name) {
      case "get": case "getAsInt": case "getAsDouble": case "getAsLong": case "orElseThrow":
        if (!present) this.raise("NoSuchElementException", "No value present");
        return o.f.value;
      case "orElse": return present ? o.f.value : args[0];
      case "isPresent": return present;
      case "isEmpty": return !present;
      case "ifPresent": if (present) this.callCallable(args[0], [o.f.value]); return undefined;
    }
    this.unsupported(`Optional.${name}()`);
  }

  /** Java streams, evaluated eagerly over a copied list (each stage runs the lambdas in order, so they are traced). */
  private streamMethod(st: ArrObj, name: string, args: any[], n: Node): any {
    const d = st.data;
    const call = (f: any, ...a: any[]) => this.callCallable(f, a);
    const mk = (data: any[], et = st.elemType) => new ArrObj(et, data, "Stream");
    const num = (xs: any[]) => xs.map(Number);
    switch (name) {
      case "map": case "mapToObj": case "mapToInt": case "mapToDouble": case "mapToLong": { const out = d.map((x) => call(args[0], x)); return mk(out, this.guessType(out[0])); }
      case "boxed": case "parallel": case "sequential": case "asDoubleStream": return mk([...d]);
      case "filter": return mk(d.filter((x) => this.truthy(call(args[0], x))));
      case "sorted": return mk([...d].sort(args[0] ? (a, b) => Number(call(args[0], a, b)) : compareValues));
      case "distinct": { const seen = new Set(); return mk(d.filter((x) => (seen.has(keyOf(x)) ? false : (seen.add(keyOf(x)), true)))); }
      case "limit": return mk(d.slice(0, args[0]));
      case "skip": return mk(d.slice(args[0]));
      case "peek": d.forEach((x) => call(args[0], x)); return mk([...d]);
      case "forEach": case "forEachOrdered": d.forEach((x) => call(args[0], x)); return undefined;
      case "sum": return num(d).reduce((a, b) => a + b, 0);
      case "count": return d.length;
      case "average": return this.optional(d.length ? num(d).reduce((a, b) => a + b, 0) / d.length : null, d.length > 0);
      case "max": case "min": {
        if (!d.length) return this.optional(null, false);
        const cmp = args[0] ? (a: any, b: any) => Number(call(args[0], a, b)) : compareValues;
        return this.optional(d.reduce((best, x) => ((name === "max" ? cmp(x, best) > 0 : cmp(x, best) < 0) ? x : best)), true);
      }
      case "findFirst": case "findAny": return this.optional(d[0] ?? null, d.length > 0);
      case "anyMatch": return d.some((x) => this.truthy(call(args[0], x)));
      case "allMatch": return d.every((x) => this.truthy(call(args[0], x)));
      case "noneMatch": return !d.some((x) => this.truthy(call(args[0], x)));
      case "reduce":
        if (args.length === 2) return d.reduce((acc, x) => call(args[1], acc, x), args[0]);
        return this.optional(d.length ? d.reduce((acc, x) => call(args[0], acc, x)) : null, d.length > 0);
      case "toArray": return new ArrObj(st.elemType, [...d]);
      case "toList": return new ArrObj(st.elemType, [...d], "ArrayList");
      case "collect": {
        const col = args[0];
        if (col instanceof NativeRef && col.name === "collect:toSet") { const s = new SetObj("HashSet", st.elemType, false); for (const x of d) s.m.set(keyOf(x), x); return s; }
        if (col instanceof NativeRef && col.name === "collect:joining") return (col as any).pre + d.map((x) => this.str(x, st.elemType)).join((col as any).sep) + (col as any).post;
        if (col instanceof NativeRef && col.name.startsWith("collect:")) return new ArrObj(st.elemType, [...d], "ArrayList");
        break;
      }
    }
    void n;
    this.unsupported(`Stream.${name}()`);
  }

  private callCallable(fn: any, args: any[]): any {
    if (fn instanceof NativeRef && (fn as any).fn) return (fn as any).fn(...args);
    if (fn instanceof Lambda && fn.body.k === "MethodRef") return this.callMethodRef(fn, args);
    if (fn instanceof Lambda) {
      const s = new Scope(fn.closure);
      const frame: CFrame = { name: "lambda", fn: null, scope: s, fnScope: s, thisObj: fn.thisObj ?? this.top.thisObj, cls: this.top.cls, line: fn.body.line };
      if (this.frames.length > MAX_DEPTH) this.crash("Stack overflow inside a lambda");
      this.frames.push(frame);
      try {
        fn.params.forEach((p, i) => this.declare(s, p, args[i], this.guessType(args[i])));
        if (fn.body.k === "Block") {
          try {
            this.execBlock(fn.body.body, s);
            return undefined;
          } catch (e) {
            if (e instanceof ReturnSignal) return e.value;
            throw e;
          }
        }
        return this.eval(fn.body, s);
      } finally {
        this.frames.pop();
      }
    }
    if (fn instanceof NativeRef) {
      const fns = this.funcs.get(fn.name);
      if (fns) return this.callFunction(this.pickOverload(fns, args) ?? fns[0], args, null, null, this.curLine);
      if (fn.name === "greater") return compareValues(args[0], args[1]) > 0;
      if (fn.name === "less") return compareValues(args[0], args[1]) < 0;
      if (fn.name === "reverseOrder") return compareValues(args[1], args[0]);
      if (fn.name === "naturalOrder") return compareValues(args[0], args[1]);
    }
    this.crash(`${this.fmt(fn)} is not callable`);
  }

  private guessType(v: any): TypeRef {
    if (typeof v === "string") return STRING;
    if (typeof v === "boolean") return BOOL;
    if (typeof v === "number") return Number.isInteger(v) ? INT : DOUBLE;
    if (v instanceof Obj) return v.className === "pair" ? T("pair", [v.types.first, v.types.second]) : T(v.className);
    if (v instanceof ArrObj) return { ...T(v.cls === "array" ? v.elemType.name : v.cls, v.cls === "array" ? [] : [v.elemType]), dims: v.cls === "array" ? [null] : [] };
    return UNKNOWN;
  }

  // =================================================================== expressions
  private src(n: Node): string {
    if (!n) return "";
    switch (n.k) {
      case "Num": return String(n.value);
      case "Str": return JSON.stringify(n.value);
      case "Char": return `'${n.value === 0 ? "\\0" : n.value === 10 ? "\\n" : String.fromCharCode(n.value)}'`;
      case "Bool": return String(n.value);
      case "Null": return this.isJava ? "null" : this.isC ? "NULL" : "nullptr";
      case "Ident": return n.name;
      case "This": return "this";
      case "Member": return `${this.src(n.obj)}${n.isStatic ? "::" : n.arrow ? "->" : "."}${n.name}`;
      case "Index": return `${this.src(n.obj)}[${this.src(n.index)}]`;
      case "Call": return `${this.src(n.callee)}(${n.args.map((a: Node) => this.src(a)).join(", ")})`;
      case "Binary":
      case "Logical": return `${this.src(n.left)} ${n.op} ${this.src(n.right)}`;
      case "Unary": return `${n.op}${this.src(n.arg)}`;
      case "PreInc": return `${n.op}${this.src(n.arg)}`;
      case "PostInc": return `${this.src(n.arg)}${n.op}`;
      case "Assign": return `${this.src(n.target)} ${n.op} ${this.src(n.value)}`;
      case "Ternary": return `${this.src(n.test)} ? ${this.src(n.cons)} : ${this.src(n.alt)}`;
      case "Cast": return `(${typeToString(n.type)}) ${this.src(n.expr)}`;
      case "New": return `new ${typeToString(n.type)}(${n.args.map((a: Node) => this.src(a)).join(", ")})`;
      case "NewArray": return `new ${typeToString(n.type)}[…]`;
      case "Sizeof": return `sizeof(${n.type ? typeToString(n.type) : this.src(n.expr)})`;
      case "InstanceOf": return `${this.src(n.expr)} instanceof ${n.typeName}`;
      case "Lambda": return "lambda";
      case "MethodRef": return `${this.src(n.target)}::${n.name}`;
      default: return "…";
    }
  }

  truthy(v: any): boolean {
    if (v === UNINIT) return false;
    if (v instanceof Stream) return !v.fail;
    if (v instanceof Ptr) return true;
    if (v === null || v === undefined) return false;
    return Boolean(v);
  }

  private equals(a: any, b: any): boolean {
    if (a instanceof Ptr && b instanceof Ptr) return a.base === b.base && a.index === b.index;
    if (a instanceof AssocIter && b instanceof AssocIter) return a.coll === b.coll && keyOf(a.key) === keyOf(b.key);
    if ((a === null && b === 0) || (a === 0 && b === null)) return true;
    if (a instanceof Obj && b instanceof Obj && a.className === "pair" && b.className === "pair") return compareValues(a, b) === 0;
    if (typeof a === "boolean" && typeof b === "number") return Number(a) === b;
    if (typeof b === "boolean" && typeof a === "number") return Number(b) === a;
    return a === b;
  }

  /** Evaluates an l-value to a readable/writable slot. */
  lref(n: Node, scope: Scope): Slot {
    switch (n.k) {
      case "Ident": {
        const r = this.nameSlot(n.name, scope);
        if (!r) this.crash(`'${n.name}' was not declared in this scope`);
        return r.slot;
      }
      case "Index": {
        const base = this.eval(n.obj, scope);
        const idxV = this.eval(n.index, scope);
        return this.indexSlot(base, idxV, n, scope);
      }
      case "Member": {
        if (n.isStatic || (n.obj.k === "Ident" && this.classes.has(n.obj.name) && !this.nameSlot(n.obj.name, scope))) {
          const cls = this.classes.get(n.obj.name);
          for (let c = cls ?? null; c; c = c.superCls) if (c.statics[n.name]) return c.statics[n.name];
          this.crash(`${n.obj.name} has no static member '${n.name}'`);
        }
        let o = this.eval(n.obj, scope);
        if (o instanceof AssocIter) return this.iterFieldSlot(o, n.name, this.src(n.obj));
        if (n.arrow) o = this.derefToObj(o, this.src(n.obj));
        else if (o instanceof Ptr && !this.isJava) this.crash(`'${this.src(n.obj)}' is a pointer — use '->' instead of '.' to reach '${n.name}'`);
        if (o === null) this.nullDeref(this.src(n.obj));
        if (o === UNINIT) this.crash(`'${this.src(n.obj)}' is uninitialized`);
        if (!(o instanceof Obj)) this.crash(`'${this.src(n.obj)}' has no field '${n.name}'`);
        return this.fieldSlot(o, n.name);
      }
      case "Unary":
        if (n.op === "*") return this.derefSlot(this.eval(n.arg, scope), this.src(n.arg));
        break;
      case "This":
        return { name: "this", init: true, get: () => this.top.thisObj, set: () => this.crash("Cannot assign to this") };
      case "Cast":
        return this.lref(n.expr, scope);
      case "PreInc": {
        this.eval(n, scope);
        return this.lref(n.arg, scope);
      }
      case "Assign": {
        this.eval(n, scope);
        return this.lref(n.target, scope);
      }
      case "Call": {
        // functions returning references (e.g. vector.back(), at()) — return a temporary slot
        const v = this.eval(n, scope);
        return { name: this.src(n), init: true, get: () => v, set: () => this.crash(`Cannot assign to the result of ${this.src(n)}`) };
      }
    }
    this.crash(`'${this.src(n)}' cannot be assigned to`);
  }

  private indexSlot(base: any, idxV: any, n: Node, scope: Scope): Slot {
    if (base instanceof MapObj) {
      const k = this.coerce(idxV, base.keyType);
      const key = keyOf(k);
      return {
        name: `${this.src(n.obj)}[${this.fmt(k)}]`,
        init: true,
        get: () => {
          if (!base.m.has(key)) base.m.set(key, [k, this.defaultValue(base.valType, true)]);
          return base.m.get(key)![1];
        },
        set: (v) => base.m.set(key, [k, this.coerce(v, base.valType)]),
      };
    }
    const idx = Math.trunc(Number(this.rd(idxV, this.src(n.index))));
    if (typeof base === "string") {
      if (idx < 0 || idx >= base.length + 1) {
        if (this.dialect === "cpp") this.crash(`Out of bounds: ${this.src(n.obj)}[${idx}] but the string has length ${base.length}`);
      }
      const parent = this.lref(n.obj, scope);
      return {
        name: `${this.src(n.obj)}[${idx}]`,
        init: true,
        get: () => (idx === base.length ? 0 : base.charCodeAt(idx)),
        set: (v) => {
          const cur: string = parent.get();
          parent.set(cur.slice(0, idx) + String.fromCharCode(Number(v)) + cur.slice(idx + 1));
        },
      };
    }
    let arr: ArrObj;
    let off = 0;
    if (base instanceof ArrObj) arr = base;
    else if (base instanceof Ptr && base.base instanceof ArrObj) {
      arr = base.base;
      off = base.index;
    } else if (base instanceof Ptr && base.base instanceof HeapBlock) {
      this.crash(`Indexing untyped memory from malloc — cast it to a typed pointer first (e.g. (int*)malloc(...))`);
    } else if (base === null) this.nullDeref(this.src(n.obj));
    else if (base === UNINIT) this.crash(`Indexing '${this.src(n.obj)}', which was never initialized`);
    else if (base instanceof PQObj || (base instanceof ArrObj && false)) this.crash("Cannot index a priority queue");
    else this.crash(`'${this.src(n.obj)}' is not an array`);
    if (arr.heap?.freed) this.crash(`Use after free: ${this.src(n)} reads memory freed earlier (allocated on line ${arr.heap.line})`);
    const i = off + idx;
    if (i < 0 || i >= arr.data.length) {
      const what = `${this.src(n.obj)}[${idx}]${off ? ` (element ${i} of the underlying array)` : ""}`;
      if (this.isJava) this.raise("ArrayIndexOutOfBoundsException", `Index ${i} out of bounds for length ${arr.data.length}`);
      this.crash(`Out-of-bounds access: ${what}, but it only has ${arr.data.length} element${arr.data.length === 1 ? "" : "s"} (valid indices 0…${arr.data.length - 1}). In ${this.langName()} this is undefined behaviour.`);
    }
    return {
      name: `${arr.label || this.src(n.obj)}[${i}]`,
      init: true,
      get: () => arr.data[i],
      set: (v) => {
        const cur = arr.data[i];
        if (cur instanceof Obj && v instanceof Obj && this.isValueClass(arr.elemType)) Object.assign(cur.f, this.cloneValue(v).f);
        else arr.data[i] = this.coerce(v, arr.elemType);
      },
    };
  }

  /** it->first / it->second on a map iterator; *it on a set iterator. Writes to ->second update the map. */
  private iterFieldSlot(it: AssocIter, field: string, what: string): Slot {
    if (it.key === END) this.crash(`Dereferencing ${what} == end() — there is no element there`);
    if (!(it.coll instanceof MapObj)) this.crash(`A set iterator has no member '${field}' — use *${what}`);
    const m = it.coll;
    const k = keyOf(it.key);
    const entry = () => m.m.get(k) ?? this.crash(`${what} points at an element that was erased`);
    if (field === "first") return { name: `${what}->first`, init: true, get: () => entry()[0], set: () => this.crash("A map key cannot be modified through an iterator") };
    if (field === "second")
      return {
        name: `${what}->second`,
        init: true,
        get: () => entry()[1],
        set: (v: any) => {
          entry()[1] = this.coerce(v, m.valType);
        },
      };
    this.crash(`A map iterator has no member '${field}' (use first or second)`);
  }

  private derefSlot(p: any, what: string): Slot {
    if (p instanceof AssocIter) {
      if (p.key === END) this.crash(`Dereferencing ${what} == end() — there is no element there`);
      if (p.coll instanceof SetObj) {
        const v = p.coll.m.get(keyOf(p.key));
        return { name: `*${what}`, init: true, get: () => v, set: () => this.crash("Set elements cannot be modified through an iterator") };
      }
      const e = p.coll.m.get(keyOf(p.key))!;
      const pair = new Obj(null, "pair", { first: e[0], second: e[1] }, { first: p.coll.keyType, second: p.coll.valType });
      return { name: `*${what}`, init: true, get: () => pair, set: () => this.crash("Assign through it->second instead") };
    }
    if (p === null || p === 0) this.nullDeref(what);
    if (p === UNINIT) this.crash(`Dereferenced '${what}', an uninitialized pointer (it points to a random address)`);
    if (!(p instanceof Ptr)) this.crash(`'${what}' is not a pointer`);
    const b = p.base;
    if (b instanceof ArrObj) {
      if (b.heap?.freed) this.crash(`Use after free: *${what} reads memory freed earlier (allocated on line ${b.heap.line})`);
      if (p.index < 0 || p.index >= b.data.length) this.crash(`Pointer ${what} points outside its array (index ${p.index}, size ${b.data.length})`);
      return { name: `*${what}`, init: true, get: () => b.data[p.index], set: (v) => (b.data[p.index] = this.coerce(v, b.elemType)) };
    }
    if (b instanceof Obj) {
      if (b.heap?.freed) this.crash(`Use after free: *${what} — that object was freed (allocated on line ${b.heap.line})`);
      return { name: `*${what}`, init: true, get: () => b, set: (v) => Object.assign(b.f, this.cloneValue(v).f) };
    }
    if (b instanceof HeapBlock) this.crash(`Dereferencing untyped malloc memory — cast it to a typed pointer first`);
    if (typeof b === "string") this.crash(`Cannot dereference ${b}`);
    return b as Slot;
  }

  private derefToObj(p: any, what: string): Obj {
    const v = this.derefSlot(p, what).get();
    if (!(v instanceof Obj)) this.crash(`'${what}' does not point to a struct/class object`);
    return v;
  }

  eval(n: Node, scope: Scope): any {
    switch (n.k) {
      case "Num": return n.value;
      case "Char": return n.value;
      case "Str": return n.value;
      case "Bool": return n.value;
      case "Null": return null;
      case "This": return this.isJava ? this.top.thisObj : this.top.thisObj ? new Ptr(this.top.thisObj, 0) : null;
      case "Ident": return this.evalIdent(n, scope);
      case "Binary": return this.evalBinary(n, scope);
      case "Logical": {
        const l = this.truthy(this.eval(n.left, scope));
        if (n.op === "&&") return l ? this.truthy(this.eval(n.right, scope)) : false;
        return l ? true : this.truthy(this.eval(n.right, scope));
      }
      case "Ternary": return this.truthy(this.eval(n.test, scope)) ? this.eval(n.cons, scope) : this.eval(n.alt, scope);
      case "Comma": {
        let r;
        for (const x of n.list) r = this.eval(x, scope);
        return r;
      }
      case "Assign": return this.evalAssign(n, scope);
      case "PreInc":
      case "PostInc": return this.evalInc(n, scope);
      case "Unary": return this.evalUnary(n, scope);
      case "Cast": return this.evalCast(n, scope);
      case "Sizeof": {
        if (n.type) return this.sizeOf(n.type);
        const v = this.eval(n.expr, scope);
        if (v instanceof ArrObj && v.cls === "array") return v.data.length * (this.sizeOf(v.elemType) || 1);
        return this.sizeOf(this.typeOf(n.expr, scope));
      }
      case "Index": {
        const slot = this.lref(n, scope);
        return this.rd(slot.get(), slot.name);
      }
      case "Member": return this.evalMember(n, scope);
      case "Call": return this.evalCall(n, scope);
      case "New": return this.evalNew(n, scope);
      case "NewArray": return this.evalNewArray(n, scope);
      case "Delete": return this.evalDelete(n, scope);
      case "InitList": return this.fromInitList(T("auto"), n, scope);
      case "Lambda": return new Lambda(n.params, n.body, scope, this.top.thisObj);
      case "MethodRef": {
        const s2 = new Scope(scope);
        const kind = this.methodRefKind(n, scope);
        if (kind === "bound") this.declare(s2, "__recv", this.eval(n.target, scope), UNKNOWN);
        return new Lambda([], { ...n, refKind: kind }, s2, this.top.thisObj);
      }
      case "InstanceOf": {
        const v = this.eval(n.expr, scope);
        return v instanceof Obj && !!v.cls?.isSubclassOf(n.typeName);
      }
      case "Super": this.unsupported("Using 'super' here");
      // eslint-disable-next-line no-fallthrough
      default: this.unsupported(`Expression '${n.k}'`, n.line);
    }
  }

  private evalIdent(n: Node, scope: Scope): any {
    const r = this.nameSlot(n.name, scope);
    if (r) {
      const v = r.slot.get();
      if (v === UNINIT && !(r.type.dims.length > 0)) {
        this.warnUninit(n.name);
        return r.type.ptr > 0 ? UNINIT : isBoolType(r.type) ? false : 0;
      }
      return v;
    }
    if (this.prog.enums.has(n.name)) return this.prog.enums.get(n.name);
    const c = this.constant(n.name);
    if (c !== undefined) return c;
    if (this.funcs.has(n.name)) return new NativeRef(n.name);
    if (n.name === "cout" || n.name === "cerr" || n.name === "clog") return new Stream("cout");
    if (n.name === "cin") return this.cinStream ?? (this.cinStream = new Stream("cin"));
    if (["endl", "fixed", "boolalpha", "noboolalpha", "showpoint"].includes(n.name)) return new NativeRef(n.name);
    if (this.classes.has(n.name)) return new NativeRef(`class:${n.name}`);
    if (["Math", "Integer", "Long", "Double", "Character", "String", "Arrays", "Collections", "System", "List", "Objects", "Boolean", "Float"].includes(n.name)) return new NativeRef(n.name);
    if (["greater", "less"].includes(n.name)) return new NativeRef(n.name);
    this.crash(`'${n.name}' was not declared in this scope`);
  }
  private cinStream: Stream | null = null;

  private constant(name: string): any {
    switch (name) {
      case "INT_MAX": return 2147483647;
      case "INT_MIN": return -2147483648;
      case "LLONG_MAX": case "LONG_MAX": case "LONG_LONG_MAX": return Number.MAX_SAFE_INTEGER;
      case "LLONG_MIN": case "LONG_MIN": return Number.MIN_SAFE_INTEGER;
      case "UINT_MAX": return 4294967295;
      case "SHRT_MAX": return 32767;
      case "CHAR_MAX": return 127;
      case "RAND_MAX": return 2147483647;
      case "EOF": return -1;
      case "M_PI": return Math.PI;
      case "M_E": return Math.E;
      case "INFINITY": return Infinity;
      case "DBL_MAX": return Number.MAX_VALUE;
      case "FLT_MAX": return 3.4028234663852886e38;
      case "npos": return -1;
      case "true": return this.isC ? 1 : true;
      case "false": return this.isC ? 0 : false;
    }
    return undefined;
  }

  private arith(op: string, l: number, r: number, integral: boolean, n: Node): number {
    switch (op) {
      case "+": return l + r;
      case "-": return l - r;
      case "*": return integral ? Number(BigInt.asIntN(64, BigInt(Math.trunc(l)) * BigInt(Math.trunc(r)))) : l * r;
      case "/":
        if (integral) {
          if (r === 0) this.raise("ArithmeticException", "/ by zero", `Floating point exception: integer division by zero in ${this.src(n)}`);
          return Math.trunc(l / r);
        }
        return l / r;
      case "%":
        if (integral) {
          if (r === 0) this.raise("ArithmeticException", "/ by zero", `Floating point exception: modulo by zero in ${this.src(n)}`);
          return l % r;
        }
        if (this.dialect !== "java") this.crash(`'%' needs integer operands in ${this.langName()} (use fmod for doubles)`);
        return l % r;
      case "&": return integral ? Number(BigInt.asIntN(64, BigInt(l) & BigInt(r))) : l & r;
      case "|": return integral ? Number(BigInt.asIntN(64, BigInt(l) | BigInt(r))) : l | r;
      case "^": return integral ? Number(BigInt.asIntN(64, BigInt(l) ^ BigInt(r))) : l ^ r;
      case "<<": return Number(BigInt.asIntN(64, BigInt(Math.trunc(l)) << BigInt(Math.trunc(r))));
      case ">>": return Number(BigInt.asIntN(64, BigInt(Math.trunc(l)) >> BigInt(Math.trunc(r))));
      case ">>>": return l >>> r;
    }
    this.unsupported(`Operator ${op}`);
  }

  private evalBinary(n: Node, scope: Scope): any {
    const l0 = this.eval(n.left, scope);
    // stream I/O: cout << x << y;  cin >> a >> b;
    if (l0 instanceof Stream && n.op === "<<") {
      this.streamOut(n.right, scope);
      return l0;
    }
    if (l0 instanceof Stream && n.op === ">>") {
      this.streamIn(l0, n.right, scope);
      return l0;
    }
    const r0 = this.eval(n.right, scope);
    const lt = this.typeOf(n.left, scope);
    const rt = this.typeOf(n.right, scope);
    const op = n.op;
    const l = this.rd(l0, this.src(n.left));
    const r = this.rd(r0, this.src(n.right));
    if (op === "==" || op === "!=") {
      if (this.isJava && typeof l === "string" && typeof r === "string" && !(n.left.k === "Str" && n.right.k === "Str")) {
        this.rec.diagnose(`streq:${n.line}`, {
          severity: "warning",
          confirmed: false,
          line: n.line,
          title: "Comparing Strings with ==",
          detail: `${this.src(n)} compares object identity in Java, not the text. It can be false even when both strings read the same.`,
          hint: "Use a.equals(b) to compare String contents. (The visualizer compared the text, which hides this bug.)",
          source: "runtime",
        });
      }
      const eq = this.equals(l, r);
      return op === "==" ? eq : !eq;
    }
    // string concatenation
    if (op === "+" && (typeof l === "string" || typeof r === "string" || l instanceof SB || isStringType(lt) || isStringType(rt))) {
      if (this.isJava) return this.str(l, lt) + this.str(r, rt);
      const ls = typeof l === "number" ? (isCharType(lt) ? String.fromCharCode(l) : this.crash(`No operator+ for string and ${typeToString(lt)} in ${this.src(n)} — use to_string(...)`)) : this.toJS(l);
      const rs = typeof r === "number" ? (isCharType(rt) ? String.fromCharCode(r) : this.crash(`No operator+ for string and ${typeToString(rt)} in ${this.src(n)} — use to_string(...)`)) : this.toJS(r);
      return ls + rs;
    }
    // pointer arithmetic
    if (l instanceof Ptr && (op === "+" || op === "-") && typeof r === "number") return new Ptr(l.base, l.index + (op === "+" ? r : -r));
    if (r instanceof Ptr && op === "+" && typeof l === "number") return new Ptr(r.base, r.index + l);
    if (l instanceof ArrObj && (op === "+" || op === "-") && typeof r === "number") return new Ptr(l, op === "+" ? r : -r);
    if (l instanceof Ptr && r instanceof Ptr && op === "-") return l.index - r.index;
    if (l instanceof Ptr && r instanceof Ptr) {
      if (op === "<") return l.index < r.index;
      if (op === "<=") return l.index <= r.index;
      if (op === ">") return l.index > r.index;
      if (op === ">=") return l.index >= r.index;
    }
    if (["<", "<=", ">", ">="].includes(op)) {
      const c = typeof l === "number" && typeof r === "number" ? l - r : compareValues(l, r);
      return op === "<" ? c < 0 : op === "<=" ? c <= 0 : op === ">" ? c > 0 : c >= 0;
    }
    if ((l === null || r === null) && this.isJava) this.nullDeref(this.src(l === null ? n.left : n.right));
    if (typeof l === "boolean" && typeof r === "boolean" && ["&", "|", "^"].includes(op)) {
      return op === "&" ? l && r : op === "|" ? l || r : l !== r;
    }
    const integral = (isIntegral(lt) || isBoolType(lt) || (lt === UNKNOWN && Number.isInteger(l))) && (isIntegral(rt) || isBoolType(rt) || (rt === UNKNOWN && Number.isInteger(r)));
    const res = this.arith(op, Number(l), Number(r), integral, n);
    if (integral) {
      const rtype = this.typeOf(n, scope);
      if (rtype.name === "int") return this.wrapInt(res, 32, "int");
    }
    return res;
  }

  private evalAssign(n: Node, scope: Scope): any {
    const slot = this.lref(n.target, scope);
    const tt = this.typeOf(n.target, scope);
    let v: any;
    if (n.op === "=") {
      v = n.value.k === "InitList" ? this.fromInitList(tt, n.value, scope) : this.eval(n.value, scope);
      const cur = slot.get();
      if (cur instanceof Obj && v instanceof Obj && this.isValueClass(tt)) {
        Object.assign(cur.f, this.cloneValue(v).f);
        this.at(n.line);
        this.record("assign", `${this.src(n.target)} = ${this.fmt(cur, tt)}`);
        return cur;
      }
    } else {
      const op = n.op.slice(0, -1);
      const cur = this.rd(slot.get(), slot.name);
      const rv = this.eval(n.value, scope);
      const rt = this.typeOf(n.value, scope);
      if (op === "+" && (typeof cur === "string" || cur instanceof SB)) {
        v = this.isJava ? this.str(cur, tt) + this.str(rv, rt) : this.toJS(cur) + (typeof rv === "number" ? String.fromCharCode(rv) : this.toJS(rv));
      } else if (cur instanceof Ptr && typeof rv === "number" && (op === "+" || op === "-")) v = new Ptr(cur.base, cur.index + (op === "+" ? rv : -rv));
      else {
        const integral = isIntegral(tt) && (isIntegral(rt) || (rt === UNKNOWN && Number.isInteger(rv)));
        v = this.arith(op, Number(cur), Number(rv), integral, n);
      }
    }
    slot.set(v);
    const stored = slot.get();
    this.at(n.line);
    this.record("assign", `${this.src(n.target)} ${n.op === "=" ? "=" : `${n.op} ${this.src(n.value)} →`} ${this.fmt(stored, tt)}`);
    return stored;
  }

  private evalInc(n: Node, scope: Scope): any {
    const slot = this.lref(n.arg, scope);
    const old = this.rd(slot.get(), slot.name);
    const d = n.op === "++" ? 1 : -1;
    let nv: any;
    if (old instanceof Ptr) nv = new Ptr(old.base, old.index + d);
    else if (old instanceof AssocIter) nv = this.stepIter(old, d, this.src(n.arg));
    else if (old === null && this.isJava) this.nullDeref(this.src(n.arg));
    else nv = Number(old) + d;
    slot.set(nv);
    const stored = slot.get();
    this.at(n.line);
    this.record("update", `${this.src(n.arg)}${n.op} → ${this.fmt(stored, this.typeOf(n.arg, scope))}`);
    return n.k === "PreInc" ? stored : old;
  }

  private evalUnary(n: Node, scope: Scope): any {
    if (n.op === "&") {
      const a = n.arg;
      if (a.k === "Ident") {
        const r = this.nameSlot(a.name, scope);
        if (!r) this.crash(`'${a.name}' was not declared`);
        const v = r.slot.get();
        if (v instanceof ArrObj && r.type.dims.length > 0) return new Ptr(v, 0);
        if (v instanceof Obj && !this.isJava) return new Ptr(v, 0);
        return new Ptr(r.slot, 0);
      }
      if (a.k === "Index") {
        const base = this.eval(a.obj, scope);
        const idx = Math.trunc(Number(this.eval(a.index, scope)));
        if (base instanceof ArrObj) {
          const v = base.data[idx];
          if (v instanceof Obj) return new Ptr(v, 0);
          return new Ptr(base, idx);
        }
        if (base instanceof Ptr && base.base instanceof ArrObj) return new Ptr(base.base, base.index + idx);
      }
      if (a.k === "Member") {
        const slot = this.lref(a, scope);
        const v = slot.get();
        if (v instanceof Obj) return new Ptr(v, 0);
        return new Ptr(slot, 0);
      }
      if (a.k === "Unary" && a.op === "*") return this.eval(a.arg, scope);
      this.crash(`Cannot take the address of ${this.src(a)}`);
    }
    if (n.op === "*") {
      const slot = this.derefSlot(this.eval(n.arg, scope), this.src(n.arg));
      return this.rd(slot.get(), slot.name);
    }
    const v = this.rd(this.eval(n.arg, scope), this.src(n.arg));
    switch (n.op) {
      case "-": return typeof v === "number" ? (isIntegral(this.typeOf(n.arg, scope)) ? this.wrapInt(-v, 32, "int") : -v) : -Number(v);
      case "+": return Number(v);
      case "!": return this.isC ? (this.truthy(v) ? 0 : 1) : !this.truthy(v);
      case "~": return ~Number(v);
    }
    this.unsupported(`Unary operator ${n.op}`);
  }

  private evalCast(n: Node, scope: Scope): any {
    const v = this.eval(n.expr, scope);
    const ty: TypeRef = n.type;
    if (ty.ptr > 0 && v instanceof Ptr && v.base instanceof HeapBlock) return this.materialize(v.base, ty);
    if (ty.ptr === 0 && ty.dims.length === 0 && (isIntegral(ty) || isFloating(ty))) {
      const num = typeof v === "boolean" ? Number(v) : Number(this.rd(v, this.src(n.expr)));
      if (isIntegral(ty)) {
        if (ty.name === "char" || ty.name === "Character") return this.isJava ? Math.trunc(num) & 0xffff : Math.trunc(num) & 0xff;
        if (!Number.isFinite(num)) return this.isJava ? (Number.isNaN(num) ? 0 : num > 0 ? 2147483647 : -2147483648) : 0;
        const t = Math.trunc(num);
        if (ty.name === "int" || ty.name === "Integer") return t | 0;
        if (ty.name === "short") return (t << 16) >> 16;
        if (ty.name === "byte") return (t << 24) >> 24;
        return t;
      }
      return num;
    }
    if (isBoolType(ty)) return this.truthy(v);
    if (this.isJava && v instanceof Obj && this.classes.has(ty.name) && !v.cls?.isSubclassOf(ty.name)) {
      this.raise("ClassCastException", `class ${v.className} cannot be cast to class ${ty.name}`);
    }
    return this.coerce(v, ty);
  }

  private evalMember(n: Node, scope: Scope): any {
    // static access: Class.field / Class::field / Integer.MAX_VALUE
    if (n.obj.k === "Ident" && !this.nameSlot(n.obj.name, scope)) {
      const cn = n.obj.name;
      const cls = this.classes.get(cn);
      if (cls && !cls.isBuiltinException) {
        for (let c: ClassInfo | null = cls; c; c = c.superCls) if (c.statics[n.name]) return this.rd(c.statics[n.name].get(), `${cn}.${n.name}`);
        if (this.prog.enums.has(n.name)) return this.prog.enums.get(n.name);
        this.crash(`${cn} has no static member '${n.name}'`);
      }
      const sv = this.staticMember(cn, n.name);
      if (sv !== undefined) return sv;
      if (this.prog.enums.has(n.name)) return this.prog.enums.get(n.name);
    }
    let o = this.eval(n.obj, scope);
    if (o instanceof NativeRef && o.name === "System" && (n.name === "out" || n.name === "err")) return new NativeRef("System.out");
    if (o instanceof NativeRef && o.name === "System" && n.name === "in") return new NativeRef("System.in");
    if (o instanceof AssocIter) return this.iterFieldSlot(o, n.name, this.src(n.obj)).get();
    if (n.arrow) o = this.derefToObj(o, this.src(n.obj));
    if (o === null) this.nullDeref(this.src(n.obj));
    if (o === UNINIT) this.crash(`'${this.src(n.obj)}' is used before it was initialized`);
    if (o instanceof ArrObj && n.name === "length" && (this.isJava || o.cls === "array")) return o.data.length;
    if (o instanceof AssocIter) {
      if (o.key === END) this.crash("Dereferencing end() — the key was not found");
      if (o.coll instanceof MapObj) return n.name === "first" ? o.coll.m.get(keyOf(o.key))![0] : o.coll.m.get(keyOf(o.key))![1];
    }
    if (o instanceof Ptr && !this.isJava) this.crash(`'${this.src(n.obj)}' is a pointer — use '->' instead of '.'`);
    if (o instanceof Obj) {
      const slot = this.fieldSlot(o, n.name);
      return this.rd(slot.get(), `${this.src(n.obj)}.${n.name}`);
    }
    this.crash(`${this.src(n.obj)} has no member '${n.name}'`);
  }

  private staticMember(cn: string, name: string): any {
    const table: Record<string, Record<string, any>> = {
      Integer: { MAX_VALUE: 2147483647, MIN_VALUE: -2147483648 },
      Long: { MAX_VALUE: Number.MAX_SAFE_INTEGER, MIN_VALUE: Number.MIN_SAFE_INTEGER },
      Double: { MAX_VALUE: Number.MAX_VALUE, MIN_VALUE: Number.MIN_VALUE, POSITIVE_INFINITY: Infinity, NEGATIVE_INFINITY: -Infinity, NaN: NaN },
      Math: { PI: Math.PI, E: Math.E },
      Character: { MAX_VALUE: 0xffff, MIN_VALUE: 0 },
      Short: { MAX_VALUE: 32767, MIN_VALUE: -32768 },
      string: { npos: -1 },
    };
    return table[cn]?.[name];
  }

  private evalNew(n: Node, scope: Scope): any {
    const ty: TypeRef = n.type;
    const args = n.args.map((a: Node) => this.eval(a, scope));
    const cls = this.classes.get(ty.name) ?? (/Exception$|Error$|_error$|^exception$|^out_of_range$|^invalid_argument$/.test(ty.name) ? this.exceptionClass(ty.name) : undefined);
    let value: any;
    if (cls && ty.ptr === 0) value = this.construct(cls, args, ty);
    else if (isIntegral(ty) || isFloating(ty) || isBoolType(ty)) value = args.length ? this.coerce(args[0], ty) : n.temporary ? 0 : UNINIT;
    else {
      value = this.makeContainer(ty, args, scope);
      if (value === null) {
        if (ty.name === "String") value = args.length ? this.toJS(args[0] instanceof ArrObj ? this.charsToString(args[0], 0) || String.fromCharCode(...args[0].data) : args[0]) : "";
        else if (ty.name === "Object") value = new Obj(null, "Object", {}, {});
        else this.unsupported(`Creating '${typeToString(ty)}'`);
      }
    }
    if (this.isJava || n.temporary) return value;
    // C++ heap allocation
    const block = new HeapBlock(this.sizeOf(ty), typeToString(ty), n.line);
    if (value instanceof Obj || value instanceof ArrObj) {
      value.heap = block;
      block.obj = value;
    } else {
      const holder = new ArrObj(ty, [value]);
      holder.heap = block;
      holder.label = `heap#${block.id}`;
      block.obj = holder;
      value = holder;
    }
    this.heap.push(block);
    this.at(n.line);
    this.record("alloc", `new ${typeToString(ty)} → heap#${block.id}`);
    return new Ptr(block.obj!, 0);
  }

  private evalNewArray(n: Node, scope: Scope): any {
    const base: TypeRef = n.type;
    if (n.init) {
      const ty: TypeRef = { ...base, dims: n.dims };
      const arr = this.fromInitList(ty, n.init, scope);
      return this.isJava ? arr : this.heapArray(arr, ty, n.line);
    }
    const sizes = n.dims.map((d: Node | null) => (d ? Math.trunc(Number(this.eval(d, scope))) : null));
    const build = (level: number): any => {
      const size = sizes[level];
      const et: TypeRef = { ...base, dims: n.dims.slice(level + 1) };
      if (size === null) return this.isJava ? null : UNINIT;
      if (size < 0) this.raise("NegativeArraySizeException", String(size), `new[] with negative size ${size}`);
      if (size > 1e6) this.crash(`Array of ${size} elements is too large to visualize`);
      const arr = new ArrObj(et, []);
      for (let i = 0; i < size; i++) arr.data.push(level + 1 < sizes.length ? build(level + 1) : this.isJava ? this.defaultValue(base, true) : this.classes.has(base.name) && base.ptr === 0 ? this.construct(this.classes.get(base.name)!, [], base) : UNINIT);
      return arr;
    };
    const arr = build(0);
    return this.isJava ? arr : this.heapArray(arr, { ...base, dims: n.dims }, n.line);
  }

  private heapArray(arr: ArrObj, ty: TypeRef, line: number): Ptr {
    const block = new HeapBlock(arr.data.length * (this.sizeOf(elemTypeOf(ty)) || 1), `${typeToString(elemTypeOf(ty))}[${arr.data.length}]`, line);
    block.obj = arr;
    arr.heap = block;
    arr.label = `heap#${block.id}`;
    this.heap.push(block);
    this.at(line);
    this.record("alloc", `new ${block.typeName} → heap#${block.id}`);
    return new Ptr(arr, 0);
  }

  private freeBlock(p: any, what: string, how: string) {
    if (p === null || p === 0) return; // free(NULL) / delete nullptr are no-ops
    if (p === UNINIT) this.crash(`${how}(${what}) on an uninitialized pointer`);
    if (!(p instanceof Ptr)) this.crash(`${how}() needs a pointer, got ${this.fmt(p)}`);
    const b = p.base instanceof HeapBlock ? p.base : (p.base as any).heap as HeapBlock | null;
    if (!b) this.crash(`${how}(${what}): this memory was not allocated with ${how === "free" ? "malloc/calloc" : "new"} (it is a stack variable or array)`);
    if (b.freed) this.crash(`Double free: ${what} was already freed (allocated on line ${b.line})`);
    if (p.index !== 0) this.crash(`${how}(${what}) does not point to the start of the allocation`);
    b.freed = true;
    this.at(this.curLine);
    this.record("free", `${how}(${what}) → heap#${b.id} released`);
  }

  private evalDelete(n: Node, scope: Scope): any {
    const p = this.eval(n.arg, scope);
    this.freeBlock(p, this.src(n.arg), n.isArray ? "delete[]" : "delete");
    return undefined;
  }

  // =================================================================== output
  /** Java String conversion / C++ display used by println, string concat, cout. */
  str(v: any, ty: TypeRef): string {
    if (v === UNINIT) return "0";
    if (v === null || v === undefined) return this.isJava ? "null" : "0";
    if (typeof v === "boolean") return this.isJava || this.coutFlags.boolalpha ? String(v) : v ? "1" : "0";
    if (typeof v === "number") {
      if (isCharType(ty)) return String.fromCharCode(v);
      if (isFloating(ty) || (ty === UNKNOWN && !Number.isInteger(v))) {
        if (this.isJava) return formatJavaDouble(v);
        return this.coutFlags.fixed ? v.toFixed(this.coutFlags.precision) : formatG(v, this.coutFlags.precision);
      }
      return String(v);
    }
    if (typeof v === "string") return v;
    if (v instanceof SB) return v.s;
    if (v instanceof Obj) {
      if (this.isJava) {
        const m = v.cls?.findMethod("toString", 0);
        if (m) return this.toJS(this.callFunction(m, [], v, v.cls, this.curLine));
        if (this.isExceptionObj(v)) return `${!v.cls?.isBuiltinException ? "" : JAVA_UTIL.has(v.className) ? "java.util." : "java.lang."}${v.className}${v.f.message != null ? `: ${v.f.message}` : ""}`;
        if (v.className === "Entry") return `${this.str(v.f.key, v.types.key)}=${this.str(v.f.value, v.types.value)}`;
        return `${v.className}@${(v.id * 2654435761 % 0xfffffff).toString(16)}`;
      }
      if (v.className === "pair") return `(${this.str(v.f.first, v.types.first)}, ${this.str(v.f.second, v.types.second)})`;
      this.crash(`No operator<< to print a ${v.className} — print its fields instead`);
    }
    if (v instanceof ArrObj) {
      if (this.isJava && v.cls === "array") return `[${v.elemType.name === "int" ? "I" : v.elemType.name === "char" ? "C" : v.elemType.name === "double" ? "D" : `L${v.elemType.name};`}@${(v.id * 2654435761 % 0xfffffff).toString(16)}`;
      if (!this.isJava && v.elemType.name === "char") return this.charsToString(v, 0);
      if (!this.isJava) return `0x${(0x7ffc0000 + v.id * 16).toString(16)}`;
      return `[${v.data.map((x) => this.str(x, v.elemType)).join(", ")}]`;
    }
    if (v instanceof MapObj) {
      const es = [...v.m.values()];
      if (v.sorted) es.sort((a, b) => compareValues(a[0], b[0]));
      return `{${es.map(([k, x]) => `${this.str(k, v.keyType)}=${this.str(x, v.valType)}`).join(", ")}}`;
    }
    if (v instanceof SetObj) {
      const items = [...v.m.values()];
      if (v.sorted) items.sort(compareValues);
      return `[${items.map((x) => this.str(x, v.elemType)).join(", ")}]`;
    }
    if (v instanceof PQObj) return `[${v.data.map((x) => this.str(x, v.elemType)).join(", ")}]`;
    if (v instanceof Ptr) {
      if (v.base instanceof ArrObj && v.base.elemType.name === "char" && ty.name === "char") return this.charsToString(v.base, v.index);
      const id = v.base instanceof ArrObj || v.base instanceof Obj ? v.base.id : 1;
      return `0x${(0x55550000 + id * 32 + v.index * 4).toString(16)}`;
    }
    return String(v);
  }

  private out(text: string) {
    this.rec.write(text);
  }

  private streamOut(n: Node, scope: Scope) {
    // flatten the right-associated part of `cout << a << b` (parser makes it left-assoc, so n is one item)
    const v = this.eval(n, scope);
    if (v instanceof NativeRef) {
      if (v.name === "endl") this.out("\n");
      else if (v.name === "fixed") this.coutFlags.fixed = true;
      else if (v.name === "boolalpha") this.coutFlags.boolalpha = true;
      else if (v.name === "noboolalpha") this.coutFlags.boolalpha = false;
      else if (v.name.startsWith("setprecision:")) this.coutFlags.precision = Number(v.name.split(":")[1]);
      else if (v.name.startsWith("setw:")) this.pendingWidth = Number(v.name.split(":")[1]);
      if (v.name === "endl") {
        this.at(n.line);
        this.record("output", `cout ← endl`);
      }
      return;
    }
    let text = this.str(v, this.typeOf(n, scope));
    if (this.pendingWidth) {
      text = text.padStart(this.pendingWidth);
      this.pendingWidth = 0;
    }
    this.out(text);
    this.at(n.line);
    this.record("output", `cout ← ${JSON.stringify(text)}`);
  }
  private pendingWidth = 0;

  // =================================================================== input
  private readToken(): string | null {
    const s = this.stdin;
    while (this.stdinPos < s.length && /\s/.test(s[this.stdinPos])) this.stdinPos++;
    if (this.stdinPos >= s.length) return null;
    const start = this.stdinPos;
    while (this.stdinPos < s.length && !/\s/.test(s[this.stdinPos])) this.stdinPos++;
    return s.slice(start, this.stdinPos);
  }

  private readLine(): string | null {
    const s = this.stdin;
    if (this.stdinPos >= s.length) return null;
    const nl = s.indexOf("\n", this.stdinPos);
    const end = nl < 0 ? s.length : nl;
    const line = s.slice(this.stdinPos, end).replace(/\r$/, "");
    this.stdinPos = nl < 0 ? s.length : nl + 1;
    return line;
  }

  private readInto(slot: Slot, ty: TypeRef, what: string): boolean {
    if (isCharType(ty)) {
      while (this.stdinPos < this.stdin.length && /\s/.test(this.stdin[this.stdinPos])) this.stdinPos++;
      if (this.stdinPos >= this.stdin.length) return false;
      slot.set(this.stdin.charCodeAt(this.stdinPos++));
      return true;
    }
    const tok = this.readToken();
    if (tok === null) return false;
    if (isIntegral(ty)) {
      const v = parseInt(tok, 10);
      if (Number.isNaN(v)) {
        this.rec.diagnose(`badinput:${this.curLine}`, { severity: "warning", confirmed: true, line: this.curLine, title: "Input did not match", detail: `Expected a number for ${what} but the input was "${tok}".`, hint: "Check the stdin box: values must be in the order and format the program reads them.", source: "runtime" });
        return false;
      }
      slot.set(v);
    } else if (isFloating(ty)) slot.set(parseFloat(tok));
    else if (isBoolType(ty)) slot.set(tok === "1" || tok === "true");
    else slot.set(tok);
    return true;
  }

  private streamIn(stream: Stream, n: Node, scope: Scope) {
    if (stream.fail) return;
    const slot = this.lref(n, scope);
    const ok = this.readInto(slot, this.typeOf(n, scope), this.src(n));
    if (!ok) {
      stream.fail = true;
      if (this.stdinPos >= this.stdin.trimEnd().length) {
        this.rec.diagnose(`eof:${this.curLine}`, { severity: "info", confirmed: true, line: this.curLine, title: "Input ran out", detail: `cin >> ${this.src(n)} found no more input, so the read failed and the variable kept its old value.`, hint: "Add the values the program expects to the stdin box (one per line or space-separated).", source: "runtime" });
      }
    }
    this.at(n.line);
    this.record("assign", ok ? `cin → ${this.src(n)} = ${this.fmt(slot.get(), this.typeOf(n, scope))}` : `cin → ${this.src(n)} failed (no more input)`);
  }

  // =================================================================== calls
  private evalArgsFor(params: { type: TypeRef }[] | null, argNodes: Node[], scope: Scope): { args: any[]; slots: (Slot | null)[] } {
    const args: any[] = [];
    const slots: (Slot | null)[] = [];
    argNodes.forEach((a, i) => {
      const p = params?.[i];
      if (p && p.type.ref && !this.isJava) {
        try {
          const s = this.lref(a, scope);
          slots.push(s);
          args.push(s.get());
          return;
        } catch (e) {
          if (!(e instanceof CrashError) || !/cannot be assigned/.test(e.message)) throw e;
        }
      }
      slots.push(null);
      args.push(this.eval(a, scope));
    });
    return { args, slots };
  }

  private evalCall(n: Node, scope: Scope): any {
    const c = n.callee;
    this.at(n.line);
    if (c.k === "Ident") {
      const name = c.name;
      // local variable holding a lambda / function pointer
      const local = this.lookupVar(name, scope) ?? scope.find(name);
      if (local && (local.slot.get() instanceof Lambda || local.slot.get() instanceof NativeRef)) {
        return this.callCallable(local.slot.get(), n.args.map((a: Node) => this.eval(a, scope)));
      }
      // method of the current class (implicit this / static)
      const cls = this.top.cls;
      if (cls) {
        const ms: FuncDecl[] = [];
        ms.push(...this.methodsNamed(cls, name));
        if (ms.length) {
          const { args, slots } = this.evalArgsFor(ms.find((m) => m.params.length === n.args.length)?.params ?? null, n.args, scope);
          const runtimeCls = this.top.thisObj?.cls ?? cls;
          const m = runtimeCls.findMethod(name, args.length) ?? this.pickOverload(ms, args);
          if (!m) this.crash(`No method ${name} with ${args.length} argument(s)`);
          return this.callFunction(m, args, m.isStatic ? null : this.top.thisObj, m.isStatic ? cls : runtimeCls, n.line, slots);
        }
      }
      const fns = this.funcs.get(name);
      if (fns) {
        const cands = fns.filter((f) => f.params.length === n.args.length);
        const { args, slots } = this.evalArgsFor(cands[0]?.params ?? null, n.args, scope);
        const fn = this.pickOverload(fns, args) ?? this.crash(`No overload of ${name}() takes ${args.length} argument(s)`);
        return this.callFunction(fn, args, null, null, n.line, slots);
      }
      return this.callBuiltin(name, n, scope);
    }
    if (c.k === "Member") return this.callMember(n, c, scope);
    if (c.k === "Super" || c.k === "This") this.unsupported("super(...)/this(...) outside the first line of a constructor");
    const fn = this.eval(c, scope);
    return this.callCallable(fn, n.args.map((a: Node) => this.eval(a, scope)));
  }

  /** Methods called `name` along the class chain, then from implemented interfaces (default methods). */
  private methodsNamed(cls: ClassInfo, name: string): FuncDecl[] {
    const ms: FuncDecl[] = [];
    const seen = new Set<ClassInfo>();
    const walk = (k: ClassInfo | null) => {
      for (; k && !seen.has(k); k = k.superCls) {
        seen.add(k);
        ms.push(...(k.methods.get(name) ?? []));
      }
    };
    walk(cls);
    const ifaces = (k: ClassInfo | null): void => {
      for (; k; k = k.superCls) for (const i of k.interfaces) if (!seen.has(i)) { walk(i); ifaces(i); }
    };
    ifaces(cls);
    return ms;
  }

  private callMember(n: Node, c: Node, scope: Scope): any {
    const name: string = c.name;
    // static calls: Math.max, Arrays.sort, MyClass.helper, System.out.println
    if (c.obj.k === "Ident" && !this.nameSlot(c.obj.name, scope)) {
      const cn = c.obj.name;
      const cls = this.classes.get(cn);
      if (cls && !cls.isBuiltinException) {
        const ms = cls.methods.get(name) ?? [];
        const { args, slots } = this.evalArgsFor(ms.find((m) => m.params.length === n.args.length)?.params ?? null, n.args, scope);
        const m = cls.findMethod(name, args.length) ?? this.crash(`${cn} has no method ${name}(${args.length} args)`);
        return this.callFunction(m, args, null, cls, n.line, slots);
      }
      const r = this.callStatic(cn, name, n, scope);
      if (r !== NOT_HANDLED) return r;
    }
    if (c.obj.k === "Super") {
      const sup = this.top.cls?.superCls;
      const m = sup?.findMethod(name, n.args.length);
      if (!m) this.crash(`super.${name}() not found`);
      return this.callFunction(m, n.args.map((a: Node) => this.eval(a, scope)), this.top.thisObj, sup!, n.line);
    }
    let recv = this.eval(c.obj, scope);
    if (recv instanceof NativeRef && recv.name === "System.out") return this.javaPrint(name, n, scope);
    if (c.arrow) recv = this.derefToObj(recv, this.src(c.obj));
    if (recv === null) this.nullDeref(`${this.src(c.obj)}.${name}()`);
    if (recv === UNINIT) this.crash(`'${this.src(c.obj)}' is used before it was initialized`);
    if (recv instanceof Ptr && !this.isJava && !c.arrow) this.crash(`'${this.src(c.obj)}' is a pointer — use '->' to call ${name}()`);
    if (recv instanceof Obj && recv.cls && !recv.cls.isBuiltinException) {
      const ms: FuncDecl[] = [];
      ms.push(...this.methodsNamed(recv.cls, name));
      if (ms.length) {
        const { args, slots } = this.evalArgsFor(ms.find((m) => m.params.length === n.args.length)?.params ?? null, n.args, scope);
        const m = recv.cls.findMethod(name, args.length) ?? this.pickOverload(ms, args) ?? this.crash(`${recv.className} has no method ${name}(${args.length} args)`);
        return this.callFunction(m, args, m.isStatic ? null : recv, recv.cls, n.line, slots);
      }
    }
    const args = n.args.map((a: Node) => this.eval(a, scope));
    const result = this.callBuiltinMethod(recv, name, args, n, c, scope);
    return result;
  }

  private mutation(n: Node, c: Node, name: string, args: any[], result?: any, showResult = false) {
    this.at(n.line);
    this.record("update", `${this.src(c.obj)}${c.arrow ? "->" : "."}${name}(${args.map((a) => this.fmt(a)).join(", ")})${showResult ? ` → ${this.fmt(result)}` : ""}`);
  }

  private emptyCheck(cond: boolean, what: string, javaEx: string, recvSrc: string) {
    if (!cond) return;
    if (this.isJava) {
      if (javaEx === "null") return;
      this.raise(javaEx, "");
    }
    this.crash(`${what} on an empty container (${recvSrc}) — undefined behaviour in C++`);
  }

  private callBuiltinMethod(recv: any, name: string, args: any[], n: Node, c: Node, scope: Scope): any {
    const rs = this.src(c.obj);
    // ------------------------------------------------ strings
    if (typeof recv === "string") return this.stringMethod(recv, name, args, n, c, scope);
    if (this.isJava && (typeof recv === "number" || typeof recv === "boolean")) {
      // boxed Integer / Double / Boolean methods
      switch (name) {
        case "intValue": case "longValue": case "shortValue": return Math.trunc(Number(recv));
        case "doubleValue": case "floatValue": return Number(recv);
        case "booleanValue": return recv;
        case "compareTo": return compareValues(recv, args[0]);
        case "equals": return this.equals(recv, args[0]);
        case "hashCode": return Math.trunc(Number(recv));
        case "toString": return this.str(recv, this.guessType(recv));
      }
    }
    if (recv instanceof SB) {
      switch (name) {
        case "append": recv.s += this.str(args[0], this.typeOf(n.args[0], scope)); this.mutation(n, c, name, args); return recv;
        case "toString": return recv.s;
        case "length": return recv.s.length;
        case "charAt": return recv.s.charCodeAt(args[0]);
        case "reverse": recv.s = [...recv.s].reverse().join(""); this.mutation(n, c, name, args); return recv;
        case "insert": recv.s = recv.s.slice(0, args[0]) + this.str(args[1], this.typeOf(n.args[1], scope)) + recv.s.slice(args[0]); this.mutation(n, c, name, args); return recv;
        case "deleteCharAt": recv.s = recv.s.slice(0, args[0]) + recv.s.slice(args[0] + 1); this.mutation(n, c, name, args); return recv;
        case "setCharAt": recv.s = recv.s.slice(0, args[0]) + String.fromCharCode(args[1]) + recv.s.slice(args[0] + 1); this.mutation(n, c, name, args); return recv;
        case "setLength": recv.s = recv.s.slice(0, args[0]); this.mutation(n, c, name, args); return undefined;
        case "indexOf": return recv.s.indexOf(this.toJS(args[0]));
        case "isEmpty": return recv.s.length === 0;
      }
    }
    // ------------------------------------------------ Scanner
    if (recv instanceof NativeRef && recv.name === "Scanner") {
      switch (name) {
        case "nextInt": case "nextLong": {
          const t = this.readToken();
          if (t === null) this.raise("NoSuchElementException", "No more input (add values to the stdin box)");
          const v = parseInt(t!, 10);
          if (Number.isNaN(v)) this.raise("InputMismatchException", `For input string: "${t}"`);
          return v;
        }
        case "nextDouble": { const t = this.readToken(); if (t === null) this.raise("NoSuchElementException", "No more input"); return parseFloat(t!); }
        case "next": { const t = this.readToken(); if (t === null) this.raise("NoSuchElementException", "No more input"); return t; }
        case "nextLine": { const l = this.readLine(); if (l === null) this.raise("NoSuchElementException", "No line found"); return l; }
        case "nextBoolean": return this.readToken() === "true";
        case "hasNext": case "hasNextInt": case "hasNextDouble": {
          const save = this.stdinPos;
          const t = this.readToken();
          this.stdinPos = save;
          return t !== null && (name === "hasNext" || !Number.isNaN(Number(t)));
        }
        case "hasNextLine": return this.stdinPos < this.stdin.length;
        case "close": return undefined;
      }
    }
    if (recv instanceof NativeRef && recv.name === "Random") {
      if (name === "nextInt") return Math.floor(this.rand() * (args[0] ?? 2147483647));
      if (name === "nextDouble") return this.rand();
    }
    // ------------------------------------------------ exceptions
    if (this.isExceptionObj(recv)) {
      if (name === "getMessage" || name === "what") return recv.f.message ?? (this.isJava ? null : "std::exception");
      if (name === "toString") return this.str(recv, UNKNOWN);
      if (name === "printStackTrace") { this.out(this.str(recv, UNKNOWN) + "\n"); return undefined; }
    }
    if (recv instanceof Obj && recv.className === "Entry") {
      if (name === "getKey") return recv.f.key;
      if (name === "getValue") return recv.f.value;
      if (name === "setValue") { const m = (recv as any).map as MapObj; m.m.get(keyOf(recv.f.key))![1] = args[0]; recv.f.value = args[0]; return undefined; }
    }
    if (recv instanceof Obj && this.isJava) {
      if (name === "equals") return recv === args[0];
      if (name === "hashCode") return recv.id;
      if (name === "toString") return this.str(recv, UNKNOWN);
      if (name === "getClass") return new NativeRef(`class:${recv.className}`);
    }
    if (recv instanceof NativeRef && recv.name.startsWith("class:") && name === "getSimpleName") return recv.name.slice(6);
    // ------------------------------------------------ map iterators
    if (recv instanceof AssocIter) this.unsupported(`Iterator method ${name}()`);
    // ------------------------------------------------ comparators, optionals, streams
    if ((recv instanceof Lambda || recv instanceof NativeRef) && ["reversed", "thenComparing", "thenComparingInt", "thenComparingDouble"].includes(name)) return this.comparatorMethod(recv, name, args);
    if (recv instanceof Obj && recv.className === "Optional") return this.optionalMethod(recv, name, args);
    if (recv instanceof ArrObj && recv.cls === "Stream") return this.streamMethod(recv, name, args, n);
    // ------------------------------------------------ sequences
    if (recv instanceof ArrObj) return this.seqMethod(recv, name, args, n, c, rs, scope);
    if (recv instanceof MapObj) return this.mapMethod(recv, name, args, n, c, rs);
    if (recv instanceof SetObj) return this.setMethod(recv, name, args, n, c, rs);
    if (recv instanceof PQObj) {
      switch (name) {
        case "push": case "add": case "offer": case "emplace": recv.push(this.coerce(args[0], recv.elemType)); this.mutation(n, c, name, args); return this.isJava ? true : undefined;
        case "pop": case "poll": case "remove": {
          if (recv.data.length === 0) { if (this.isJava && name === "poll") return null; this.emptyCheck(true, "pop()", "NoSuchElementException", rs); }
          const v = recv.pop();
          this.mutation(n, c, name, [], v, true);
          return this.isJava ? v : undefined;
        }
        case "top": case "peek": case "element":
          if (recv.data.length === 0) { if (this.isJava && name === "peek") return null; this.emptyCheck(true, `${name}()`, "NoSuchElementException", rs); }
          return recv.data[0];
        case "size": return recv.data.length;
        case "empty": case "isEmpty": return recv.data.length === 0;
        case "clear": recv.data = []; this.mutation(n, c, name, args); return undefined;
        case "contains": return recv.data.some((x) => this.equals(x, args[0]));
      }
    }
    if (recv instanceof Lambda && !["equals", "hashCode", "toString", "getClass"].includes(name)) return this.callCallable(recv, args);
    this.unsupported(`Method ${name}() on ${this.describeKind(recv)}`, n.line);
  }

  private describeKind(v: any): string {
    if (v instanceof ArrObj) return v.cls === "array" ? "an array" : v.cls;
    if (v instanceof Obj) return v.className;
    if (v instanceof NativeRef) return v.name;
    return typeof v;
  }

  private stringMethod(s: string, name: string, args: any[], n: Node, c: Node, scope: Scope): any {
    const a = (i: number) => this.toJS(args[i]);
    const assign = (v: string) => {
      this.lref(c.obj, scope).set(v);
      this.mutation(n, c, name, args);
    };
    switch (name) {
      case "length":
      case "size": return s.length;
      case "charAt":
        if (args[0] < 0 || args[0] >= s.length) this.raise("StringIndexOutOfBoundsException", `index ${args[0]}, length ${s.length}`);
        return s.charCodeAt(args[0]);
      case "at":
        if (args[0] < 0 || args[0] >= s.length) this.raise("out_of_range", `basic_string::at: __n (which is ${args[0]}) >= this->size() (which is ${s.length})`);
        return s.charCodeAt(args[0]);
      case "substring": {
        const e = args.length > 1 ? args[1] : s.length;
        if (args[0] < 0 || e > s.length || args[0] > e) this.raise("StringIndexOutOfBoundsException", `begin ${args[0]}, end ${e}, length ${s.length}`);
        return s.slice(args[0], e);
      }
      case "substr":
        if (args[0] > s.length) this.raise("out_of_range", `basic_string::substr: __pos (which is ${args[0]}) > this->size() (which is ${s.length})`);
        return args.length > 1 ? s.substr(args[0], args[1]) : s.slice(args[0]);
      case "indexOf": return typeof args[0] === "number" && isCharType(this.typeOf(n.args[0], scope)) ? s.indexOf(String.fromCharCode(args[0]), args[1]) : s.indexOf(a(0), args[1]);
      case "lastIndexOf": return s.lastIndexOf(typeof args[0] === "number" ? String.fromCharCode(args[0]) : a(0));
      case "find": { const r = s.indexOf(typeof args[0] === "number" ? String.fromCharCode(args[0]) : a(0), args[1] ?? 0); return r; }
      case "rfind": return s.lastIndexOf(typeof args[0] === "number" ? String.fromCharCode(args[0]) : a(0));
      case "equals": return s === args[0];
      case "equalsIgnoreCase": return typeof args[0] === "string" && s.toLowerCase() === args[0].toLowerCase();
      case "compareTo": case "compare": return s < a(0) ? -1 : s > a(0) ? 1 : 0;
      case "contains": return s.includes(a(0));
      case "startsWith": return s.startsWith(a(0));
      case "endsWith": return s.endsWith(a(0));
      case "toUpperCase": return s.toUpperCase();
      case "toLowerCase": return s.toLowerCase();
      case "trim": case "strip": return s.trim();
      case "isEmpty": case "empty": return s.length === 0;
      case "isBlank": return s.trim().length === 0;
      case "concat": return s + a(0);
      case "repeat": return s.repeat(args[0]);
      case "replace": return typeof args[0] === "number" ? s.split(String.fromCharCode(args[0])).join(String.fromCharCode(args[1])) : s.split(a(0)).join(a(1));
      case "toCharArray": return new ArrObj(CHAR, [...s].map((ch) => ch.charCodeAt(0)));
      case "split": return new ArrObj(STRING, a(0) === "" ? [...s] : a(0) === " " || a(0) === "\\s+" ? s.trim().split(/\s+/) : s.split(a(0)));
      case "chars": this.unsupported("String.chars() streams");
      // eslint-disable-next-line no-fallthrough
      case "hashCode": { let h = 0; for (const ch of s) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0; return h; }
      case "c_str": case "data": case "toString": return s;
      case "front": return s.charCodeAt(0);
      case "back": return s.charCodeAt(s.length - 1);
      case "push_back": assign(s + String.fromCharCode(args[0])); return undefined;
      case "pop_back":
        if (!s.length) this.crash("pop_back() on an empty string");
        assign(s.slice(0, -1));
        return undefined;
      case "append": assign(s + (typeof args[0] === "number" ? String.fromCharCode(args[0]) : a(0))); return undefined;
      case "insert": assign(s.slice(0, args[0]) + (typeof args[1] === "number" ? String.fromCharCode(args[1]) : a(1)) + s.slice(args[0])); return undefined;
      case "erase": assign(args.length > 1 ? s.slice(0, args[0]) + s.slice(args[0] + args[1]) : s.slice(0, args[0] ?? 0)); return undefined;
      case "clear": assign(""); return undefined;
      case "begin": return new Ptr(this.cString(s), 0);
      case "end": return new Ptr(this.cString(s), s.length);
      case "matches": this.unsupported("Regular expressions (String.matches)");
    }
    this.unsupported(`String method ${name}()`, n.line);
  }

  private seqMethod(arr: ArrObj, name: string, args: any[], n: Node, c: Node, rs: string, scope: Scope): any {
    const d = arr.data;
    const et = arr.elemType;
    const kind = arr.cls;
    const cv = (x: any) => this.coerce(x, et);
    const idxCheck = (i: number, size = d.length) => {
      if (i < 0 || i >= size) {
        if (this.isJava) this.raise("IndexOutOfBoundsException", `Index ${i} out of bounds for length ${size}`);
        this.raise("out_of_range", `vector::_M_range_check: __n (which is ${i}) >= this->size() (which is ${size})`);
      }
    };
    switch (name) {
      // ---- size / access
      case "size": return d.length;
      case "length": return d.length;
      case "empty": return d.length === 0;
      case "isEmpty": return d.length === 0;
      case "at": idxCheck(args[0]); return d[args[0]];
      case "get": idxCheck(args[0]); return d[args[0]];
      case "set": { idxCheck(args[0]); const old = d[args[0]]; d[args[0]] = cv(args[1]); this.mutation(n, c, name, args); return old; }
      case "front": this.emptyCheck(d.length === 0, "front()", "NoSuchElementException", rs); return d[0];
      case "back": this.emptyCheck(d.length === 0, "back()", "NoSuchElementException", rs); return d[d.length - 1];
      case "top": this.emptyCheck(d.length === 0, "top()", "EmptyStackException", rs); return d[d.length - 1];
      case "peek":
        if (kind === "Stack") { this.emptyCheck(d.length === 0, "peek()", "EmptyStackException", rs); return d[d.length - 1]; }
        return d.length ? d[0] : null;
      case "peekFirst": case "getFirst": case "element": case "first":
        if (!d.length) { if (name === "peekFirst") return null; this.emptyCheck(true, `${name}()`, "NoSuchElementException", rs); }
        return d[0];
      case "peekLast": case "getLast": case "last":
        if (!d.length) { if (name === "peekLast") return null; this.emptyCheck(true, `${name}()`, "NoSuchElementException", rs); }
        return d[d.length - 1];
      case "contains": return d.some((x) => this.equals(x, args[0]) || (typeof x === "string" && x === args[0]));
      case "indexOf": return d.findIndex((x) => this.equals(x, args[0]));
      case "lastIndexOf": { for (let i = d.length - 1; i >= 0; i--) if (this.equals(d[i], args[0])) return i; return -1; }
      case "begin": return new Ptr(arr, 0);
      case "end": return new Ptr(arr, d.length);
      case "data": return new Ptr(arr, 0);
      case "search": { const i = d.lastIndexOf(args[0]); return i < 0 ? -1 : d.length - i; }
      // ---- mutations
      case "push_back": case "emplace_back": d.push(this.cloneIfValue(cv(args[0]))); this.mutation(n, c, name, args); return undefined;
      case "pop_back": this.emptyCheck(d.length === 0, "pop_back()", "NoSuchElementException", rs); d.pop(); this.mutation(n, c, name, args); return undefined;
      case "push_front": case "emplace_front": case "addFirst": case "offerFirst": d.unshift(cv(args[0])); this.mutation(n, c, name, args); return name === "offerFirst" ? true : undefined;
      case "pop_front": this.emptyCheck(d.length === 0, "pop_front()", "NoSuchElementException", rs); d.shift(); this.mutation(n, c, name, args); return undefined;
      case "addLast": case "offerLast": d.push(cv(args[0])); this.mutation(n, c, name, args); return name === "offerLast" ? true : undefined;
      case "push": case "emplace":
        if (kind === "stack" || kind === "Stack") d.push(cv(args[0]));
        else if (kind === "ArrayDeque" || kind === "LinkedList") d.unshift(cv(args[0])); // Java Deque.push = addFirst
        else d.push(cv(args[0])); // queue
        this.mutation(n, c, name, args);
        return kind === "Stack" ? args[0] : undefined;
      case "pop": {
        if (kind === "stack" || kind === "Stack") {
          this.emptyCheck(d.length === 0, "pop()", "EmptyStackException", rs);
          const v = d.pop();
          this.mutation(n, c, name, [], v, this.isJava);
          return this.isJava ? v : undefined;
        }
        this.emptyCheck(d.length === 0, "pop()", "NoSuchElementException", rs);
        const v = d.shift();
        this.mutation(n, c, name, [], v, this.isJava);
        return this.isJava ? v : undefined;
      }
      case "offer": case "add":
        if (name === "add" && args.length === 2) { if (args[0] < 0 || args[0] > d.length) idxCheck(args[0], d.length + 1); d.splice(args[0], 0, cv(args[1])); }
        else d.push(cv(args[0]));
        this.mutation(n, c, name, args);
        return name === "add" && args.length === 2 ? undefined : true;
      case "poll": case "pollFirst": {
        if (!d.length) return null;
        const v = d.shift();
        this.mutation(n, c, name, [], v, true);
        return v;
      }
      case "pollLast": { if (!d.length) return null; const v = d.pop(); this.mutation(n, c, name, [], v, true); return v; }
      case "removeFirst": { this.emptyCheck(!d.length, "removeFirst()", "NoSuchElementException", rs); const v = d.shift(); this.mutation(n, c, name, [], v, true); return v; }
      case "removeLast": { this.emptyCheck(!d.length, "removeLast()", "NoSuchElementException", rs); const v = d.pop(); this.mutation(n, c, name, [], v, true); return v; }
      case "remove": {
        if (args.length === 0) { this.emptyCheck(!d.length, "remove()", "NoSuchElementException", rs); const v = d.shift(); this.mutation(n, c, name, [], v, true); return v; }
        const argT = this.typeOf(n.args[0], scope);
        if (typeof args[0] === "number" && (isIntegral(argT) && argT.name !== "Integer")) {
          idxCheck(args[0]);
          const [v] = d.splice(args[0], 1);
          this.mutation(n, c, name, args, v, true);
          return v;
        }
        const i = d.findIndex((x) => this.equals(x, args[0]));
        if (i >= 0) d.splice(i, 1);
        this.mutation(n, c, name, args);
        return i >= 0;
      }
      case "clear": d.length = 0; this.mutation(n, c, name, args); return undefined;
      case "resize": {
        const fill = args.length > 1 ? args[1] : this.defaultValue(et, true);
        while (d.length < args[0]) d.push(this.cloneIfValue(fill));
        d.length = args[0];
        this.mutation(n, c, name, args);
        return undefined;
      }
      case "assign": d.length = 0; for (let i = 0; i < args[0]; i++) d.push(this.cloneIfValue(args[1])); this.mutation(n, c, name, args); return undefined;
      case "insert": {
        const pos = args[0] instanceof Ptr ? args[0].index : args[0];
        if (args.length === 3 && typeof args[1] === "number") d.splice(pos, 0, ...Array.from({ length: args[1] }, () => cv(args[2])));
        else if (args.length === 3 && args[1] instanceof Ptr) d.splice(pos, 0, ...((args[1].base as ArrObj).data.slice(args[1].index, args[2].index)));
        else d.splice(pos, 0, cv(args[1]));
        this.mutation(n, c, name, args.slice(1));
        return new Ptr(arr, pos);
      }
      case "erase": {
        const a0 = args[0] instanceof Ptr ? args[0].index : args[0];
        const a1 = args[1] instanceof Ptr ? args[1].index : a0 + 1;
        if (a0 < 0 || a0 >= d.length) this.crash(`erase() position ${a0} is outside the vector (size ${d.length})`);
        d.splice(a0, a1 - a0);
        this.mutation(n, c, name, []);
        return new Ptr(arr, a0);
      }
      case "addAll": { const src = args[args.length - 1]; const items = src instanceof ArrObj ? src.data : src instanceof SetObj ? [...src.m.values()] : []; d.push(...items); this.mutation(n, c, name, []); return true; }
      case "sort": {
        const cmp = args[0];
        d.sort(cmp instanceof Lambda || cmp instanceof NativeRef ? (x, y) => Number(this.callCallable(cmp, [x, y])) : compareValues);
        this.mutation(n, c, name, []);
        return undefined;
      }
      case "forEach": for (const x of [...d]) this.callCallable(args[0], [x]); return undefined;
      case "stream": return new ArrObj(et, [...d], "Stream");
      case "replaceAll": if (!this.isJava) break; for (let i = 0; i < d.length; i++) d[i] = cv(this.callCallable(args[0], [d[i]])); this.mutation(n, c, name, []); return undefined;
      case "removeIf": { if (!this.isJava) break; const before = d.length; arr.data = d.filter((x) => !this.truthy(this.callCallable(args[0], [x]))); this.mutation(n, c, name, []); return arr.data.length !== before; }
      case "toArray": return new ArrObj(et, [...d]);
      case "equals": return args[0] instanceof ArrObj && args[0].data.length === d.length && d.every((x, i) => this.equals(x, args[0].data[i]));
      case "swap": { if (args[0] instanceof ArrObj) { const t = [...args[0].data]; args[0].data = [...d]; arr.data = t; } return undefined; }
      case "iterator": this.unsupported("Explicit iterators — use a for-each loop");
      // eslint-disable-next-line no-fallthrough
      case "subList": return new ArrObj(et, d.slice(args[0], args[1]), "ArrayList");
    }
    this.unsupported(`${kind === "array" ? "Array" : kind} method ${name}()`, n.line);
  }

  private mapMethod(m: MapObj, name: string, args: any[], n: Node, c: Node, rs: string): any {
    const k = args.length ? this.coerce(args[0], m.keyType) : undefined;
    const key = keyOf(k);
    switch (name) {
      case "put": { const old = m.m.get(key)?.[1] ?? null; m.m.set(key, [k, this.coerce(args[1], m.valType)]); this.mutation(n, c, name, args); return old; }
      case "get": return m.m.has(key) ? m.m.get(key)![1] : null;
      case "getOrDefault": return m.m.has(key) ? m.m.get(key)![1] : args[1];
      case "containsKey": return m.m.has(key);
      case "containsValue": return [...m.m.values()].some(([, v]) => this.equals(v, args[0]));
      case "count": return m.m.has(key) ? 1 : 0;
      case "contains": return m.m.has(key);
      case "at": if (!m.m.has(key)) this.raise("out_of_range", "map::at"); return m.m.get(key)![1];
      case "remove": case "erase": {
        if (args[0] instanceof AssocIter) { const kk = keyOf(args[0].key); const had = m.m.delete(kk); this.mutation(n, c, name, [args[0].key]); return had ? 1 : 0; }
        const old = m.m.get(key)?.[1] ?? null;
        const had = m.m.delete(key);
        this.mutation(n, c, name, args);
        return this.isJava ? old : had ? 1 : 0;
      }
      case "insert": case "emplace": {
        const [kk, vv] = args.length === 2 ? args : args[0] instanceof Obj ? [args[0].f.first, args[0].f.second] : args[0] instanceof ArrObj ? [args[0].data[0], args[0].data[1]] : [args[0], undefined];
        const nk = keyOf(kk);
        const fresh = !m.m.has(nk);
        if (fresh) m.m.set(nk, [kk, this.coerce(vv, m.valType)]);
        this.mutation(n, c, name, [kk, vv]);
        return fresh;
      }
      case "putIfAbsent": { if (!m.m.has(key)) { m.m.set(key, [k, args[1]]); this.mutation(n, c, name, args); return null; } return m.m.get(key)![1]; }
      case "merge": {
        const fn = args[2];
        const nv = m.m.has(key) ? this.callCallable(fn, [m.m.get(key)![1], args[1]]) : args[1];
        m.m.set(key, [k, nv]);
        this.mutation(n, c, name, args.slice(0, 2));
        return nv;
      }
      case "computeIfAbsent": {
        if (!m.m.has(key)) { m.m.set(key, [k, this.callCallable(args[1], [k])]); this.mutation(n, c, name, [k]); }
        return m.m.get(key)![1];
      }
      case "size": return m.m.size;
      case "empty": case "isEmpty": return m.m.size === 0;
      case "clear": m.m.clear(); this.mutation(n, c, name, []); return undefined;
      case "find": return new AssocIter(m, m.m.has(key) ? k : END);
      case "end": return new AssocIter(m, END);
      case "begin": { const es = this.sortedEntries(m); return new AssocIter(m, es.length ? es[0][0] : END); }
      case "keySet": { const s = new SetObj(m.sorted ? "TreeSet" : "LinkedHashSet", m.keyType, m.sorted); for (const [kk, [orig]] of m.m) s.m.set(kk, orig); return s; }
      case "values": return new ArrObj(m.valType, this.sortedEntries(m).map((e) => e[1]), "ArrayList");
      case "entrySet": return new ArrObj(T("Entry", [m.keyType, m.valType]), this.sortedEntries(m).map(([kk, vv]) => { const e = new Obj(null, "Entry", { key: kk, value: vv }, { key: m.keyType, value: m.valType }); (e as any).map = m; return e; }), "ArrayList");
      case "firstKey": return this.sortedEntries(m)[0]?.[0] ?? this.raise("NoSuchElementException", "");
      case "lastKey": { const es = this.sortedEntries(m); return es.length ? es[es.length - 1][0] : this.raise("NoSuchElementException", ""); }
      case "forEach": for (const [kk, vv] of this.sortedEntries(m)) this.callCallable(args[0], [kk, vv]); return undefined;
    }
    void rs;
    this.unsupported(`Map method ${name}()`, n.line);
  }

  /** Keys of a map/set in iteration order. */
  private iterKeys(c: MapObj | SetObj): any[] {
    return c instanceof MapObj ? this.sortedEntries(c).map((e) => e[0]) : [...c.m.values()].sort(c.sorted ? compareValues : () => 0);
  }

  private stepIter(it: AssocIter, d: number, what: string): AssocIter {
    const keys = this.iterKeys(it.coll);
    const i = it.key === END ? keys.length : keys.findIndex((k) => keyOf(k) === keyOf(it.key));
    if (i < 0) this.crash(`${what} points at an element that was erased`);
    const j = i + d;
    if (j > keys.length || j < 0) this.crash(`${what} was moved past ${d > 0 ? "end()" : "begin()"}`);
    return new AssocIter(it.coll, j === keys.length ? END : keys[j]);
  }

  private sortedEntries(m: MapObj): [any, any][] {
    const es = [...m.m.values()];
    if (m.sorted) es.sort((a, b) => compareValues(a[0], b[0]));
    return es;
  }

  private setMethod(s: SetObj, name: string, args: any[], n: Node, c: Node, rs: string): any {
    const v = args.length ? this.coerce(args[0], s.elemType) : undefined;
    const key = keyOf(v);
    switch (name) {
      case "add": case "insert": case "emplace": { const fresh = !s.m.has(key); s.m.set(key, v); this.mutation(n, c, name, args); return fresh; }
      case "contains": return s.m.has(key);
      case "count": return s.m.has(key) ? 1 : 0;
      case "remove": case "erase": { const had = s.m.delete(args[0] instanceof AssocIter ? keyOf(args[0].key) : key); this.mutation(n, c, name, args); return this.isJava ? had : had ? 1 : 0; }
      case "size": return s.m.size;
      case "empty": case "isEmpty": return s.m.size === 0;
      case "clear": s.m.clear(); this.mutation(n, c, name, []); return undefined;
      case "find": return new AssocIter(s, s.m.has(key) ? v : END);
      case "end": return new AssocIter(s, END);
      case "begin": { const ks = this.iterKeys(s); return new AssocIter(s, ks.length ? ks[0] : END); }
      case "lower_bound": case "upper_bound": { const ks = this.iterKeys(s); const k = ks.find((x) => (name === "lower_bound" ? compareValues(x, v) >= 0 : compareValues(x, v) > 0)); return new AssocIter(s, k === undefined ? END : k); }
      case "first": case "pollFirst": { const items = [...s.m.values()].sort(compareValues); if (!items.length) return null; if (name === "pollFirst") { s.m.delete(keyOf(items[0])); this.mutation(n, c, name, []); } return items[0]; }
      case "last": case "pollLast": { const items = [...s.m.values()].sort(compareValues); if (!items.length) return null; const x = items[items.length - 1]; if (name === "pollLast") { s.m.delete(keyOf(x)); this.mutation(n, c, name, []); } return x; }
      case "addAll": { const src = args[0]; for (const x of src instanceof ArrObj ? src.data : [...(src as SetObj).m.values()]) s.m.set(keyOf(x), x); this.mutation(n, c, name, []); return true; }
      case "forEach": for (const x of [...s.m.values()]) this.callCallable(args[0], [x]); return undefined;
    }
    void rs;
    this.unsupported(`Set method ${name}()`, n.line);
  }

  private javaPrint(name: string, n: Node, scope: Scope): any {
    const args = n.args.map((a: Node) => this.eval(a, scope));
    let text: string;
    if (name === "println" || name === "print") {
      text = args.length ? this.str(args[0], this.typeOf(n.args[0], scope)) : "";
      if (args[0] instanceof ArrObj && args[0].elemType.name === "char" && args[0].cls === "array") text = String.fromCharCode(...args[0].data);
      if (name === "println") text += "\n";
    } else if (name === "printf" || name === "format") {
      text = formatPrintf(this.toJS(args[0]), args.slice(1), (v) => this.str(v, UNKNOWN));
    } else this.unsupported(`System.out.${name}`);
    this.out(text);
    this.at(n.line);
    this.record("output", `System.out.${name} → ${JSON.stringify(text.replace(/\n$/, ""))}`);
    return undefined;
  }

  private rand(): number {
    this.randState = (this.randState * 1103515245 + 12345) & 0x7fffffff;
    return this.randState / 0x80000000;
  }

  /** Global library functions: printf, malloc, sort, max, … */
  private callBuiltin(name: string, n: Node, scope: Scope): any {
    const evalArgs = () => n.args.map((a: Node) => this.eval(a, scope));
    const line = n.line;
    switch (name) {
      case "printf": {
        const args = evalArgs();
        const text = formatPrintf(this.toJS(args[0]), args.slice(1), (v, conv) => (conv === "p" ? this.str(v, UNKNOWN) : this.toJS(v)));
        this.out(text);
        this.at(line);
        this.record("output", `printf → ${JSON.stringify(text.replace(/\n$/, ""))}`);
        return text.length;
      }
      case "puts": { const args = evalArgs(); const t = this.toJS(args[0]) + "\n"; this.out(t); this.record("output", `puts → ${JSON.stringify(t.trim())}`); return 1; }
      case "putchar": { const args = evalArgs(); this.out(String.fromCharCode(args[0])); this.record("output", `putchar → '${String.fromCharCode(args[0])}'`); return args[0]; }
      case "scanf": return this.scanf(n, scope);
      case "getchar": { if (this.stdinPos >= this.stdin.length) return -1; return this.stdin.charCodeAt(this.stdinPos++); }
      case "getline": {
        const target = this.lref(n.args[1], scope);
        const l = this.readLine();
        const stream = this.cinStream ?? (this.cinStream = new Stream("cin"));
        if (l === null) stream.fail = true;
        else target.set(l);
        this.at(line);
        this.record("assign", `getline → ${this.src(n.args[1])} = ${JSON.stringify(l ?? "")}`);
        return stream;
      }
      case "malloc": case "calloc": {
        const args = evalArgs();
        const size = name === "calloc" ? args[0] * args[1] : args[0];
        if (size < 0 || size > 8e6) this.crash(`${name}(${size}) — size is negative or too large`);
        const block = new HeapBlock(size, "untyped", line);
        if (name === "calloc") (block as any).zero = true;
        this.heap.push(block);
        this.at(line);
        this.record("alloc", `${name}(${size}) → heap#${block.id} (${size} bytes)`);
        return new Ptr(block, 0);
      }
      case "realloc": {
        const [p, size] = evalArgs();
        if (p === null) return this.callBuiltin("malloc", { ...n, args: [n.args[1]] }, scope);
        const old: ArrObj = (p as Ptr).base as ArrObj;
        const block = new HeapBlock(size, old.heap?.typeName ?? "untyped", line);
        const et = old.elemType;
        const nn = Math.max(1, Math.floor(size / (this.sizeOf(et) || 1)));
        const arr = new ArrObj(et, Array.from({ length: nn }, (_, i) => (i < old.data.length ? old.data[i] : UNINIT)));
        arr.heap = block;
        arr.label = `heap#${block.id}`;
        block.obj = arr;
        block.typeName = `${typeToString(et)}[${nn}]`;
        if (old.heap) old.heap.freed = true;
        this.heap.push(block);
        this.record("alloc", `realloc → heap#${block.id} (${size} bytes)`);
        return new Ptr(arr, 0);
      }
      case "free": { const [p] = evalArgs(); this.freeBlock(p, this.src(n.args[0]), "free"); return undefined; }
      case "strlen": return this.toJS(evalArgs()[0]).length;
      case "strcmp": { const [a, b] = evalArgs().map((x: any) => this.toJS(x)); return a < b ? -1 : a > b ? 1 : 0; }
      case "strncmp": { const [a, b, k] = evalArgs(); const x = this.toJS(a).slice(0, k), y = this.toJS(b).slice(0, k); return x < y ? -1 : x > y ? 1 : 0; }
      case "strcpy": case "strcat": case "strncpy": {
        const [dst, src, k] = evalArgs();
        const target: ArrObj = dst instanceof Ptr ? (dst.base as ArrObj) : dst;
        const off = dst instanceof Ptr ? dst.index : 0;
        let s = this.toJS(src);
        if (name === "strncpy") s = s.slice(0, k);
        const start = name === "strcat" ? off + this.charsToString(target, off).length : off;
        if (start + s.length + 1 > target.data.length) this.crash(`Buffer overflow: ${name} writes ${s.length + 1} bytes into ${this.src(n.args[0])} which has room for ${target.data.length - start}`);
        for (let i = 0; i < s.length; i++) target.data[start + i] = s.charCodeAt(i);
        target.data[start + s.length] = 0;
        this.at(line);
        this.record("assign", `${name}(${this.src(n.args[0])}, ${JSON.stringify(s)})`);
        return dst;
      }
      case "memset": {
        const [dst, val, size] = evalArgs();
        const target: ArrObj = dst instanceof Ptr ? (dst.base as ArrObj) : dst;
        const count = Math.min(target.data.length, Math.ceil(size / (this.sizeOf(target.elemType) || 1)));
        for (let i = 0; i < count; i++) target.data[i] = val === -1 ? -1 : val === 0 ? 0 : val;
        this.record("assign", `memset(${this.src(n.args[0])}, ${val})`);
        return dst;
      }
      case "abs": case "labs": case "llabs": case "fabs": return Math.abs(evalArgs()[0]);
      case "sqrt": case "cbrt": case "floor": case "ceil": case "round": case "trunc": case "log": case "log2": case "log10": case "exp": case "sin": case "cos": case "tan": case "asin": case "acos": case "atan":
        return (Math as any)[name](evalArgs()[0]);
      case "pow": case "atan2": case "hypot": { const [a, b] = evalArgs(); return (Math as any)[name](a, b); }
      case "fmax": case "fmin": { const [a, b] = evalArgs(); return name === "fmax" ? Math.max(a, b) : Math.min(a, b); }
      case "fmod": { const [a, b] = evalArgs(); return a % b; }
      case "max": case "min": {
        const args = evalArgs();
        const list = args.length === 1 && args[0] instanceof ArrObj ? args[0].data : args.length === 3 && (args[2] instanceof Lambda || args[2] instanceof NativeRef) ? args.slice(0, 2) : args;
        return list.reduce((a: any, b: any) => (name === "max" ? (compareValues(b, a) > 0 ? b : a) : compareValues(b, a) < 0 ? b : a));
      }
      case "swap": {
        const a = this.lref(n.args[0], scope);
        const b = this.lref(n.args[1], scope);
        const t = a.get();
        a.set(b.get());
        b.set(t);
        this.at(line);
        this.record("assign", `swap(${this.src(n.args[0])}, ${this.src(n.args[1])})`);
        return undefined;
      }
      case "sort": case "stable_sort": case "reverse": case "fill": case "iota": case "random_shuffle": case "shuffle": {
        const args = evalArgs();
        const [first, last] = args;
        if (!(first instanceof Ptr) || !(last instanceof Ptr) || !(first.base instanceof ArrObj)) this.crash(`${name}() expects iterators/pointers like v.begin(), v.end() or arr, arr + n`);
        const arr = first.base as ArrObj;
        const lo = first.index, hi = last.index;
        if (lo < 0 || hi > arr.data.length || lo > hi) this.crash(`${name}() range [${lo}, ${hi}) is outside the array (size ${arr.data.length})`);
        const part = arr.data.slice(lo, hi);
        if (name === "sort" || name === "stable_sort") {
          const cmp = args[2];
          part.sort(cmp ? (x, y) => (this.truthy(this.callCallable(cmp, [x, y])) ? -1 : this.truthy(this.callCallable(cmp, [y, x])) ? 1 : 0) : compareValues);
        } else if (name === "reverse") part.reverse();
        else if (name === "fill") part.fill(args[2]);
        else if (name === "iota") part.forEach((_, i) => (part[i] = args[2] + i));
        else for (let i = part.length - 1; i > 0; i--) { const j = Math.floor(this.rand() * (i + 1)); [part[i], part[j]] = [part[j], part[i]]; }
        arr.data.splice(lo, part.length, ...part);
        this.at(line);
        this.record("update", `${name}(${n.args.map((a: Node) => this.src(a)).join(", ")})`);
        return undefined;
      }
      case "accumulate": { const [f, l, init] = evalArgs(); return (f.base as ArrObj).data.slice(f.index, l.index).reduce((s: number, x: number) => s + x, init); }
      case "count": { const [f, l, x] = evalArgs(); return (f.base as ArrObj).data.slice(f.index, l.index).filter((y: any) => this.equals(y, x)).length; }
      case "max_element": case "min_element": {
        const [f, l] = evalArgs();
        const d = (f.base as ArrObj).data;
        if (f.index >= l.index) return l;
        let best = f.index;
        for (let i = f.index + 1; i < l.index; i++) if (name === "max_element" ? compareValues(d[i], d[best]) > 0 : compareValues(d[i], d[best]) < 0) best = i;
        return new Ptr(f.base, best);
      }
      case "find": { const [f, l, x] = evalArgs(); const d = (f.base as ArrObj).data; for (let i = f.index; i < l.index; i++) if (this.equals(d[i], x)) return new Ptr(f.base, i); return l; }
      case "lower_bound": case "upper_bound": case "binary_search": {
        const [f, l, x] = evalArgs();
        const d = (f.base as ArrObj).data;
        let lo = f.index, hi = l.index;
        while (lo < hi) { const mid = (lo + hi) >> 1; const cmp = compareValues(d[mid], x); if (name === "upper_bound" ? cmp <= 0 : cmp < 0) lo = mid + 1; else hi = mid; }
        if (name === "binary_search") return lo < l.index && compareValues(d[lo], x) === 0;
        return new Ptr(f.base, lo);
      }
      case "to_string": { const [v] = evalArgs(); const t = this.typeOf(n.args[0], scope); return isFloating(t) ? v.toFixed(6) : String(v); }
      case "stoi": case "stol": case "stoll": case "atoi": case "atol": {
        const s = this.toJS(evalArgs()[0]);
        const v = parseInt(s, 10);
        if (Number.isNaN(v) && name.startsWith("sto")) this.raise("invalid_argument", name);
        return Number.isNaN(v) ? 0 : v;
      }
      case "stod": case "stof": case "atof": return parseFloat(this.toJS(evalArgs()[0])) || 0;
      case "isdigit": case "isalpha": case "isalnum": case "isspace": case "isupper": case "islower": case "ispunct": {
        const ch = String.fromCharCode(evalArgs()[0]);
        const re: Record<string, RegExp> = { isdigit: /[0-9]/, isalpha: /[A-Za-z]/, isalnum: /[A-Za-z0-9]/, isspace: /\s/, isupper: /[A-Z]/, islower: /[a-z]/, ispunct: /[!-/:-@[-`{-~]/ };
        const r = re[name].test(ch);
        return this.isC ? (r ? 1 : 0) : r;
      }
      case "toupper": return String.fromCharCode(evalArgs()[0]).toUpperCase().charCodeAt(0);
      case "tolower": return String.fromCharCode(evalArgs()[0]).toLowerCase().charCodeAt(0);
      case "rand": return Math.floor(this.rand() * 2147483647);
      case "srand": { this.randState = Number(evalArgs()[0]) || 1; return undefined; }
      case "time": return 0;
      case "exit": throw new ExitSignal(evalArgs()[0] ?? 0);
      case "assert": { const [v] = evalArgs(); if (!this.truthy(v)) this.crash(`Assertion failed: ${this.src(n.args[0])}`); return undefined; }
      case "make_pair": { const [a, b] = evalArgs(); return new Obj(null, "pair", { first: a, second: b }, { first: this.typeOf(n.args[0], scope), second: this.typeOf(n.args[1], scope) }); }
      case "gcd": case "__gcd": { let [a, b] = evalArgs().map((x: number) => Math.abs(x)); while (b) [a, b] = [b, a % b]; return a; }
      case "setprecision": return new NativeRef(`setprecision:${evalArgs()[0]}`);
      case "setw": return new NativeRef(`setw:${evalArgs()[0]}`);
      case "greater": case "less": return new NativeRef(name);
    }
    if (/(_error|exception|Exception|^out_of_range|^invalid_argument|^bad_alloc)$/.test(name)) {
      const args = evalArgs();
      return this.makeException(name, args.length ? this.toJS(args[0]) : null);
    }
    this.crash(`'${name}' was not declared — unknown function (or a library function the visualizer does not provide yet)`);
  }

  private scanf(n: Node, scope: Scope): number {
    const fmt = this.toJS(this.eval(n.args[0], scope));
    const specs = [...fmt.matchAll(/%(\d*)(l{0,2}|h{0,2})([dicsfu])/g)];
    let count = 0;
    for (let i = 0; i < specs.length; i++) {
      const argNode = n.args[i + 1];
      if (!argNode) break;
      const conv = specs[i][3];
      const p = this.eval(argNode, scope);
      if (conv === "s") {
        const tok = this.readToken();
        if (tok === null) return count || -1;
        const arr: ArrObj = p instanceof Ptr ? (p.base as ArrObj) : p;
        if (tok.length + 1 > arr.data.length) this.crash(`Buffer overflow: scanf("%s") read ${tok.length + 1} chars into a ${arr.data.length}-char buffer`);
        for (let j = 0; j < tok.length; j++) arr.data[j] = tok.charCodeAt(j);
        arr.data[tok.length] = 0;
        count++;
        continue;
      }
      if (!(p instanceof Ptr)) this.crash(`scanf needs the address of a variable — did you forget '&' before ${this.src(argNode)}?`);
      const slot = this.derefSlot(p, this.src(argNode));
      const ty = conv === "c" ? CHAR : conv === "f" ? DOUBLE : INT;
      if (!this.readInto(slot, ty, this.src(argNode))) return count || -1;
      count++;
    }
    this.at(n.line);
    this.record("assign", `scanf → ${n.args.slice(1).map((a: Node) => this.src(a)).join(", ")}`);
    return count;
  }

  private callStatic(cn: string, name: string, n: Node, scope: Scope): any {
    const args = () => n.args.map((a: Node) => this.eval(a, scope));
    switch (cn) {
      case "Math": {
        const a = args();
        switch (name) {
          case "max": case "min": return name === "max" ? Math.max(a[0], a[1]) : Math.min(a[0], a[1]);
          case "abs": return Math.abs(a[0]);
          case "pow": return Math.pow(a[0], a[1]);
          case "sqrt": case "cbrt": case "floor": case "ceil": case "log": case "log10": case "exp": case "sin": case "cos": case "tan": case "atan": case "signum": case "hypot": case "atan2":
            return name === "signum" ? Math.sign(a[0]) : (Math as any)[name](...a);
          case "round": return Math.round(a[0]);
          case "random": return this.rand();
          case "floorDiv": return Math.floor(a[0] / a[1]);
          case "floorMod": return ((a[0] % a[1]) + a[1]) % a[1];
          case "toRadians": return (a[0] * Math.PI) / 180;
        }
        break;
      }
      case "Integer": case "Long": case "Double": case "Float": case "Short": {
        const a = args();
        switch (name) {
          case "parseInt": case "parseLong": case "valueOf": {
            if (cn === "Double" || cn === "Float") return parseFloat(this.toJS(a[0]));
            const v = typeof a[0] === "number" ? a[0] : parseInt(this.toJS(a[0]), a[1] ?? 10);
            if (Number.isNaN(v) || (typeof a[0] === "string" && !/^[-+]?\w+$/.test(a[0].trim()))) this.raise("NumberFormatException", `For input string: "${a[0]}"`);
            return v;
          }
          case "parseDouble": return parseFloat(this.toJS(a[0]));
          case "toString": return a.length > 1 ? Number(a[0]).toString(a[1]) : this.str(a[0], cn === "Double" ? DOUBLE : INT);
          case "toBinaryString": return (a[0] >>> 0).toString(2);
          case "toHexString": return (a[0] >>> 0).toString(16);
          case "max": return Math.max(a[0], a[1]);
          case "min": return Math.min(a[0], a[1]);
          case "sum": return a[0] + a[1];
          case "compare": return a[0] < a[1] ? -1 : a[0] > a[1] ? 1 : 0;
          case "bitCount": { let x = a[0] >>> 0, c = 0; while (x) { c += x & 1; x >>>= 1; } return c; }
          case "isNaN": return Number.isNaN(a[0]);
        }
        break;
      }
      case "Character": {
        const a = args();
        const ch = String.fromCharCode(a[0]);
        switch (name) {
          case "isDigit": return /[0-9]/.test(ch);
          case "isLetter": case "isAlphabetic": return /\p{L}/u.test(ch);
          case "isLetterOrDigit": return /[\p{L}0-9]/u.test(ch);
          case "isUpperCase": return /\p{Lu}/u.test(ch);
          case "isLowerCase": return /\p{Ll}/u.test(ch);
          case "isWhitespace": case "isSpaceChar": return /\s/.test(ch);
          case "toUpperCase": return ch.toUpperCase().charCodeAt(0);
          case "toLowerCase": return ch.toLowerCase().charCodeAt(0);
          case "getNumericValue": return /[0-9]/.test(ch) ? a[0] - 48 : /[a-z]/i.test(ch) ? ch.toLowerCase().charCodeAt(0) - 87 : -1;
          case "toString": case "valueOf": return ch;
        }
        break;
      }
      case "String": {
        const a = args();
        switch (name) {
          case "valueOf": case "copyValueOf":
            if (a[0] instanceof ArrObj) return String.fromCharCode(...a[0].data);
            return this.str(a[0], this.typeOf(n.args[0], scope));
          case "format": return formatPrintf(this.toJS(a[0]), a.slice(1), (v) => this.str(v, UNKNOWN));
          case "join": { const items = a[1] instanceof ArrObj ? a[1].data : a.slice(1); return items.map((x: any) => this.toJS(x)).join(this.toJS(a[0])); }
        }
        break;
      }
      case "Arrays": {
        const a = args();
        const arr = a[0] as ArrObj;
        switch (name) {
          case "sort": {
            if (arr === null) this.nullDeref("Arrays.sort(null)");
            const lo = typeof a[1] === "number" ? a[1] : 0;
            const hi = typeof a[2] === "number" ? a[2] : arr.data.length;
            const cmp = a.find((x: any) => x instanceof Lambda || x instanceof NativeRef);
            const part = arr.data.slice(lo, hi).sort(cmp ? (x, y) => Number(this.callCallable(cmp, [x, y])) : compareValues);
            arr.data.splice(lo, part.length, ...part);
            this.at(n.line);
            this.record("update", `Arrays.sort(${this.src(n.args[0])})`);
            return undefined;
          }
          case "fill": {
            if (a.length === 4) for (let i = a[1]; i < a[2]; i++) arr.data[i] = a[3];
            else arr.data.fill(this.coerce(a[1], arr.elemType));
            this.at(n.line);
            this.record("update", `Arrays.fill(${this.src(n.args[0])}, …)`);
            return undefined;
          }
          case "toString": return arr === null ? "null" : `[${arr.data.map((x) => this.str(x, arr.elemType)).join(", ")}]`;
          case "deepToString": { const f = (x: any): string => (x instanceof ArrObj ? `[${x.data.map(f).join(", ")}]` : this.str(x, arr.elemType)); return f(arr); }
          case "asList": return new ArrObj(this.typeOf(n.args[0], scope), a.length === 1 && arr instanceof ArrObj ? [...arr.data] : a, "ArrayList");
          case "copyOf": return new ArrObj(arr.elemType, Array.from({ length: a[1] }, (_, i) => (i < arr.data.length ? arr.data[i] : this.defaultValue(arr.elemType, true))));
          case "copyOfRange": return new ArrObj(arr.elemType, arr.data.slice(a[1], a[2]));
          case "equals": return a[0].data.length === a[1].data.length && a[0].data.every((x: any, i: number) => this.equals(x, a[1].data[i]));
          case "stream": return new ArrObj(arr.elemType, a.length === 3 ? arr.data.slice(a[1], a[2]) : [...arr.data], "Stream");
        }
        break;
      }
      case "Collections": {
        const a = args();
        const list = a[0] as ArrObj;
        switch (name) {
          case "sort": {
            const cmp = a[1];
            list.data.sort(cmp ? (x, y) => Number(this.callCallable(cmp, [x, y])) : compareValues);
            this.at(n.line);
            this.record("update", `Collections.sort(${this.src(n.args[0])})`);
            return undefined;
          }
          case "reverse": list.data.reverse(); this.record("update", `Collections.reverse(${this.src(n.args[0])})`); return undefined;
          case "max": return [...list.data].sort(compareValues).pop();
          case "min": return [...list.data].sort(compareValues)[0];
          case "swap": { const t = list.data[a[1]]; list.data[a[1]] = list.data[a[2]]; list.data[a[2]] = t; this.record("update", `Collections.swap(…)`); return undefined; }
          case "reverseOrder": return new NativeRef("reverseOrder");
          case "emptyList": return new ArrObj(UNKNOWN, [], "ArrayList");
          case "unmodifiableList": return list;
          case "frequency": return list.data.filter((x) => this.equals(x, a[1])).length;
        }
        break;
      }
      case "List": case "Set":
        if (name === "of") {
          const a = args();
          const et = n.args.length ? this.typeOf(n.args[0], scope) : UNKNOWN;
          return cn === "List" ? new ArrObj(et, a, "ArrayList") : this.fillSet(new SetObj("Set", et, false), [new ArrObj(et, a)]);
        }
        break;
      case "Objects":
        if (name === "equals") { const a = args(); return this.equals(a[0], a[1]); }
        if (name === "hash") return 0;
        break;
      case "System":
        if (name === "exit") throw new ExitSignal(args()[0]);
        if (name === "currentTimeMillis" || name === "nanoTime") return 0;
        break;
      case "Comparator":
        if (name === "reverseOrder") return new NativeRef("reverseOrder");
        if (name === "naturalOrder") return new NativeRef("naturalOrder");
        if (name === "comparing" || name === "comparingInt" || name === "comparingDouble" || name === "comparingLong") {
          const [key, cmp] = args();
          return this.nativeFn(`comparing`, (a, b) => (cmp ? Number(this.callCallable(cmp, [this.callCallable(key, [a]), this.callCallable(key, [b])])) : compareValues(this.callCallable(key, [a]), this.callCallable(key, [b]))));
        }
        break;
      case "IntStream": case "LongStream": {
        const a = args();
        if (name === "range") return new ArrObj(INT, Array.from({ length: Math.max(0, a[1] - a[0]) }, (_, i) => a[0] + i), "Stream");
        if (name === "rangeClosed") return new ArrObj(INT, Array.from({ length: Math.max(0, a[1] - a[0] + 1) }, (_, i) => a[0] + i), "Stream");
        if (name === "of") return new ArrObj(INT, a.length === 1 && a[0] instanceof ArrObj ? [...a[0].data] : a, "Stream");
        break;
      }
      case "Stream":
        if (name === "of") { const a = args(); return new ArrObj(this.guessType(a[0]), a, "Stream"); }
        break;
      case "Collectors": {
        const a = args();
        if (name === "toList" || name === "toSet" || name === "toCollection") return new NativeRef(`collect:${name}`);
        if (name === "joining") { const r = new NativeRef("collect:joining"); (r as any).sep = a[0] ?? ""; (r as any).pre = a[1] ?? ""; (r as any).post = a[2] ?? ""; return r; }
        if (name === "counting" || name === "summingInt" || name === "groupingBy") this.unsupported(`Collectors.${name}`);
        break;
      }
    }
    return NOT_HANDLED;
  }
}

const NOT_HANDLED = Symbol("not-handled");
void newId;
void ({} as ClassDecl);
