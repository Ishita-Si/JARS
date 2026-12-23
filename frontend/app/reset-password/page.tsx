"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import AuthField from "@/components/AuthField";
import AuthModal from "@/components/AuthModal";
import { api, ApiError } from "@/lib/api";
import { PASSWORD_HINT, validateNewPassword } from "@/lib/authValidation";
import { useAuthStore } from "@/store/useAuthStore";

export default function ResetPasswordPage() {
  const router = useRouter();
  // The token is in the URL fragment, which browsers never send to a server.
  const [token, setToken] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [modal, setModal] = useState<"login" | "forgot" | null>(null);

  useEffect(() => {
    const read = () => {
      setToken(new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "");
      setError(null);
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving || !token) return;
    const invalid = validateNewPassword(password);
    setFieldError(invalid);
    setError(null);
    if (invalid) return;
    setSaving(true);
    try {
      await api.resetPassword(token, password);
      useAuthStore.getState().clearSession(); // the server ended every session
      window.history.replaceState(null, "", window.location.pathname);
      setPassword("");
      setDone(true);
    } catch (err) {
      const fieldMessage = err instanceof ApiError ? err.fields.password : undefined;
      if (fieldMessage) setFieldError(fieldMessage);
      else setError(err instanceof ApiError ? err.message : "Something went wrong. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  const primary =
    "w-full font-semibold text-sm py-2.5 rounded-lg bg-gradient-to-br from-indigo to-[#8f6bff] text-white disabled:opacity-60 enabled:hover:-translate-y-0.5 transition";

  return (
    <main className="min-h-screen relative z-10 flex flex-col items-center justify-center gap-6 px-4 py-10">
      {modal && (
        <AuthModal
          initialMode={modal}
          onClose={() => {
            setModal(null);
            if (useAuthStore.getState().user) router.push("/visualizer");
          }}
        />
      )}

      <Link href="/" className="font-display font-bold text-lg flex items-center gap-2">
        <span className="w-6 h-6 rounded-md bg-gradient-to-br from-indigo to-purple flex items-center justify-center text-xs font-mono font-semibold">J</span>
        JARS
      </Link>

      <div className="w-full max-w-sm bg-surface border border-border rounded-2xl p-5 sm:p-6 shadow-2xl">
        {done ? (
          <div role="status">
            <h1 className="font-display font-semibold text-base">Password updated</h1>
            <p className="text-sm text-ink-dim mt-1 mb-5">You&apos;ve been logged out everywhere. Log in with your new password.</p>
            <button onClick={() => setModal("login")} className={primary}>
              Log in
            </button>
          </div>
        ) : token === "" ? (
          <div>
            <h1 className="font-display font-semibold text-base">This link is incomplete</h1>
            <p className="text-sm text-ink-dim mt-1 mb-5">Open the full link from your email, or request a new one.</p>
            <button onClick={() => setModal("forgot")} className={primary}>
              Request a new link
            </button>
          </div>
        ) : (
          <form onSubmit={submit} noValidate className="flex flex-col gap-3">
            <h1 className="font-display font-semibold text-base mb-1">Choose a new password</h1>
            <AuthField
              label="New password"
              type="password"
              value={password}
              onChange={(v) => {
                setPassword(v);
                setFieldError(null);
              }}
              autoComplete="new-password"
              error={fieldError}
              hint={PASSWORD_HINT}
            />
            {error && (
              <div role="alert" className="text-coral text-xs">
                {error}{" "}
                <button type="button" onClick={() => setModal("forgot")} className="underline hover:text-ink">
                  Request a new link
                </button>
              </div>
            )}
            <button type="submit" disabled={saving || !token} className={primary}>
              {saving ? "Saving…" : "Update password"}
            </button>
          </form>
        )}
      </div>
    </main>
  );
}
