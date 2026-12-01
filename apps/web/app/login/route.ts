import { createHash, createHmac, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { requestOrigin } from "../../lib/origin";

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
  const payload = {
    state,
    nonce,
    verifier,
    origin,
    returnTo:
      requestedReturn?.startsWith("/") && !requestedReturn.startsWith("//")
        ? requestedReturn
        : "/projects",
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const transient = `${encoded}.${sign(encoded, process.env.SESSION_SECRET ?? "dev-session-secret-change-me")}`;
  const authorization = new URL(
    `${process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010"}/auth`,
  );
  authorization.search = new URLSearchParams({
    client_id: process.env.WEB_CLIENT_ID ?? "nodera-web",
    redirect_uri: `${origin}/auth/callback`,
    response_type: "code",
    scope: "openid profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...(process.env.NODE_ENV === "production" ? {} : { prompt: "login" }),
  }).toString();
  const response = NextResponse.redirect(authorization);
  response.cookies.set("nodera_oidc", transient, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 600,
  });
  return response;
}
