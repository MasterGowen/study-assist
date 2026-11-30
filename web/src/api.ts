/**
 * web/src/api.ts — F3-2: тонкий fetch-клиент REST (только контракты §5).
 * PERSONAL_TOKEN хранится в localStorage; WS — в app.ts.
 * Ошибки — единый формат {error:{code,message}} (tech spec §5).
 */

export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiClientError";
  }
}

let token = localStorage.getItem("sa_token") ?? "";

export function getToken(): string {
  return token;
}
export function setToken(t: string): void {
  token = t;
  if (t) localStorage.setItem("sa_token", t);
  else localStorage.removeItem("sa_token");
}

export async function api<T>(method: string, path: string, body?: unknown, opts: { raw?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined && !(body instanceof FormData)) headers["content-type"] = "application/json";
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const ct = res.headers.get("content-type") ?? "";
  let data: unknown;
  if (opts.raw || ct.startsWith("application/octet-stream") || ct.startsWith("binary/")) {
    data = await res.arrayBuffer();
  } else {
    const text = await res.text();
    data = text ? JSON.parse(text) : null;
  }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } })?.error;
    throw new ApiClientError(res.status, err?.code ?? "http", err?.message ?? `${method} ${path} -> ${res.status}`);
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>("GET", path);
export const post = <T>(path: string, body?: unknown) => api<T>("POST", path, body);
export const postForm = <T>(path: string, form: FormData) => api<T>("POST", path, form);
export const patch = <T>(path: string, body?: unknown) => api<T>("PATCH", path, body);
export const put = <T>(path: string, body?: unknown) => api<T>("PUT", path, body);
export const del = <T>(path: string) => api<T>("DELETE", path);
export const getFile = (path: string) => api<ArrayBuffer>("GET", path, undefined, { raw: true });
