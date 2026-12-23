import type { DisplayValue, TraceStep } from "@/lib/trace/types";
import { fieldsOf, isFunctionMarker, isMapDisplay, isObjectDisplay, isPtrDisplay, isRecord, isRefDisplay, isSetDisplay, kindOf } from "@/lib/trace/display";

/**
 * Shape-based structure detection over a step's scope.
 *
 * Nothing here knows about specific algorithms: a value is classified by its
 * shape (fields named next / left+right / children, arrays of arrays, maps of
 * lists …) and, when the language provides it, its declared type (stack<int>,
 * PriorityQueue, deque). Canvases render whatever is detected.
 */

export type StructKind =
  | "linked-list"
  | "tree"
  | "nary-tree"
  | "graph"
  | "grid"
  | "heap"
  | "stack"
  | "queue"
  | "union-find"
  | "segment-tree"
  | "fenwick"
  | "array"
  | "string"
  | "hashmap"
  | "set"
  | "object";

export interface Pointer {
  name: string;
  /** node __id for node structures, or index for arrays/strings */
  target: number;
}

export interface Structure {
  key: string;
  name: string;
  kind: StructKind;
  value: DisplayValue;
  typeName?: string;
  pointers: Pointer[];
  /** kind-specific extras (e.g. rank array for union-find, weighted for graphs) */
  meta: Record<string, unknown>;
}

const VALUE_FIELDS = ["val", "value", "data", "key", "item", "info", "elem", "element", "v", "num", "label", "name", "id"];
const INDEX_NAME = /^(i|j|k|l|r|m|n?lo|n?hi|low|high|mid|left|right|start|end|begin|slow|fast|p|q|p1|p2|ptr|idx|index|top|front|rear|tail|head|cur|curr|pos|w|lft|rgt|a|b|x|y)\d*$|(idx|index|ptr|pos)$/i;

export const valueField = (o: Record<string, DisplayValue>): string | null => {
  for (const f of VALUE_FIELDS) if (f in o) return f;
  const prim = fieldsOf(o).find(([, v]) => v === null || typeof v !== "object");
  return prim ? prim[0] : null;
};

export function nodeLabel(o: Record<string, DisplayValue>): string {
  const f = valueField(o);
  if (!f) return o.__class ? String(o.__class) : "•";
  const v = o[f];
  return v === null ? "null" : typeof v === "object" ? "…" : String(v);
}

const isPrim = (v: unknown) => v === null || v === undefined || typeof v === "number" || typeof v === "string" || typeof v === "boolean" || kindOf(v) === "uninit";

export function isListNode(v: unknown): v is Record<string, DisplayValue> {
  if (!isObjectDisplay(v)) return false;
  return "next" in v && !("left" in v) && !("right" in v) && !("children" in v);
}

export function isTreeNode(v: unknown): v is Record<string, DisplayValue> {
  if (!isObjectDisplay(v)) return false;
  return ("left" in v || "right" in v) && !("next" in v && !("left" in v && "right" in v));
}

export function isNaryNode(v: unknown): v is Record<string, DisplayValue> {
  if (!isObjectDisplay(v)) return false;
  const c = v.children ?? v.child ?? v.kids ?? v.next_nodes;
  return c !== undefined && (Array.isArray(c) || isMapDisplay(c) || isObjectDisplay(c));
}

/** entries of a map display or plain object (JS objects used as dictionaries) */
export function keyedEntries(v: unknown): [DisplayValue, DisplayValue][] | null {
  if (isMapDisplay(v)) return v.entries;
  if (isObjectDisplay(v) && !v.__class) return fieldsOf(v);
  return null;
}

/** Children of an n-ary / trie node as [edgeLabel, child] pairs. */
export function naryChildren(v: Record<string, DisplayValue>): [string, DisplayValue][] {
  const c = v.children ?? v.child ?? v.kids ?? v.next_nodes;
  if (Array.isArray(c)) {
    const out: [string, DisplayValue][] = [];
    c.forEach((x, i) => {
      if (x !== null && x !== undefined && isRecord(x)) out.push([c.length === 26 ? String.fromCharCode(97 + i) : String(i), x]);
    });
    return out;
  }
  const es = keyedEntries(c);
  return es ? es.filter(([, x]) => isRecord(x)).map(([k, x]) => [String(k), x]) : [];
}

/** Collects __ids of all nodes reachable in a node-based structure. */
function collectIds(v: unknown, out: Set<number>, depth = 0) {
  if (depth > 60 || !isRecord(v) || isRefDisplay(v)) return;
  if (typeof v.__id === "number") {
    if (out.has(v.__id)) return;
    out.add(v.__id);
  }
  if (isMapDisplay(v)) v.entries.forEach(([k, x]) => (collectIds(k, out, depth + 1), collectIds(x, out, depth + 1)));
  else if (isSetDisplay(v)) v.items.forEach((x) => collectIds(x, out, depth + 1));
  else for (const [, x] of fieldsOf(v)) {
    if (Array.isArray(x)) x.forEach((y) => collectIds(y, out, depth + 1));
    else collectIds(x, out, depth + 1);
  }
}

function isAdjacencyMap(v: unknown): boolean {
  const es = keyedEntries(v);
  if (!es || es.length === 0) return false;
  if (!es.every(([, x]) => Array.isArray(x) || isSetDisplay(x))) return false;
  const keys = new Set(es.map(([k]) => String(k)));
  let total = 0;
  let hits = 0;
  for (const [, x] of es) {
    const items = Array.isArray(x) ? x : (x as { items: unknown[] }).items;
    for (const it of items) {
      total++;
      const target = Array.isArray(it) ? it[0] : isObjectDisplay(it) ? (it.to ?? it.node ?? it.v ?? it.first) : it;
      if (keys.has(String(target))) hits++;
    }
  }
  return total === 0 ? es.length > 1 : hits / total >= 0.6;
}

function is2D(v: unknown): v is unknown[][] {
  return Array.isArray(v) && v.length > 0 && v.every((r) => Array.isArray(r));
}

function isIndexAdjacency(v: unknown[][]): boolean {
  const n = v.length;
  let total = 0;
  for (const row of v) {
    for (const x of row) {
      const t = Array.isArray(x) ? x[0] : isObjectDisplay(x) && x.__class === "pair" ? x.first : x;
      if (typeof t !== "number" || !Number.isInteger(t) || t < 0 || t >= n) return false;
      total++;
    }
  }
  return total > 0;
}

const GRAPH_NAME = /^(adj\w*|graph|g|neighbou?rs|nbrs|edges?|al|adjlist)$/i;
const MATRIX_NAME = /matrix|mat$|adjm/i;

function classify(name: string, v: unknown, typeName: string | undefined): StructKind | null {
  if (isFunctionMarker(v) || isPrim(v)) return typeof v === "string" && v.length > 1 && v.length <= 60 ? "string" : null;
  if (isPtrDisplay(v) || isRefDisplay(v)) return null;
  const t = typeName ?? "";
  if (isListNode(v)) return "linked-list";
  if (isNaryNode(v)) return "nary-tree";
  if (isTreeNode(v)) return "tree";
  if (/priority_queue|PriorityQueue/.test(t) || (Array.isArray(v) && /^(heap|pq|min_?heap|max_?heap|minh|maxh|priority\w*)$/i.test(name))) return "heap";
  if (/^stack\b|^Stack\b/.test(t) || (Array.isArray(v) && /^(stack|stk|st|stack\d|s_stack)$/i.test(name))) return "stack";
  if (/^(queue|deque|ArrayDeque|Deque|Queue)\b/.test(t) || (/^LinkedList\b/.test(t) && /q|queue/i.test(name)) || (Array.isArray(v) && /^(queue|q|dq|deque|bfs_?queue)$/i.test(name))) return "queue";
  if (isMapDisplay(v) || (isObjectDisplay(v) && !v.__class)) {
    if (GRAPH_NAME.test(name) || isAdjacencyMap(v)) return isAdjacencyMap(v) || GRAPH_NAME.test(name) ? "graph" : "hashmap";
    return "hashmap";
  }
  if (isSetDisplay(v)) return "set";
  if (is2D(v)) {
    const rect = v.every((r) => r.length === v[0].length);
    if (GRAPH_NAME.test(name) || MATRIX_NAME.test(name)) {
      if (rect && v.length === v[0].length && MATRIX_NAME.test(name)) return "graph";
      if (!rect || isIndexAdjacency(v)) return "graph";
    }
    if (!rect && isIndexAdjacency(v)) return "graph";
    return "grid";
  }
  if (Array.isArray(v)) {
    const numeric = v.length >= 3 && v.every((x) => typeof x === "number");
    if (numeric && /^(seg|segs|segtree|seg_tree|segment|segment_tree|segmenttree|stree|tree)$/i.test(name)) return "segment-tree";
    if (numeric && /^(bit|fenwick|fen|ft|fenwick_tree|fenwicktree)$/i.test(name)) return "fenwick";
    if (/^(parent|par|root|uf|dsu|fa|leader)s?$/i.test(name) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isInteger(x) && x >= 0 && x < v.length)) return "union-find";
    return "array";
  }
  if (isObjectDisplay(v)) return "object";
  return null;
}

/** Evaluates simple index expressions (i, j+1, mid-1, (lo+hi)/2) against the scope. */
export function evalIndex(expr: string, scope: Record<string, DisplayValue>): number | null {
  const toks = expr.match(/\d+|[A-Za-z_]\w*|\/\/|[-+*/%()]/g);
  if (!toks || toks.join("") !== expr.replace(/\s+/g, "")) return null;
  let pos = 0;
  const peek = () => toks[pos];
  const primary = (): number | null => {
    const t = toks[pos++];
    if (t === undefined) return null;
    if (t === "(") {
      const v = add();
      pos++;
      return v;
    }
    if (t === "-") {
      const v = primary();
      return v === null ? null : -v;
    }
    if (/^\d+$/.test(t)) return Number(t);
    const v = scope[t];
    return typeof v === "number" ? v : null;
  };
  const mul = (): number | null => {
    let l = primary();
    while (peek() === "*" || peek() === "/" || peek() === "%" || peek() === "//") {
      const op = toks[pos++];
      const r = primary();
      if (l === null || r === null || (r === 0 && op !== "*")) return null;
      l = op === "*" ? l * r : op === "%" ? l % r : Math.floor(l / r);
    }
    return l;
  };
  const add = (): number | null => {
    let l = mul();
    while (peek() === "+" || peek() === "-") {
      const op = toks[pos++];
      const r = mul();
      if (l === null || r === null) return null;
      l = op === "+" ? l + r : l - r;
    }
    return l;
  };
  const v = add();
  return v !== null && Number.isInteger(v) ? v : null;
}

/** Cells referenced by `name[expr]` in the step's message (comparisons, reads). */
export function referencedCells(step: TraceStep): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  if (!step.message || !["branch", "loop-check", "assign", "line"].includes(step.type)) return out;
  const re = /([A-Za-z_]\w*)\[([^\][]+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(step.message))) {
    const idx = evalIndex(m[2], step.scope);
    if (idx === null) continue;
    if (!out.has(m[1])) out.set(m[1], new Set());
    out.get(m[1])!.add(idx);
  }
  return out;
}

/**
 * Detects every renderable structure in a step's scope. Variables that merely
 * point *into* another structure (a `cur` node inside `head`, an index `i`
 * into `arr`) become pointer badges on that structure instead of duplicates.
 */
export function detectStructures(step: TraceStep): Structure[] {
  const scope = step.scope ?? {};
  const types = step.types ?? {};
  const found: Structure[] = [];
  const add = (key: string, name: string, v: unknown, typeName?: string, depth = 0) => {
    const kind = classify(name.split(".").pop()!, v, typeName);
    if (!kind) return;
    if (kind === "string") {
      found.push({ key, name, kind, value: v, typeName, pointers: [], meta: {} });
      return;
    }
    found.push({ key, name, kind, value: v, typeName, pointers: [], meta: {} });
    // look one level inside plain objects / class instances for nested structures (ll.head, g.adj, this.items)
    if (kind === "object" && depth < 2 && isObjectDisplay(v)) {
      for (const [f, x] of fieldsOf(v)) {
        if (isPrim(x) || isFunctionMarker(x)) continue;
        add(`${key}.${f}`, `${name}.${f}`, x, undefined, depth + 1);
      }
    }
  };
  for (const [name, v] of Object.entries(scope)) add(name, name, v, types[name]);

  // ---- node structures absorb variables that point into them
  const nodeKinds = new Set<StructKind>(["linked-list", "tree", "nary-tree"]);
  const idSets = new Map<Structure, Set<number>>();
  for (const s of found) if (nodeKinds.has(s.kind)) idSets.set(s, (() => { const ids = new Set<number>(); collectIds(s.value, ids); return ids; })());
  const absorbed = new Set<Structure>();
  for (const s of found) {
    if (!nodeKinds.has(s.kind) || !isRecord(s.value) || typeof s.value.__id !== "number") continue;
    const id = s.value.__id as number;
    let owner: Structure | null = null;
    for (const [o, ids] of idSets) {
      if (o === s || absorbed.has(o)) continue;
      if (ids.has(id) && (ids.size > (idSets.get(s)?.size ?? 0) || (ids.size === idSets.get(s)?.size && found.indexOf(o) < found.indexOf(s)))) {
        if (!owner || ids.size > idSets.get(owner)!.size) owner = o;
      }
    }
    if (owner) {
      owner.pointers.push({ name: s.name, target: id });
      absorbed.add(s);
    }
  }
  // object-typed variables that are nodes of a structure but did not classify as one (e.g. a Node with only val)
  for (const [name, v] of Object.entries(scope)) {
    if (!isObjectDisplay(v) || typeof v.__id !== "number") continue;
    for (const [o, ids] of idSets) {
      if (absorbed.has(o) || o.name === name) continue;
      if (ids.has(v.__id as number) && !o.pointers.some((p) => p.name === name) && !found.some((s) => s.name === name && !absorbed.has(s))) {
        o.pointers.push({ name, target: v.__id as number });
      }
    }
  }
  // roots point at themselves
  for (const [o] of idSets) if (!absorbed.has(o) && isRecord(o.value) && typeof o.value.__id === "number" && !o.pointers.some((p) => p.name === o.name)) o.pointers.unshift({ name: o.name, target: o.value.__id as number });

  let result = found.filter((s) => !absorbed.has(s));

  // ---- index pointers into arrays / strings, and C pointers (__kind:"ptr", target:"arr[3]")
  const ints = Object.entries(scope).filter(([k, v]) => typeof v === "number" && Number.isInteger(v) && INDEX_NAME.test(k)) as [string, number][];
  for (const s of result) {
    if (s.kind !== "array" && s.kind !== "string" && s.kind !== "heap" && s.kind !== "union-find" && s.kind !== "fenwick" && s.kind !== "segment-tree") continue;
    const len = Array.isArray(s.value) ? s.value.length : typeof s.value === "string" ? s.value.length : 0;
    for (const [k, v] of ints) if (k !== s.name && v >= 0 && v <= len) s.pointers.push({ name: k, target: v });
    for (const [k, v] of Object.entries(scope)) {
      if (isPtrDisplay(v)) {
        const m = /^(.*)\[(\d+)\]$/.exec(v.target);
        if (m && m[1] === s.name) s.pointers.push({ name: k, target: Number(m[2]) });
      }
    }
  }
  // strings are only interesting when something indexes into them
  result = result.filter((s) => s.kind !== "string" || s.pointers.length > 0);

  // ---- union-find: attach rank/size arrays
  for (const s of result) {
    if (s.kind !== "union-find") continue;
    const r = Object.entries(scope).find(([k, v]) => /^(rank|size|sz|height)s?$/i.test(k) && Array.isArray(v) && v.length === (s.value as unknown[]).length);
    if (r) s.meta.rank = { name: r[0], values: r[1] };
  }

  // ---- graphs: attach a companion visited/dist structure for highlighting
  for (const s of result) {
    if (s.kind !== "graph") continue;
    for (const [k, v] of Object.entries(scope)) {
      if (/^(visited|seen|vis|done|explored|used|marked)$/i.test(k)) s.meta.visited = v;
      if (/^(dist|distance|distances|d|cost|depth|level)$/i.test(k)) s.meta.dist = v;
      if (/^(queue|q|stack|st|pq|frontier|heap|dq)$/i.test(k)) s.meta.frontier = v;
    }
    for (const [k, v] of Object.entries(scope)) if (/^(u|v|node|cur|curr|current|vertex|x|at|src|nxt|next|nei|neighbor)$/i.test(k) && (typeof v === "number" || typeof v === "string")) s.pointers.push({ name: k, target: v as unknown as number });
  }
  return result;
}

/**
 * Segment trees are stored either 1-based (children 2i, 2i+1) or 0-based
 * (children 2i+1, 2i+2). Pick the layout under which more parents equal the
 * sum / min / max / gcd-free combination of their children.
 */
export function segmentTreeRoot(arr: number[]): 0 | 1 {
  const score = (root: 0 | 1) => {
    let ok = 0;
    for (let i = root; i < arr.length; i++) {
      const l = root === 1 ? 2 * i : 2 * i + 1;
      const r = l + 1;
      if (r >= arr.length) break;
      const [p, a, b] = [arr[i], arr[l], arr[r]];
      if (a === 0 && b === 0) continue;
      if (p === a + b || p === Math.min(a, b) || p === Math.max(a, b)) ok++;
    }
    return ok;
  };
  return score(1) >= score(0) ? 1 : 0;
}
