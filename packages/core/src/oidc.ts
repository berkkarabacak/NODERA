import { createHmac, timingSafeEqual } from "node:crypto";

interface Metadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

let cached: { metadata: Metadata; expires: number } | undefined;

export async function oidcMetadata(): Promise<Metadata> {
  const production = process.env.NODE_ENV === "production";
  const issuer =
    process.env.OIDC_ISSUER ?? (production ? "" : "http://127.0.0.1:4010");
  if (
    cached &&
    cached.metadata.issuer === issuer &&
    cached.expires > Date.now()
  )
    return cached.metadata;
  const validate = (endpoint: string) => {
    const url = new URL(endpoint);
    if (
      url.username ||
      url.password ||
      url.hash ||
      (url.protocol !== "https:" && (production || url.protocol !== "http:"))
    )
      throw new Error("Invalid OpenID Connect endpoint.");
  };
  validate(issuer);
  const response = await fetch(
    `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    },
  );
  if (!response.ok) throw new Error("OpenID Connect discovery failed.");
  const metadata = (await response.json()) as Metadata;
  if (metadata.issuer !== issuer)
    throw new Error("OpenID Connect issuer mismatch.");
  validate(metadata.authorization_endpoint);
  validate(metadata.token_endpoint);
  validate(metadata.jwks_uri);
  cached = { metadata, expires: Date.now() + 300_000 };
  return metadata;
}

export function sessionSecret() {
  const value = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === "production" && (!value || value.length < 32))
    throw new Error("Missing or unsafe SESSION_SECRET.");
  return value ?? "dev-session-secret-change-me";
}

// Bind the exchange to the confidential web client's validated OIDC callback.
// A public caller must not be able to exchange an ID token and its own nonce.
export function exchangeSignature(idToken: string, nonce: string) {
  return createHmac("sha256", sessionSecret())
    .update(JSON.stringify(["oidc-exchange", idToken, nonce]))
    .digest("base64url");
}

export function validExchange(idToken: string, nonce: string, signature = "") {
  const expected = Buffer.from(exchangeSignature(idToken, nonce));
  const supplied = Buffer.from(signature);
  return (
    expected.length === supplied.length && timingSafeEqual(expected, supplied)
  );
}
