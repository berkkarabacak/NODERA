import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createProjectSchema,
  addMemberSchema,
  idSchema,
  projectArchiveSchema,
  type MemberDto,
  type ProjectDto,
} from "@nodera/contracts";
import type { Prisma, PrismaClient } from "@nodera/db";
import { DomainError } from "./errors.js";
import {
  AGENT_TOKEN_ISSUER,
  agentTokenDigest,
  generateAgentToken,
  requireAdmin,
  requireRead,
  type Actor,
} from "./access.js";
import { releaseClaims } from "./tracking.js";
import { readEnvironment } from "./config.js";

const displayName = z.string().trim().min(1).max(120);
const personSchema = z
  .object({
    subject: z.string().trim().min(1).max(255),
    displayName,
    role: z.enum(["admin", "member", "viewer"]),
  })
  .strict();
const agentSchema = z
  .object({
    displayName,
    scopes: addMemberSchema.shape.scopes,
  })
  .strict();
const enrollmentSchema = addMemberSchema
  .extend({
    expected: z
      .object({ id: idSchema, role: z.string(), scopes: z.array(z.string()) })
      .optional(),
  })
  .strict();

type MembershipEntry = Prisma.MembershipGetPayload<{
  include: { principal: true };
}>;

function memberDto(member: MembershipEntry): MemberDto {
  return {
    id: member.id,
    principalId: member.principalId,
    displayName: member.principal.displayName,
    kind: member.principal.kind === "agent" ? "agent" : "human",
    role: member.role,
    scopes: member.scopes,
    canRotateToken: member.principal.issuer === AGENT_TOKEN_ISSUER,
  };
}

function agentScopes(scopes: string[]) {
  const unique = [...new Set(scopes)].sort();
  if (
    !unique.includes("work:read") ||
    (unique.includes("work:restructure") && !unique.includes("work:write"))
  )
    throw DomainError.validation(
      "All agents need read access. Restructuring also requires write access.",
    );
  return unique;
}

export class ProjectService {
  constructor(private readonly db: PrismaClient) {}

  async listWorkspaces(actor: Actor) {
    const memberships = await this.db.membership.findMany({
      where: { principalId: actor.id, projectId: null, role: "owner" },
      include: { workspace: true },
    });
    return memberships.map((membership) => ({
      id: membership.workspace.id,
      name: membership.workspace.name,
      role: membership.role,
    }));
  }

  async listProjects(actor: Actor): Promise<ProjectDto[]> {
    const memberships = await this.db.membership.findMany({
      where: { principalId: actor.id },
    });
    const workspaceIds = memberships
      .filter((m) => m.projectId === null && m.role === "owner")
      .map((m) => m.workspaceId);
    const projectIds = memberships.flatMap((m) =>
      m.projectId ? [m.projectId] : [],
    );
    const projects = await this.db.project.findMany({
      where: {
        archivedAt: null,
        OR: [{ id: { in: projectIds } }, { workspaceId: { in: workspaceIds } }],
      },
      orderBy: { name: "asc" },
    });
    const visible: ProjectDto[] = [];
    for (const project of projects) {
      try {
        const access = await requireRead(this.db, actor, project.id);
        visible.push(
          this.dto(project, access.role, access.canWrite, access.canAdminister),
        );
      } catch (error) {
        if (!(error instanceof DomainError && error.code === "NOT_FOUND"))
          throw error;
      }
    }
    return visible;
  }

  async createProject(actor: Actor, workspaceId: string, input: unknown) {
    const parsed = createProjectSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Enter a project name and an uppercase key of 2–10 characters.",
      );
    if (actor.kind !== "human")
      throw DomainError.forbidden(
        "Only a workspace owner can create a project.",
      );
    const owner = await this.db.membership.findFirst({
      where: {
        principalId: actor.id,
        workspaceId,
        projectId: null,
        role: "owner",
      },
    });
    if (!owner) throw DomainError.notFound();

    return this.db.$transaction(async (tx) => {
      const duplicate = await tx.project.findUnique({
        where: { workspaceId_key: { workspaceId, key: parsed.data.key } },
      });
      if (duplicate)
        throw DomainError.conflict(
          "IDEMPOTENCY_CONFLICT",
          "That project key is already in use in this workspace.",
        );
      const project = await tx.project.create({
        data: {
          workspaceId,
          name: parsed.data.name,
          key: parsed.data.key,
          nextEventSequence: 2,
        },
      });
      const workflow = await tx.workflow.create({
        data: {
          projectId: project.id,
          name: "Default workflow",
          isDefault: true,
        },
      });
      const statuses = new Map<string, string>();
      for (const [index, definition] of (
        [
          ["To do", "todo"],
          ["In progress", "active"],
          ["In review", "review"],
          ["Done", "done"],
        ] as const
      ).entries()) {
        const status = await tx.workflowStatus.create({
          data: {
            workflowId: workflow.id,
            name: definition[0],
            category: definition[1],
            position: index,
          },
        });
        statuses.set(definition[1], status.id);
      }
      await tx.workflow.update({
        where: { id: workflow.id },
        data: {
          entryTodoStatusId: statuses.get("todo"),
          entryActiveStatusId: statuses.get("active"),
          entryReviewStatusId: statuses.get("review"),
          entryDoneStatusId: statuses.get("done"),
        },
      });
      for (const [from, to, action] of [
        ["todo", "active", "start"],
        ["active", "review", "submit"],
        ["review", "active", "requestChanges"],
        ["review", "done", "accept"],
        ["done", "todo", "reopen"],
      ] as const) {
        await tx.transition.create({
          data: {
            workflowId: workflow.id,
            fromStatusId: statuses.get(from)!,
            toStatusId: statuses.get(to)!,
            action,
            allowedRoles: ["owner", "admin", "member", "agent"],
          },
        });
      }
      const correlationId = randomUUID();
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence: 1,
          actorId: actor.id,
          operation: "create_project",
          correlationId,
          data: { name: project.name, key: project.key },
        },
      });
      return {
        data: this.dto(project, "owner", true, true),
        correlationId,
      };
    });
  }

  async renameProject(actor: Actor, projectId: string, nameInput: unknown) {
    await requireAdmin(this.db, actor, projectId);
    const parsed = createProjectSchema.shape.name.safeParse(nameInput);
    if (!parsed.success)
      throw DomainError.validation(
        "Project name must contain 1–120 characters.",
      );
    const project = await this.db.$transaction(async (tx) => {
      const previous = await tx.project.findUniqueOrThrow({
        where: { id: projectId },
      });
      const updated = await tx.project.update({
        where: { id: projectId },
        data: { name: parsed.data },
      });
      await this.recordEvent(tx, actor, projectId, "rename_project", {
        before: { name: previous.name },
        after: { name: updated.name },
      });
      return updated;
    });
    const access = await requireRead(this.db, actor, projectId);
    return this.dto(
      project,
      access.role,
      access.canWrite,
      access.canAdminister,
    );
  }

  async listMembers(actor: Actor, projectId: string): Promise<MemberDto[]> {
    const { workspaceId } = await requireRead(this.db, actor, projectId);
    const memberships = await this.db.membership.findMany({
      where: {
        workspaceId,
        principal: { revokedAt: null },
        OR: [{ projectId }, { projectId: null, role: "owner" }],
      },
      include: { principal: true },
      orderBy: [{ principal: { displayName: "asc" } }, { id: "asc" }],
    });
    // Prefer the workspace role if a previous version created both records.
    const result = new Map<string, MemberDto>();
    for (const member of memberships) {
      if (result.get(member.principalId)?.role !== "owner")
        result.set(member.principalId, memberDto(member));
    }
    return [...result.values()];
  }

  private async editAccess<T>(
    actor: Actor,
    projectId: string,
    apply: (tx: Prisma.TransactionClient, workspaceId: string) => Promise<T>,
  ) {
    if (!idSchema.safeParse(projectId).success) throw DomainError.notFound();
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, projectId);
      const access = await requireAdmin(tx, actor, projectId);
      return apply(tx, access.workspaceId);
    });
  }

  async addMember(actor: Actor, projectId: string, input: unknown) {
    const parsed = enrollmentSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Choose a valid principal, role, and scopes.",
      );
    return this.editAccess(actor, projectId, async (tx, workspaceId) => {
      const { principalId, role, scopes, expected } = parsed.data;
      const existing = await tx.membership.findUnique({
        where: { projectId_principalId: { projectId, principalId } },
        include: { principal: true },
      });
      if (
        expected &&
        (existing?.id !== expected.id ||
          existing.role !== expected.role ||
          existing.scopes.join(" ") !== expected.scopes.join(" "))
      )
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "Access changed. Reload before editing this member.",
        );
      const principal =
        existing?.principal ??
        (await tx.principal.findUnique({ where: { id: principalId } }));
      if (!principal || (principal.issuer === AGENT_TOKEN_ISSUER && !existing))
        throw DomainError.validation("The selected identity is unavailable.");
      if ((principal.kind === "agent") !== (role === "agent"))
        throw DomainError.validation(
          "Choose a role that matches this identity.",
        );
      if (
        actor.id === principalId ||
        (await tx.membership.findFirst({
          where: { workspaceId, principalId, projectId: null, role: "owner" },
        }))
      )
        throw DomainError.forbidden(
          "You cannot change your own access or a workspace owner's role.",
        );
      const effective = role === "agent" ? agentScopes(scopes) : [];
      if (
        existing?.role === role &&
        existing.scopes.join(" ") === effective.join(" ")
      )
        return { ...memberDto(existing), projectId };
      if (
        existing &&
        (role === "viewer" ||
          (role === "agent" && !effective.includes("work:write")))
      )
        await releaseClaims(tx, projectId, principalId, actor);
      const saved = await tx.membership.upsert({
        where: { projectId_principalId: { projectId, principalId } },
        update: { role, scopes: effective },
        create: {
          projectId,
          workspaceId,
          principalId,
          role,
          scopes: effective,
        },
        include: { principal: true },
      });
      await this.recordEvent(tx, actor, projectId, "enroll_member", {
        principalId,
        role,
        scopes: effective,
        ...(existing && {
          before: { role: existing.role, scopes: existing.scopes },
        }),
      });
      return { ...memberDto(saved), projectId };
    });
  }

  async addPerson(actor: Actor, projectId: string, input: unknown) {
    const parsed = personSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a display name, an OpenID Connect subject and a human role.",
      );
    const { subject, displayName, role } = parsed.data;
    const issuer = readEnvironment().oidcIssuer;
    return this.editAccess(actor, projectId, async (tx, workspaceId) => {
      // Never let an admin change a shared principal's name or identity.
      const principal = await tx.principal.upsert({
        where: { issuer_subject: { issuer, subject } },
        update: {},
        create: { issuer, subject, kind: "human", displayName },
      });
      if (principal.kind !== "human" || principal.revokedAt)
        throw DomainError.validation(
          "This subject is unavailable for a human membership.",
        );
      const existing = await tx.membership.findFirst({
        where: {
          workspaceId,
          principalId: principal.id,
          OR: [{ projectId }, { projectId: null, role: "owner" }],
        },
      });
      if (existing)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This person already has access. Edit their role in the member list.",
        );
      const membership = await tx.membership.create({
        data: { projectId, workspaceId, principalId: principal.id, role },
        include: { principal: true },
      });
      await this.recordEvent(tx, actor, projectId, "enroll_member", {
        principalId: principal.id,
        role,
        scopes: [],
      });
      return memberDto(membership);
    });
  }

  async createAgent(actor: Actor, projectId: string, input: unknown) {
    const parsed = agentSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation("Provide an agent name and valid scopes.");
    const { displayName } = parsed.data;
    const scopes = agentScopes(parsed.data.scopes);
    return this.editAccess(actor, projectId, async (tx, workspaceId) => {
      // A lost response must not silently create another active token on retry.
      const existing = await tx.membership.findFirst({
        where: {
          projectId,
          principal: {
            displayName: { equals: displayName, mode: "insensitive" },
            kind: "agent",
            revokedAt: null,
          },
        },
      });
      if (existing)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "An agent already uses this name. Choose another name or rotate its token.",
        );
      const token = generateAgentToken();
      const membership = await tx.membership.create({
        data: {
          project: { connect: { id: projectId } },
          workspace: { connect: { id: workspaceId } },
          principal: {
            create: {
              kind: "agent",
              displayName,
              issuer: AGENT_TOKEN_ISSUER,
              subject: agentTokenDigest(token),
            },
          },
          role: "agent",
          scopes,
        },
        include: { principal: true },
      });
      await this.recordEvent(tx, actor, projectId, "create_agent", {
        principalId: membership.principalId,
        scopes,
      });
      return { member: memberDto(membership), token };
    });
  }

  async rotateAgentToken(actor: Actor, projectId: string, principalId: string) {
    if (!idSchema.safeParse(principalId).success) throw DomainError.notFound();
    return this.editAccess(actor, projectId, async (tx) => {
      const membership = await tx.membership.findFirst({
        where: {
          projectId,
          principalId,
          role: "agent",
          principal: {
            kind: "agent",
            issuer: AGENT_TOKEN_ISSUER,
            revokedAt: null,
          },
        },
        include: { principal: true },
      });
      if (!membership) throw DomainError.notFound();
      const token = generateAgentToken();
      await tx.principal.update({
        where: { id: principalId },
        data: { subject: agentTokenDigest(token) },
      });
      await this.recordEvent(tx, actor, projectId, "rotate_agent_token", {
        principalId,
      });
      return { member: memberDto(membership), token };
    });
  }

  async removeMember(actor: Actor, projectId: string, principalId: string) {
    if (!idSchema.safeParse(principalId).success) throw DomainError.notFound();
    return this.editAccess(actor, projectId, async (tx, workspaceId) => {
      if (
        actor.id === principalId ||
        (await tx.membership.findFirst({
          where: { workspaceId, principalId, projectId: null, role: "owner" },
        }))
      )
        throw DomainError.forbidden(
          "You cannot remove yourself or a workspace owner.",
        );
      const membership = await tx.membership.findUnique({
        where: { projectId_principalId: { projectId, principalId } },
        include: { principal: true },
      });
      if (!membership) throw DomainError.notFound();
      await releaseClaims(tx, projectId, principalId, actor);
      await tx.membership.delete({ where: { id: membership.id } });
      if (membership.principal.issuer === AGENT_TOKEN_ISSUER)
        await tx.principal.update({
          where: { id: principalId },
          data: { revokedAt: new Date() },
        });
      await this.recordEvent(tx, actor, projectId, "remove_member", {
        principalId,
        role: membership.role,
        scopes: membership.scopes,
      });
      return { principalId };
    });
  }

  async archiveProject(actor: Actor, input: unknown) {
    return this.changeProjectArchive(actor, input, true);
  }

  async restoreProject(actor: Actor, input: unknown) {
    return this.changeProjectArchive(actor, input, false);
  }

  private async changeProjectArchive(
    actor: Actor,
    input: unknown,
    archive: boolean,
  ) {
    const parsed = projectArchiveSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a project, reason, and idempotency key.",
      );
    const command = parsed.data;
    const operation = archive ? "archive_project" : "restore_project";
    const commandFingerprint = createHash("sha256")
      .update(JSON.stringify(command))
      .digest("hex");
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      const access = await requireAdmin(tx, actor, command.projectId);
      const replay = await this.replayProjectCommand(
        tx,
        actor,
        command.projectId,
        operation,
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const previous = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (archive ? previous.archivedAt !== null : previous.archivedAt === null)
        throw DomainError.conflict(
          "ARCHIVE_STATE_CONFLICT",
          archive
            ? "This project is already archived."
            : "This project is not archived.",
          { projectId: previous.id },
        );
      if (archive) {
        // A lease cannot continue across an archive/restore boundary. Keep
        // the assignee for planning, and make in-flight edits stale.
        await tx.workItem.updateMany({
          where: { projectId: previous.id, claimedById: { not: null } },
          data: {
            claimedById: null,
            claimExpiresAt: null,
            updatedById: actor.id,
            version: { increment: 1 },
          },
        });
        await tx.$executeRaw`
          UPDATE project SET archived_at = now(), updated_at = now()
          WHERE id = ${previous.id}::uuid`;
      } else {
        await tx.$executeRaw`
          UPDATE project SET archived_at = NULL, updated_at = now()
          WHERE id = ${previous.id}::uuid`;
      }
      const updated = await tx.project.findUniqueOrThrow({
        where: { id: previous.id },
      });
      const correlationId = randomUUID();
      await this.recordEvent(
        tx,
        actor,
        previous.id,
        operation,
        {
          reason: command.reason,
          before: { archivedAt: previous.archivedAt?.toISOString() ?? null },
          after: { archivedAt: updated.archivedAt?.toISOString() ?? null },
        },
        correlationId,
      );
      const result = {
        data: this.dto(
          updated,
          access.role,
          access.canWrite,
          access.canAdminister,
        ),
        correlationId,
      };
      await tx.commandReceipt.create({
        data: {
          projectId: previous.id,
          principalId: actor.id,
          command: operation,
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  async overview(actor: Actor, projectId: string) {
    const access = await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const [itemCount, rootCount, pendingReviews, recentChanges] =
      await Promise.all([
        this.db.workItem.count({ where: { projectId, archivedAt: null } }),
        this.db.workItem.count({
          where: { projectId, parentId: null, archivedAt: null },
        }),
        this.db.workItem.count({
          where: {
            projectId,
            archivedAt: null,
            status: { category: "review" },
          },
        }),
        this.db.auditEvent.findMany({
          where: { projectId },
          orderBy: { sequence: "desc" },
          take: 5,
          select: {
            sequence: true,
            operation: true,
            itemId: true,
            createdAt: true,
          },
        }),
      ]);
    return {
      project: this.dto(
        project,
        access.role,
        access.canWrite,
        access.canAdminister,
      ),
      counts: { items: itemCount, roots: rootCount, pendingReviews },
      recentChanges: recentChanges.map((event) => ({
        ...event,
        sequence: event.sequence.toString(),
      })),
      nextCursor: null,
    };
  }

  private async lockProject(tx: Prisma.TransactionClient, projectId: string) {
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (!rows[0]) throw DomainError.notFound();
  }

  private async replayProjectCommand(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    command: string,
    key: string,
    commandFingerprint: string,
  ): Promise<{ data: ProjectDto; correlationId: string } | null> {
    const receipt = await tx.commandReceipt.findUnique({
      where: {
        projectId_principalId_command_key: {
          projectId,
          principalId: actor.id,
          command,
          key,
        },
      },
    });
    if (!receipt) return null;
    if (receipt.fingerprint !== commandFingerprint)
      throw DomainError.conflict(
        "IDEMPOTENCY_CONFLICT",
        "This idempotency key was already used with different input.",
      );
    return receipt.result as unknown as {
      data: ProjectDto;
      correlationId: string;
    };
  }

  private async recordEvent(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    operation: string,
    data: Record<string, unknown>,
    correlationId = randomUUID(),
  ) {
    const [event] = await tx.$queryRaw<Array<{ sequence: bigint }>>`
      UPDATE project SET next_event_sequence = next_event_sequence + 1
      WHERE id = ${projectId}::uuid
      RETURNING next_event_sequence - 1 AS sequence`;
    await tx.auditEvent.create({
      data: {
        projectId,
        sequence: event.sequence,
        actorId: actor.id,
        operation,
        correlationId,
        data: data as Prisma.InputJsonValue,
      },
    });
  }

  private dto(
    project: any,
    role: string,
    canWrite: boolean,
    canAdminister: boolean,
  ): ProjectDto {
    return {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      key: project.key,
      timeZone: project.timeZone,
      archivedAt: project.archivedAt?.toISOString() ?? null,
      role,
      permissions: {
        canWrite: !project.archivedAt && canWrite,
        canAdminister,
      },
    };
  }
}
