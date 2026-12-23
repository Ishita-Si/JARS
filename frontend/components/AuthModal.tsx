"use client";

import { useEffect, useRef, useState } from "react";
import AuthField from "@/components/AuthField";
import { api, ApiError } from "@/lib/api";
import { PASSWORD_HINT, validateEmail, validateNewPassword } from "@/lib/authValidation";
import { useAuthStore } from "@/store/useAuthStore";

type Mode = "login" | "signup" | "forgot";

const SUBMIT_LABEL: Record<Mode, [string, string]> = {
  login: ["Log in", "Logging in…"],
  signup: ["Create account", "Creating account…"],
  forgot: ["Send reset link", "Sending…"],
};

export default function AuthModal({ onClose, initialMode = "login" }: { onClose: () => void; initialMode?: Mode }) {
  const [mode, setMode] = useState<Mode>(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ email?: string | null; password?: string | null }>({});
  const [forgotError, setForgotError] = useState<string | null>(null);
  const [forgotSent, setForgotSent] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const { login, signup, submitting, error: storeError, clearError, expired } = useAuthStore();
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const busy = submitting || sending;
  const hasFieldError = !!(fieldErrors.email || fieldErrors.password);
  const error = hasFieldError ? null : mode === "forgot" ? forgotError : storeError;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    clearError();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") return onCloseRef.current();
      if (e.key !== "Tab" || !dialogRef.current) return;
      // Keep focus inside the dialog
      const items = dialogRef.current.querySelectorAll<HTMLElement>("button:not(:disabled), input");
      const first = items[0];
      const last = items[items.length - 1];
      const inside = dialogRef.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, [clearError]);

  function switchMode(next: Mode) {
    setMode(next);
    setPassword("");
    setFieldErrors({});
    setForgotError(null);
    setForgotSent(null);
    clearError();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const errors = {
      email: validateEmail(email),
      password:
        mode === "signup" ? validateNewPassword(password, email) : mode === "login" && !password ? "Enter your password" : null,
    };
    setFieldErrors(errors);
    setForgotError(null);
    clearError();
    if (errors.email || errors.password) return;

    try {
      if (mode === "forgot") {
        setSending(true);
        await api.forgotPassword(email.trim());
        setForgotSent(email.trim());
        return;
      }
      await (mode === "login" ? login : signup)(email, password);
      onClose();
    } catch (err) {
      // login/signup errors are in the store; field-level ones go next to their input
      if (err instanceof ApiError) setFieldErrors(err.fields);
      if (mode === "forgot") setForgotError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setSending(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex bg-black/60 backdrop-blur-sm p-4 overflow-y-auto"
      // mousedown, not click: selecting text and releasing outside must not close it
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "login" ? "Log in" : mode === "signup" ? "Sign up" : "Reset your password"}
        className="m-auto w-full max-w-sm bg-surface border border-border rounded-2xl p-5 sm:p-6 shadow-2xl"
      >
        {mode === "forgot" ? (
          <div className="mb-5">
            <h2 className="font-display font-semibold text-base">Reset your password</h2>
            {!forgotSent && <p className="text-xs text-ink-dim mt-1">We&apos;ll email you a link to choose a new one.</p>}
          </div>
        ) : (
          <div className="flex gap-1 bg-bg-2 p-1 rounded-lg mb-5">
            {(["login", "signup"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                disabled={busy}
                onClick={() => switchMode(m)}
                className={`flex-1 text-sm font-medium py-1.5 rounded-md transition ${
                  mode === m ? "bg-indigo-soft text-ink" : "text-ink-dim hover:text-ink"
                }`}
              >
                {m === "login" ? "Log in" : "Sign up"}
              </button>
            ))}
          </div>
        )}

        {expired && mode === "login" && (
          <div role="status" className="mb-4 text-xs text-amber bg-amber/5 border border-amber/30 rounded-lg px-3 py-2">
            Your session ended. Log in again to continue; your code is still in the editor.
          </div>
        )}

        {forgotSent ? (
          <p role="status" className="text-sm text-ink-dim leading-relaxed break-words">
            If <span className="text-ink">{forgotSent}</span> has an account, a reset link is on its way. It expires in 30
            minutes. Check your spam folder if you don&apos;t see it.
          </p>
        ) : (
          <form onSubmit={submit} noValidate className="flex flex-col gap-3">
            <AuthField
              key={`email-${mode}`}
              label="Email"
              type="email"
              value={email}
              onChange={(v) => {
                setEmail(v);
                setFieldErrors((f) => ({ ...f, email: null }));
              }}
              autoComplete="username"
              error={fieldErrors.email}
              autoFocus
            />
            {mode !== "forgot" && (
              <AuthField
                key={`password-${mode}`}
                label="Password"
                type="password"
                value={password}
                onChange={(v) => {
                  setPassword(v);
                  setFieldErrors((f) => ({ ...f, password: null }));
                }}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                error={fieldErrors.password}
                hint={mode === "signup" ? PASSWORD_HINT : undefined}
              />
            )}

            {error && (
              <div role="alert" className="text-coral text-xs">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="mt-1 font-semibold text-sm py-2.5 rounded-lg bg-gradient-to-br from-indigo to-[#8f6bff] text-white disabled:opacity-60 enabled:hover:-translate-y-0.5 transition"
            >
              {SUBMIT_LABEL[mode][busy ? 1 : 0]}
            </button>
          </form>
        )}

        <div className="flex items-center justify-between mt-4 text-xs text-ink-dim">
          {mode === "login" ? (
            <button type="button" disabled={busy} onClick={() => switchMode("forgot")} className="hover:text-ink transition">
              Forgot password?
            </button>
          ) : mode === "forgot" ? (
            <button type="button" disabled={busy} onClick={() => switchMode("login")} className="hover:text-ink transition">
              Back to log in
            </button>
          ) : (
            <span />
          )}
          <button type="button" onClick={onClose} className="hover:text-ink transition">
            {forgotSent ? "Close" : "Cancel"}
          </button>
        </div>
      </div>
    </div>
  );
}
