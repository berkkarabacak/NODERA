import { afterEach, describe, expect, it, vi } from "vitest";
import { createSession, readEnvironment, verifySession } from "@nodera/core";
import {
  oidcMetadata,
  exchangeSignature,
  validExchange,
} from "@nodera/core/dist/oidc.js";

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
    [
      "ALLOWED_ORIGINS",
      "https://work.example.com,http://elsewhere.example.com",
      "restrictive list",
    ],
    ["ALLOWED_ORIGINS", "https://*.example.com", "restrictive list"],
    ["API_ORIGIN", "https://api.example.com/subpath", "invalid apiOrigin"],
    [
      "OIDC_ISSUER",
      "https://identity.example.com?tenant=other",
      "invalid oidcIssuer",
    ],
    ["SESSION_SECRET", production.WEB_CLIENT_SECRET, "must be unique"],
    ["WEB_CLIENT_ID", "", "webClientId"],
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

describe("Production identity provider", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("discovers provider-specific endpoints under the exact issuer and caches successful discovery", async () => {
    const issuer = "https://id.example.com/realms/nodera";
    const metadata = {
      issuer,
      token_endpoint: issuer + "/protocol/openid-connect/token",
      authorization_endpoint: issuer + "/protocol/openid-connect/auth",
      jwks_uri: issuer + "/protocol/openid-connect/certs",
    };
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("OIDC_ISSUER", issuer);
    const mock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ ...metadata, issuer: issuer + "/other" }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...metadata,
          token_endpoint: "http://id.example.com/token",
        }),
      )
      .mockResolvedValueOnce(Response.json(metadata));
    vi.stubGlobal("fetch", mock);
    await expect(oidcMetadata()).rejects.toThrow("issuer mismatch");
    await expect(oidcMetadata()).rejects.toThrow("endpoint");
    await expect(oidcMetadata()).resolves.toEqual(metadata);
    await expect(oidcMetadata()).resolves.toEqual(metadata);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(mock).toHaveBeenCalledWith(
      issuer + "/.well-known/openid-configuration",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  it("rejects missing secrets and binds web session exchanges to both the token and the nonce", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SESSION_SECRET", undefined);
    expect(() => exchangeSignature("token", "nonce")).toThrow("SESSION_SECRET");
    vi.stubEnv("SESSION_SECRET", production.SESSION_SECRET);
    const proof = exchangeSignature("token", "nonce");
    expect(validExchange("token", "nonce", proof)).toBe(true);
    expect(validExchange("other", "nonce", proof)).toBe(false);
    expect(validExchange("token", "other", proof)).toBe(false);
    expect(validExchange("token", "nonce")).toBe(false);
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
