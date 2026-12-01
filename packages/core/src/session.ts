import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "nodera_session";

export interface SessionPayload {
  principalId: string;
  csrf: string;
  expiresAt: number;
}

function signature(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function createSession(
  principalId: string,
  secret: string,
  ttlSeconds = 28_800,
) {
  const payload: SessionPayload = {
    principalId,
    csrf: randomBytes(24).toString("base64url"),
    expiresAt: Date.now() + ttlSeconds * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return { value: `${encoded}.${signature(encoded, secret)}`, payload };
}

export function verifySession(
  value: string | undefined,
  secret: string,
): SessionPayload | null {
  if (!value) return null;
  const [encoded, supplied, extra] = value.split(".");
  if (!encoded || !supplied || extra) return null;
  const expected = signature(encoded, secret);
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  if (left.length !== right.length || !timingSafeEqual(left, right))
    return null;
  try {
    const payload = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as SessionPayload;
    if (
      !payload.principalId ||
      !payload.csrf ||
      payload.expiresAt <= Date.now()
    )
      return null;
    return payload;
  } catch {
    return null;
  }
}
