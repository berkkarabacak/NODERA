import { cookies } from "next/headers";
import { redirect } from "next/navigation";

export const API_ORIGIN =
  process.env.API_INTERNAL_ORIGIN ??
  process.env.API_ORIGIN ??
  "http://127.0.0.1:3001";
export const SESSION_COOKIE = "nodera_session";

export async function apiFetch(path: string): Promise<Response> {
  const cookieStore = await cookies();
  const session = cookieStore.get(SESSION_COOKIE);
  return fetch(`${API_ORIGIN}${path}`, {
    cache: "no-store",
    headers: session
      ? { cookie: `${SESSION_COOKIE}=${encodeURIComponent(session.value)}` }
      : {},
  });
}

export async function sessionOrRedirect() {
  const response = await apiFetch("/api/v1/session");
  if (response.status === 401) redirect("/login");
  if (!response.ok) throw new Error("The session service is unavailable.");
  return response.json();
}

export async function jsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(
      body?.error?.message ?? `Request failed with status ${response.status}.`,
    );
  }
  return response.json() as Promise<T>;
}
