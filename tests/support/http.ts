import { createSession, type Actor } from "@nodera/core";

export const API_ORIGIN = process.env.API_ORIGIN ?? "http://127.0.0.1:3001";
export const OIDC_ISSUER = process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010";
export const principals = {
  mira: "20000000-0000-4000-8000-000000000001",
  viewer: "20000000-0000-4000-8000-000000000002",
  outsider: "20000000-0000-4000-8000-000000000003",
  planner: "20000000-0000-4000-8000-000000000004",
  revoked: "20000000-0000-4000-8000-000000000005",
  ownerB: "20000000-0000-4000-8000-000000000006",
  outsiderAgent: "20000000-0000-4000-8000-000000000007",
};
export const actors: Record<string, Actor> = {
  mira: {
    id: principals.mira,
    kind: "human",
    displayName: "Mira Chen",
    scopes: [],
  },
  ownerB: {
    id: principals.ownerB,
    kind: "human",
    displayName: "Blake Owner",
    scopes: [],
  },
  planner: {
    id: principals.planner,
    kind: "agent",
    displayName: "External planner",
    scopes: ["work:read", "work:write"],
  },
  viewer: {
    id: principals.viewer,
    kind: "human",
    displayName: "Vera Viewer",
    scopes: [],
  },
  outsiderAgent: {
    id: principals.outsiderAgent,
    kind: "agent",
    displayName: "Outsider agent",
    scopes: ["work:read", "work:write"],
  },
};

export function humanHeaders(principalId: string, csrf = true) {
  const session = createSession(
    principalId,
    process.env.SESSION_SECRET ?? "dev-session-secret-change-me",
  );
  return {
    cookie: `nodera_session=${encodeURIComponent(session.value)}`,
    ...(csrf ? { "x-csrf-token": session.payload.csrf } : {}),
  };
}

export async function api(path: string, options: RequestInit = {}) {
  const response = await fetch(`${API_ORIGIN}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...options.headers },
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

export async function machineToken(
  clientId = "planner",
  clientSecret = "dev-planner-secret",
  resource = "nodera://api",
) {
  const response = await fetch(`${OIDC_ISSUER}/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      scope: "work:read work:write",
      resource,
    }),
  });
  const body = await response.json();
  if (!response.ok)
    throw new Error(
      `Token endpoint rejected ${clientId}: ${JSON.stringify(body)}`,
    );
  return body.access_token as string;
}

export async function createProjectAsMira(name = "Mobile launch", key = "APP") {
  const workspaceId =
    key === "BETA2"
      ? "10000000-0000-4000-8000-000000000002"
      : "10000000-0000-4000-8000-000000000001";
  const actor = key === "BETA2" ? principals.ownerB : principals.mira;
  const result = await api(`/api/v1/workspaces/${workspaceId}/projects`, {
    method: "POST",
    headers: humanHeaders(actor),
    body: JSON.stringify({ name, key }),
  });
  if (!result.response.ok)
    throw new Error(`Project setup failed: ${JSON.stringify(result.body)}`);
  return result.body.data;
}
