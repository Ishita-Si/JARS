"use client";

import { cellText, StructHeader, ViewProps } from "./common";

/** 2-D arrays: DP tables, grids, matrices. */
export default function GridView({ s, step, prevValue }: ViewProps) {
  const rows = s.value as unknown[][];
  const prev = Array.isArray(prevValue) ? (prevValue as unknown[][]) : undefined;
  const cols = Math.max(0, ...rows.map((r) => r.length));
  const rowIdx = typeof step.scope.i === "number" ? step.scope.i : typeof step.scope.r === "number" ? step.scope.r : typeof step.scope.row === "number" ? step.scope.row : null;
  const colIdx = typeof step.scope.j === "number" ? step.scope.j : typeof step.scope.c === "number" ? step.scope.c : typeof step.scope.col === "number" ? step.scope.col : null;
  const shownRows = rows.slice(0, 30);
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">{rows.length}×{cols}</span>} />
      <div className="overflow-auto max-w-full">
        <table className="border-separate border-spacing-1 font-mono text-[0.7rem]">
          <thead>
            <tr>
              <th />
              {Array.from({ length: Math.min(cols, 30) }, (_, c) => (
                <th key={c} className={`font-normal ${c === colIdx ? "text-cyan" : "text-ink-faint"}`}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shownRows.map((row, r) => (
              <tr key={r}>
                <td className={`pr-1 text-right ${r === rowIdx ? "text-cyan" : "text-ink-faint"}`}>{r}</td>
                {Array.from({ length: Math.min(cols, 30) }, (_, c) => {
                  const v = row[c];
                  const pv = prev?.[r]?.[c];
                  const changed = prev !== undefined && JSON.stringify(pv) !== JSON.stringify(v);
                  const cur = r === rowIdx && c === colIdx;
                  const empty = v === undefined || v === 0 || v === "" || v === null || v === false || v === "." ;
                  return (
                    <td
                      key={c}
                      title={cellText(v)}
                      className={`w-9 h-9 min-w-[2.25rem] text-center rounded-md border font-semibold transition-all duration-300 ${
                        changed
                          ? "bg-amber/20 border-amber"
                          : cur
                          ? "bg-cyan/10 border-cyan"
                          : empty
                          ? "bg-bg-2 border-border-soft text-ink-faint"
                          : "bg-indigo-soft border-indigo/40 text-ink"
                      }`}
                    >
                      {v === undefined ? "" : cellText(v).slice(0, 6)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > 30 && <div className="font-mono text-[0.62rem] text-ink-faint">showing 30 of {rows.length} rows</div>}
    </div>
  );
}
