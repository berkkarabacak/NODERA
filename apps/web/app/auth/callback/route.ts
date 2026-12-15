import { createHmac, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { API_ORIGIN, SESSION_COOKIE } from "../../../lib/server";
import { requestOrigin } from "../../../lib/origin";
import {
  exchangeSignature,
  oidcMetadata,
  sessionSecret,
} from "@nodera/core/dist/oidc.js";

export async function GET(request: NextRequest) {
  const encoded = request.cookies.get("nodera_oidc")?.value;
  const fail = (reason: string) => {
    console.error("OIDC callback rejected", reason);
    const response = new NextResponse(
      '<!doctype html><html lang="en"><title>Nodera sign-in</title><h1>Unable to sign in</h1><p>Your session may have expired or your account may need access. Contact the workspace owner or <a href="/login?loggedOut=1">sign in again</a>.</p></html>',
      {
        status: 401,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      },
    );
    response.cookies.delete("nodera_oidc");
    return response;
  };
  if (!encoded) return fail("missing transient cookie");
  const [payloadValue, supplied] = encoded.split(".");
  const expected = createHmac("sha256", sessionSecret())
    .update(payloadValue)
    .digest("base64url");
  if (
    !supplied ||
    Buffer.byteLength(supplied) !== expected.length ||
    !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))
  )
    return fail("invalid transient cookie signature");
  const payload = JSON.parse(
    Buffer.from(payloadValue, "base64url").toString("utf8"),
  );
  if (request.nextUrl.searchParams.get("state") !== payload.state)
    return fail("state mismatch");
  const actualOrigin = requestOrigin(request);
  if (actualOrigin !== payload.origin)
    return fail(
      `origin mismatch: expected ${payload.origin}, received ${actualOrigin}`,
    );
  const code = request.nextUrl.searchParams.get("code");
  if (!code) return fail("missing authorization code");
  if (new URL(payload.returnTo, actualOrigin).origin !== actualOrigin)
    return fail("invalid return destination");
  const metadata = await oidcMetadata();
  const clientId = process.env.WEB_CLIENT_ID ?? "nodera-web";
  const clientSecret =
    process.env.WEB_CLIENT_SECRET ??
    (process.env.NODE_ENV === "production" ? "" : "dev-web-secret");
  if (!clientSecret) return fail("client not configured");
  const encode = (value: string) =>
    new URLSearchParams({ v: value }).toString().slice(2);
  const tokenResponse = await fetch(metadata.token_endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${payload.origin}/auth/callback`,
      code_verifier: payload.verifier,
    }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!tokenResponse.ok) {
    return fail(`token exchange (${tokenResponse.status})`);
  }
  const tokens = await tokenResponse.json();
  if (typeof tokens.id_token !== "string") return fail("missing ID token");
  const sessionResponse = await fetch(`${API_ORIGIN}/api/v1/auth/oidc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-session-exchange": exchangeSignature(tokens.id_token, payload.nonce),
    },
    body: JSON.stringify({ idToken: tokens.id_token, nonce: payload.nonce }),
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!sessionResponse.ok) {
    return fail(`session exchange (${sessionResponse.status})`);
  }
  const session = await sessionResponse.json();
  const response = NextResponse.redirect(
    new URL(payload.returnTo, payload.origin),
  );
  response.headers.set("cache-control", "no-store");
  response.headers.set("referrer-policy", "no-referrer");
  response.cookies.set(SESSION_COOKIE, session.session, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 28_800,
  });
  response.cookies.delete("nodera_oidc");
  return response;
}
