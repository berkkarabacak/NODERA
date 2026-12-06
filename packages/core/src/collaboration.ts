import { createHash, randomUUID } from "node:crypto";
import {
  addCommentSchema,
  moderateCommentSchema,
  updateCommentSchema,
  validateUtf8DescriptionSize,
  type ActivityDto,
  type ActorDto,
  type CommentDto,
  type ItemCollaborationDto,
  type ItemAncestorDto,
} from "@nodera/contracts";
import { Prisma, type PrismaClient } from "@nodera/db";
import {
  requireAdmin,
  requireRead,
  requireWrite,
  type Actor,
} from "./access.js";
import { DomainError } from "./errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
type CommandResult<T> = { data: T; correlationId: string };
type CommentOperation = "add_comment" | "update_comment" | "moderate_comment";
type CommentRecord = any;

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function validBody(body: string): boolean {
  return body.trim().length > 0 && validateUtf8DescriptionSize(body);
}

export class CollaborationService {
  constructor(private readonly db: PrismaClient) {}

  async addComment(actor: Actor, input: unknown) {
    const parsed = addCommentSchema.safeParse(input);
    if (!parsed.success || !validBody(parsed.data?.body ?? ""))
      throw DomainError.validation(
        "Provide a same-item reply target, non-empty Markdown within 64 KiB, valid project mentions, and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      const access = await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay<CommentDto>(
        tx,
        actor,
        command.projectId,
        "add_comment",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.assertWritableItem(tx, command.projectId, command.itemId);
      if (command.parentCommentId) {
        const parent = await tx.comment.findFirst({
          where: {
            id: command.parentCommentId,
            projectId: command.projectId,
            itemId: command.itemId,
            removedAt: null,
          },
        });
        if (!parent)
          throw DomainError.notFound(
            "The parent comment is unavailable on this item.",
          );
      }
      await this.assertMentions(
        tx,
        access.workspaceId,
        command.projectId,
        command.mentions,
      );
      const comment = await tx.comment.create({
        data: {
          projectId: command.projectId,
          itemId: command.itemId,
          parentId: command.parentCommentId,
          authorId: actor.id,
          body: command.body,
        },
      });
      await tx.commentRevision.create({
        data: {
          projectId: command.projectId,
          commentId: comment.id,
          version: 1,
          authorId: actor.id,
          body: command.body,
          createdAt: comment.createdAt,
        },
      });
      if (command.mentions.length > 0)
        await tx.commentMention.createMany({
          data: command.mentions.map((principalId) => ({
            projectId: command.projectId,
            commentId: comment.id,
            principalId,
          })),
        });
      const data = await this.mapComment(tx, comment.id, command.projectId);
      return this.commit(
        tx,
        actor,
        command.projectId,
        command.itemId,
        "add_comment",
        command.idempotencyKey,
        commandFingerprint,
        data,
        {
          commentId: data.id,
          parentCommentId: data.parentId,
          mentions: command.mentions,
          version: 1,
        },
      );
    });
  }

  async updateComment(actor: Actor, input: unknown) {
    const parsed = updateCommentSchema.safeParse(input);
    if (!parsed.success || !validBody(parsed.data?.body ?? ""))
      throw DomainError.validation(
        "Provide a non-empty Markdown comment within 64 KiB, its current version, valid mentions, and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      const access = await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay<CommentDto>(
        tx,
        actor,
        command.projectId,
        "update_comment",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.assertWritableItem(tx, command.projectId, command.itemId);
      const current = await this.requireComment(
        tx,
        command.projectId,
        command.itemId,
        command.commentId,
      );
      if (current.authorId !== actor.id)
        throw DomainError.forbidden(
          "You can edit only your own comments. An administrator can moderate with a reason.",
          { reasonCode: "COMMENT_AUTHOR_REQUIRED" },
        );
      if (current.version !== command.expectedVersion)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This comment changed after you loaded it. Reload before editing.",
          { currentVersion: current.version },
        );
      if (current.removedAt)
        throw DomainError.validation("A moderated comment cannot be edited.", {
          reasonCode: "COMMENT_REMOVED",
        });
      await this.assertMentions(
        tx,
        access.workspaceId,
        command.projectId,
        command.mentions,
      );
      const previousMentions = await tx.commentMention.findMany({
        where: { projectId: command.projectId, commentId: current.id },
        orderBy: { principalId: "asc" },
      });
      const updatedAt = await this.databaseTime(tx);
      await tx.comment.update({
        where: { id: current.id },
        data: {
          body: command.body,
          editedAt: updatedAt,
          updatedAt,
          version: { increment: 1 },
        },
      });
      await tx.commentRevision.create({
        data: {
          projectId: command.projectId,
          commentId: current.id,
          version: current.version + 1,
          authorId: actor.id,
          body: command.body,
          createdAt: updatedAt,
        },
      });
      await tx.commentMention.deleteMany({
        where: { projectId: command.projectId, commentId: current.id },
      });
      if (command.mentions.length > 0)
        await tx.commentMention.createMany({
          data: command.mentions.map((principalId) => ({
            projectId: command.projectId,
            commentId: current.id,
            principalId,
          })),
        });
      const data = await this.mapComment(tx, current.id, command.projectId);
      return this.commit(
        tx,
        actor,
        command.projectId,
        command.itemId,
        "update_comment",
        command.idempotencyKey,
        commandFingerprint,
        data,
        {
          commentId: current.id,
          before: {
            version: current.version,
            mentions: previousMentions.map((mention) => mention.principalId),
          },
          after: { version: data.version, mentions: command.mentions },
        },
      );
    });
  }

  async moderateComment(actor: Actor, input: unknown) {
    const parsed = moderateCommentSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a comment, its current version, a moderation reason, and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireAdmin(tx, actor, command.projectId);
      const replay = await this.replay<CommentDto>(
        tx,
        actor,
        command.projectId,
        "moderate_comment",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.assertWritableItem(tx, command.projectId, command.itemId);
      const current = await this.requireComment(
        tx,
        command.projectId,
        command.itemId,
        command.commentId,
      );
      if (current.version !== command.expectedVersion)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This comment changed after you loaded it. Reload before moderating.",
          { currentVersion: current.version },
        );
      if (current.removedAt)
        throw DomainError.validation("This comment is already moderated.", {
          reasonCode: "COMMENT_REMOVED",
        });
      const removedAt = await this.databaseTime(tx);
      await tx.comment.update({
        where: { id: current.id },
        data: {
          body: "",
          removedAt,
          removedById: actor.id,
          removalReason: command.reason,
          updatedAt: removedAt,
          version: { increment: 1 },
        },
      });
      await tx.commentRevision.create({
        data: {
          projectId: command.projectId,
          commentId: current.id,
          version: current.version + 1,
          authorId: actor.id,
          body: "",
          createdAt: removedAt,
        },
      });
      const data = await this.mapComment(tx, current.id, command.projectId);
      return this.commit(
        tx,
        actor,
        command.projectId,
        command.itemId,
        "moderate_comment",
        command.idempotencyKey,
        commandFingerprint,
        data,
        {
          commentId: current.id,
          reason: command.reason,
          before: { version: current.version, removed: false },
          after: { version: data.version, removed: true },
        },
      );
    });
  }

  async getCollaboration(
    actor: Actor,
    projectId: string,
    itemId: string,
  ): Promise<ItemCollaborationDto> {
    const access = await requireRead(this.db, actor, projectId);
    await this.assertItem(this.db, projectId, itemId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const [ancestors, comments, activity, members] = await Promise.all([
      this.listAncestors(this.db, projectId, project.key, itemId),
      this.listComments(this.db, projectId, itemId),
      this.listActivity(this.db, projectId, itemId),
      this.listMembers(this.db, access.workspaceId, projectId),
    ]);
    return { itemId, ancestors, comments, activity, members };
  }

  async getActivity(actor: Actor, projectId: string, itemId: string) {
    await requireRead(this.db, actor, projectId);
    await this.assertItem(this.db, projectId, itemId);
    return {
      itemId,
      activity: await this.listActivity(this.db, projectId, itemId),
    };
  }

  private async listAncestors(
    db: Db,
    projectId: string,
    projectKey: string,
    itemId: string,
  ): Promise<ItemAncestorDto[]> {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        number: number;
        title: string;
        archivedAt: Date | null;
      }>
    >`
      WITH RECURSIVE ancestor_path AS (
        SELECT id, parent_id, number, title, archived_at, 0 AS distance
        FROM work_item
        WHERE project_id = ${projectId}::uuid AND id = ${itemId}::uuid
        UNION ALL
        SELECT parent.id, parent.parent_id, parent.number, parent.title,
          parent.archived_at, child.distance + 1
        FROM work_item parent
        JOIN ancestor_path child ON parent.id = child.parent_id
        WHERE parent.project_id = ${projectId}::uuid
      )
      SELECT id, number, title, archived_at AS "archivedAt"
      FROM ancestor_path WHERE distance > 0 ORDER BY distance DESC`;
    return rows.map((row) => ({
      id: row.id,
      key: `${projectKey}-${row.number}`,
      title: row.title,
      archivedAt: row.archivedAt?.toISOString() ?? null,
    }));
  }

  private async listComments(
    db: Db,
    projectId: string,
    itemId: string,
  ): Promise<CommentDto[]> {
    const records = await db.comment.findMany({
      where: { projectId, itemId },
      include: { mentions: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return this.mapComments(db, records);
  }

  private async mapComment(
    db: Db,
    commentId: string,
    projectId: string,
  ): Promise<CommentDto> {
    const record = await db.comment.findFirst({
      where: { id: commentId, projectId },
      include: { mentions: true },
    });
    if (!record) throw DomainError.notFound();
    return (await this.mapComments(db, [record]))[0];
  }

  private async mapComments(
    db: Db,
    records: CommentRecord[],
  ): Promise<CommentDto[]> {
    const ids = [
      ...new Set(
        records.flatMap((record) => [
          record.authorId,
          record.removedById,
          ...record.mentions.map((mention: any) => mention.principalId),
        ]),
      ),
    ].filter((id): id is string => typeof id === "string");
    const principals = await db.principal.findMany({
      where: { id: { in: ids } },
    });
    const actors = new Map(
      principals.map((principal) => [
        principal.id,
        {
          id: principal.id,
          displayName: principal.displayName,
          kind: principal.kind,
        },
      ]),
    );
    const actorDto = (id: string): ActorDto =>
      actors.get(id) ?? { id, displayName: "Unknown actor", kind: "unknown" };
    return records.map((record) => ({
      id: record.id,
      projectId: record.projectId,
      itemId: record.itemId,
      parentId: record.parentId,
      body: record.removedAt ? null : record.body,
      author: actorDto(record.authorId),
      mentions: record.mentions
        .map((mention: any) => actorDto(mention.principalId))
        .sort(
          (left: ActorDto, right: ActorDto) =>
            left.displayName.localeCompare(right.displayName) ||
            left.id.localeCompare(right.id),
        ),
      version: record.version,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
      editedAt: record.editedAt?.toISOString() ?? null,
      removedAt: record.removedAt?.toISOString() ?? null,
      removedBy: record.removedById ? actorDto(record.removedById) : null,
      removalReason: record.removalReason,
    }));
  }

  private async listActivity(
    db: Db,
    projectId: string,
    itemId: string,
  ): Promise<ActivityDto[]> {
    const records = await db.auditEvent.findMany({
      where: { projectId, itemId },
      orderBy: { sequence: "asc" },
    });
    const principals = await db.principal.findMany({
      where: {
        id: { in: [...new Set(records.map((record) => record.actorId))] },
      },
    });
    const actors = new Map(
      principals.map((principal) => [principal.id, principal]),
    );
    return records.map((record) => {
      const principal = actors.get(record.actorId);
      return {
        sequence: record.sequence.toString(),
        projectId: record.projectId,
        itemId: record.itemId,
        operation: record.operation,
        actor: {
          id: record.actorId,
          displayName: principal?.displayName ?? "Unknown actor",
          kind: principal?.kind ?? "unknown",
        },
        correlationId: record.correlationId,
        data: record.data,
        createdAt: record.createdAt.toISOString(),
      };
    });
  }

  private async listMembers(
    db: Db,
    workspaceId: string,
    projectId: string,
  ): Promise<ActorDto[]> {
    const memberships = await db.membership.findMany({
      where: {
        workspaceId,
        principal: { revokedAt: null },
        OR: [{ projectId }, { projectId: null, role: "owner" }],
      },
      include: { principal: true },
    });
    return [
      ...new Map(
        memberships.map((membership) => [
          membership.principal.id,
          {
            id: membership.principal.id,
            displayName: membership.principal.displayName,
            kind: membership.principal.kind,
          },
        ]),
      ).values(),
    ].sort(
      (left, right) =>
        left.displayName.localeCompare(right.displayName) ||
        left.id.localeCompare(right.id),
    );
  }

  private async assertMentions(
    db: Db,
    workspaceId: string,
    projectId: string,
    mentions: string[],
  ) {
    if (mentions.length === 0) return;
    const memberships = await db.membership.findMany({
      where: {
        workspaceId,
        principalId: { in: mentions },
        principal: { revokedAt: null },
        OR: [{ projectId }, { projectId: null, role: "owner" }],
      },
    });
    if (
      new Set(memberships.map((member) => member.principalId)).size !==
      mentions.length
    )
      throw DomainError.validation(
        "Mentions must reference active members of this project.",
        { reasonCode: "INVALID_COMMENT_MENTION" },
      );
  }

  private async assertItem(db: Db, projectId: string, itemId: string) {
    const item = await db.workItem.findFirst({
      where: { id: itemId, projectId },
    });
    if (!item) throw DomainError.notFound();
    return item;
  }

  private async assertWritableItem(db: Db, projectId: string, itemId: string) {
    const project = await db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    if (project.archivedAt)
      throw DomainError.forbidden("The project is archived and read-only.", {
        reasonCode: "PROJECT_ARCHIVED",
      });
    const item = await db.workItem.findFirst({
      where: { id: itemId, projectId, archivedAt: null },
    });
    if (!item)
      throw DomainError.notFound("The work item is unavailable or archived.");
    return item;
  }

  private async requireComment(
    db: Db,
    projectId: string,
    itemId: string,
    commentId: string,
  ) {
    const comment = await db.comment.findFirst({
      where: { id: commentId, projectId, itemId },
    });
    if (!comment) throw DomainError.notFound();
    return comment;
  }

  private async databaseTime(db: Db): Promise<Date> {
    const rows = await db.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`;
    return rows[0].now;
  }

  private async lockProject(tx: Prisma.TransactionClient, projectId: string) {
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (!rows[0]) throw DomainError.notFound();
  }

  private async replay<T>(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    command: string,
    key: string,
    commandFingerprint: string,
  ): Promise<CommandResult<T> | null> {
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
    return receipt.result as unknown as CommandResult<T>;
  }

  private async commit(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    itemId: string,
    operation: CommentOperation,
    key: string,
    commandFingerprint: string,
    data: CommentDto,
    eventData: Record<string, unknown>,
  ): Promise<CommandResult<CommentDto>> {
    const correlationId = randomUUID();
    const rows = (await tx.$queryRaw`
      UPDATE project SET next_event_sequence = next_event_sequence + 1
      WHERE id = ${projectId}::uuid RETURNING next_event_sequence - 1 AS sequence`) as Array<{
      sequence: bigint;
    }>;
    await tx.auditEvent.create({
      data: {
        projectId,
        sequence: rows[0].sequence,
        actorId: actor.id,
        operation,
        itemId,
        correlationId,
        data: eventData as unknown as Prisma.InputJsonValue,
      },
    });
    const result = { data, correlationId };
    await tx.commandReceipt.create({
      data: {
        projectId,
        principalId: actor.id,
        command: operation,
        key,
        fingerprint: commandFingerprint,
        result: result as unknown as Prisma.InputJsonValue,
        correlationId,
      },
    });
    return result;
  }
}
