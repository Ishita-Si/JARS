export type TokKind = "id" | "num" | "str" | "char" | "op" | "eof";

export interface Token {
  k: TokKind;
  v: string;
  line: number;
  col: number;
  /** numeric literal details */
  num?: number;
  isFloat?: boolean;
  isLong?: boolean;
}

export class CSyntaxError extends Error {
  constructor(message: string, public line: number | null, public col: number | null = null) {
    super(message);
  }
}

const OPS = [
  ">>>=", "<<=", ">>=", ">>>", "...", "->*", "->", "++", "--", "<<", ">>", "<=", ">=", "==", "!=", "&&", "||",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "::",
  "+", "-", "*", "/", "%", "=", "<", ">", "!", "~", "&", "|", "^", "?", ":", ";", ",", ".", "(", ")", "[", "]", "{", "}", "@",
];

export interface LexResult {
  tokens: Token[];
  includes: string[];
}

function unescape(ch: string): string {
  switch (ch) {
    case "n": return "\n";
    case "t": return "\t";
    case "r": return "\r";
    case "0": return "\0";
    case "\\": return "\\";
    case "'": return "'";
    case '"': return '"';
    case "a": return "\x07";
    case "b": return "\b";
    case "f": return "\f";
    case "v": return "\v";
    default: return ch;
  }
}

/**
 * Tokenizer shared by the C, C++ and Java front ends. Handles comments,
 * string/char escapes, numeric suffixes, `#include` (recorded) and simple
 * `#define` macros: object-like (`#define N 100`) and function-like
 * (`#define MAX(a, b) ((a) > (b) ? (a) : (b))`) are expanded; stringizing
 * (`#x`) and token pasting (`##`) are rejected with a clear message.
 */
export function lex(src: string): LexResult {
  const tokens: Token[] = [];
  const includes: string[] = [];
  const macros = new Map<string, Token[]>();
  const fnMacros = new Map<string, { params: string[]; body: Token[]; line: number }>();
  /** #if / #ifdef nesting: each entry is [this branch active, some branch already taken] */
  const conds: [boolean, boolean][] = [];
  const active = () => conds.every((c) => c[0]);
  let i = 0;
  let line = 1;
  let lineStart = 0;
  const n = src.length;

  const push = (t: Token) => {
    if (t.k === "id" && macros.has(t.v)) {
      for (const m of macros.get(t.v)!) tokens.push({ ...m, line: t.line, col: t.col });
    } else tokens.push(t);
  };

  while (i < n) {
    const c = src[i];
    if (c === "\n") {
      line++;
      i++;
      lineStart = i;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || c === "\f" || c === "\v") {
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      i += 2;
      continue;
    }
    const col = i - lineStart + 1;
    const atDirective = c === "#" && src.slice(lineStart, i).trim() === "";
    if (!atDirective && !active()) {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    // preprocessor
    if (atDirective) {
      let end = i;
      let continued = 0;
      while (end < n && src[end] !== "\n") {
        if (src[end] === "\\" && (src[end + 1] === "\n" || (src[end + 1] === "\r" && src[end + 2] === "\n"))) {
          end += src[end + 1] === "\r" ? 2 : 1;
          continued++;
        }
        end++;
      }
      const directive = src.slice(i + 1, end).replace(/\\\r?\n/g, " ").replace(/\/\/.*$/, "").trim();
      const cond = /^(ifdef|ifndef|if|elif|else|endif)\b\s*(.*)$/.exec(directive);
      if (cond) {
        const [, kw, rest] = cond;
        const evalCond = (e: string): boolean => {
          const x = e
            .replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (_, a, b) => (macros.has(a ?? b) || fnMacros.has(a ?? b) ? "1" : "0"))
            .replace(/[A-Za-z_]\w*/g, (name) => {
              const m = macros.get(name);
              return m && m.length === 1 && m[0].k === "num" ? String(m[0].num) : "0"; // undefined names are 0, as in C
            });
          const v = evalPPExpr(x);
          if (v === null) throw new CSyntaxError(`#${kw} ${e} — this #if expression is not supported (use defined(X), numbers, ! && || and comparisons).`, line, col);
          return v !== 0;
        };
        if (kw === "ifdef" || kw === "ifndef") {
          const has = macros.has(rest.trim()) || fnMacros.has(rest.trim());
          const on = kw === "ifdef" ? has : !has;
          conds.push([on, on]);
        } else if (kw === "if") {
          const on = active() ? evalCond(rest) : false;
          conds.push([on, on]);
        } else {
          const top = conds[conds.length - 1];
          if (!top) throw new CSyntaxError(`#${kw} without a matching #if`, line, col);
          const parentActive = conds.slice(0, -1).every((c) => c[0]);
          if (kw === "endif") conds.pop();
          else if (kw === "else") { top[0] = !top[1]; top[1] = true; }
          else { const on = !top[1] && parentActive && evalCond(rest); top[0] = on; top[1] = top[1] || on; }
        }
        i = end;
        line += continued;
        continue;
      }
      if (!active()) {
        i = end;
        line += continued;
        continue;
      }
      const undef = /^undef\s+(\w+)/.exec(directive);
      if (undef) { macros.delete(undef[1]); fnMacros.delete(undef[1]); }
      const inc = /^include\s*[<"]([^>"]+)[>"]/.exec(directive);
      if (inc) includes.push(inc[1]);
      const def = /^define\s+([A-Za-z_]\w*)(\(?)(.*)$/.exec(directive);
      if (def) {
        if (def[2] === "(") {
          const close = def[3].indexOf(")");
          if (close < 0) throw new CSyntaxError(`Malformed macro '${def[1]}': missing ')'`, line, col);
          const params = def[3].slice(0, close).split(",").map((p) => p.trim()).filter(Boolean);
          if (params.some((p) => !/^[A-Za-z_]\w*$/.test(p))) throw new CSyntaxError(`Variadic or unusual parameters in macro '${def[1]}' are not supported.`, line, col);
          const bodySrc = def[3].slice(close + 1).trim();
          if (bodySrc.includes("#")) throw new CSyntaxError(`Macro '${def[1]}' uses # or ## (stringizing / token pasting), which is not supported.`, line, col);
          fnMacros.set(def[1], { params, body: bodySrc ? lex(bodySrc).tokens.filter((t) => t.k !== "eof") : [], line });
        } else {
          const body = def[3].trim();
          macros.set(def[1], body ? lex(body).tokens.filter((t) => t.k !== "eof") : []);
        }
      }
      i = end;
      line += continued;
      continue;
    }
    // identifiers / keywords
    if (/[A-Za-z_$]/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w$]/.test(src[j])) j++;
      push({ k: "id", v: src.slice(i, j), line, col });
      i = j;
      continue;
    }
    // numbers
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let j = i;
      let isFloat = false;
      let value: number;
      if (c === "0" && /[xX]/.test(src[i + 1] ?? "")) {
        j = i + 2;
        while (j < n && /[0-9a-fA-F_']/.test(src[j])) j++;
        value = parseInt(src.slice(i + 2, j).replace(/[_']/g, ""), 16);
      } else if (c === "0" && /[bB]/.test(src[i + 1] ?? "")) {
        j = i + 2;
        while (j < n && /[01_']/.test(src[j])) j++;
        value = parseInt(src.slice(i + 2, j).replace(/[_']/g, ""), 2);
      } else {
        while (j < n && /[0-9_']/.test(src[j])) j++;
        if (src[j] === "." && /[0-9]/.test(src[j + 1] ?? "")) {
          isFloat = true;
          j++;
          while (j < n && /[0-9_']/.test(src[j])) j++;
        } else if (src[j] === "." && !/[A-Za-z_.]/.test(src[j + 1] ?? "")) {
          isFloat = true;
          j++;
        }
        if (/[eE]/.test(src[j] ?? "") && /[-+0-9]/.test(src[j + 1] ?? "")) {
          isFloat = true;
          j += 2;
          while (j < n && /[0-9]/.test(src[j])) j++;
        }
        const text = src.slice(i, j).replace(/[_']/g, "");
        value = isFloat ? parseFloat(text) : text.length > 1 && text.startsWith("0") ? parseInt(text, 8) : parseInt(text, 10);
      }
      let isLong = false;
      while (j < n && /[lLuUfFdD]/.test(src[j])) {
        if (/[lL]/.test(src[j])) isLong = true;
        if (/[fFdD]/.test(src[j])) isFloat = true;
        j++;
      }
      push({ k: "num", v: src.slice(i, j), line, col, num: value, isFloat, isLong });
      i = j;
      continue;
    }
    // strings
    if (c === '"') {
      let j = i + 1;
      let s = "";
      while (j < n && src[j] !== '"') {
        if (src[j] === "\n") throw new CSyntaxError("Unterminated string literal", line, col);
        if (src[j] === "\\") {
          s += unescape(src[j + 1]);
          j += 2;
        } else s += src[j++];
      }
      if (j >= n) throw new CSyntaxError("Unterminated string literal", line, col);
      // adjacent literal concatenation: "a" "b"
      const prev = tokens[tokens.length - 1];
      if (prev && prev.k === "str" && prev.line === line) prev.v += s;
      else push({ k: "str", v: s, line, col });
      i = j + 1;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      let s: string;
      if (src[j] === "\\") {
        s = unescape(src[j + 1]);
        j += 2;
      } else s = src[j++] ?? "";
      if (src[j] !== "'") throw new CSyntaxError("Unterminated character literal", line, col);
      push({ k: "char", v: s, line, col, num: s.charCodeAt(0) });
      i = j + 1;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new CSyntaxError(`Unexpected character '${c}'`, line, col);
    push({ k: "op", v: op, line, col });
    i += op.length;
  }
  if (conds.length) throw new CSyntaxError("Missing #endif", line, 1);
  tokens.push({ k: "eof", v: "<end of file>", line, col: 1 });
  return { tokens: fnMacros.size ? expandFunctionMacros(tokens, fnMacros, macros) : tokens, includes };
}

type FnMacro = { params: string[]; body: Token[]; line: number };

/** Expands function-like macro calls (`NAME(args)`), rescanning the result; recursion is blocked per C rules. */
function expandFunctionMacros(input: Token[], fns: Map<string, FnMacro>, objs: Map<string, Token[]>, active = new Set<string>(), depth = 0): Token[] {
  if (depth > 32) throw new CSyntaxError("Macro expansion is nested too deeply.", input[0]?.line ?? 1, 1);
  const out: Token[] = [];
  for (let i = 0; i < input.length; i++) {
    const t = input[i];
    if (t.k === "id" && objs.has(t.v) && !active.has(t.v) && depth > 0) {
      out.push(...expandFunctionMacros(objs.get(t.v)!.map((m) => ({ ...m, line: t.line, col: t.col })), fns, objs, new Set([...active, t.v]), depth + 1));
      continue;
    }
    const m = t.k === "id" && !active.has(t.v) ? fns.get(t.v) : undefined;
    if (!m || input[i + 1]?.v !== "(") {
      out.push(t);
      continue;
    }
    // collect arguments, splitting on top-level commas
    const args: Token[][] = [[]];
    let j = i + 2;
    let parens = 0;
    for (; j < input.length; j++) {
      const a = input[j];
      if (a.k === "eof") throw new CSyntaxError(`Unterminated call of macro '${t.v}'`, t.line, t.col);
      if ((a.v === "(" || a.v === "[" || a.v === "{") && a.k !== "str" && a.k !== "char") parens++;
      else if ((a.v === ")" || a.v === "]" || a.v === "}") && a.k !== "str" && a.k !== "char") {
        if (parens === 0) break;
        parens--;
      } else if (a.v === "," && parens === 0 && a.k !== "str" && a.k !== "char") {
        args.push([]);
        continue;
      }
      args[args.length - 1].push(a);
    }
    if (m.params.length === 0 && args.length === 1 && args[0].length === 0) args.length = 0;
    if (args.length !== m.params.length) throw new CSyntaxError(`Macro '${t.v}' expects ${m.params.length} argument(s) but got ${args.length}`, t.line, t.col);
    const expandedArgs = args.map((a) => expandFunctionMacros(a, fns, objs, active, depth + 1));
    const body: Token[] = [];
    for (const b of m.body) {
      const pi = b.k === "id" ? m.params.indexOf(b.v) : -1;
      if (pi >= 0) body.push(...expandedArgs[pi]);
      else body.push({ ...b, line: t.line, col: t.col });
    }
    out.push(...expandFunctionMacros(body, fns, objs, new Set([...active, t.v]), depth + 1));
    i = j; // skip past ')'
  }
  return out;
}

/** Evaluates a preprocessor condition made of integers, ( ), !, comparisons, && and ||. Returns null if it contains anything else. */
function evalPPExpr(src: string): number | null {
  const toks = src.match(/\d+|&&|\|\||==|!=|<=|>=|[()!<>]|\S/g) ?? [];
  let p = 0;
  let bad = false;
  const atom = (): number => {
    const t = toks[p++];
    if (t === "!") return atom() ? 0 : 1;
    if (t === "(") { const v = or(); if (toks[p++] !== ")") bad = true; return v; }
    if (t !== undefined && /^\d+$/.test(t)) return Number(t);
    bad = true;
    return 0;
  };
  const cmp = (): number => {
    let v = atom();
    while (["==", "!=", "<", ">", "<=", ">="].includes(toks[p])) {
      const op = toks[p++];
      const r = atom();
      v = Number(op === "==" ? v === r : op === "!=" ? v !== r : op === "<" ? v < r : op === ">" ? v > r : op === "<=" ? v <= r : v >= r);
    }
    return v;
  };
  const and = (): number => { let v = cmp(); while (toks[p] === "&&") { p++; const r = cmp(); v = Number(!!v && !!r); } return v; };
  const or = (): number => { let v = and(); while (toks[p] === "||") { p++; const r = and(); v = Number(!!v || !!r); } return v; };
  const v = or();
  return bad || p !== toks.length ? null : v;
}
