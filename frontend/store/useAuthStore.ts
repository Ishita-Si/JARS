import { create } from "zustand";
import { api, ApiError, AuthResult, setTokenRefresher, User } from "@/lib/api";

// The access token lives only in memory; the refresh token is an HttpOnly cookie
// that scripts can't read. localStorage holds just a marker, which says whether
// a refresh is worth trying on load and tells other tabs about sign-in/out:
//   "active:<userId>"  a session exists
//   "logout"           the user logged out but the server hasn't confirmed yet
const MARKER_KEY = "jars_auth";
const LEGACY_TOKEN_KEY = "jars_token"; // older versions kept the JWT itself here

function readMarker(): string | null {
  try {
    return window.localStorage.getItem(MARKER_KEY);
  } catch {
    return null; // storage blocked: signed in for this page view only
  }
}

function writeMarker(value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(MARKER_KEY);
    else window.localStorage.setItem(MARKER_KEY, value);
  } catch {
    // see readMarker
  }
}

const message = (e: unknown) => (e instanceof ApiError ? e.message : "Something went wrong. Please try again.");

interface AuthState {
  token: string | null;
  user: User | null;
  /** False until we know whether a saved session exists. */
  ready: boolean;
  /** A login/signup request is in flight. */
  submitting: boolean;
  error: string | null;
  /** The session ended while the user was working; the UI asks them to log in again. */
  expired: boolean;

  hydrate: () => void;
  login: (email: string, password: string) => Promise<void>;
  signup: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** Forgets the local session without calling the server. */
  clearSession: () => void;
  clearError: () => void;
  dismissExpired: () => void;
}

export const useAuthStore = create<AuthState>((set, get) => {
  // Bumped whenever the session is replaced or ended, so that a slower request
  // started before then can't bring the old session back.
  let epoch = 0;
  let refreshing: Promise<string | null> | null = null;
  let listening = false;

  function accept(res: AuthResult) {
    epoch++;
    writeMarker(`active:${res.user.id}`);
    set({ token: res.access_token, user: res.user, ready: true, error: null, expired: false });
  }

  function forget(extra: Partial<AuthState> = {}) {
    epoch++;
    set({ token: null, user: null, ready: true, ...extra });
  }

  /** New access token, or null if the session is over. Throws if the server can't be reached. */
  function refresh(): Promise<string | null> {
    if (refreshing) return refreshing;
    const started = epoch;
    const attempt = api
      .refresh()
      .then((res) => {
        if (epoch !== started) return get().token;
        accept(res);
        return res.access_token;
      })
      .catch((e) => {
        if (epoch !== started) return get().token;
        if (!(e instanceof ApiError) || e.status !== 401) throw e;
        writeMarker(null);
        forget();
        return null;
      })
      .finally(() => {
        if (refreshing === attempt) refreshing = null;
      });
    refreshing = attempt;
    return attempt;
  }

  // api.ts calls this when a request comes back 401.
  setTokenRefresher(async (stale) => {
    const { token, user } = get();
    if (token && token !== stale) return token;
    const fresh = await refresh();
    if (!fresh && user) set({ expired: true });
    // Another tab signed in as someone else: don't replay this request as them.
    if (fresh && user && get().user?.id !== user.id) {
      throw new ApiError(401, "You switched accounts in another tab. Please try again.");
    }
    return fresh;
  });

  function restore() {
    const marker = readMarker();
    if (marker === "logout") {
      set({ ready: true });
      api.logout().then(() => readMarker() === "logout" && writeMarker(null)).catch(() => {});
    } else if (marker && !get().user) {
      // If the server is unreachable the marker stays, and we retry on focus.
      refresh().catch(() => set({ ready: true }));
    } else {
      set({ ready: true });
    }
  }

  async function submit(call: () => Promise<AuthResult>) {
    set({ submitting: true, error: null });
    try {
      accept(await call());
    } catch (e) {
      set({ error: message(e) });
      throw e;
    } finally {
      set({ submitting: false });
    }
  }

  return {
    token: null,
    user: null,
    ready: false,
    submitting: false,
    error: null,
    expired: false,

    // Called from a client-only effect — never at module init, to avoid SSR/hydration mismatches.
    hydrate: () => {
      if (typeof window === "undefined") return;
      try {
        window.localStorage.removeItem(LEGACY_TOKEN_KEY);
      } catch {
        // see readMarker
      }
      restore();
      if (listening) return;
      listening = true;
      window.addEventListener("focus", () => readMarker() && !get().user && restore());
      window.addEventListener("storage", (e) => {
        if (e.key !== MARKER_KEY && e.key !== null) return;
        const marker = readMarker();
        if (!marker?.startsWith("active:")) {
          if (get().user) forget();
        } else if (marker !== `active:${get().user?.id}`) {
          forget();
          restore();
        }
      });
    },

    login: (email, password) => submit(() => api.login(email.trim(), password)),
    signup: (email, password) => submit(() => api.signup(email.trim(), password)),

    logout: async () => {
      writeMarker("logout");
      forget({ error: null, expired: false });
      try {
        await api.logout();
        if (readMarker() === "logout") writeMarker(null);
      } catch {
        // Only the server can delete the cookie. The marker makes restore() retry.
      }
    },

    clearSession: () => {
      writeMarker(null);
      forget({ error: null, expired: false });
    },

    clearError: () => set({ error: null }),
    dismissExpired: () => set({ expired: false }),
  };
});
