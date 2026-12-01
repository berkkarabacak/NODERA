import { createHmac, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { API_ORIGIN, SESSION_COOKIE } from "../../../lib/server";
import { requestOrigin } from "../../../lib/origin";

export async function GET(request: NextRequest) {
  const encoded = request.cookies.get("nodera_oidc")?.value;
  const fail = (reason: string) => {
    console.error("OIDC callback rejected", reason);
    return NextResponse.redirect(
      new URL("/login?error=session", requestOrigin(request)),
    );
  };
  if (!encoded) return fail("missing transient cookie");
  const [payloadValue, supplied] = encoded.split(".");
  const expected = createHmac(
    "sha256",
    process.env.SESSION_SECRET ?? "dev-session-secret-change-me",
  )
    .update(payloadValue)
    .digest("base64url");
  if (
    !supplied ||
    supplied.length !== expected.length ||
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
  const issuer = process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010";
  const clientId = process.env.WEB_CLIENT_ID ?? "nodera-web";
  const clientSecret = process.env.WEB_CLIENT_SECRET ?? "dev-web-secret";
  const tokenResponse = await fetch(`${issuer}/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: `${payload.origin}/auth/callback`,
      code_verifier: payload.verifier,
    }),
    cache: "no-store",
  });
  if (!tokenResponse.ok) {
    console.error(
      "OIDC token exchange failed",
      tokenResponse.status,
      await tokenResponse.text(),
    );
    return fail("token exchange");
  }
  const tokens = await tokenResponse.json();
  const sessionResponse = await fetch(`${API_ORIGIN}/api/v1/auth/oidc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idToken: tokens.id_token, nonce: payload.nonce }),
    cache: "no-store",
  });
  if (!sessionResponse.ok) {
    console.error(
      "Nodera session exchange failed",
      sessionResponse.status,
      await sessionResponse.text(),
    );
    return fail("session exchange");
  }
  const session = await sessionResponse.json();
  const response = NextResponse.redirect(
    new URL(payload.returnTo, payload.origin),
  );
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
