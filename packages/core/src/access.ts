import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@nodera/db";
import { idSchema } from "@nodera/contracts";
import { DomainError } from "./errors.js";

// An issued secret is a new, single-project agent principal. The dedicated
// issuer keeps bearer digests separate from all OIDC subjects and client IDs.
export const AGENT_TOKEN_ISSUER = "urn:nodera:agent-token";
export function agentTokenDigest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function generateAgentToken() {
  return "nodera_" + randomBytes(32).toString("base64url");
}

export interface Actor {
  id: string;
  kind: string;
  displayName: string;
  scopes: string[];
}

export interface ProjectAccess {
  projectId: string;
  workspaceId: string;
  role: string;
  canWrite: boolean;
  canRestructure: boolean;
  canAdminister: boolean;
}

type Db = PrismaClient | Prisma.TransactionClient;

export async function resolveProjectAccess(
  db: Db,
  actor: Actor,
  projectId: string,
): Promise<ProjectAccess> {
  if (!idSchema.safeParse(projectId).success) throw DomainError.notFound();
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { id: true, workspaceId: true },
  });
  if (!project) throw DomainError.notFound();
  const memberships = await db.membership.findMany({
    where: {
      principalId: actor.id,
      principal: { kind: actor.kind, revokedAt: null },
      workspaceId: project.workspaceId,
      OR: [{ projectId: project.id }, { projectId: null, role: "owner" }],
    },
  });
  const owner = memberships.find((membership) => membership.role === "owner");
  const membership =
    owner ??
    memberships.find((candidate) => candidate.projectId === project.id);
  if (!membership) throw DomainError.notFound();
  const role = membership.role;
  const effectiveScopes =
    actor.kind === "agent"
      ? actor.scopes.filter((scope) => membership.scopes.includes(scope))
      : [];
  const scopedWrite =
    actor.kind !== "agent" || effectiveScopes.includes("work:write");
  const scopedRead =
    actor.kind !== "agent" || effectiveScopes.includes("work:read");
  const scopedRestructure =
    actor.kind !== "agent" || effectiveScopes.includes("work:restructure");
  if (!scopedRead) throw DomainError.notFound();
  const canWrite =
    ["owner", "admin", "member", "agent"].includes(role) &&
    scopedWrite &&
    role !== "viewer";
  return {
    projectId: project.id,
    workspaceId: project.workspaceId,
    role,
    canWrite,
    canRestructure: canWrite && scopedRestructure,
    canAdminister: ["owner", "admin"].includes(role) && actor.kind === "human",
  };
}

export async function requireRead(
  db: Db,
  actor: Actor,
  projectId: string,
): Promise<ProjectAccess> {
  return resolveProjectAccess(db, actor, projectId);
}

export async function requireWrite(
  db: Db,
  actor: Actor,
  projectId: string,
): Promise<ProjectAccess> {
  const access = await resolveProjectAccess(db, actor, projectId);
  if (!access.canWrite)
    throw DomainError.forbidden(
      "This identity has read-only access to the project.",
    );
  return access;
}

export async function requireRestructure(
  db: Db,
  actor: Actor,
  projectId: string,
): Promise<ProjectAccess> {
  const access = await requireWrite(db, actor, projectId);
  if (!access.canRestructure)
    throw DomainError.forbidden(
      "This identity needs work:restructure permission to remove a grouping level.",
    );
  return access;
}

export async function requireAdmin(
  db: Db,
  actor: Actor,
  projectId: string,
): Promise<ProjectAccess> {
  const access = await resolveProjectAccess(db, actor, projectId);
  if (!access.canAdminister)
    throw DomainError.forbidden(
      "Only a human project administrator can perform this action.",
    );
  return access;
}
