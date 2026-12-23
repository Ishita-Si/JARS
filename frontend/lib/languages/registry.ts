import type { LanguageId } from "@/lib/trace/types";
import { EXAMPLES, Example } from "./examples";

export interface LanguageInfo {
  id: LanguageId;
  label: string;
  /** Monaco editor language id. */
  monaco: string;
  fileName: string;
  /** One line describing how code actually runs — shown in the UI so we never overstate support. */
  engine: string;
  /** Short list of what is NOT supported yet (shown on demand). */
  limitations: string[];
  examples: Example[];
}

export const LANGUAGES: Record<LanguageId, LanguageInfo> = {
  javascript: {
    id: "javascript",
    label: "JavaScript",
    monaco: "javascript",
    fileName: "solution.js",
    engine: "Sandboxed tree-walking JS/TS interpreter (runs in a Web Worker in your browser).",
    limitations: ["async/await, generators", "getters/setters in object literals", "closures capture the final value of a for-loop variable"],
    examples: EXAMPLES.javascript,
  },
  python: {
    id: "python",
    label: "Python",
    monaco: "python",
    fileName: "solution.py",
    engine: "Real CPython 3 (Pyodide / WebAssembly) traced with sys.settrace, in a Web Worker.",
    limitations: ["no network or file access", "first run downloads the Python runtime (~10 MB)", "the js/pyodide bridge modules are blocked"],
    examples: EXAMPLES.python,
  },
  c: {
    id: "c",
    label: "C",
    monaco: "c",
    fileName: "main.c",
    engine: "Sandboxed C interpreter with a simulated heap (malloc/free, pointers, leaks, use-after-free).",
    limitations: ["# and ## in macros", "unions behave like structs", "pointer casts between unrelated types", "goto", "bit-exact 64-bit integers above 2^53"],
    examples: EXAMPLES.c,
  },
  cpp: {
    id: "cpp",
    label: "C++",
    monaco: "cpp",
    fileName: "main.cpp",
    engine: "Sandboxed C++ interpreter: classes, references, new/delete, STL containers (vector, map, set, stack, queue, priority_queue, pair).",
    limitations: ["user-written templates", "operator overloading", "reverse iterators", "multiset / multimap", "virtual dispatch is always dynamic"],
    examples: EXAMPLES.cpp,
  },
  java: {
    id: "java",
    label: "Java",
    monaco: "java",
    fileName: "Main.java",
    engine: "Sandboxed Java interpreter: classes, inheritance, exceptions, arrays, java.util collections, Scanner.",
    limitations: ["generics are not type-checked", "anonymous classes with fields or several methods", "Collectors.groupingBy / counting, lazy or infinite streams", "HashMap iterates in insertion order"],
    examples: EXAMPLES.java,
  },
};

export const LANGUAGE_ORDER: LanguageId[] = ["python", "java", "c", "cpp", "javascript"];

/** Best-effort language guess for pasted code (used to suggest switching). */
export function detectLanguage(code: string): LanguageId | null {
  const c = code.trim();
  if (!c) return null;
  if (/public\s+static\s+void\s+main\s*\(|System\.out\.print|import\s+java\./.test(c)) return "java";
  if (/#include\s*<(iostream|vector|bits\/stdc\+\+\.h|string|map|set|queue|stack|algorithm)>|std::|cout\s*<<|using\s+namespace\s+std/.test(c)) return "cpp";
  if (/#include\s*<(stdio|stdlib|string)\.h>|printf\s*\(|malloc\s*\(/.test(c) && !/\bclass\b|cout/.test(c)) return "c";
  if (/^\s*def\s+\w+\s*\(.*\)\s*:|^\s*(import|from)\s+\w+|print\s*\(|^\s*for\s+\w+\s+in\s+.*:\s*$|elif\s|:\s*$/m.test(c) && !/[{};]\s*$/m.test(c)) return "python";
  if (/\bfunction\b|=>|\b(let|const|var)\s+\w+\s*=|console\.log/.test(c)) return "javascript";
  return null;
}
