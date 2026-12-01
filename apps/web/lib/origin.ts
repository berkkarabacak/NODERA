import type { NextRequest } from "next/server";

export function requestOrigin(request: NextRequest): string {
  if (process.env.WEB_ORIGIN) return new URL(process.env.WEB_ORIGIN).origin;
  const host =
    request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  if (!host) return request.nextUrl.origin;
  const protocol =
    request.headers.get("x-forwarded-proto") ??
    request.nextUrl.protocol.replace(":", "");
  return `${protocol}://${host}`;
}
