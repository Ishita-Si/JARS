"use client";

import { cellText, pointersAt, PointerTag, StructHeader, ViewProps } from "./common";

const MAX_CELLS = 64;

/** Arrays, strings, vectors, lists. Also used for heaps (as the backing array) and union-find parents. */
export default function ArrayView({ s, prevValue, touched }: ViewProps) {
  const items: unknown[] = typeof s.value === "string" ? [...s.value] : (s.value as unknown[]);
  const prev: unknown[] | undefined = typeof prevValue === "string" ? [...prevValue] : Array.isArray(prevValue) ? prevValue : undefined;
  const shown = items.slice(0, MAX_CELLS);
  const sameLen = prev && prev.length === items.length;
  const endPtrs = pointersAt(s.pointers, items.length);
  const numeric = items.length > 0 && items.every((x) => typeof x === "number");
  const max = numeric ? Math.max(1, ...items.map((x) => Math.abs(x as number))) : 1;
  const bars = numeric && items.length >= 5 && items.length <= 40 && s.kind === "array";

  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">len {items.length}</span>} />
      {items.length === 0 && <div className="font-mono text-xs text-ink-faint">[ ] empty</div>}
      <div className="flex gap-1.5 flex-wrap justify-center pt-1 max-w-full">
        {shown.map((val, i) => {
          const changed = sameLen ? prev![i] !== val && JSON.stringify(prev![i]) !== JSON.stringify(val) : prev ? i >= prev.length : false;
          const ptrs = pointersAt(s.pointers, i);
          const hit = touched?.has(i);
          const text = cellText(val);
          return (
            <div key={i} className="flex flex-col items-center gap-1">
              <div className="flex flex-col-reverse items-center gap-0.5 min-h-[14px]">
                {ptrs.map((p) => (
                  <PointerTag key={p.name} name={p.name} />
                ))}
              </div>
              {bars && (
                <div className="w-10 h-14 flex items-end justify-center">
                  <div
                    className={`w-6 rounded-t transition-all duration-300 ${changed ? "bg-amber" : hit ? "bg-cyan" : "bg-indigo/60"}`}
                    style={{ height: `${Math.max(6, (Math.abs(val as number) / max) * 56)}px` }}
                  />
                </div>
              )}
              <div
                title={text}
                className={`min-w-[2.5rem] max-w-[7rem] h-10 px-1.5 rounded-lg border flex items-center justify-center font-mono font-semibold text-[0.8rem] truncate transition-all duration-300 ${
                  changed
                    ? "bg-amber/15 border-amber -translate-y-1"
                    : hit
                    ? "bg-cyan/10 border-cyan"
                    : ptrs.length
                    ? "bg-indigo-soft border-indigo"
                    : "bg-surface-2 border-border"
                }`}
              >
                <span className="truncate">{text}</span>
              </div>
              <div className="font-mono text-[0.58rem] text-ink-faint">{i}</div>
            </div>
          );
        })}
        {endPtrs.length > 0 && items.length <= MAX_CELLS && (
          <div className="flex flex-col items-center gap-1 opacity-70">
            <div className="flex flex-col-reverse items-center gap-0.5 min-h-[14px]">
              {endPtrs.map((p) => (
                <PointerTag key={p.name} name={p.name} />
              ))}
            </div>
            <div className="w-10 h-10 rounded-lg border border-dashed border-border-soft" />
            <div className="font-mono text-[0.58rem] text-ink-faint">{items.length}</div>
          </div>
        )}
      </div>
      {items.length > MAX_CELLS && <div className="font-mono text-[0.62rem] text-ink-faint">… {items.length - MAX_CELLS} more</div>}
    </div>
  );
}
