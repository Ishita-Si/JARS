import type { ClassDecl, FuncDecl, Node, TypeRef } from "./parser";

/*
 * Runtime value model for the C / C++ / Java interpreter.
 *
 *   int/char/long/double  → JS number (static types decide int division, char printing)
 *   bool                  → JS boolean
 *   std::string / String  → JS string
 *   arrays, vector, ArrayList, stack, queue, deque, LinkedList → ArrObj
 *   map / HashMap / TreeMap → MapObj, set / HashSet → SetObj, priority_queue → PQObj
 *   struct / class instances → Obj  (value semantics in C/C++, reference in Java)
 *   pointers / iterators  → Ptr { base, index } ; null pointer / Java null → null
 *   heap allocations       → HeapBlock (malloc/new) — tracked for leaks, use-after-free, double free
 */

let nextId = 1;
export const resetIds = () => {
  nextId = 1;
};
export const newId = () => nextId++;

export const T = (name: string, args: TypeRef[] = [], ptr = 0, dims: (Node | null)[] = []): TypeRef => ({ name, args, ptr, ref: false, dims });
export const INT = T("int");
export const LONG = T("long");
export const DOUBLE = T("double");
export const CHAR = T("char");
export const BOOL = T("bool");
export const STRING = T("string");
export const VOID = T("void");
export const UNKNOWN = T("?");

export const INTEGRAL = new Set(["int", "long", "short", "char", "byte", "Integer", "Long", "Short", "Byte", "Character", "size_t"]);
export const FLOATING = new Set(["double", "float", "Double", "Float"]);
export const STRINGY = new Set(["string", "String"]);

export const isIntegral = (t: TypeRef) => t.ptr === 0 && t.dims.length === 0 && INTEGRAL.has(t.name);
export const isFloating = (t: TypeRef) => t.ptr === 0 && t.dims.length === 0 && FLOATING.has(t.name);
export const isCharType = (t: TypeRef) => t.ptr === 0 && t.dims.length === 0 && (t.name === "char" || t.name === "Character");
export const isStringType = (t: TypeRef) => t.ptr === 0 && t.dims.length === 0 && STRINGY.has(t.name);
export const isBoolType = (t: TypeRef) => t.ptr === 0 && t.dims.length === 0 && (t.name === "bool" || t.name === "boolean" || t.name === "Boolean");

export function typeToString(t: TypeRef): string {
  let s = t.name;
  if (t.args.length) s += `<${t.args.map(typeToString).join(", ")}>`;
  s += "*".repeat(t.ptr);
  for (const d of t.dims) s += d && d.k === "Num" ? `[${d.value}]` : "[]";
  if (t.ref) s += "&";
  return s;
}

export const elemTypeOf = (t: TypeRef): TypeRef => {
  if (t.dims.length > 0) return { ...t, dims: t.dims.slice(1), ref: false };
  if (t.ptr > 0) return { ...t, ptr: t.ptr - 1, ref: false };
  if (STRINGY.has(t.name)) return CHAR;
  if (t.args.length > 0) return t.args[t.args.length === 2 && /map|Map/.test(t.name) ? 1 : 0];
  return UNKNOWN;
};

// ------------------------------------------------------------------ values

export interface Slot {
  get(): any;
  set(v: any): void;
  name: string;
  init: boolean;
}

export class VarSlot implements Slot {
  init: boolean;
  constructor(public v: any, public name: string, init = true) {
    this.init = init;
  }
  get() {
    return this.v;
  }
  set(v: any) {
    this.v = v;
    this.init = true;
  }
}

export class HeapBlock {
  id = newId();
  freed = false;
  obj: ArrObj | Obj | null = null;
  constructor(public size: number, public typeName: string, public line: number | null) {}
}

export class ArrObj {
  readonly kind = "array";
  id = newId();
  heap: HeapBlock | null = null;
  label = "";
  /** Created from a bare `{a, b}` whose target type was not known yet (converted on store). */
  fromBrace = false;
  constructor(public elemType: TypeRef, public data: any[], public cls = "array") {}
}

export class ClassInfo {
  methods = new Map<string, FuncDecl[]>();
  ctors: FuncDecl[] = [];
  statics: Record<string, VarSlot> = {};
  staticTypes: Record<string, TypeRef> = {};
  fields: { name: string; type: TypeRef; init: Node | null; owner: ClassInfo }[] = [];
  constructor(public name: string, public decl: ClassDecl | null, public superCls: ClassInfo | null, public isBuiltinException = false) {}
  isSubclassOf(name: string): boolean {
    for (let c: ClassInfo | null = this; c; c = c.superCls) if (c.name === name || c.interfaces.some((i) => i.isSubclassOf(name))) return true;
    return false;
  }
  /** Implemented interfaces (Java), searched for default methods after the class chain. */
  interfaces: ClassInfo[] = [];
  findMethod(name: string, argc: number): FuncDecl | null {
    for (let c: ClassInfo | null = this; c; c = c.superCls) {
      const ms = c.methods.get(name);
      if (ms) {
        const exact = ms.find((m) => m.params.length === argc && m.body);
        if (exact) return exact;
      }
    }
    for (let c: ClassInfo | null = this; c; c = c.superCls) for (const i of c.interfaces) {
      const m = i.findMethod(name, argc);
      if (m) return m;
    }
    return null;
  }
}

export class Obj {
  readonly kind = "obj";
  id = newId();
  heap: HeapBlock | null = null;
  constructor(public cls: ClassInfo | null, public className: string, public f: Record<string, any>, public types: Record<string, TypeRef>) {}
}

export class MapObj {
  readonly kind = "map";
  id = newId();
  /** normalizedKey → [key, value] */
  m = new Map<any, [any, any]>();
  constructor(public cls: string, public keyType: TypeRef, public valType: TypeRef, public sorted: boolean) {}
}

export class SetObj {
  readonly kind = "set";
  id = newId();
  m = new Map<any, any>();
  constructor(public cls: string, public elemType: TypeRef, public sorted: boolean) {}
}

export class PQObj {
  readonly kind = "pq";
  id = newId();
  data: any[] = [];
  /** cmp(a, b) < 0  ⇔  a should come out before b */
  constructor(public cls: string, public elemType: TypeRef, public cmp: (a: any, b: any) => number) {}
  push(x: any) {
    const d = this.data;
    d.push(x);
    let i = d.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.cmp(d[i], d[p]) < 0) {
        [d[i], d[p]] = [d[p], d[i]];
        i = p;
      } else break;
    }
  }
  pop(): any {
    const d = this.data;
    const top = d[0];
    const last = d.pop();
    if (d.length > 0) {
      d[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < d.length && this.cmp(d[l], d[m]) < 0) m = l;
        if (r < d.length && this.cmp(d[r], d[m]) < 0) m = r;
        if (m === i) break;
        [d[i], d[m]] = [d[m], d[i]];
        i = m;
      }
    }
    return top;
  }
}

export class SB {
  readonly kind = "sb";
  id = newId();
  constructor(public s: string) {}
}

/** Pointer / iterator: into an array (index), at an object, at a variable slot, or at a raw heap block. */
export class Ptr {
  readonly kind = "ptr";
  constructor(public base: ArrObj | Obj | Slot | HeapBlock | string, public index = 0) {}
}

/** Iterator into a map / set (`m.find(k)`, `m.end()`). key === END for end(). */
export const END = Symbol("end");
export class AssocIter {
  readonly kind = "assoc-iter";
  constructor(public coll: MapObj | SetObj, public key: any) {}
}

export class Lambda {
  readonly kind = "lambda";
  constructor(public params: string[], public body: Node, public closure: any, public thisObj: Obj | null) {}
}

export class NativeRef {
  readonly kind = "native";
  constructor(public name: string) {}
}

export const isObjLike = (v: any) => v instanceof Obj;

// ------------------------------------------------------------------ keys / comparison

/** Normalizes a value into a Map key (pairs and strings compare by value). */
export function keyOf(v: any): any {
  if (v instanceof Obj && v.className === "pair") return "\u0001" + JSON.stringify([keyOf(v.f.first), keyOf(v.f.second)]);
  if (v instanceof ArrObj) return "\u0002" + JSON.stringify(v.data.map(keyOf));
  if (v instanceof Obj) return v; // identity (Java objects without equals/hashCode)
  return v;
}

/** Natural ordering used by sort / set / map / priority_queue. */
export function compareValues(a: any, b: any): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  if (a instanceof Obj && b instanceof Obj && a.className === "pair") {
    return compareValues(a.f.first, b.f.first) || compareValues(a.f.second, b.f.second);
  }
  if (a instanceof ArrObj && b instanceof ArrObj) {
    for (let i = 0; i < Math.min(a.data.length, b.data.length); i++) {
      const c = compareValues(a.data[i], b.data[i]);
      if (c) return c;
    }
    return a.data.length - b.data.length;
  }
  return 0;
}

// ------------------------------------------------------------------ number formatting

/** C's %g with the given significant digits (also std::cout's default for doubles). */
export function formatG(v: number, prec = 6, alt = false): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf";
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const p = prec === 0 ? 1 : prec;
  const exp = Math.floor(Math.log10(Math.abs(v)));
  let s: string;
  if (exp < -4 || exp >= p) {
    s = v.toExponential(p - 1);
    let [mant, e] = s.split("e");
    if (!alt && mant.includes(".")) mant = mant.replace(/\.?0+$/, "");
    const en = parseInt(e, 10);
    s = `${mant}e${en < 0 ? "-" : "+"}${String(Math.abs(en)).padStart(2, "0")}`;
  } else {
    s = v.toFixed(Math.max(0, p - 1 - exp));
    if (!alt && s.includes(".")) s = s.replace(/\.?0+$/, "");
  }
  return s;
}

/** Java's Double.toString. */
export function formatJavaDouble(v: number): string {
  if (Number.isNaN(v)) return "NaN";
  if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const a = Math.abs(v);
  if (a >= 1e-3 && a < 1e7) {
    const s = String(v);
    return s.includes(".") || s.includes("e") ? s : s + ".0";
  }
  const [m, e] = v.toExponential().split("e");
  return `${m.includes(".") ? m : m + ".0"}E${parseInt(e, 10)}`;
}

/** printf-style formatting for C/C++ printf and Java printf / String.format. */
export function formatPrintf(fmt: string, args: any[], toStr: (v: any, conv: string) => string): string {
  let ai = 0;
  return fmt.replace(/%([-+ 0#]*)(\*|\d+)?(?:\.(\*|\d+))?(hh|h|ll|l|L|z|j|t)?([diuoxXfFeEgGcspn%b])/g, (_m, flags: string, w: string, pr: string, _len, conv: string) => {
    if (conv === "%") return "%";
    if (conv === "n") return "\n"; // Java %n
    let width = w === "*" ? Number(args[ai++]) : w ? parseInt(w, 10) : 0;
    const prec = pr === "*" ? Number(args[ai++]) : pr !== undefined ? parseInt(pr, 10) : undefined;
    const arg = args[ai++];
    let s: string;
    switch (conv) {
      case "d":
      case "i":
        s = String(Math.trunc(Number(arg)));
        if (flags.includes("+") && Number(arg) >= 0) s = "+" + s;
        break;
      case "u":
        s = String(Math.trunc(Number(arg)) >>> 0);
        break;
      case "o":
        s = (Math.trunc(Number(arg)) >>> 0).toString(8);
        break;
      case "x":
        s = (Math.trunc(Number(arg)) >>> 0).toString(16);
        break;
      case "X":
        s = (Math.trunc(Number(arg)) >>> 0).toString(16).toUpperCase();
        break;
      case "f":
      case "F":
        s = Number(arg).toFixed(prec ?? 6);
        if (flags.includes("+") && Number(arg) >= 0) s = "+" + s;
        break;
      case "e":
      case "E": {
        const t = Number(arg).toExponential(prec ?? 6);
        const [mm, ee] = t.split("e");
        const en = parseInt(ee, 10);
        s = `${mm}e${en < 0 ? "-" : "+"}${String(Math.abs(en)).padStart(2, "0")}`;
        if (conv === "E") s = s.toUpperCase();
        break;
      }
      case "g":
      case "G":
        s = formatG(Number(arg), prec ?? 6, flags.includes("#"));
        if (conv === "G") s = s.toUpperCase();
        break;
      case "c":
        s = typeof arg === "number" ? String.fromCharCode(arg) : String(arg);
        break;
      case "b":
        s = String(Boolean(arg));
        break;
      case "p":
        s = toStr(arg, "p");
        break;
      default:
        s = toStr(arg, "s");
        if (prec !== undefined) s = s.slice(0, prec);
    }
    if (width && s.length < width) {
      if (flags.includes("-")) s = s.padEnd(width);
      else if (flags.includes("0") && /[diuoxXfFeEgG]/.test(conv)) {
        const neg = s.startsWith("-") || s.startsWith("+");
        s = neg ? s[0] + s.slice(1).padStart(width - 1, "0") : s.padStart(width, "0");
      } else s = s.padStart(width);
    }
    width = 0;
    return s;
  });
}
