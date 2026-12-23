import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateEmail, validateNewPassword } from "@/lib/authValidation";

const USER = { id: 1, email: "ada@example.com", created_at: "2026-01-01T00:00:00" };
const auth = (token: string, user = USER) => ({ access_token: token, token_type: "bearer", expires_in: 900, user });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

let storage: Map<string, string>;
let listeners: Record<string, ((e: any) => void)[]>;
let fetchMock: ReturnType<typeof vi.fn>;

/** Routes are matched by path suffix; each call takes the next queued response. */
function route(routes: Record<string, (() => Response | Promise<Response>)[]>) {
  fetchMock.mockImplementation(async (url: string) => {
    const key = Object.keys(routes).find((k) => url.endsWith(k));
    const next = key && routes[key].shift();
    if (!next) throw new Error(`unexpected request: ${url}`);
    return next();
  });
}
const calls = (suffix: string) => fetchMock.mock.calls.filter(([url]) => url.endsWith(suffix));

async function load() {
  const { useAuthStore } = await import("@/store/useAuthStore");
  const { api, ApiError } = await import("@/lib/api");
  return { store: useAuthStore, api, ApiError };
}

beforeEach(() => {
  vi.resetModules();
  storage = new Map();
  listeners = {};
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    },
    addEventListener: (type: string, fn: (e: any) => void) => (listeners[type] ??= []).push(fn),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("validation", () => {
  it("checks emails", () => {
    expect(validateEmail(" ada@example.com ")).toBeNull();
    for (const bad of ["", "ada", "ada@", "ada@host", "a b@example.com", "a@b..com"]) expect(validateEmail(bad)).toBeTruthy();
  });
  it("checks new passwords", () => {
    expect(validateNewPassword("correct horse")).toBeNull();
    for (const bad of ["", "short", "x".repeat(73), "é".repeat(40), " ".repeat(9), "Password123"])
      expect(validateNewPassword(bad)).toBeTruthy();
    expect(validateNewPassword("Ada@example.com", "ada@example.com")).toMatch(/same as your email/);
  });
});

describe("auth store", () => {
  it("logs in without persisting the token", async () => {
    const { store } = await load();
    route({ "/login": [() => json(200, auth("t1"))] });
    await store.getState().login(" ada@example.com ", "pw");
    expect(store.getState()).toMatchObject({ token: "t1", user: USER, submitting: false });
    expect([...storage.values()].join()).not.toContain("t1");
    expect(JSON.parse(calls("/login")[0][1].body).email).toBe("ada@example.com");
  });

  it("turns validation arrays and network failures into readable errors", async () => {
    const { store } = await load();
    route({
      "/signup": [
        () => json(422, { detail: [{ loc: ["body", "password"], msg: "Value error, Password is weak" }] }),
        () => Promise.reject(new TypeError("fetch failed")),
      ],
    });
    await expect(store.getState().signup("a@b.co", "x")).rejects.toMatchObject({ fields: { password: "Password is weak" } });
    expect(store.getState().error).toBe("Password is weak");
    await expect(store.getState().signup("a@b.co", "x")).rejects.toMatchObject({ status: 0 });
    expect(store.getState().error).toMatch(/Can't reach/);
  });

  it("makes no request for visitors who never signed in, and drops the legacy token", async () => {
    storage.set("jars_token", "old.jwt");
    const { store } = await load();
    store.getState().hydrate();
    expect(store.getState().ready).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(storage.has("jars_token")).toBe(false);
  });

  it("restores a session once even if hydrated twice", async () => {
    storage.set("jars_auth", "active:1");
    const { store } = await load();
    route({ "/refresh": [() => json(200, auth("t1"))] });
    store.getState().hydrate();
    store.getState().hydrate();
    await vi.waitFor(() => expect(store.getState().user).toEqual(USER));
    expect(calls("/refresh")).toHaveLength(1);
  });

  it("keeps the session through an outage and retries on focus", async () => {
    storage.set("jars_auth", "active:1");
    const { store } = await load();
    route({ "/refresh": [() => Promise.reject(new TypeError()), () => json(200, auth("t1"))] });
    store.getState().hydrate();
    await vi.waitFor(() => expect(store.getState().ready).toBe(true));
    expect(storage.get("jars_auth")).toBe("active:1");
    listeners.focus[0]({});
    await vi.waitFor(() => expect(store.getState().token).toBe("t1"));
  });

  it("refreshes once for parallel 401s and retries each request", async () => {
    const { store, api } = await load();
    route({
      "/login": [() => json(200, auth("t1"))],
      "/refresh": [() => json(200, auth("t2"))],
      "/api/sessions": [() => json(401, {}), () => json(401, {}), () => json(200, []), () => json(200, [])],
    });
    await store.getState().login("a@b.co", "pw");
    await Promise.all([api.listSessions("t1"), api.listSessions("t1")]);
    expect(calls("/refresh")).toHaveLength(1);
    expect(calls("/api/sessions")[3][1].headers.Authorization).toBe("Bearer t2");
  });

  it("flags an ended session", async () => {
    const { store, api } = await load();
    route({
      "/login": [() => json(200, auth("t1"))],
      "/refresh": [() => json(401, { detail: "ended" })],
      "/api/sessions": [() => json(401, { detail: "Invalid or expired token" })],
    });
    await store.getState().login("a@b.co", "pw");
    await expect(api.listSessions("t1")).rejects.toMatchObject({ status: 401 });
    expect(store.getState()).toMatchObject({ user: null, token: null, expired: true });
    expect(storage.has("jars_auth")).toBe(false);
  });

  it("does not replay a request as a different user", async () => {
    const { store, api } = await load();
    route({
      "/login": [() => json(200, auth("t1"))],
      "/refresh": [() => json(200, auth("t2", { ...USER, id: 2 }))],
      "/api/sessions": [() => json(401, {})],
    });
    await store.getState().login("a@b.co", "pw");
    await expect(api.listSessions("t1")).rejects.toThrow(/switched accounts/);
    expect(calls("/api/sessions")).toHaveLength(1);
  });

  it("logout wins over a refresh in flight", async () => {
    storage.set("jars_auth", "active:1");
    const { store } = await load();
    let finish!: (r: Response) => void;
    route({ "/refresh": [() => new Promise((r) => (finish = r))], "/logout": [() => new Response(null, { status: 204 })] });
    store.getState().hydrate();
    await store.getState().logout();
    finish(json(200, auth("t1")));
    await new Promise((r) => setTimeout(r));
    expect(store.getState()).toMatchObject({ user: null, token: null });
    expect(storage.has("jars_auth")).toBe(false);
  });

  it("retries a logout the server never received instead of signing back in", async () => {
    const { store } = await load();
    route({
      "/login": [() => json(200, auth("t1"))],
      "/logout": [() => Promise.reject(new TypeError()), () => new Response(null, { status: 204 })],
    });
    await store.getState().login("a@b.co", "pw");
    await store.getState().logout();
    expect(store.getState().user).toBeNull();
    expect(storage.get("jars_auth")).toBe("logout");
    store.getState().hydrate();
    await vi.waitFor(() => expect(storage.has("jars_auth")).toBe(false));
    expect(calls("/refresh")).toHaveLength(0);
  });

  it("follows a logout in another tab", async () => {
    const { store } = await load();
    route({ "/login": [() => json(200, auth("t1"))] });
    store.getState().hydrate();
    await store.getState().login("a@b.co", "pw");
    storage.delete("jars_auth");
    listeners.storage[0]({ key: "jars_auth" });
    expect(store.getState().user).toBeNull();
  });
});
