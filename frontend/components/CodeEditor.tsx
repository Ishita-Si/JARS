"use client";

import { useEffect, useRef } from "react";
import Editor, { OnMount } from "@monaco-editor/react";
import { useExecutionStore } from "@/store/useExecutionStore";
import { LANGUAGES } from "@/lib/languages/registry";

type Ed = Parameters<OnMount>[0];
type Mon = Parameters<OnMount>[1];

export default function CodeEditor() {
  const code = useExecutionStore((s) => s.code);
  const language = useExecutionStore((s) => s.language);
  const setCode = useExecutionStore((s) => s.setCode);
  const currentStep = useExecutionStore((s) => s.currentStep());
  const trace = useExecutionStore((s) => s.trace);
  const analysis = useExecutionStore((s) => s.analysis);
  const breakpoints = useExecutionStore((s) => s.breakpoints);
  const bpDecorationsRef = useRef<string[]>([]);

  const editorRef = useRef<Ed | null>(null);
  const monacoRef = useRef<Mon | null>(null);
  const decorationsRef = useRef<string[]>([]);

  const handleMount: OnMount = (editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    // Ctrl/Cmd+Enter runs from inside the editor
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => useExecutionStore.getState().runCode());
    // click the gutter (left of the line numbers) or a line number to toggle a breakpoint
    editor.onMouseDown((e) => {
      const t = e.target.type;
      if ((t === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN || t === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS) && e.target.position) {
        useExecutionStore.getState().toggleBreakpoint(e.target.position.lineNumber);
      }
    });
  };

  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    bpDecorationsRef.current = editor.deltaDecorations(
      bpDecorationsRef.current,
      breakpoints.map((line) => ({ range: new monaco.Range(line, 1, line, 1), options: { glyphMarginClassName: "jars-breakpoint", glyphMarginHoverMessage: { value: "Breakpoint — playback pauses here" } } })),
    );
  }, [breakpoints]);

  // active line (and the error line, if the run failed)
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    if (!editor || !monaco) return;
    const decos = [];
    const isErr = currentStep?.type === "error" || currentStep?.type === "exception";
    if (currentStep?.line) {
      decos.push({
        range: new monaco.Range(currentStep.line, 1, currentStep.line, 1),
        options: { isWholeLine: true, className: isErr ? "jars-error-line" : "jars-active-line", linesDecorationsClassName: isErr ? "jars-error-gutter" : "jars-active-line-gutter" },
      });
    }
    if (trace?.error?.line && trace.steps.length === 0) {
      decos.push({ range: new monaco.Range(trace.error.line, 1, trace.error.line, 1), options: { isWholeLine: true, className: "jars-error-line", linesDecorationsClassName: "jars-error-gutter" } });
    }
    decorationsRef.current = editor.deltaDecorations(decorationsRef.current, decos);
    const reveal = currentStep?.line ?? (trace?.steps.length === 0 ? trace?.error?.line : null);
    if (reveal) editor.revealLineInCenterIfOutsideViewport(reveal);
  }, [currentStep, trace]);

  // hints become squiggles (red = observed error, amber = warning, blue = possible / info)
  useEffect(() => {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const model = editor?.getModel();
    if (!editor || !monaco || !model) return;
    const markers = (analysis?.hints ?? [])
      .filter((h) => h.line !== null && h.line <= model.getLineCount())
      .map((h) => ({
        startLineNumber: h.line!,
        endLineNumber: h.line!,
        startColumn: model.getLineFirstNonWhitespaceColumn(h.line!) || 1,
        endColumn: model.getLineMaxColumn(h.line!),
        message: `${h.confirmed ? "" : "(possible) "}${h.title}: ${h.detail}${h.hint ? `\n→ ${h.hint}` : ""}`,
        severity: h.severity === "error" ? monaco.MarkerSeverity.Error : h.severity === "warning" && h.confirmed ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
      }));
    monaco.editor.setModelMarkers(model, "jars", markers);
  }, [analysis]);

  return (
    <div className="h-full w-full">
      <style jsx global>{`
        .jars-active-line { background: rgba(109, 99, 255, 0.14) !important; }
        .jars-active-line-gutter { background: #6d63ff !important; width: 3px !important; }
        .jars-error-line { background: rgba(242, 85, 95, 0.14) !important; }
        .jars-error-gutter { background: #f2555f !important; width: 3px !important; }
        .jars-breakpoint { background: #f2555f; border-radius: 50%; width: 9px !important; height: 9px !important; margin: 5px 0 0 6px; box-shadow: 0 0 6px rgba(242,85,95,0.6); }
        .monaco-editor .margin-view-overlays .cgmr { cursor: pointer; }
      `}</style>
      <Editor
        height="100%"
        language={LANGUAGES[language].monaco}
        path={LANGUAGES[language].fileName}
        theme="vs-dark"
        value={code}
        onChange={(value) => setCode(value ?? "")}
        onMount={handleMount}
        options={{
          fontFamily: "var(--font-jetbrains-mono), monospace",
          fontSize: 13,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          padding: { top: 16 },
          renderLineHighlight: "none",
          tabSize: language === "python" || language === "java" ? 4 : 2,
          automaticLayout: true,
          glyphMargin: true,
          // Monaco's own JS/TS checker would flag valid snippets (no DOM types etc.); JARS shows its own diagnostics
          renderValidationDecorations: "on",
        }}
        beforeMount={(monaco) => {
          monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
        }}
      />
    </div>
  );
}
