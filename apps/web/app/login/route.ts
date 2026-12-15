import { createHash, createHmac, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requestOrigin } from "../../lib/origin";
import { oidcMetadata, sessionSecret } from "@nodera/core/dist/oidc.js";

function sign(value: string, secret: string) {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export async function GET(request: NextRequest) {
  const state = randomBytes(24).toString("base64url");
  const nonce = randomBytes(24).toString("base64url");
  const verifier = randomBytes(40).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const origin = requestOrigin(request);
  const requestedReturn = request.nextUrl.searchParams.get("returnTo");
  const destination = requestedReturn?.startsWith("/")
    ? URL.parse(requestedReturn, origin)
    : null;
  const payload = {
    state,
    nonce,
    verifier,
    origin,
    returnTo:
      destination?.origin === origin ? destination.href : `${origin}/projects`,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const transient = `${encoded}.${sign(encoded, sessionSecret())}`;
  const authorization = new URL((await oidcMetadata()).authorization_endpoint);
  const parameters = {
    client_id: process.env.WEB_CLIENT_ID ?? "nodera-web",
    redirect_uri: `${origin}/auth/callback`,
    response_type: "code",
    scope: "openid profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(process.env.NODE_ENV !== "production" ||
    request.nextUrl.searchParams.has("loggedOut")
      ? { prompt: "login" }
      : {}),
  };
  for (const [name, value] of Object.entries(parameters))
    authorization.searchParams.set(name, value);
  const response = NextResponse.redirect(authorization);
  response.headers.set("cache-control", "no-store");
  response.cookies.set("nodera_oidc", transient, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });
  return response;
}
