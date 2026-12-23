"use client";

import { useId, useState } from "react";

interface Props {
  label: string;
  type: "email" | "password";
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  error?: string | null;
  hint?: string;
  autoFocus?: boolean;
}

/** Labelled input with inline error, shared by the auth modal and reset page. */
export default function AuthField({ label, type, value, onChange, autoComplete, error, hint, autoFocus }: Props) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  const note = error || hint;

  return (
    <div>
      <label htmlFor={id} className="block text-xs text-ink-dim mb-1.5">
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type={visible ? "text" : type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          autoCapitalize="none"
          spellCheck={false}
          autoFocus={autoFocus}
          aria-invalid={!!error}
          aria-describedby={note ? `${id}-note` : undefined}
          // 16px on small screens: iOS zooms the page when focusing anything smaller
          className={`w-full bg-bg-2 border rounded-lg px-3 py-2 text-base sm:text-sm outline-none transition ${
            type === "password" ? "pr-14" : ""
          } ${error ? "border-coral" : "border-border focus:border-indigo"}`}
        />
        {type === "password" && (
          <button
            type="button"
            onClick={() => setVisible(!visible)}
            aria-label={visible ? "Hide password" : "Show password"}
            className="absolute inset-y-0 right-0 px-3 text-[0.7rem] font-mono text-ink-dim hover:text-ink transition"
          >
            {visible ? "Hide" : "Show"}
          </button>
        )}
      </div>
      {note && (
        <div id={`${id}-note`} className={`mt-1 text-xs ${error ? "text-coral" : "text-ink-dim"}`}>
          {note}
        </div>
      )}
    </div>
  );
}
