# JARS — Code, Visualized.

Paste a program in **Python, Java, C, C++ or JavaScript/TypeScript**. JARS
really executes it and records every step: the line, every variable, the call
stack, the heap, and the output so far. It then draws whatever data structures
your code builds and lets you play the run forward and backward.

Nothing is a canned animation. Canvases are chosen by the *shape* of the values
in scope (a node with `next` is a linked list, `left`/`right` a tree, a map of
lists a graph, a declared `stack<int>` a stack …), so your own code gets
visualized, not just the bundled examples.

## How code runs (and where)

All execution happens **in your browser, inside a sandboxed Web Worker** that
is terminated if it runs too long. Your code never runs on the JARS server.

| Language | Engine | Notes |
|---|---|---|
| Python | Real CPython 3 (Pyodide/WebAssembly) traced with `sys.settrace` | first run downloads ~10 MB; `js`/`pyodide` bridge modules blocked |
| JavaScript / TS | JARS interpreter over a Babel AST | no `eval`/`Function`; natives whitelisted |
| C, C++, Java | JARS interpreter (own lexer, parser, runtime) | simulated heap with leak / use-after-free / out-of-bounds / NULL detection |

Each language's "not supported yet" list is shown in the app (the **i** button
next to Run) and in [PLAN.md](PLAN.md). Unsupported constructs stop with an
explicit message instead of misbehaving.

## Features

- **Visualizations**:
  - arrays (bar view, index pointers, cells being compared), strings, 2-D grids and DP tables
  - singly/doubly linked lists (cycles detected), binary trees (BST/AVL/red-black), n-ary trees and tries
  - heaps (as a tree plus the backing array), segment trees and Fenwick trees, stacks, queues and deques, hash maps, sets, union-find
  - graphs drawn as node-edge diagrams from adjacency maps, lists or matrices, with visited, frontier and distance overlays
  - the C/C++ heap memory, and a call tree you can click to jump to a call (repeated calls and memo cache hits are marked)
  - chips above the canvas show or hide individual structures
- **Playback**: play/pause, step forward/back, scrub, 0.25×–10× speed;
  keyboard ←/→/Space/Home/End; Ctrl/⌘+Enter runs.
- **Debugging**: click the editor gutter to set breakpoints (`c` continues to the next one);
  step over / back over / out with Shift+→ / Shift+← / Shift+↑.
- **Share**: the *share* button copies a link with your code, language and stdin
  compressed into the URL fragment, so nothing is uploaded.
- **Insights**:
  - JARS detects the techniques your run used (recursion, binary search, two pointers, sliding window, BFS/DFS/Dijkstra, DP …).
  - Hints are clearly labelled *observed* (it happened in this run) or *possible* (a suspicion from the source).
  - They explain the problem and point to the line. They never rewrite your code.
  - Counts measured from the run: steps, calls, max depth, condition checks, writes, allocations and the hottest loop.
- **stdin** box for `input()` / `scanf` / `cin` / `Scanner`.
- Optional backend: accounts, saved sessions, and "Ask JARS" (LLM explanation of
  the current step via Claude or Gemini).

## Project structure

```
frontend/                     Next.js 14 · TypeScript · Tailwind · Zustand · Monaco
  app/visualizer/page.tsx     the editor + visualizer screen
  lib/trace/                  ExecutionTrace contract every engine emits
  lib/engine/                 Web Worker sandbox + runner (timeouts)
  lib/languages/              javascript/ · python/ · cfamily/ (C, C++, Java) · registry · examples
  lib/visualization/          detect.ts (shape detection), buildRecursionTree.ts
  lib/analysis/               patterns + hints
  components/viz/             one renderer per structure kind + registry
  components/                 editor, timeline, panels
  tests/                      Vitest suites (every bundled example runs on its real engine)
backend/                      FastAPI · SQLModel (SQLite) — auth, sessions, insights
```

## Running locally

```bash
cd frontend
npm install          # also copies the Pyodide runtime into public/pyodide
npm run dev          # http://localhost:3000/visualizer
npm test             # engine, detection and analysis tests
npm run typecheck
npm run lint
```

Copy `frontend/.env.example` to `frontend/.env.local` if the backend is not on
`http://localhost:8000`.

Backend (optional):

```bash
cd backend
python -m venv .venv && . .venv/Scripts/activate   # or source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env    # set JWT_SECRET; for Ask JARS set ANTHROPIC_API_KEY or GEMINI_API_KEY
uvicorn main:app --reload    # http://localhost:8000/docs
```
