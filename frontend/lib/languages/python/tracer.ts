/**
 * Python source of the tracer that runs *inside* Pyodide (CPython compiled to
 * WebAssembly, executing in a Web Worker). It executes the user's program with
 * `sys.settrace`, snapshots every user frame at each event, and returns the
 * trace as JSON in the shared ExecutionTrace shape (see lib/trace/types.ts).
 *
 * Kept as a TS string so it bundles with the worker and runs in Node tests.
 * Non-finite floats are encoded as "__inf__" / "__-inf__" / "__nan__" and
 * revived on the JS side (JSON has no Infinity / NaN).
 */
export const PYTHON_TRACER_SOURCE = String.raw`
import sys, json, math, builtins, io, types
from collections import deque as _deque

class _JarsStepLimit(BaseException):
    pass

class _JarsOut:
    def __init__(self, lines):
        self.lines = lines
        self.partial = False
    def write(self, s):
        s = str(s)
        if not s:
            return 0
        parts = s.split("\n")
        for i, part in enumerate(parts):
            if i == 0 and self.partial and self.lines:
                self.lines[-1] += part
            elif i < len(parts) - 1 or part != "":
                self.lines.append(part)
        self.partial = not s.endswith("\n")
        return len(s)
    def flush(self):
        pass
    def isatty(self):
        return False

_JARS_HIDDEN = (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, type, types.MethodType)
_JARS_SKIP_FRAMES = {"<genexpr>", "<listcomp>", "<dictcomp>", "<setcomp>"}
_JARS_BLOCKED_MODULES = {"js", "pyodide", "pyodide_js", "_pyodide", "micropip", "pyodide.ffi", "pyodide.http"}

def _jars_run(code, stdin_text, step_limit):
    steps = []
    output = []
    out = _JarsOut(output)
    ids = {}
    keep = []
    budget = [0]
    prev_scope = [{}]

    def oid(o):
        k = id(o)
        if k not in ids:
            ids[k] = len(ids) + 1
            keep.append(o)  # keep alive so ids stay unique for the whole run
        return ids[k]

    def disp(v, path, depth):
        if v is None or isinstance(v, bool):
            return v
        if isinstance(v, int):
            return v if -9007199254740991 <= v <= 9007199254740991 else str(v)
        if isinstance(v, float):
            if math.isnan(v):
                return "__nan__"
            if math.isinf(v):
                return "__inf__" if v > 0 else "__-inf__"
            return v
        if isinstance(v, str):
            return v if len(v) <= 300 else v[:300] + "…"
        if isinstance(v, (types.FunctionType, types.BuiltinFunctionType, types.MethodType)):
            return "\u0192 " + getattr(v, "__name__", "fn") + "()"
        if isinstance(v, type):
            return "\u0192 class " + v.__name__
        if isinstance(v, types.ModuleType):
            return "\u0192 module " + v.__name__
        budget[0] -= 1
        if depth > 40 or budget[0] < 0:
            return "…"
        k = id(v)
        if k in path:
            return ["↺"] if isinstance(v, list) else {"__kind": "ref", "id": oid(v)}
        path.add(k)
        try:
            if isinstance(v, (list, tuple, _deque)):
                return [disp(x, path, depth + 1) for x in list(v)[:1000]]
            if isinstance(v, dict):
                return {"__kind": "map", "__id": oid(v), "__class": type(v).__name__,
                        "entries": [[disp(a, path, depth + 1), disp(b, path, depth + 1)] for a, b in list(v.items())[:500]]}
            if isinstance(v, (set, frozenset)):
                try:
                    items = sorted(v)
                except Exception:
                    items = list(v)
                return {"__kind": "set", "__id": oid(v), "__class": type(v).__name__,
                        "items": [disp(x, path, depth + 1) for x in items[:500]]}
            fields = None
            d = getattr(v, "__dict__", None)
            if isinstance(d, dict):
                fields = d
            elif hasattr(type(v), "__slots__"):
                fields = {s: getattr(v, s) for s in type(v).__slots__ if hasattr(v, s)}
            if fields is not None:
                o = {"__id": oid(v), "__class": type(v).__name__}
                for a, b in list(fields.items()):
                    if not a.startswith("__"):
                        o[a] = disp(b, path, depth + 1)
                return o
            return repr(v)[:200]
        finally:
            path.discard(k)

    def visible(d):
        vals, tys = {}, {}
        for k, v in list(d.items()):
            if k.startswith("__") or isinstance(v, _JARS_HIDDEN):
                continue
            budget[0] = 3000
            vals[k] = disp(v, set(), 0)
            tys[k] = type(v).__name__
        return vals, tys

    def user_frames(frame):
        fs = []
        f = frame
        while f is not None:
            if f.f_code.co_filename == "<user>" and f.f_code.co_name not in _JARS_SKIP_FRAMES:
                fs.append(f)
            f = f.f_back
        fs.reverse()
        return fs

    def fname(f):
        n = getattr(f.f_code, "co_qualname", f.f_code.co_name)
        return "<main>" if n == "<module>" else n

    def record(kind, frame, message, line=None, extra=None, final=False):
        if len(steps) >= step_limit:
            raise _JarsStepLimit()
        fs = user_frames(frame)
        frames = []
        for f in fs:
            vals, _ = visible(f.f_globals if f.f_code.co_name == "<module>" else f.f_locals)
            frames.append({"name": fname(f), "line": f.f_lineno, "locals": vals})
        gvals, gtys = visible(frame.f_globals)
        scope, tys = dict(gvals), dict(gtys)
        if frame.f_code.co_name != "<module>":
            lvals, ltys = visible(frame.f_locals)
            scope.update(lvals)
            tys.update(ltys)
        if message is None:
            changed = []
            prev = prev_scope[0]
            for k, v in scope.items():
                if k not in prev or json.dumps(prev[k], default=str) != json.dumps(v, default=str):
                    changed.append(k)
            if changed:
                kind = "assign"
                shown = []
                for k in changed[:3]:
                    s = json.dumps(scope[k], default=str)
                    shown.append(k + " = " + (s if len(s) < 60 else s[:57] + "…"))
                message = ", ".join(shown) + (" …" if len(changed) > 3 else "")
            else:
                message = "line " + str(line if line is not None else frame.f_lineno)
        if final:
            message = "program finished" if kind == "line" else message + " — program finished"
        prev_scope[0] = scope
        step = {"type": kind, "line": line if line is not None else frame.f_lineno, "column": None,
                "message": message, "callStack": [fname(f) for f in fs], "frames": frames,
                "scope": scope, "types": tys, "outputLength": len(output)}
        if extra:
            step.update(extra)
        steps.append(step)

    def short(v):
        s = json.dumps(v, default=str)
        return s if len(s) < 60 else s[:57] + "…"

    def tracer(frame, event, arg):
        code_obj = frame.f_code
        if code_obj.co_filename != "<user>" or code_obj.co_name in _JARS_SKIP_FRAMES:
            return None
        if event == "call":
            if code_obj.co_name == "<module>":
                return tracer
            n = code_obj.co_argcount + code_obj.co_kwonlyargcount
            names = code_obj.co_varnames[:n]
            budget[0] = 3000
            args = [disp(frame.f_locals.get(a), set(), 0) for a in names]
            label = fname(frame) + "(" + ", ".join(short(a) for a in args) + ")"
            record("call", frame, "call " + label, line=frame.f_lineno, extra={"args": args})
        elif event == "line":
            record("line", frame, None)
        elif event == "return":
            budget[0] = 3000
            rv = disp(arg, set(), 0)
            if code_obj.co_name == "<module>":
                record("line", frame, None, line=frame.f_lineno, final=True)
            else:
                record("return", frame, "return from " + fname(frame) + " → " + short(rv), line=frame.f_lineno, extra={"returnValue": rv})
        elif event == "exception":
            et, ev, _tb = arg
            if et is not _JarsStepLimit:
                record("exception", frame, "raise " + et.__name__ + ": " + str(ev), line=frame.f_lineno)
        return tracer

    stdin_buf = io.StringIO(stdin_text or "")

    def jars_input(prompt=""):
        out.write(str(prompt))
        line = stdin_buf.readline()
        if line == "":
            raise EOFError("EOF when reading a line — the program asked for more input than the stdin box contains")
        return line.rstrip("\n")

    real_import = builtins.__import__

    def guarded_import(name, globals=None, locals=None, fromlist=(), level=0):
        caller = sys._getframe(1).f_code.co_filename
        if caller == "<user>" and (name in _JARS_BLOCKED_MODULES or name.split(".")[0] in _JARS_BLOCKED_MODULES):
            raise ImportError("module '" + name + "' is not available in the JARS sandbox")
        return real_import(name, globals, locals, fromlist, level)

    error = None
    try:
        compiled = compile(code, "<user>", "exec")
    except SyntaxError as e:
        msg = e.msg
        if e.text:
            msg += " — " + e.text.strip()[:80]
        error = {"kind": "syntax", "message": type(e).__name__ + ": " + msg, "line": e.lineno}
        compiled = None

    if compiled is not None:
        g = {"__name__": "__main__", "__builtins__": builtins}
        old = (sys.stdout, sys.stderr, sys.stdin, builtins.input, builtins.__import__)
        sys.stdout = out
        sys.stderr = out
        sys.stdin = stdin_buf
        builtins.input = jars_input
        builtins.__import__ = guarded_import
        old_limit = sys.getrecursionlimit()
        sys.setrecursionlimit(900)
        sys.settrace(tracer)
        try:
            exec(compiled, g)
        except _JarsStepLimit:
            error = {"kind": "limit", "message": "Stopped after " + str(step_limit) + " steps — this may be an infinite loop, or the input is too large to visualize step by step.", "line": steps[-1]["line"] if steps else None}
        except BaseException as e:
            line = None
            tb = e.__traceback__
            while tb is not None:
                if tb.tb_frame.f_code.co_filename == "<user>":
                    line = tb.tb_lineno
                tb = tb.tb_next
            error = {"kind": "runtime", "message": type(e).__name__ + ": " + str(e), "line": line}
        finally:
            sys.settrace(None)
            sys.setrecursionlimit(old_limit)
            sys.stdout, sys.stderr, sys.stdin, builtins.input, builtins.__import__ = old

    if error is not None and error["kind"] != "syntax":
        last = steps[-1] if steps else None
        steps.append({"type": "error", "line": error["line"], "column": None, "message": error["message"],
                      "callStack": last["callStack"] if last else [], "frames": last["frames"] if last else [],
                      "scope": last["scope"] if last else {}, "types": last.get("types", {}) if last else {},
                      "outputLength": len(output)})

    for i, s in enumerate(steps):
        s["id"] = i + 1
    return json.dumps({"steps": steps, "output": output, "error": error})
`;
