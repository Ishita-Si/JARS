import { CSyntaxError, lex, Token } from "./lexer";

export type Dialect = "c" | "cpp" | "java";

/** A parsed type: `const vector<pair<int,int>>&`, `struct Node*`, `int[][]`, ... */
export interface TypeRef {
  name: string;
  args: TypeRef[];
  ptr: number;
  ref: boolean;
  /** Array dimensions; `null` = unsized (Java `int[]`, C `int a[]`). */
  dims: (Node | null)[];
}

/** AST nodes are plain objects tagged with `k`; `line` is 1-based. */
export type Node = any;

export interface FuncDecl {
  k: "Func";
  name: string;
  ret: TypeRef;
  params: { name: string; type: TypeRef }[];
  body: Node | null;
  isStatic: boolean;
  className: string | null;
  isCtor: boolean;
  initList: { name: string; args: Node[] }[];
  line: number;
  endLine: number;
}

export interface ClassDecl {
  k: "Class";
  name: string;
  superName: string | null;
  /** Java interfaces this class implements (or an interface extends) */
  interfaces?: string[];
  isStruct: boolean;
  fields: { name: string; type: TypeRef; init: Node | null; isStatic: boolean; line: number }[];
  methods: FuncDecl[];
  ctors: FuncDecl[];
  line: number;
}

export interface Program {
  dialect: Dialect;
  funcs: FuncDecl[];
  classes: ClassDecl[];
  globals: Node[];
  typedefs: Map<string, TypeRef>;
  enums: Map<string, number>;
  includes: string[];
}

const PRIMITIVES = new Set([
  "void", "int", "char", "short", "long", "float", "double", "bool", "boolean", "byte", "signed", "unsigned",
  "auto", "size_t", "var", "_Bool", "int64_t", "int32_t", "uint64_t", "uint32_t", "ll",
]);
const LIBRARY_TYPES = new Set([
  "string", "String", "Integer", "Long", "Double", "Float", "Character", "Boolean", "Byte", "Short", "Object", "StringBuilder", "Scanner",
  "vector", "stack", "queue", "deque", "priority_queue", "map", "unordered_map", "set", "unordered_set", "multiset", "multimap", "pair", "list",
  "ArrayList", "LinkedList", "List", "HashMap", "Map", "TreeMap", "LinkedHashMap", "HashSet", "Set", "TreeSet", "LinkedHashSet", "Stack", "Queue",
  "Deque", "ArrayDeque", "PriorityQueue", "Collection", "greater", "less", "Comparator", "tuple", "array", "Iterator",
]);
const MODIFIERS = new Set([
  "const", "static", "final", "public", "private", "protected", "inline", "virtual", "extern", "register", "volatile",
  "constexpr", "abstract", "synchronized", "transient", "mutable", "explicit", "friend", "typename", "struct", "enum", "class", "native", "strictfp", "default",
]);
const STATEMENT_KEYWORDS = new Set(["if", "while", "for", "do", "switch", "return", "break", "continue", "try", "throw", "case", "else", "new", "delete", "sizeof", "this", "true", "false", "null", "nullptr", "NULL"]);

export function parse(src: string, dialect: Dialect): Program {
  const { tokens, includes } = lex(src);
  const p = new Parser(tokens, dialect);
  const prog = p.program();
  prog.includes = includes;
  return prog;
}

class Parser {
  private pos = 0;
  private typeNames = new Set<string>();
  private prog: Program;

  constructor(private toks: Token[], private dialect: Dialect) {
    this.prog = { dialect, funcs: [], classes: [], globals: [], typedefs: new Map(), enums: new Map(), includes: [] };
    // Pre-scan user-defined type names so `Node* p` / `Node n` parse as declarations.
    for (let i = 0; i < toks.length - 1; i++) {
      const t = toks[i];
      if (t.k === "id" && (t.v === "struct" || t.v === "class" || t.v === "interface" || t.v === "enum" || t.v === "union") && toks[i + 1].k === "id") {
        this.typeNames.add(toks[i + 1].v);
        // generic params: class Box<T, U>
        if (toks[i + 2]?.v === "<") for (let j = i + 3; j < toks.length && toks[j].v !== ">"; j++) if (toks[j].k === "id") this.typeNames.add(toks[j].v);
      }
      if (t.k === "id" && t.v === "typedef") {
        let j = i + 1;
        let depth = 0;
        while (j < toks.length && !(depth === 0 && toks[j].v === ";")) {
          if (toks[j].v === "{") depth++;
          if (toks[j].v === "}") depth--;
          j++;
        }
        const nameTok = toks[j - 1];
        if (nameTok?.k === "id") this.typeNames.add(nameTok.v);
      }
      if (t.k === "id" && t.v === "using" && toks[i + 1].k === "id" && toks[i + 2]?.v === "=") this.typeNames.add(toks[i + 1].v);
    }
  }

  // ----------------------------------------------------------------- tokens
  private peek(o = 0): Token {
    return this.toks[Math.min(this.pos + o, this.toks.length - 1)];
  }
  private next(): Token {
    return this.toks[this.pos++] ?? this.toks[this.toks.length - 1];
  }
  private is(v: string, o = 0): boolean {
    const t = this.peek(o);
    return (t.k === "op" || t.k === "id") && t.v === v;
  }
  private accept(v: string): boolean {
    if (this.is(v)) {
      this.pos++;
      return true;
    }
    return false;
  }
  private fail(msg: string, t: Token = this.peek()): never {
    throw new CSyntaxError(msg, t.line, t.col);
  }
  private expect(v: string, ctx = ""): Token {
    if (this.is(v)) return this.next();
    // `>>` closing two template lists
    if (v === ">" && (this.is(">>") || this.is(">>>") || this.is(">=") || this.is(">>="))) {
      const t = this.peek();
      this.toks.splice(this.pos, 1, { ...t, v: ">" }, { ...t, v: t.v.slice(1), col: t.col + 1 });
      return this.next();
    }
    const t = this.peek();
    // a missing ';' or ')' belongs to the end of the previous token's line (like javac / gcc report it)
    const prev = this.pos > 0 ? this.toks[this.pos - 1] : null;
    const at = (v === ";" || v === ")") && prev && prev.line < t.line ? prev : t;
    this.fail(`Expected '${v}'${ctx ? ` ${ctx}` : ""} but found '${t.v}'`, at);
  }
  private ident(ctx = "a name"): string {
    const t = this.peek();
    if (t.k !== "id") this.fail(`Expected ${ctx} but found '${t.v}'`, t);
    this.pos++;
    return t.v;
  }
  private line(): number {
    return this.peek().line;
  }

  // ----------------------------------------------------------------- types
  private isTypeName(name: string): boolean {
    return PRIMITIVES.has(name) || LIBRARY_TYPES.has(name) || this.typeNames.has(name) || this.prog.typedefs.has(name);
  }

  private skipModifiers(): { isStatic: boolean } {
    let isStatic = false;
    for (;;) {
      const t = this.peek();
      if (t.v === "@" && t.k === "op") {
        // Java annotation: @Override, @SuppressWarnings("x")
        this.pos += 2;
        if (this.is("(")) {
          let depth = 0;
          do {
            if (this.is("(")) depth++;
            if (this.is(")")) depth--;
            this.pos++;
          } while (depth > 0 && this.peek().k !== "eof");
        }
        continue;
      }
      if (t.k !== "id") break;
      if (t.v === "static") isStatic = true;
      if ((t.v === "struct" || t.v === "enum" || t.v === "class" || t.v === "union") && this.peek(1).k === "id" && !["{", ":", "extends", "implements", "<"].includes(this.peek(2).v)) {
        this.pos++; // elaborated type specifier: `struct Node* p`
        continue;
      }
      if (t.v === "default" && this.dialect === "java" && this.peek(1).k === "id") {
        this.pos++; // interface default method
        continue;
      }
      if (MODIFIERS.has(t.v) && t.v !== "struct" && t.v !== "enum" && t.v !== "class" && t.v !== "default") {
        this.pos++;
        continue;
      }
      if (t.v === "@" ) {
        // Java annotation: @Override
        this.pos += 2;
        continue;
      }
      break;
    }
    return { isStatic };
  }

  /** Parses a type, or returns null (without consuming) when the tokens are not a type. */
  private tryType(allowUnknown: boolean): TypeRef | null {
    const save = this.pos;
    this.skipModifiers();
    const t = this.peek();
    if (t.k !== "id" || STATEMENT_KEYWORDS.has(t.v)) {
      this.pos = save;
      return null;
    }
    let name = t.v;
    if (name === "std" && this.is("::", 1)) {
      this.pos += 2;
      name = this.peek().v;
    }
    const known = this.isTypeName(name);
    if (!known && !allowUnknown) {
      this.pos = save;
      return null;
    }
    this.pos++;
    // multi-word primitives: unsigned long long int, long double, ...
    if (PRIMITIVES.has(name)) {
      const words = [name];
      while (this.peek().k === "id" && ["int", "long", "short", "char", "double", "unsigned", "signed"].includes(this.peek().v)) words.push(this.next().v);
      name = normalizePrimitive(words);
    }
    if (this.prog.typedefs.has(name)) {
      const base = this.prog.typedefs.get(name)!;
      const ty: TypeRef = { ...base, args: base.args, dims: [...base.dims] };
      return this.typeSuffix(ty);
    }
    const ty: TypeRef = { name, args: [], ptr: 0, ref: false, dims: [] };
    if (this.is("<") && (known || allowUnknown)) {
      const s2 = this.pos;
      this.pos++;
      try {
        if (!this.is(">")) {
          do {
            const a = this.tryType(true);
            if (!a) {
              // template value argument (e.g. array<int, 5>) — skip it
              if (this.peek().k === "num") {
                this.pos++;
                continue;
              }
              throw new Error("not a type");
            }
            ty.args.push(a);
          } while (this.accept(","));
        }
        this.expect(">");
      } catch {
        this.pos = s2;
        if (!known) {
          this.pos = save;
          return null;
        }
      }
    }
    // container::iterator / const_iterator → typed as "auto" (the value decides)
    if (this.dialect === "cpp" && this.is("::") && ["iterator", "const_iterator"].includes(this.peek(1).v)) {
      this.pos += 2;
      return this.typeSuffix({ name: "auto", args: [], ptr: 0, ref: false, dims: [] });
    }
    if (this.dialect === "cpp" && this.is("::") && ["reverse_iterator", "const_reverse_iterator"].includes(this.peek(1).v)) this.fail("Reverse iterators are not supported yet — loop with a normal iterator or an index.");
    // nested types: Map.Entry<K,V>
    while (this.is(".") && this.peek(1).k === "id" && /^[A-Z]/.test(this.peek(1).v) && this.dialect === "java") {
      this.pos += 2;
      ty.name += "." + this.toks[this.pos - 1].v;
      if (this.is("<")) {
        this.pos++;
        do ty.args.push(this.tryType(true) ?? this.fail("Expected a type argument"));
        while (this.accept(","));
        this.expect(">");
      }
    }
    return this.typeSuffix(ty);
  }

  private typeSuffix(ty: TypeRef): TypeRef {
    for (;;) {
      if (this.is("*")) {
        this.pos++;
        ty.ptr++;
        while (this.is("const")) this.pos++;
        continue;
      }
      if (this.is("&") && this.dialect === "cpp") {
        this.pos++;
        ty.ref = true;
        continue;
      }
      if (this.is("&&") && this.dialect === "cpp") {
        this.pos++;
        ty.ref = true;
        continue;
      }
      if (this.is("[") && this.is("]", 1) && this.dialect === "java") {
        this.pos += 2;
        ty.dims.push(null);
        continue;
      }
      if (this.is("...") && this.dialect === "java") {
        this.pos++;
        ty.dims.push(null);
        continue;
      }
      if (this.is("const")) {
        this.pos++;
        continue;
      }
      break;
    }
    return ty;
  }

  private type(ctx = "a type"): TypeRef {
    return this.tryType(true) ?? this.fail(`Expected ${ctx} but found '${this.peek().v}'`);
  }

  /** Lookahead: does a declaration start here? (type followed by a declarator name) */
  private looksLikeDecl(): boolean {
    const save = this.pos;
    try {
      const first = this.peek();
      if (first.k !== "id" || STATEMENT_KEYWORDS.has(first.v)) return false;
      const ty = this.tryType(true);
      if (!ty) return false;
      if (this.peek().k !== "id" || STATEMENT_KEYWORDS.has(this.peek().v)) return false;
      const known = this.isTypeName(ty.name) || ty.args.length > 0 || ty.dims.length > 0;
      if (!known && ty.ptr > 0) return false; // `a * b` — multiplication, not a declaration
      this.pos++;
      return ["=", ";", ",", "[", "(", "{", ":", ")"].includes(this.peek().v);
    } finally {
      this.pos = save;
    }
  }

  // ----------------------------------------------------------------- program
  program(): Program {
    while (this.peek().k !== "eof") this.topLevel();
    return this.prog;
  }

  private topLevel() {
    const t = this.peek();
    if (this.accept(";")) return;
    if (t.v === "template") this.fail("C++ templates in user code are not supported yet — write the function for a concrete type (e.g. int).");
    if (t.v === "namespace") this.fail("Custom namespaces are not supported yet — declare everything at the top level.");
    if (t.v === "package" || t.v === "import") {
      while (!this.is(";") && this.peek().k !== "eof") this.pos++;
      this.accept(";");
      return;
    }
    if (t.v === "using") {
      this.pos++;
      if (this.accept("namespace")) {
        this.ident();
        this.accept(";");
        return;
      }
      const alias = this.ident();
      if (this.accept("=")) {
        const ty = this.type();
        this.prog.typedefs.set(alias, ty);
        this.typeNames.add(alias);
      } else while (!this.is(";")) this.pos++;
      this.expect(";");
      return;
    }
    if (t.v === "typedef") return this.typedef();

    const save = this.pos;
    const mods = this.skipModifiers();
    const kw = this.peek();
    if ((kw.v === "struct" || kw.v === "class" || kw.v === "interface" || kw.v === "union") && this.peek(1).k === "id" && (this.is("{", 2) || this.is(":", 2) || this.is("extends", 2) || this.is("implements", 2) || this.is("<", 2) || this.is(";", 2))) {
      this.pos++;
      const cls = this.classDecl(kw.v === "struct" || kw.v === "union", kw.v === "interface");
      if (this.dialect !== "java") {
        // struct Node { ... } a, b;  (declarators after the body)
        if (!this.is(";")) {
          const ty: TypeRef = { name: cls.name, args: [], ptr: 0, ref: false, dims: [] };
          this.prog.globals.push(this.declaratorList(this.typeSuffix(ty), kw.line));
          return;
        }
        this.expect(";", "after struct/class definition");
      }
      return;
    }
    if (kw.v === "enum") {
      this.pos++;
      this.enumDecl();
      this.accept(";");
      return;
    }
    this.pos = save;
    this.skipModifiers();
    void mods;
    // function or global variable
    const ty = this.type("a declaration");
    let name = this.ident("a function or variable name");
    let className: string | null = null;
    if (this.is("::")) {
      this.pos++;
      className = name;
      name = this.accept("~") ? "~" + this.ident() : this.ident();
    }
    if (this.is("(")) {
      const fn = this.funcRest(ty, name, mods.isStatic, className, className !== null && name === className);
      if (className) this.attachOutOfClass(className, fn);
      else if (fn.body || !this.prog.funcs.some((f) => f.name === fn.name)) {
        const idx = this.prog.funcs.findIndex((f) => f.name === fn.name && !f.body && f.params.length === fn.params.length);
        if (idx >= 0) this.prog.funcs.splice(idx, 1);
        this.prog.funcs.push(fn);
      }
      return;
    }
    this.pos = save;
    this.skipModifiers();
    const ty2 = this.type();
    this.prog.globals.push(this.declaratorList(ty2, t.line));
  }

  private attachOutOfClass(className: string, fn: FuncDecl) {
    const cls = this.prog.classes.find((c) => c.name === className);
    if (!cls) this.fail(`Unknown class '${className}' in out-of-class definition`);
    if (fn.name.startsWith("~")) return;
    fn.className = className;
    if (fn.name === className) {
      fn.isCtor = true;
      const i = cls.ctors.findIndex((c) => !c.body && c.params.length === fn.params.length);
      if (i >= 0) cls.ctors.splice(i, 1);
      cls.ctors.push(fn);
    } else {
      const i = cls.methods.findIndex((m) => m.name === fn.name && !m.body && m.params.length === fn.params.length);
      if (i >= 0) {
        fn.isStatic = cls.methods[i].isStatic;
        cls.methods.splice(i, 1);
      }
      cls.methods.push(fn);
    }
  }

  private typedef() {
    const line = this.line();
    this.expect("typedef");
    if ((this.is("struct") || this.is("union")) && (this.is("{", 1) || this.is("{", 2))) {
      this.pos++;
      const tag = this.peek().k === "id" ? this.next().v : null;
      const cls = this.classBody(tag ?? `__anon${line}`, true, null, line);
      let alias = "";
      // typedef struct Node {...} Node, *NodePtr;
      do {
        let ptr = 0;
        while (this.accept("*")) ptr++;
        alias = this.ident("a typedef name");
        if (ptr === 0 && !tag) cls.name = alias;
        this.prog.typedefs.set(alias, { name: cls.name, args: [], ptr, ref: false, dims: [] });
        this.typeNames.add(alias);
      } while (this.accept(","));
      if (!tag) this.prog.typedefs.delete(cls.name);
      this.expect(";");
      return;
    }
    if (this.is("enum")) {
      this.pos++;
      if (this.peek().k === "id" && !this.is("{")) this.pos++;
      this.enumDecl(true);
      const alias = this.ident();
      this.prog.typedefs.set(alias, { name: "int", args: [], ptr: 0, ref: false, dims: [] });
      this.typeNames.add(alias);
      this.expect(";");
      return;
    }
    const ty = this.type();
    const alias = this.ident("a typedef name");
    while (this.accept("[")) {
      ty.dims.push(this.is("]") ? null : this.expr());
      this.expect("]");
    }
    this.prog.typedefs.set(alias, ty);
    this.typeNames.add(alias);
    this.expect(";");
  }

  private enumDecl(anonymousOk = false) {
    if (!anonymousOk || this.peek().k === "id") {
      if (this.peek().k === "id" && !this.is("{")) {
        const nm = this.next().v;
        this.typeNames.add(nm);
        this.prog.typedefs.set(nm, { name: "int", args: [], ptr: 0, ref: false, dims: [] });
      }
    }
    if (this.accept(":")) this.type();
    this.expect("{");
    let v = 0;
    while (!this.is("}")) {
      const name = this.ident("an enum constant");
      if (this.accept("=")) {
        const e = this.expr();
        if (e.k !== "Num" && !(e.k === "Unary" && e.op === "-" && e.arg.k === "Num")) this.fail("Enum values must be integer literals");
        v = e.k === "Num" ? e.value : -e.arg.value;
      }
      this.prog.enums.set(name, v++);
      if (this.is("(")) this.fail("Java enums with constructors are not supported yet");
      if (!this.accept(",")) break;
    }
    this.accept(";");
    this.expect("}");
  }

  private classDecl(isStruct: boolean, isInterface: boolean): ClassDecl {
    const line = this.line();
    const name = this.ident("a class name");
    this.typeNames.add(name);
    if (this.is("<")) {
      let depth = 0;
      do {
        if (this.is("<")) depth++;
        if (this.is(">")) depth--;
        this.pos++;
      } while (depth > 0);
    }
    let superName: string | null = null;
    if (this.accept(":")) {
      this.accept("public") || this.accept("private") || this.accept("protected");
      superName = this.ident("a base class");
      while (this.accept(",")) {
        this.accept("public");
        this.ident();
      }
    }
    const interfaces: string[] = [];
    if (this.accept("extends")) {
      superName = this.type().name;
      while (this.accept(",")) interfaces.push(this.type().name);
      if (isInterface) {
        interfaces.push(superName);
        superName = null;
      }
    }
    if (this.accept("implements")) {
      do interfaces.push(this.type().name);
      while (this.accept(","));
    }
    if (this.is(";")) {
      // forward declaration
      return { k: "Class", name, superName, isStruct, fields: [], methods: [], ctors: [], line };
    }
    const cls = this.classBody(name, isStruct, superName, line);
    cls.interfaces = interfaces;
    return cls;
  }

  private classBody(name: string, isStruct: boolean, superName: string | null, line: number): ClassDecl {
    const existing = this.prog.classes.find((c) => c.name === name);
    const cls: ClassDecl = existing ?? { k: "Class", name, superName, isStruct, fields: [], methods: [], ctors: [], line };
    cls.superName = superName ?? cls.superName;
    if (!existing) this.prog.classes.push(cls);
    this.typeNames.add(name);
    this.expect("{", `to open ${name}`);
    while (!this.is("}")) {
      if (this.peek().k === "eof") this.fail(`Missing '}' to close ${name}`);
      if (this.accept(";")) continue;
      if ((this.is("public") || this.is("private") || this.is("protected")) && this.is(":", 1)) {
        this.pos += 2;
        continue;
      }
      const memberLine = this.line();
      const save = this.pos;
      const mods = this.skipModifiers();
      // nested class / struct / enum
      const kw = this.peek();
      if ((kw.v === "class" || kw.v === "struct" || kw.v === "interface") && this.peek(1).k === "id") {
        this.pos++;
        this.classDecl(kw.v === "struct", kw.v === "interface");
        this.accept(";");
        continue;
      }
      if (kw.v === "enum") {
        this.pos++;
        this.enumDecl();
        this.accept(";");
        continue;
      }
      // destructor
      if (this.is("~")) {
        this.pos++;
        this.ident();
        this.funcRest({ name: "void", args: [], ptr: 0, ref: false, dims: [] }, "~" + name, false, name, false);
        continue;
      }
      // constructor: Name(
      if (this.peek().v === name && this.is("(", 1)) {
        this.pos++;
        const fn = this.funcRest({ name, args: [], ptr: 0, ref: false, dims: [] }, name, false, name, true);
        cls.ctors.push(fn);
        continue;
      }
      // static initializer block (Java)
      if (this.is("{")) {
        this.pos = save;
        this.fail("Static/instance initializer blocks are not supported yet — use a constructor or field initializers.");
      }
      const ty = this.type("a member type");
      const memberName = this.accept("operator") ? this.fail("Operator overloading is not supported yet") : this.ident("a member name");
      if (this.is("(")) {
        const fn = this.funcRest(ty, memberName, mods.isStatic, name, false);
        cls.methods.push(fn);
        continue;
      }
      this.pos = save;
      const mods2 = this.skipModifiers();
      const ty2 = this.type();
      do {
        const fname = this.ident("a field name");
        const fty: TypeRef = { ...ty2, dims: [...ty2.dims] };
        while (this.accept("[")) {
          fty.dims.push(this.is("]") ? null : this.expr());
          this.expect("]");
        }
        let init: Node | null = null;
        if (this.accept("=")) init = this.is("{") ? this.initList() : this.assignExpr();
        else if (this.is("{") && this.dialect === "cpp") init = this.initList();
        cls.fields.push({ name: fname, type: fty, init, isStatic: mods2.isStatic, line: memberLine });
      } while (this.accept(","));
      this.expect(";", "after field declaration");
    }
    this.expect("}");
    return cls;
  }

  private funcRest(ret: TypeRef, name: string, isStatic: boolean, className: string | null, isCtor: boolean): FuncDecl {
    const line = this.line();
    this.expect("(");
    const params: { name: string; type: TypeRef }[] = [];
    if (!this.is(")")) {
      if (this.is("void") && this.is(")", 1)) this.pos++;
      else
        do {
          const ty = this.type("a parameter type");
          let pname = `_arg${params.length}`;
          if (this.peek().k === "id") pname = this.next().v;
          while (this.accept("[")) {
            ty.dims.push(this.is("]") ? null : this.expr());
            this.expect("]");
          }
          if (this.accept("=")) this.assignExpr(); // default argument (ignored → must be passed)
          params.push({ name: pname, type: ty });
        } while (this.accept(","));
    }
    this.expect(")", "to close the parameter list");
    while (this.is("const") || this.is("override") || this.is("noexcept") || this.is("final")) this.pos++;
    if (this.accept("throws")) {
      do this.type();
      while (this.accept(","));
    }
    const initList: { name: string; args: Node[] }[] = [];
    if (isCtor && this.accept(":")) {
      do {
        const n = this.ident("a member to initialize");
        const close = this.is("{") ? "}" : ")";
        this.next();
        const args: Node[] = [];
        if (!this.is(close)) {
          do args.push(this.assignExpr());
          while (this.accept(","));
        }
        this.expect(close);
        initList.push({ name: n, args });
      } while (this.accept(","));
    }
    if (this.accept("=")) {
      // = default / = delete / = 0 (pure virtual)
      this.next();
      this.expect(";");
      return { k: "Func", name, ret, params, body: null, isStatic, className, isCtor, initList, line, endLine: line };
    }
    if (this.accept(";")) return { k: "Func", name, ret, params, body: null, isStatic, className, isCtor, initList, line, endLine: line };
    const body = this.block();
    return { k: "Func", name, ret, params, body, isStatic, className, isCtor, initList, line, endLine: body.endLine };
  }

  // ----------------------------------------------------------------- statements
  private block(): Node {
    const line = this.line();
    this.expect("{");
    const body: Node[] = [];
    while (!this.is("}")) {
      if (this.peek().k === "eof") this.fail("Missing '}' — a block was never closed", this.toks[this.toks.length - 1]);
      body.push(this.statement());
    }
    const endLine = this.next().line;
    return { k: "Block", body, line, endLine };
  }

  private statement(): Node {
    const t = this.peek();
    const line = t.line;
    if (t.k === "op" && t.v === "{") return this.block();
    if (t.k === "op" && t.v === ";") {
      this.pos++;
      return { k: "Empty", line };
    }
    if (t.k === "id") {
      switch (t.v) {
        case "if": {
          this.pos++;
          this.expect("(", "after if");
          const test = this.expr();
          this.expect(")", "to close the if condition");
          const cons = this.statement();
          const alt = this.accept("else") ? this.statement() : null;
          return { k: "If", test, cons, alt, line };
        }
        case "while": {
          this.pos++;
          this.expect("(", "after while");
          const test = this.expr();
          this.expect(")", "to close the while condition");
          return { k: "While", test, body: this.statement(), line };
        }
        case "do": {
          this.pos++;
          const body = this.statement();
          this.expect("while", "after do { … }");
          this.expect("(");
          const test = this.expr();
          this.expect(")");
          this.expect(";", "after do…while");
          return { k: "DoWhile", test, body, line };
        }
        case "for":
          return this.forStatement();
        case "switch":
          return this.switchStatement();
        case "return": {
          this.pos++;
          const arg = this.is(";") ? null : this.expr();
          this.expect(";", "after return");
          return { k: "Return", arg, line };
        }
        case "break":
          this.pos++;
          if (this.peek().k === "id") this.fail("Labeled break is not supported yet — use a flag variable or move the loop into a function and return.");
          this.expect(";", "after break");
          return { k: "Break", line };
        case "continue":
          this.pos++;
          if (this.peek().k === "id") this.fail("Labeled continue is not supported yet — use a flag variable instead.");
          this.expect(";", "after continue");
          return { k: "Continue", line };
        case "throw": {
          this.pos++;
          const arg = this.is(";") ? null : this.expr();
          this.expect(";", "after throw");
          return { k: "Throw", arg, line };
        }
        case "try":
          return this.tryStatement();
        case "goto":
          this.fail("goto is not supported");
      }
      if ((t.v === "struct" || t.v === "class") && this.peek(1).k === "id" && this.is("{", 2)) {
        this.pos++;
        this.classDecl(t.v === "struct", false);
        this.accept(";");
        return { k: "Empty", line };
      }
      if (t.v === "typedef") {
        this.typedef();
        return { k: "Empty", line };
      }
      // labeled statement (Java `outer:` loops)
      if (this.is(":", 1) && !this.isTypeName(t.v) && this.peek(1).k === "op") {
        this.pos += 2;
        return this.statement();
      }
      // C++17 structured binding: auto [a, b] = expr;  const auto& [k, v] = p;
      if (this.dialect === "cpp") {
        const save = this.pos;
        while (this.is("const")) this.pos++;
        if (this.accept("auto")) {
          this.accept("&");
          this.accept("&&");
          if (this.accept("[")) {
            const names: string[] = [];
            do names.push(this.ident());
            while (this.accept(","));
            this.expect("]");
            this.expect("=", "in structured binding");
            const init = this.expr();
            this.expect(";");
            return { k: "BindDecl", names, init, line };
          }
        }
        this.pos = save;
      }
      if (this.looksLikeDecl()) {
        const d = this.declaratorList(this.type(), line);
        return d;
      }
    }
    const expr = this.expr();
    this.expect(";", "at the end of the statement");
    return { k: "ExprStmt", expr, line };
  }

  /** `int a = 1, *p = &a, arr[3] = {1,2,3};` */
  private declaratorList(baseType: TypeRef, line: number): Node {
    const decls: Node[] = [];
    do {
      const ty: TypeRef = { ...baseType, dims: [...baseType.dims] };
      if (decls.length > 0) {
        ty.ptr = baseType.ptr;
        while (this.accept("*")) ty.ptr++;
        if (this.accept("&")) ty.ref = true;
      }
      const dline = this.line();
      const name = this.ident("a variable name");
      while (this.accept("[")) {
        ty.dims.push(this.is("]") ? null : this.expr());
        this.expect("]", "to close the array size");
      }
      let init: Node | null = null;
      let ctorArgs: Node[] | null = null;
      if (this.accept("=")) init = this.is("{") ? this.initList() : this.assignExpr();
      else if (this.is("(") && this.dialect === "cpp") {
        this.pos++;
        ctorArgs = [];
        if (!this.is(")")) {
          do ctorArgs.push(this.assignExpr());
          while (this.accept(","));
        }
        this.expect(")");
      } else if (this.is("{") && this.dialect === "cpp") init = this.initList();
      decls.push({ name, type: ty, init, ctorArgs, line: dline });
    } while (this.accept(","));
    this.expect(";", "after the declaration");
    return { k: "VarDecl", decls, line };
  }

  private initList(): Node {
    const line = this.line();
    this.expect("{");
    const items: Node[] = [];
    while (!this.is("}")) {
      if (this.is(".") && this.peek(1).k === "id" && this.is("=", 2)) {
        this.pos++;
        const field = this.next().v;
        this.pos++;
        items.push({ k: "Designated", field, value: this.is("{") ? this.initList() : this.assignExpr(), line: this.line() });
      } else items.push(this.is("{") ? this.initList() : this.assignExpr());
      if (!this.accept(",")) break;
    }
    this.expect("}", "to close the initializer list");
    return { k: "InitList", items, line };
  }

  private forStatement(): Node {
    const line = this.line();
    this.expect("for");
    this.expect("(", "after for");
    // range-for / enhanced for:  for (int x : v)
    if (this.looksLikeDecl()) {
      const save = this.pos;
      const ty = this.type();
      const name = this.ident();
      if (this.accept(":")) {
        const iterable = this.expr();
        this.expect(")");
        return { k: "ForEach", varType: ty, name, iterable, body: this.statement(), line };
      }
      this.pos = save;
    }
    // structured binding: for (auto [k, v] : m)
    if (this.dialect === "cpp" && this.is("auto") && (this.is("[", 1) || (this.is("&", 1) && this.is("[", 2)))) {
      this.pos++;
      this.accept("&");
      this.expect("[");
      const names: string[] = [];
      do names.push(this.ident());
      while (this.accept(","));
      this.expect("]");
      this.expect(":");
      const iterable = this.expr();
      this.expect(")");
      return { k: "ForEach", varType: { name: "auto", args: [], ptr: 0, ref: false, dims: [] }, name: null, names, iterable, body: this.statement(), line };
    }
    let init: Node | null = null;
    if (!this.is(";")) {
      if (this.looksLikeDecl()) init = this.declaratorList(this.type(), line);
      else {
        const exprs = [this.expr()];
        init = { k: "ExprStmt", expr: exprs[0], line };
        this.expect(";");
      }
    } else this.expect(";");
    const test = this.is(";") ? null : this.expr();
    this.expect(";", "in the for header");
    let update: Node | null = null;
    if (!this.is(")")) {
      update = this.expr();
    }
    this.expect(")", "to close the for header");
    return { k: "For", init, test, update, body: this.statement(), line };
  }

  private switchStatement(): Node {
    const line = this.line();
    this.expect("switch");
    this.expect("(");
    const disc = this.expr();
    this.expect(")");
    this.expect("{");
    const cases: { tests: Node[] | null; body: Node[]; line: number }[] = [];
    while (!this.is("}")) {
      const cl = this.line();
      if (this.accept("case")) {
        const tests = [this.ternary()];
        while (this.accept(",")) tests.push(this.ternary());
        if (!this.accept(":")) this.expect("->", "after case");
        cases.push({ tests, body: [], line: cl });
      } else if (this.accept("default")) {
        if (!this.accept(":")) this.expect("->");
        cases.push({ tests: null, body: [], line: cl });
      } else {
        if (cases.length === 0) this.fail("Expected 'case' or 'default' in switch");
        cases[cases.length - 1].body.push(this.statement());
      }
    }
    this.expect("}");
    return { k: "Switch", disc, cases, line };
  }

  private tryStatement(): Node {
    const line = this.line();
    this.expect("try");
    if (this.is("(")) this.fail("try-with-resources is not supported yet");
    const block = this.block();
    const catches: { types: string[]; name: string | null; body: Node; line: number }[] = [];
    while (this.is("catch")) {
      const cl = this.line();
      this.pos++;
      this.expect("(");
      const types: string[] = [];
      let name: string | null = null;
      if (this.accept("...")) types.push("...");
      else {
        do {
          const ty = this.type("an exception type");
          types.push(ty.name);
        } while (this.accept("|"));
        if (this.peek().k === "id") name = this.next().v;
      }
      this.expect(")");
      catches.push({ types, name, body: this.block(), line: cl });
    }
    const fin = this.accept("finally") ? this.block() : null;
    if (catches.length === 0 && !fin) this.fail("try needs at least one catch or finally");
    return { k: "Try", block, catches, fin, line };
  }

  // ----------------------------------------------------------------- expressions
  expr(): Node {
    const e = this.assignExpr();
    if (this.is(",")) {
      const list = [e];
      while (this.accept(",")) list.push(this.assignExpr());
      return { k: "Comma", list, line: e.line };
    }
    return e;
  }

  private assignExpr(): Node {
    // Java lambda: x -> ..., (a, b) -> ...
    if (this.dialect === "java") {
      const lam = this.tryJavaLambda();
      if (lam) return lam;
    }
    const left = this.ternary();
    const t = this.peek();
    if (t.k === "op" && ["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>=", ">>>="].includes(t.v)) {
      this.pos++;
      const value = this.is("{") ? this.initList() : this.assignExpr();
      return { k: "Assign", op: t.v, target: left, value, line: t.line };
    }
    return left;
  }

  private tryJavaLambda(): Node | null {
    const line = this.line();
    if (this.peek().k === "id" && this.is("->", 1)) {
      const name = this.next().v;
      this.pos++;
      return { k: "Lambda", params: [name], body: this.is("{") ? this.block() : this.assignExpr(), line };
    }
    if (this.is("(")) {
      let depth = 0;
      let j = this.pos;
      for (; j < this.toks.length; j++) {
        if (this.toks[j].v === "(") depth++;
        else if (this.toks[j].v === ")" && --depth === 0) break;
      }
      if (this.toks[j + 1]?.v === "->") {
        this.pos++;
        const params: string[] = [];
        while (!this.is(")")) {
          // optional types: (int a, int b)
          if (this.peek(1).k === "id") this.type();
          params.push(this.ident());
          this.accept(",");
        }
        this.pos += 2;
        return { k: "Lambda", params, body: this.is("{") ? this.block() : this.assignExpr(), line };
      }
    }
    return null;
  }

  private ternary(): Node {
    const test = this.binary(0);
    if (this.is("?")) {
      const line = this.next().line;
      const cons = this.assignExpr();
      this.expect(":", "in the ?: expression");
      const alt = this.assignExpr();
      return { k: "Ternary", test, cons, alt, line };
    }
    return test;
  }

  private static PREC: [string[], string][] = [
    [["||"], "Logical"],
    [["&&"], "Logical"],
    [["|"], "Binary"],
    [["^"], "Binary"],
    [["&"], "Binary"],
    [["==", "!="], "Binary"],
    [["<", "<=", ">", ">=", "instanceof"], "Binary"],
    [["<<", ">>", ">>>"], "Binary"],
    [["+", "-"], "Binary"],
    [["*", "/", "%"], "Binary"],
  ];

  private binary(level: number): Node {
    if (level >= Parser.PREC.length) return this.unary();
    const [ops, kind] = Parser.PREC[level];
    let left = this.binary(level + 1);
    for (;;) {
      const t = this.peek();
      if (!((t.k === "op" || (t.k === "id" && t.v === "instanceof")) && ops.includes(t.v))) break;
      this.pos++;
      if (t.v === "instanceof") {
        const ty = this.type();
        left = { k: "InstanceOf", expr: left, typeName: ty.name, line: t.line };
        continue;
      }
      const right = this.binary(level + 1);
      left = { k: kind, op: t.v, left, right, line: t.line };
    }
    return left;
  }

  private unary(): Node {
    const t = this.peek();
    const line = t.line;
    if (t.k === "op") {
      if (["++", "--"].includes(t.v)) {
        this.pos++;
        return { k: "PreInc", op: t.v, arg: this.unary(), line };
      }
      if (["-", "+", "!", "~", "*", "&"].includes(t.v)) {
        this.pos++;
        return { k: "Unary", op: t.v, arg: this.unary(), line };
      }
      if (t.v === "(") {
        // cast: (int) x, (struct Node*) malloc(...)
        const save = this.pos;
        this.pos++;
        const ty = this.tryType(false);
        if (ty && this.is(")")) {
          this.pos++;
          const nt = this.peek();
          const startsExpr = nt.k !== "op" || ["(", "-", "+", "!", "~", "*", "&", "++", "--"].includes(nt.v);
          if (startsExpr && !(nt.k === "op" && ["-", "+", "*", "&"].includes(nt.v) && !PRIMITIVES.has(ty.name))) {
            return { k: "Cast", type: ty, expr: this.unary(), line };
          }
        }
        this.pos = save;
      }
    }
    if (t.k === "id") {
      if (t.v === "sizeof") {
        this.pos++;
        if (this.is("(")) {
          const save = this.pos;
          this.pos++;
          const ty = this.tryType(false);
          if (ty && this.accept(")")) return { k: "Sizeof", type: ty, line };
          this.pos = save;
        }
        return { k: "Sizeof", expr: this.unary(), line };
      }
      if (t.v === "new") return this.newExpr();
      if (t.v === "delete") {
        this.pos++;
        const isArray = this.is("[") ? (this.pos += 2, true) : false;
        return { k: "Delete", arg: this.unary(), isArray, line };
      }
    }
    return this.postfix(this.primary());
  }

  private newExpr(): Node {
    const line = this.line();
    this.expect("new");
    const save = this.pos;
    const ty = this.tryType(true);
    if (!ty) this.fail("Expected a type after new");
    // `new int[n]`, `new int[n][m]`, `new int[]{1,2}`
    if (this.is("[")) {
      const dims: (Node | null)[] = [];
      while (this.accept("[")) {
        dims.push(this.is("]") ? null : this.expr());
        this.expect("]");
      }
      const init = this.is("{") ? this.initList() : null;
      return { k: "NewArray", type: ty, dims, init, line };
    }
    if (ty.dims.length > 0 && this.is("{")) {
      return { k: "NewArray", type: { ...ty, dims: [] }, dims: ty.dims, init: this.initList(), line };
    }
    const args: Node[] = [];
    if (this.accept("(")) {
      if (!this.is(")")) {
        do args.push(this.assignExpr());
        while (this.accept(","));
      }
      this.expect(")", "to close the constructor arguments");
      if (this.is("{") && this.dialect === "java") return this.anonymousClass(ty, line);
    } else if (this.is("{") && this.dialect === "cpp") {
      const il = this.initList();
      args.push(...il.items);
    }
    void save;
    return { k: "New", type: ty, args, line };
  }

  /**
   * `new Comparator<T>() { public int compare(T a, T b) { ... } }` — an anonymous class
   * implementing one method becomes a lambda with that body (so it captures locals the
   * same way). Anonymous classes with fields or several methods are not supported.
   */
  private anonymousClass(ty: TypeRef, line: number): Node {
    const startLine = this.peek().line;
    const before = this.prog.classes.length;
    const cls = this.classBody(`${ty.name}$anon${line}`, false, null, line);
    this.prog.classes.length = Math.min(this.prog.classes.length, before); // not a real program class
    this.typeNames.delete(cls.name);
    const methods = cls.methods.filter((m) => !m.isCtor);
    if (cls.fields.length > 0 || methods.length !== 1)
      this.fail("Anonymous classes are supported only when they implement exactly one method and declare no fields — use a named class here.", this.toks.find((x) => x.line === startLine));
    const m = methods[0];
    if (!m.body) this.fail("The anonymous class method has no body", this.peek());
    return { k: "Lambda", params: m.params.map((p) => p.name), body: m.body, line, method: m.name };
  }

  private postfix(e: Node): Node {
    for (;;) {
      const t = this.peek();
      if (t.k !== "op") break;
      if (t.v === "(") {
        this.pos++;
        const args: Node[] = [];
        if (!this.is(")")) {
          do args.push(this.assignExpr());
          while (this.accept(","));
        }
        this.expect(")", "to close the call");
        e = { k: "Call", callee: e, args, line: t.line };
      } else if (t.v === "[") {
        this.pos++;
        const index = this.expr();
        this.expect("]", "to close the index");
        e = { k: "Index", obj: e, index, line: t.line };
      } else if (t.v === "." || t.v === "->") {
        this.pos++;
        if (this.is("<")) {
          // Java explicit generic call: Collections.<Integer>emptyList()
          while (!this.is(">")) this.pos++;
          this.pos++;
        }
        const name = this.ident("a member name");
        e = { k: "Member", obj: e, name, arrow: t.v === "->", line: t.line };
      } else if (t.v === "++" || t.v === "--") {
        this.pos++;
        e = { k: "PostInc", op: t.v, arg: e, line: t.line };
      } else if (t.v === "::" && this.dialect === "java") {
        this.pos++;
        const name = this.accept("new") ? "new" : this.ident("a method name after ::");
        e = { k: "MethodRef", target: e, name, line: t.line };
      } else break;
    }
    return e;
  }

  private primary(): Node {
    const t = this.next();
    const line = t.line;
    switch (t.k) {
      case "num":
        return { k: "Num", value: t.num, isFloat: !!t.isFloat, isLong: !!t.isLong, line };
      case "str":
        return { k: "Str", value: t.v, line };
      case "char":
        return { k: "Char", value: t.num, line };
      case "eof":
        this.fail("Unexpected end of file — is a ')' or '}' missing?", t);
    }
    if (t.k === "op") {
      if (t.v === "(") {
        const e = this.expr();
        this.expect(")", "to close the parenthesis");
        return e;
      }
      if (t.v === "[" && this.dialect === "cpp") return this.cppLambda(line);
      if (t.v === "{" && this.dialect === "cpp") {
        this.pos--;
        return this.initList();
      }
      this.fail(`Unexpected '${t.v}'`, t);
    }
    // identifiers & keywords
    switch (t.v) {
      case "true":
        return { k: "Bool", value: true, line };
      case "false":
        return { k: "Bool", value: false, line };
      case "null":
      case "nullptr":
      case "NULL":
        return { k: "Null", line };
      case "this":
        return { k: "This", line };
      case "super":
        return { k: "Super", line };
    }
    let name = t.v;
    // fully-qualified Java names: java.util.Arrays.sort(...) → Arrays.sort(...)
    if (this.dialect === "java" && (name === "java" || name === "javax")) {
      while (this.is(".") && this.peek(1).k === "id" && /^[a-z]/.test(this.peek(1).v)) this.pos += 2;
      if (this.is(".") && this.peek(1).k === "id") {
        this.pos++;
        name = this.next().v;
      }
    }
    // std::x, Class::member (Java: method reference, handled in postfix)
    while (this.is("::") && this.dialect !== "java") {
      this.pos++;
      const member = this.ident();
      if (name === "std") name = member;
      else return this.postfix({ k: "Member", obj: { k: "Ident", name, line }, name: member, arrow: false, isStatic: true, line });
    }
    // typed temporaries / functional casts: vector<int>(n, 0), pair<int,int>(1,2), greater<int>(), int(x)
    if ((LIBRARY_TYPES.has(name) || this.typeNames.has(name) || PRIMITIVES.has(name)) && (this.is("<") || this.is("("))) {
      const save = this.pos;
      this.pos--;
      const ty = this.tryType(true);
      if (ty && (this.is("(") || this.is("{"))) {
        const open = this.next().v;
        const close = open === "(" ? ")" : "}";
        const args: Node[] = [];
        if (!this.is(close)) {
          do args.push(this.assignExpr());
          while (this.accept(","));
        }
        this.expect(close);
        if (PRIMITIVES.has(ty.name) && args.length === 1) return { k: "Cast", type: ty, expr: args[0], line };
        return { k: "New", type: ty, args, line, temporary: true };
      }
      this.pos = save;
    }
    return { k: "Ident", name, line };
  }

  private cppLambda(line: number): Node {
    // capture list is ignored: all captures behave by reference
    while (!this.is("]")) this.pos++;
    this.expect("]");
    const params: string[] = [];
    if (this.accept("(")) {
      if (!this.is(")")) {
        do {
          this.type();
          params.push(this.ident());
        } while (this.accept(","));
      }
      this.expect(")");
    }
    while (this.is("mutable")) this.pos++;
    if (this.accept("->")) this.type();
    return { k: "Lambda", params, body: this.block(), line };
  }
}

function normalizePrimitive(words: string[]): string {
  const w = words.filter((x) => x !== "signed");
  const has = (x: string) => w.includes(x);
  if (has("double")) return "double";
  if (has("float")) return "float";
  if (has("char")) return "char";
  if (has("short")) return "short";
  if (w.filter((x) => x === "long").length >= 1) return "long";
  if (has("_Bool")) return "bool";
  if (has("size_t") || has("uint64_t") || has("int64_t") || has("ll")) return "long";
  if (has("int32_t") || has("uint32_t")) return "int";
  if (has("unsigned") && w.length === 1) return "int";
  if (w.length === 0) return "int";
  return w.find((x) => x !== "unsigned") ?? "int";
}
