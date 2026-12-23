# JARS — Plan & status

Goal: paste real code in Python, Java, C, C++ or JavaScript. It is genuinely
executed (sandboxed, in the browser), and every data structure in scope is drawn
and animated step by step. There are no canned per-algorithm animations, and no
language or feature is claimed unless it actually works.

## Architecture (current)

```
code ──► lib/engine/runner.ts ──postMessage──► lib/engine/worker.ts  (Web Worker sandbox, hard timeout)
                                                  ├─ javascript: lib/languages/javascript  (own interpreter over Babel AST)
                                                  ├─ python:     lib/languages/python      (CPython/Pyodide + sys.settrace)
                                                  └─ c/cpp/java: lib/languages/cfamily     (own lexer/parser/interpreter)
                       ◄── ExecutionTrace (lib/trace/types.ts) ──
store/useExecutionStore ─► lib/analysis/analyze.ts (patterns + hints)
components/* render from trace.steps[currentIndex]
  lib/visualization/detect.ts  (shape detection → Structure[])
  components/viz/registry.tsx  (kind → renderer)
```

## Done

- [x] `.gitignore` no longer ignores `frontend/lib/` (was a bare `lib/` rule).
- [x] `.env.example` files fixed and restored.
- [x] **Trace contract** (`lib/trace/`): language-agnostic `TraceStep` with
      frames, declared types, args/return values, heap cells, plain-text
      messages, partial-line output; `Diagnostic` with `confirmed` vs possible.
- [x] **JavaScript/TS engine** rewritten: block scopes fixed, classes, Map/Set,
      destructuring, spread/rest, optional chaining, try/catch/finally,
      switch, for-of/in, do-while, labels, TS enums/annotations; a separate
      step for each mutation; final failing loop check recorded; sandboxed
      natives (no `constructor`/`__proto__` escape).
- [x] **Python**: real CPython 3 via Pyodide, traced with `sys.settrace`
      (only user frames); dict/set/deque/objects/`__slots__`/cycles; stdin;
      step limit; js/pyodide bridge imports blocked. Pyodide is served from
      `/pyodide/` (copied by `scripts/copy-pyodide.mjs`), not a CDN.
- [x] **C / C++ / Java** engine: structs, pointers + pointer arithmetic,
      simulated heap (malloc/calloc/realloc/free, new/delete) with leak,
      use-after-free, double-free, NULL, out-of-bounds, uninitialized-read,
      signed-overflow and division-by-zero detection; classes, inheritance,
      constructors and init lists, references, lambdas, structured bindings;
      STL vector/stack/queue/deque/priority_queue/map/set/unordered_*/pair/string;
      Java arrays, ArrayList/LinkedList/HashMap/TreeMap/HashSet/Stack/ArrayDeque/
      PriorityQueue/StringBuilder/Scanner, exceptions with Java-style messages;
      printf/cout/System.out formatting rules (integer division, %g, Java doubles).
- [x] **Sandbox**: all execution in a dedicated Web Worker that is terminated
      on timeout (10 s, 90 s for the first Python load). Nothing runs on the server.
- [x] **Visualizations**:
  - The shape-driven detector absorbs pointer variables into their structure as badges.
  - Renderers cover arrays (with bars, cells touched by the current comparison, and index pointers), strings, 2-D grids/DP tables, singly/doubly linked lists (with cycles), binary trees (BST/AVL height/RB colour), n-ary trees/tries, and heaps (as a tree plus the array).
  - Graphs come from adjacency maps, lists or matrices, directed or undirected, weighted, with visited/frontier/distance overlays.
  - Also stack, queue/deque, hash map, set, union-find (with rank and groups), plain objects, the C/C++ heap memory panel, and a call tree that can be clicked to jump to a call.
- [x] **Analysis** (`lib/analysis/analyze.ts`):
  - Patterns come from the run itself: recursion, memoization, binary search, two pointers, sliding window, fast/slow, sorting, nested loops, BFS/DFS/Dijkstra, DP, plus each detected structure.
  - Each hint is marked *observed* or *possible*. They cover runtime-error explanations, a loop that makes no progress, recursion whose arguments never change, functions that only sometimes return, and the engines' diagnostics.
  - Static suspicions (off-by-one `<=`, `=` in a condition, mutable defaults, gets) are marked *possible*.
  - Hints explain and point to a line; they never rewrite code. They show as Monaco squiggles plus an Insights panel.
- [x] **UI**:
  - Language tabs, an examples menu per language, a stdin box, and an engine info popover that lists what isn't supported.
  - A nudge when the code looks like a different language than the one selected.
  - Error banner, error and diagnostic markers on the timeline.
  - Keyboard: ←/→/Space/Home/End, and Ctrl/⌘+Enter to run.
  - Speeds from 0.25× to 10×. The step message is plain text (the old `dangerouslySetInnerHTML` XSS is gone).
  - Responsive: split panes on desktop, stacked panes with a sticky timeline on mobile.
- [x] **Learning tools**:
  - Breakpoints (click the editor gutter); continue to the next one (`c`, "● next bp"); play pauses on them.
  - Step over / step back over / step out (Shift+→ / Shift+← / Shift+↑).
  - Share links: the code, language and stdin travel compressed in the URL fragment (`#s=…`), so nothing is sent to a server.
  - Measured run stats in Insights: steps, calls, max depth, condition checks, writes, alloc/free and the hottest loop.
  - The call tree marks repeated calls (same arguments) and memo cache hits.
  - Chips to show or hide individual structures.
- [x] **More structure views**: segment trees (drawn as a tree; the 0- or 1-based root is inferred from the data) and Fenwick trees (each cell's covered range), chosen by variable name plus numeric contents.
- [x] **Engine coverage added**:
  - C: function-like and multi-line macros; `#if/#ifdef/#ifndef/#elif/#else/#endif/#undef`, with `defined`, `! && ||` and comparisons.
  - C++: `map/set` iterator loops (`begin/end`, `++/--`, `*it`, `it->first/second`, writes through `it->second`), `::iterator` types and `set::lower_bound/upper_bound`.
  - Java: interface default methods, `@Annotations`, single-method anonymous classes, method references (`Class::static`, `Type::instance`, `obj::m`, `X::new`) and eager streams (`filter/map/sorted/distinct/limit/skip/reduce/sum/count/min/max/average/anyMatch/…`, `collect(toList/toSet/joining)`, `IntStream.range`), plus Optional, `Comparator.comparing(...).reversed()/thenComparing`, `replaceAll` and `removeIf`.
  - JS: regular expressions (literals, `new RegExp`, `test/exec/match/matchAll/search/replace/split`) on the host engine inside the worker. Builtins such as `Number` now work as callbacks (`.map(Number)`).
- [x] **Tooling**: ESLint (`next/core-web-vitals`), favicon, and CI (`.github/workflows/ci.yml`: typecheck, lint, vitest, build; backend pytest).
- [x] **Tests** (`npm test`, Vitest): 116 tests.
  - Every bundled example runs on its real engine and its output is checked.
  - Each language has feature tests, plus error, limit and sandbox tests, detection tests and analysis tests.
- [x] Ask JARS backend (`routers/insights.py`) supports ANTHROPIC_API_KEY (Claude
      via SDK) or GEMINI_API_KEY (REST).

## Remaining work

- [x] Backend: `anthropic>=2.25.0` in requirements.txt; both AI keys documented in
      `backend/.env.example`.
- [x] Backend auth rework (done in a parallel session): `backend/config.py` loads `.env`; JWT secret refused if it is a placeholder; in-memory access token + rotating HttpOnly refresh cookie; password reset; 36 pytest tests (`backend/tests`).
- [ ] Backend: lifespan instead of `@app.on_event("startup")` (main.py), timezone-aware
      datetimes instead of `datetime.utcnow` (models.py).
- [ ] Engine coverage:
  - C++: user templates, operator overloading, reverse iterators, multiset/multimap.
  - Java: anonymous classes with fields, `Collectors.groupingBy/counting`, lazy/infinite streams, generics checking.
  - C: `#`/`##` in macros, unions, goto.
  - JS: async/generators.
- [ ] Visualizations: B-trees use the generic n-ary view; bloom filter / LRU (map+list)
      have no dedicated view; no animated transitions between steps beyond CSS.
- [ ] Learning: step-type filter (e.g. "only show writes").

## Known limitations

- Pointer badges on arrays come from integer variables with index-like names
  (`i`, `lo`, `mid`, `left` …) or from C pointers into the array; other names are not shown.
- Linked-list/tree detection keys off field names (`next`, `left`/`right`,
  `children`); a node type using other names shows as a plain object.
- HashMap / unordered_map iterate in insertion order (real Java/C++ order differs).
- Integers above 2^53 lose precision in C/C++/Java (a diagnostic says so).
- Program output for a step shows lines completed so far; Python `print(end="")` partial
  lines appear when the line completes.
- The step limit is 20,000 steps; long runs stop with an explanation of the hottest loop.
- Python's first run downloads ~10 MB (cached by the browser afterwards).
- Segment/Fenwick trees are recognised by name (`seg`, `tree`, `segtree`, `bit`, `fenwick`, …) and numeric contents; other names show as arrays.
- Java streams run eagerly, one stage at a time, so `peek` order differs from real Java's element-by-element pipeline.
