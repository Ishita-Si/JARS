const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

export interface User {
  id: number;
  email: string;
  created_at: string;
}

export interface SessionRecord {
  id: number;
  title: string;
  code: string;
  language: string;
  detected_patterns: string;
  created_at: string;
}

export interface InsightResult {
  answer: string;
}

export interface AuthResult {
  access_token: string;
  token_type: string;
  expires_in: number;
  user: User;
}

class ApiError extends Error {
  /** 0 when the server couldn't be reached. */
  status: number;
  /** Validation messages by field name, from a 422 response. */
  fields: Record<string, string>;
  constructor(status: number, message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.fields = fields;
  }
}

async function toApiError(res: Response): Promise<ApiError> {
  const fallback = res.status >= 500 ? "The server ran into a problem. Please try again." : res.statusText || "Request failed";
  const detail = await res.json().then((body) => body?.detail, () => null);
  if (typeof detail === "string") return new ApiError(res.status, detail);
  if (!Array.isArray(detail) || detail.length === 0) return new ApiError(res.status, fallback);

  // FastAPI validation errors: [{ loc: ["body", "email"], msg: "Value error, ..." }]
  const fields: Record<string, string> = {};
  const messages = detail.map((item) => {
    const field = item?.loc?.[1];
    const msg = field === "email" ? "Enter a valid email address" : String(item?.msg ?? fallback).replace(/^Value error, /, "");
    if (typeof field === "string") fields[field] ??= msg;
    return msg;
  });
  return new ApiError(res.status, messages[0], fields);
}

type TokenRefresher = (staleToken: string) => Promise<string | null>;
let refreshToken: TokenRefresher | null = null;

/** The auth store registers how to replace an expired access token. */
export function setTokenRefresher(fn: TokenRefresher) {
  refreshToken = fn;
}

async function send(path: string, options: RequestInit, token?: string | null): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(options.headers as Record<string, string>) };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    return await fetch(`${API_URL}${path}`, { ...options, headers });
  } catch {
    throw new ApiError(0, "Can't reach the JARS server. Check your connection and try again.");
  }
}

async function request<T>(path: string, options: RequestInit = {}, token?: string | null): Promise<T> {
  let res = await send(path, options, token);
  if (res.status === 401 && token && refreshToken) {
    const fresh = await refreshToken(token);
    if (fresh) res = await send(path, options, fresh);
  }
  if (!res.ok) throw await toApiError(res);
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

/** Auth calls carry the HttpOnly refresh cookie, so they need credentials. */
function authPost<T>(path: string, body: unknown = {}): Promise<T> {
  return request<T>(`/api/auth/${path}`, {
    method: "POST",
    body: JSON.stringify(body),
    credentials: "include",
    signal: AbortSignal.timeout(15000),
  });
}

export const api = {
  signup: (email: string, password: string) => authPost<AuthResult>("signup", { email, password }),

  login: (email: string, password: string) => authPost<AuthResult>("login", { email, password }),

  refresh: () => authPost<AuthResult>("refresh"),

  logout: () => authPost<void>("logout"),

  forgotPassword: (email: string) => authPost<{ message: string }>("forgot-password", { email }),

  resetPassword: (token: string, password: string) =>
    authPost<{ message: string }>("reset-password", { token, password }),

  me: (token: string) => request<User>("/api/auth/me", {}, token),

  listSessions: (token: string) => request<SessionRecord[]>("/api/sessions", {}, token),

  saveSession: (
    token: string,
    payload: { title: string; code: string; language: string; detected_patterns: string[] }
  ) => request<SessionRecord>("/api/sessions", { method: "POST", body: JSON.stringify(payload) }, token),

  deleteSession: (token: string, id: number) => request<void>(`/api/sessions/${id}`, { method: "DELETE" }, token),

  getInsight: (
    token: string,
    payload: { code: string; question: string; current_line?: number | null; scope_snapshot?: Record<string, unknown> | null }
  ) => request<InsightResult>("/api/insights", { method: "POST", body: JSON.stringify(payload) }, token),
};

export { ApiError };
