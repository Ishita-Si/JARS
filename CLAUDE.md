# CLAUDE.md — JARS (Code, Visualized)

JARS is a data-structure & algorithm visualizer. The user pastes Python, Java,
C, C++ or JS/TS; an engine **actually executes it** inside a sandboxed Web
Worker in the browser, records a `TraceStep` at every meaningful point, and the
UI plays that trace back (editor line highlight, structure canvases, variables,
call stack, heap, output, hints, timeline).

See `PLAN.md` for status, remaining work and known limitations. `README.md` is user-facing.

## Layout

```
frontend/                 Next.js 14 (app router) + TS strict + Tailwind + Zustand + Monaco
  app/visualizer/page.tsx main screen (language tabs, examples, split/stacked layout)
  lib/trace/              THE CONTRACT: types.ts (TraceStep/ExecutionTrace/Diagnostic),
                          display.ts (display-value helpers), recorder.ts (steps, output, limits)
  lib/engine/             worker.ts (sandbox; dispatches by language), runner.ts (timeout → terminate)
  lib/languages/
    javascript/           tree-walking interpreter over @babel/parser AST
    python/               tracer.ts (Python source run under sys.settrace) + runPython.ts (Pyodide glue)
    cfamily/              lexer → parser (dialect c|cpp|java) → runtime + interpreter
    registry.ts           LANGUAGES (label, monaco id, engine text, limitations, examples)
    examples.ts           starter programs per language (all executed by tests/examples.test.ts)
  lib/visualization/      detect.ts (shape detection → Structure[] with pointers/meta),
                          buildRecursionTree.ts
  lib/analysis/analyze.ts patterns + hints (confirmed vs possible)
  components/viz/         one renderer per StructKind + registry.tsx (kind → view)
  components/             CodeEditor, Timeline, VisualizationCanvas, panels
  store/useExecutionStore.ts  language/code/stdin, async run via runner, playback
  scripts/copy-pyodide.mjs    copies node_modules/pyodide → public/pyodide (postinstall/predev/prebuild)
  tests/                  Vitest (javascript, python via Pyodide in Node, cfamily, examples, analysis)

backend/                  FastAPI + SQLModel (SQLite) — optional; auth, saved sessions, AI insights
  routers/insights.py     ANTHROPIC_API_KEY (anthropic SDK) or GEMINI_API_KEY (REST)
```

## Data flow

1. `runCode()` → `runInSandbox({language, code, stdin})` → worker runs the engine → `ExecutionTrace`.
2. `analyze(trace, code)` → `{patterns, hints}`.
3. Every component renders purely from `trace.steps[currentIndex]` (+ the previous
   step for change highlights). Program output = `trace.output.slice(0, step.outputLength)`.
4. Canvases are **shape-driven, never algorithm-specific**: `detectStructures(step)`
   classifies scope values (and declared `step.types`) into kinds; never hardcode
   variable names of a particular example.

## Conventions

- Every engine must emit the `lib/trace/types.ts` shape. Values are **display
  values** (plain data: arrays, `{__id, __class, ...fields}`, `{__kind:"map"|"set"|"ref"|"ptr"|"uninit"}`,
  functions as `"ƒ name()"`). Keys starting with `__` are metadata; never render them.
- Step messages are plain text. Never render trace text as HTML.
- Unsupported language constructs must fail with an explicit `unsupported`
  error naming the construct — never silently misbehave. Don't claim support
  in `registry.ts` for anything that isn't tested.
- New structure kind = classify it in `detect.ts` (mutually exclusive with
  existing kinds) + a renderer in `components/viz/` + an entry in `registry.tsx`.
- New engine feature = a test in `tests/` first; bundled examples must keep passing.
- Diagnostics: `confirmed: true` only for things observed during the run.
  Hints explain and point to lines; they never contain rewritten code.
- Limits: `DEFAULT_STEP_LIMIT` 20000, call depth ~400, worker timeout 10 s (90 s first Python load).
- zustand selectors must return stable references (select the object, derive arrays outside).
- `"use client"` on components touching stores; Monaco via `dynamic(..., { ssr: false })`.
- Styling: Tailwind tokens from `tailwind.config.ts` (`bg`, `surface-2`, `ink-dim`, `indigo`, `amber`, `coral`, ...). Dark theme only.
- Path alias `@/*` → `frontend/*`.
- Backend: routers stay thin; auth via `Depends(get_current_user)`; schemas in
  `schemas.py`, tables in `models.py`. Backend runs from inside `backend/`.

## Commands

```bash
# frontend (from frontend/)
npm install
npm run dev          # http://localhost:3000  → /visualizer
npm run typecheck    # tsc --noEmit  — run after every TS change
npm test             # vitest (Python tests boot Pyodide from node_modules; ~1 min)
npm run lint
npm run build

# backend (from backend/)  — .venv lives at repo root
pip install -r requirements.txt
uvicorn main:app --reload   # http://localhost:8000/docs
```

UI changes: also check /visualizer in a browser (the worker and Pyodide only
run there), including a narrow (<1024px) viewport.

## Gotchas

- The root `.gitignore` used to contain a bare `lib/` rule (Python template)
  which silently ignored `frontend/lib/` — the whole engine. It is now
  `/lib/`. If you add ignore rules, check `git check-ignore -v frontend/lib/api.ts`.
- Auth (done in a separate session): `backend/config.py` loads `backend/.env` and is imported
  first by `main.py`; the access token lives in memory (15 min) with a rotating HttpOnly
  refresh cookie; `/reset-password` page; backend tests in `backend/tests`
  (`pip install -r requirements-dev.txt`, then `python -m pytest` from `backend/`).
- CI: `.github/workflows/ci.yml` runs typecheck, lint, vitest and build for the frontend, and pytest for the backend.
- Share links (`lib/share.ts`) live in the URL fragment; keep `MAX_CODE` and the `{l,c,i}` shape backward-compatible.
- Java method references and single-method anonymous classes are compiled to `Lambda`s
  (`MethodRef` body / the method body); streams are eager `ArrObj` with `cls === "Stream"`.
- `public/pyodide/` is generated (gitignored); if Python fails to load, rerun
  `node scripts/copy-pyodide.mjs`.
- The C-family parser is backtracking; when adding syntax, check
  `looksLikeDecl()` and template `>`/`>>`/`>>>` splitting.
- Never commit `.env`, `.env.local`, `jars.db`, `.idea/`, `.venv/`.
