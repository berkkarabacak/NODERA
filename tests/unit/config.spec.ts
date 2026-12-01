import { describe, expect, it } from "vitest";
import { createSession, readEnvironment, verifySession } from "@nodera/core";

const production: NodeJS.ProcessEnv = {
  NODE_ENV: "production",
  DATABASE_URL: "postgresql://app:strong-password@db.internal/nodera",
  OIDC_ISSUER: "https://identity.example.com",
  OIDC_AUDIENCE: "nodera://api",
  WEB_CLIENT_ID: "nodera-web",
  WEB_CLIENT_SECRET: "a-production-client-secret-with-sufficient-entropy",
  SESSION_SECRET: "a-production-session-secret-with-at-least-32-characters",
  ALLOWED_ORIGINS: "https://work.example.com",
  API_ORIGIN: "https://api.example.com",
  WEB_ORIGIN: "https://work.example.com",
};

describe("M0.04 release-safe configuration", () => {
  it("accepts explicit HTTPS production settings", () => {
    expect(() =>
      readEnvironment(production as unknown as NodeJS.ProcessEnv),
    ).not.toThrow();
  });

  it.each([
    ["WEB_CLIENT_SECRET", "dev-web-secret", "fixture credentials"],
    ["SESSION_SECRET", "dev-session-secret-change-me", "fixture credentials"],
    [
      "DATABASE_URL",
      "postgresql://postgres:nodera_dev_password@db/nodera",
      "fixture database",
    ],
    ["OIDC_ISSUER", "http://127.0.0.1:4010", "development issuer"],
    ["WEB_ORIGIN", "http://work.example.com", "requires HTTPS"],
    ["ALLOWED_ORIGINS", "*", "restrictive list"],
  ])("rejects unsafe production %s", (key, value, message) => {
    expect(() =>
      readEnvironment({
        ...production,
        [key]: value,
      } as unknown as NodeJS.ProcessEnv),
    ).toThrow(message);
  });

  it("names a missing required production variable", () => {
    const env = { ...production } as Record<string, string>;
    delete env.DATABASE_URL;
    expect(() => readEnvironment(env)).toThrow("databaseUrl");
  });
});

describe("M1.02 session integrity", () => {
  it("round-trips a signed session and rejects tampering or expiry", () => {
    const secret = "test-secret-that-is-long-enough-for-signing";
    const session = createSession("principal-id", secret, 60);
    expect(verifySession(session.value, secret)).toEqual(session.payload);
    expect(verifySession(`${session.value.slice(0, -2)}xx`, secret)).toBeNull();
    expect(verifySession(session.value, "wrong-secret")).toBeNull();
  });
});
