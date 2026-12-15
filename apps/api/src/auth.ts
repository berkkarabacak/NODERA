import { Injectable } from "@nestjs/common";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Request } from "express";
import { PrismaClient } from "@nodera/db";
import {
  AGENT_TOKEN_ISSUER,
  agentTokenDigest,
  createSession,
  DomainError,
  readEnvironment,
  SESSION_COOKIE,
  verifySession,
  type Actor,
  type AppEnvironment,
} from "@nodera/core";
import { oidcMetadata } from "./oidc.js";

export interface AuthenticatedRequest extends Request {
  actor: Actor;
  csrf?: string;
  sessionAuthenticated?: boolean;
}

@Injectable()
export class AuthService {
  private readonly config: AppEnvironment;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;

  constructor(private readonly db: PrismaClient) {
    this.config = readEnvironment();
  }

  private async keys() {
    this.jwks ??= createRemoteJWKSet(new URL((await oidcMetadata()).jwks_uri));
    return this.jwks;
  }

  private async authenticateAgentToken(token: string): Promise<Actor> {
    if (!/^nodera_[A-Za-z0-9_-]{43}$/.test(token))
      throw DomainError.unauthenticated(
        "The agent token is invalid or revoked.",
      );
    const principal = await this.db.principal.findUnique({
      where: {
        issuer_subject: {
          issuer: AGENT_TOKEN_ISSUER,
          subject: agentTokenDigest(token),
        },
      },
      include: {
        memberships: { select: { projectId: true, role: true, scopes: true } },
      },
    });
    const membership = principal?.memberships[0];
    if (
      !principal ||
      principal.revokedAt ||
      principal.kind !== "agent" ||
      principal.memberships.length !== 1 ||
      !membership?.projectId ||
      membership.role !== "agent"
    )
      throw DomainError.unauthenticated(
        "The agent token is invalid or revoked.",
      );
    return {
      id: principal.id,
      kind: principal.kind,
      displayName: principal.displayName,
      scopes: membership.scopes,
    };
  }

  async authenticate(
    request: Request,
  ): Promise<{ actor: Actor; csrf?: string; sessionAuthenticated: boolean }> {
    const authorization = request.headers.authorization;
    if (authorization !== undefined) {
      if (!/^Bearer [^\s]+$/i.test(authorization))
        throw DomainError.unauthenticated("A bearer token is required.");
      const token = authorization.slice("Bearer ".length);
      if (token.startsWith("nodera_"))
        return {
          actor: await this.authenticateAgentToken(token),
          sessionAuthenticated: false,
        };
      let payload;
      try {
        ({ payload } = await jwtVerify(token, await this.keys(), {
          issuer: this.config.oidcIssuer,
          audience: this.config.oidcAudience,
          requiredClaims: ["exp", "iat", "sub"],
        }));
      } catch {
        throw DomainError.unauthenticated(
          "The access token is invalid, expired, or issued for another resource.",
        );
      }
      const subject =
        typeof payload.client_id === "string"
          ? payload.client_id
          : payload.sub!;
      const principal = await this.db.principal.findUnique({
        where: { issuer_subject: { issuer: this.config.oidcIssuer, subject } },
      });
      if (!principal || principal.revokedAt || principal.kind !== "agent")
        throw DomainError.unauthenticated(
          "The client credential is revoked or unknown.",
        );
      return {
        actor: {
          id: principal.id,
          kind: principal.kind,
          displayName: principal.displayName,
          scopes:
            typeof payload.scope === "string" ? payload.scope.split(" ") : [],
        },
        sessionAuthenticated: false,
      };
    }

    const cookies = parseCookies(request.headers.cookie);
    const session = verifySession(
      cookies[SESSION_COOKIE],
      this.config.sessionSecret,
    );
    if (!session) throw DomainError.unauthenticated();
    const principal = await this.db.principal.findUnique({
      where: { id: session.principalId },
    });
    if (!principal || principal.revokedAt || principal.kind !== "human") {
      throw DomainError.unauthenticated(
        "The session identity is revoked or unknown.",
      );
    }
    return {
      actor: {
        id: principal.id,
        kind: principal.kind,
        displayName: principal.displayName,
        scopes: [],
      },
      csrf: session.csrf,
      sessionAuthenticated: true,
    };
  }

  async exchangeOidc(idToken: string, nonce: string) {
    let payload;
    try {
      ({ payload } = await jwtVerify(idToken, await this.keys(), {
        issuer: this.config.oidcIssuer,
        audience: this.config.webClientId,
        requiredClaims: ["exp", "iat", "sub", "nonce"],
      }));
    } catch {
      throw DomainError.unauthenticated(
        "The OpenID Connect ID token could not be validated.",
      );
    }
    if (payload.nonce !== nonce)
      throw DomainError.unauthenticated(
        "The OpenID Connect nonce does not match.",
      );
    const principal = await this.db.principal.findUnique({
      where: {
        issuer_subject: {
          issuer: this.config.oidcIssuer,
          subject: payload.sub!,
        },
      },
    });
    if (!principal || principal.kind !== "human" || principal.revokedAt) {
      throw DomainError.forbidden(
        "This identity has not been provisioned for Nodera.",
      );
    }
    const session = createSession(principal.id, this.config.sessionSecret);
    return {
      session: session.value,
      csrf: session.payload.csrf,
      principal: {
        id: principal.id,
        displayName: principal.displayName,
        kind: principal.kind,
      },
    };
  }

  metadata() {
    return {
      resource: this.config.oidcAudience,
      authorization_servers: [this.config.oidcIssuer],
      scopes_supported: ["work:read", "work:write", "work:restructure"],
      bearer_methods_supported: ["header"],
    };
  }

  resourceMetadataUrl() {
    return `${this.config.apiOrigin}/.well-known/oauth-protected-resource/mcp`;
  }
}

export function parseCookies(
  header: string | undefined,
): Record<string, string> {
  if (!header) return {};
  return Object.fromEntries(
    header.split(";").flatMap((part) => {
      const index = part.indexOf("=");
      if (index < 0) return [];
      try {
        return [
          [
            part.slice(0, index).trim(),
            decodeURIComponent(part.slice(index + 1).trim()),
          ],
        ];
      } catch {
        return [];
      }
    }),
  );
}
