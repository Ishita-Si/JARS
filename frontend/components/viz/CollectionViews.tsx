"use client";

import { fieldsOf, formatValue, isMapDisplay, isObjectDisplay, isSetDisplay } from "@/lib/trace/display";
import { keyedEntries } from "@/lib/visualization/detect";
import { cellText, pointersAt, PointerTag, StructHeader, ViewProps } from "./common";

const keyStr = (k: unknown) => (typeof k === "string" ? k : formatValue(k));

/** Hash maps / dicts / objects used as dictionaries. New keys flash green, changed values amber. */
export function MapView({ s, prevValue }: ViewProps) {
  const entries = keyedEntries(s.value) ?? [];
  const prev = new Map((keyedEntries(prevValue) ?? []).map(([k, v]) => [keyStr(k), JSON.stringify(v)]));
  const hadPrev = prevValue !== undefined;
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">{entries.length} entr{entries.length === 1 ? "y" : "ies"}</span>} />
      {entries.length === 0 && <div className="font-mono text-xs text-ink-faint">{"{ }"} empty</div>}
      <div className="flex gap-1.5 flex-wrap justify-center max-w-2xl">
        {entries.slice(0, 80).map(([k, v]) => {
          const ks = keyStr(k);
          const isNew = hadPrev && !prev.has(ks);
          const changed = !isNew && hadPrev && prev.get(ks) !== JSON.stringify(v);
          return (
            <div
              key={ks}
              className={`font-mono text-xs rounded-lg border flex items-stretch overflow-hidden transition-all duration-300 ${
                isNew ? "border-emerald bg-emerald/10" : changed ? "border-amber bg-amber/10" : "border-border-soft bg-surface-2"
              }`}
            >
              <span className="px-2 py-1.5 text-ink-dim border-r border-border-soft max-w-[10rem] truncate">{ks}</span>
              <span className="px-2 py-1.5 font-semibold text-ink max-w-[16rem] truncate" title={formatValue(v)}>{cellText(v)}</span>
            </div>
          );
        })}
      </div>
      {entries.length > 80 && <div className="font-mono text-[0.62rem] text-ink-faint">… {entries.length - 80} more</div>}
    </div>
  );
}

export function SetView({ s, prevValue }: ViewProps) {
  const items = isSetDisplay(s.value) ? s.value.items : [];
  const prev = new Set(isSetDisplay(prevValue) ? prevValue.items.map((x) => formatValue(x)) : []);
  const hadPrev = prevValue !== undefined;
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">{items.length} item{items.length === 1 ? "" : "s"}</span>} />
      {items.length === 0 && <div className="font-mono text-xs text-ink-faint">∅ empty</div>}
      <div className="flex gap-1.5 flex-wrap justify-center max-w-2xl">
        {items.slice(0, 100).map((x, i) => {
          const f = formatValue(x);
          const isNew = hadPrev && !prev.has(f);
          return (
            <span key={`${f}-${i}`} className={`font-mono text-xs px-2.5 py-1.5 rounded-full border transition-all duration-300 ${isNew ? "border-emerald bg-emerald/10 text-emerald" : "border-border-soft bg-surface-2 text-ink"}`}>
              {cellText(x)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** Stack: drawn vertically, top at the top. Uses the language's own notion of "top" (end of the array). */
export function StackView({ s, prevValue }: ViewProps) {
  const items = s.value as unknown[];
  const prevLen = Array.isArray(prevValue) ? prevValue.length : null;
  const pushed = prevLen !== null && items.length > prevLen;
  const shown = items.slice(-14);
  return (
    <div className="flex flex-col items-center gap-2">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">size {items.length}{prevLen !== null && items.length < prevLen ? " · popped" : pushed ? " · pushed" : ""}</span>} />
      <div className="flex flex-col-reverse items-stretch min-w-[5rem] border-x-2 border-b-2 border-border rounded-b-lg p-1 gap-1">
        {items.length === 0 && <div className="font-mono text-[0.65rem] text-ink-faint text-center py-2 px-3">empty</div>}
        {shown.map((x, i) => {
          const isTop = i === shown.length - 1;
          return (
            <div key={i} className={`relative font-mono text-xs font-semibold text-center px-3 py-1.5 rounded-md border transition-all duration-300 ${isTop && pushed ? "border-emerald bg-emerald/10" : isTop ? "border-indigo bg-indigo-soft" : "border-border-soft bg-surface-2"}`}>
              {cellText(x)}
              {isTop && <span className="absolute -right-10 top-1/2 -translate-y-1/2 font-mono text-[0.58rem] text-purple">← top</span>}
            </div>
          );
        })}
      </div>
      {items.length > 14 && <div className="font-mono text-[0.62rem] text-ink-faint">{items.length - 14} more below</div>}
    </div>
  );
}

/** Queue / deque: front on the left, back on the right. */
export function QueueView({ s, prevValue }: ViewProps) {
  const items = s.value as unknown[];
  const prev = Array.isArray(prevValue) ? prevValue : null;
  const shown = items.slice(0, 30);
  const enq = prev && items.length > prev.length;
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">size {items.length}</span>} />
      <div className="flex items-center gap-2">
        <span className="font-mono text-[0.58rem] text-purple">front →</span>
        <div className="flex gap-1 border-y-2 border-border py-1 px-1 min-h-[2.6rem] min-w-[4rem] flex-wrap max-w-[36rem]">
          {items.length === 0 && <span className="font-mono text-[0.65rem] text-ink-faint self-center px-2">empty</span>}
          {shown.map((x, i) => (
            <span
              key={i}
              className={`font-mono text-xs font-semibold px-2.5 py-1.5 rounded-md border transition-all duration-300 ${
                i === shown.length - 1 && enq ? "border-emerald bg-emerald/10" : i === 0 ? "border-indigo bg-indigo-soft" : "border-border-soft bg-surface-2"
              }`}
            >
              {cellText(x)}
            </span>
          ))}
          {items.length > 30 && <span className="font-mono text-xs text-ink-faint self-center">…</span>}
        </div>
        <span className="font-mono text-[0.58rem] text-purple">← back</span>
      </div>
    </div>
  );
}

/** Union-find: the parent array plus the forest it encodes. */
export function UnionFindView({ s, prevValue }: ViewProps) {
  const parent = s.value as number[];
  const prev = Array.isArray(prevValue) ? (prevValue as number[]) : null;
  const rank = s.meta.rank as { name: string; values: unknown[] } | undefined;
  const root = (x: number) => {
    let guard = 0;
    while (parent[x] !== x && guard++ < parent.length) x = parent[x];
    return x;
  };
  const groups = new Map<number, number[]>();
  parent.forEach((_, i) => {
    const r = root(i);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(i);
  });
  return (
    <div className="flex flex-col items-center gap-3 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">{groups.size} set{groups.size === 1 ? "" : "s"}</span>} />
      <div className="flex gap-1 flex-wrap justify-center">
        {parent.map((p, i) => {
          const changed = prev && prev[i] !== p;
          return (
            <div key={i} className="flex flex-col items-center gap-0.5">
              <div className="font-mono text-[0.58rem] text-ink-faint">{i}</div>
              <div className={`w-9 h-9 rounded-md border flex items-center justify-center font-mono text-xs font-semibold transition-all ${changed ? "bg-amber/15 border-amber" : p === i ? "bg-indigo-soft border-indigo" : "bg-surface-2 border-border"}`}>{p}</div>
              {rank && <div className="font-mono text-[0.55rem] text-cyan">{cellText(rank.values[i])}</div>}
            </div>
          );
        })}
      </div>
      {rank && <div className="font-mono text-[0.58rem] text-ink-faint">top: index · middle: {s.name}[i] · bottom: {rank.name}[i] · root cells are highlighted</div>}
      <div className="flex gap-2 flex-wrap justify-center">
        {[...groups].map(([r, members]) => (
          <div key={r} className="font-mono text-[0.68rem] px-2.5 py-1 rounded-full border border-border-soft bg-surface-2">
            <span className="text-purple font-semibold">{r}</span>
            <span className="text-ink-faint"> : {"{"}{members.join(", ")}{"}"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** A class instance / struct that is not a recognised structure: its fields as a card. */
export function ObjectView({ s, prevValue }: ViewProps) {
  if (!isObjectDisplay(s.value)) return null;
  const fields = fieldsOf(s.value);
  const prev = isObjectDisplay(prevValue) ? prevValue : null;
  if (fields.length === 0) return null;
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={s.value.__class ? <span className="font-mono text-[0.6rem] text-purple">{String(s.value.__class)}</span> : undefined} />
      <div className="rounded-lg border border-border-soft bg-surface-2 divide-y divide-border-soft min-w-[12rem] max-w-md">
        {fields.slice(0, 20).map(([k, v]) => {
          const changed = prev && JSON.stringify(prev[k]) !== JSON.stringify(v);
          return (
            <div key={k} className={`flex justify-between gap-4 px-3 py-1.5 font-mono text-xs ${changed ? "bg-amber/10" : ""}`}>
              <span className="text-ink-dim">{k}</span>
              <span className={`truncate max-w-[16rem] ${changed ? "text-amber" : "text-ink"}`} title={formatValue(v)}>
                {isMapDisplay(v) || isSetDisplay(v) || Array.isArray(v) || isObjectDisplay(v) ? formatValue(v) : cellText(v)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Fenwick / binary indexed tree: each 1-based cell i stores the aggregate of (i - lowbit(i), i]. */
export function FenwickView({ s, prevValue }: ViewProps) {
  const arr = s.value as number[];
  const prev = Array.isArray(prevValue) ? (prevValue as number[]) : null;
  const shown = arr.slice(0, 33);
  return (
    <div className="flex flex-col items-center gap-2 w-full">
      <StructHeader s={s} extra={<span className="font-mono text-[0.6rem] text-ink-faint">Fenwick tree · cell i covers (i − lowbit(i), i]</span>} />
      <div className="flex gap-1 flex-wrap justify-center items-end">
        {shown.map((v, i) => {
          const changed = prev && prev[i] !== v;
          const lo = i - (i & -i) + 1;
          const ptrs = pointersAt(s.pointers, i);
          return (
            <div key={i} className="flex flex-col items-center gap-0.5">
              <div className="flex flex-col-reverse items-center gap-0.5 min-h-[14px]">
                {ptrs.map((p) => (
                  <PointerTag key={p.name} name={p.name} />
                ))}
              </div>
              {i > 0 && <div className="h-1 rounded-full bg-cyan/50" style={{ width: `${Math.min(8, i - lo + 1) * 6 + 4}px` }} title={`covers ${lo}..${i}`} />}
              <div className={`w-10 h-10 rounded-md border flex items-center justify-center font-mono text-xs font-semibold transition-all ${changed ? "bg-amber/15 border-amber" : i === 0 ? "border-dashed border-border-soft text-ink-faint" : ptrs.length ? "bg-indigo-soft border-indigo" : "bg-surface-2 border-border"}`}>
                {v}
              </div>
              <div className="font-mono text-[0.55rem] text-ink-faint">{i}</div>
              <div className="font-mono text-[0.5rem] text-cyan">{i > 0 ? (lo === i ? `[${i}]` : `[${lo}..${i}]`) : "unused"}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
