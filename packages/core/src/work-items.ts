import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  archiveItemsSchema,
  archivePreviewSchema,
  createItemSchema,
  getSubtreeSchema,
  moveItemSchema,
  promoteChildrenSchema,
  restoreItemsSchema,
  transitionItemSchema,
  updateItemSchema,
  validateUtf8DescriptionSize,
  type GetSubtreeInput,
  type ItemTransitionDto,
  type WorkItemDto,
} from "@nodera/contracts";
import { Prisma, type PrismaClient } from "@nodera/db";
import { DomainError } from "./errors.js";
import {
  requireAdmin,
  requireRead,
  requireRestructure,
  requireWrite,
  type Actor,
} from "./access.js";
import {
  applyFieldValues,
  assertRequiredFields,
  mapWorkItemFields,
  missingRequiredFields,
} from "./fields.js";

type Db = PrismaClient | Prisma.TransactionClient;
type ItemRecord = any;
interface CommandResult {
  data: WorkItemDto;
  affectedParents?: WorkItemDto[];
  correlationId: string;
}
interface ArchiveCommandResult extends CommandResult {
  batchId: string;
  archivedItemIds?: string[];
  promotedItemIds?: string[];
  restoredItemIds?: string[];
}
interface SubtreeCursor {
  v: 2;
  actorId: string;
  projectId: string;
  parentId: string | null;
  depth: number;
  limit: number;
  offset: number;
  treeRevision: string;
}

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class WorkItemService {
  constructor(private readonly db: PrismaClient) {}

  async createItem(actor: Actor, input: unknown): Promise<CommandResult> {
    const parsed = createItemSchema.safeParse(input);
    if (
      !parsed.success ||
      !validateUtf8DescriptionSize(parsed.data?.description ?? "")
    ) {
      throw DomainError.validation(
        "Provide a title of 1–240 characters, a valid parent, and a description within 64 KiB.",
      );
    }
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay(
        tx,
        actor,
        command.projectId,
        "create_item",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      if (command.parentId) {
        const parent = await tx.workItem.findFirst({
          where: {
            id: command.parentId,
            projectId: project.id,
            archivedAt: null,
          },
        });
        if (!parent)
          throw DomainError.notFound(
            "The requested parent is unavailable in this project.",
          );
      }
      const workflow = await tx.workflow.findFirst({
        where: {
          projectId: project.id,
          ...(command.workflowId
            ? { id: command.workflowId }
            : { isDefault: true }),
        },
        include: { statuses: true },
      });
      if (!workflow)
        throw DomainError.notFound("The selected workflow is unavailable.");
      const entryStatus = workflow.statuses.find(
        (status) => status.id === workflow.entryTodoStatusId,
      );
      if (!entryStatus)
        throw DomainError.validation(
          "The selected workflow needs a to-do entry status before it can accept items.",
          { reasonCode: "WORKFLOW_NOT_READY" },
        );
      if (command.statusId && command.statusId !== entryStatus.id)
        throw DomainError.validation(
          "A new item must use the selected workflow's to-do entry status.",
          { reasonCode: "INVALID_ENTRY_STATUS", entryStatusId: entryStatus.id },
        );
      const [{ max }] = await tx.workItem
        .aggregate({
          where: { projectId: project.id, parentId: command.parentId },
          _max: { sortOrder: true },
        })
        .then((result) => [{ max: result._max.sortOrder }]);
      const numberRows = await tx.$queryRaw<Array<{ number: number }>>`
        UPDATE project SET next_item_number = next_item_number + 1
        WHERE id = ${project.id}::uuid
        RETURNING next_item_number - 1 AS number`;
      const item = await tx.workItem.create({
        data: {
          projectId: project.id,
          parentId: command.parentId,
          number: numberRows[0].number,
          sortOrder: (max ?? 0) + 100,
          title: command.title,
          description: command.description,
          workflowId: workflow.id,
          statusId: entryStatus.id,
          createdById: actor.id,
          updatedById: actor.id,
        },
      });
      await applyFieldValues(tx, project, item.id, command.fields ?? {});
      const afterFields =
        (await mapWorkItemFields(tx, project.id, [item.id])).get(item.id) ?? [];
      const correlationId = randomUUID();
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "create_item",
          itemId: item.id,
          correlationId,
          data: {
            number: item.number,
            parentId: item.parentId,
            title: item.title,
            version: 1,
            fields: afterFields.filter((field) => field.value !== null),
          } as unknown as Prisma.InputJsonValue,
        },
      });
      const mapped = await this.mapItems(tx, project.key, [
        await this.record(tx, project.id, item.id),
      ]);
      const result = { data: mapped[0], correlationId };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "create_item",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  async getTransitions(actor: Actor, projectId: string, itemId: string) {
    const access = await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const current = await this.record(this.db, projectId, itemId, true);
    const workflow = await this.db.workflow.findFirst({
      where: { id: current.workflowId, projectId },
      include: {
        statuses: {
          orderBy: [{ position: "asc" }, { name: "asc" }, { id: "asc" }],
        },
      },
    });
    if (!workflow) throw DomainError.notFound();
    const edges = await this.db.transition.findMany({
      where: { workflowId: workflow.id, fromStatusId: current.statusId },
    });
    const requiredMissing = await missingRequiredFields(
      this.db,
      projectId,
      itemId,
    );
    const transitions: ItemTransitionDto[] = workflow.statuses
      .filter((status) => status.id !== current.statusId)
      .map((status) => {
        const edge =
          edges.find((candidate) => candidate.toStatusId === status.id) ?? null;
        const reasonCode =
          this.disabledReason(
            access,
            project,
            current,
            edge,
            current.status,
            status,
          ) ?? (requiredMissing.length > 0 ? "REQUIRED_FIELD_MISSING" : null);
        return {
          status: {
            id: status.id,
            workflowId: status.workflowId,
            name: status.name,
            category:
              status.category as ItemTransitionDto["status"]["category"],
            position: status.position,
          },
          action: edge?.action as ItemTransitionDto["action"],
          allowed: !reasonCode,
          reasonCode,
        };
      });
    return { itemId, workflowId: workflow.id, transitions };
  }

  async transitionItem(actor: Actor, input: unknown): Promise<CommandResult> {
    const parsed = transitionItemSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide an item, destination status, current version, and idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      const access = await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay(
        tx,
        actor,
        command.projectId,
        "transition_item",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.", {
          reasonCode: "PROJECT_ARCHIVED",
        });
      const current = await this.record(
        tx,
        command.projectId,
        command.itemId,
        true,
      );
      if (current.archivedAt)
        throw DomainError.conflict(
          "ARCHIVE_STATE_CONFLICT",
          "An archived item is read-only. Restore it before changing its status.",
          { reasonCode: "ITEM_ARCHIVED" },
        );
      if (current.version !== command.expectedVersion)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This item changed after you loaded it. Reload before requesting a transition.",
          {
            currentVersion: current.version,
            currentStatusId: current.statusId,
            currentStatus: current.status.name,
          },
        );
      const workflow = await tx.workflow.findFirst({
        where: { id: current.workflowId, projectId: project.id },
        include: { statuses: true },
      });
      if (!workflow) throw DomainError.notFound();
      const destination = workflow.statuses.find(
        (status) => status.id === command.toStatusId,
      );
      const edge = destination
        ? await tx.transition.findFirst({
            where: {
              workflowId: workflow.id,
              fromStatusId: current.statusId,
              toStatusId: destination.id,
            },
          })
        : null;
      const reasonCode = this.disabledReason(
        access,
        project,
        current,
        edge,
        current.status,
        destination,
      );
      if (reasonCode === "REVIEW_REQUIRED")
        throw DomainError.conflict(
          "REVIEW_REQUIRED",
          "This action requires the evidence or independent-review command arriving in M5.",
          { reasonCode },
        );
      if (reasonCode === "FORBIDDEN")
        throw DomainError.forbidden(
          "Your project role is not allowed to use this transition.",
          { reasonCode },
        );
      if (reasonCode === "ARCHIVE_STATE_CONFLICT")
        throw DomainError.conflict(
          "ARCHIVE_STATE_CONFLICT",
          "Archived work is read-only.",
          { reasonCode },
        );
      if (reasonCode)
        throw DomainError.validation(
          "There is no directed transition from the current status to this destination.",
          { reasonCode },
        );
      if (!destination || !edge) throw DomainError.notFound();
      await assertRequiredFields(tx, project.id, current.id);

      const item = await tx.workItem.update({
        where: { id: current.id },
        data: {
          statusId: destination.id,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      const correlationId = randomUUID();
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "transition_item",
          itemId: item.id,
          correlationId,
          data: {
            workflow: { id: workflow.id, name: workflow.name },
            action: edge.action,
            before: {
              statusId: current.statusId,
              status: current.status.name,
              version: current.version,
            },
            after: {
              statusId: destination.id,
              status: destination.name,
              version: item.version,
            },
          },
        },
      });
      const result = {
        data: (
          await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, item.id),
          ])
        )[0],
        correlationId,
      };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "transition_item",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  private disabledReason(
    access: any,
    project: any,
    item: ItemRecord,
    edge: any,
    fromStatus: any,
    toStatus: any,
  ): string | null {
    if (project.archivedAt || item.archivedAt) return "ARCHIVE_STATE_CONFLICT";
    if (!access.canWrite) return "FORBIDDEN";
    if (!edge || !toStatus) return "TRANSITION_NOT_ALLOWED";
    if (!edge.allowedRoles.includes(access.role)) return "FORBIDDEN";
    if (
      ["submit", "accept", "requestChanges"].includes(edge.action) ||
      toStatus.category === "review" ||
      (fromStatus.category === "review" &&
        ["active", "done"].includes(toStatus.category))
    )
      return "REVIEW_REQUIRED";
    return null;
  }

  async updateItem(actor: Actor, input: unknown): Promise<CommandResult> {
    if (
      typeof input === "object" &&
      input !== null &&
      ("statusId" in input || "workflowId" in input)
    )
      throw DomainError.validation(
        "Use transition_item for status changes; update_item cannot edit workflow state.",
        { reasonCode: "STATUS_EDIT_REQUIRES_TRANSITION" },
      );
    const parsed = updateItemSchema.safeParse(input);
    if (
      !parsed.success ||
      (parsed.data.description !== undefined &&
        !validateUtf8DescriptionSize(parsed.data.description))
    )
      throw DomainError.validation(
        "Provide a title, a description within 64 KiB, current version, and idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay(
        tx,
        actor,
        command.projectId,
        "update_item",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      const current = await tx.workItem.findFirst({
        where: {
          id: command.itemId,
          projectId: command.projectId,
          archivedAt: null,
        },
      });
      if (!current) throw DomainError.notFound();
      if (current.version !== command.expectedVersion) {
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This item changed after you loaded it. Reload and compare your draft.",
          {
            currentVersion: current.version,
            currentTitle: current.title,
          },
        );
      }
      const beforeFields =
        (await mapWorkItemFields(tx, project.id, [current.id])).get(
          current.id,
        ) ?? [];
      if (command.fields)
        await applyFieldValues(tx, project, current.id, command.fields);
      const afterFields = command.fields
        ? ((await mapWorkItemFields(tx, project.id, [current.id])).get(
            current.id,
          ) ?? [])
        : beforeFields;
      const item = await tx.workItem.update({
        where: { id: current.id },
        data: {
          title: command.title,
          description: command.description ?? current.description,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      const correlationId = randomUUID();
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "update_item",
          itemId: item.id,
          correlationId,
          data: {
            before: {
              title: current.title,
              version: current.version,
              fields: beforeFields,
            },
            after: {
              title: item.title,
              version: item.version,
              fields: afterFields,
            },
            description: {
              changed: current.description !== item.description,
              beforeBytes: Buffer.byteLength(current.description, "utf8"),
              afterBytes: Buffer.byteLength(item.description, "utf8"),
            },
          } as unknown as Prisma.InputJsonValue,
        },
      });
      const mapped = await this.mapItems(tx, project.key, [
        await this.record(tx, project.id, item.id),
      ]);
      const result = { data: mapped[0], correlationId };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "update_item",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  async moveItem(actor: Actor, input: unknown): Promise<CommandResult> {
    const parsed = moveItemSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide an item, destination parent, optional sibling anchor, current version, and idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay(
        tx,
        actor,
        command.projectId,
        "move_item",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");

      // The project row lock makes this snapshot and every subsequent check
      // authoritative until the topology mutation and its event both commit.
      const records = await tx.workItem.findMany({
        where: { projectId: project.id, archivedAt: null },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      });
      const byId = new Map(records.map((item) => [item.id, item]));
      const current = byId.get(command.itemId);
      if (!current) throw DomainError.notFound();
      if (current.version !== command.expectedVersion) {
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This item moved or changed after you loaded it. Reload before moving it.",
          {
            currentVersion: current.version,
            currentParentId: current.parentId,
            currentSortOrder: current.sortOrder,
          },
        );
      }

      const destination = command.parentId ? byId.get(command.parentId) : null;
      if (command.parentId && !destination) {
        throw DomainError.notFound(
          "The destination parent is unavailable in this project.",
        );
      }
      const anchor = command.beforeSiblingId
        ? byId.get(command.beforeSiblingId)
        : null;
      if (command.beforeSiblingId && !anchor) {
        throw DomainError.notFound(
          "The sibling anchor is unavailable in this project.",
        );
      }
      if (anchor?.id === current.id) {
        throw DomainError.validation(
          "Choose another item as the sibling anchor.",
        );
      }
      if (anchor && anchor.parentId !== command.parentId) {
        throw DomainError.validation(
          "The sibling anchor must already belong to the destination parent.",
          { destinationParentId: command.parentId },
        );
      }

      const visited = new Set<string>();
      let ancestor = destination;
      while (ancestor && !visited.has(ancestor.id)) {
        if (ancestor.id === current.id) {
          throw DomainError.conflict(
            "TREE_CYCLE",
            "An item cannot be moved beneath itself or one of its descendants.",
            { itemId: current.id, destinationParentId: command.parentId },
          );
        }
        visited.add(ancestor.id);
        ancestor = ancestor.parentId
          ? (byId.get(ancestor.parentId) ?? null)
          : null;
      }

      const oldSiblings = records.filter(
        (item) => item.id !== current.id && item.parentId === current.parentId,
      );
      const newSiblings = records.filter(
        (item) => item.id !== current.id && item.parentId === command.parentId,
      );
      const insertionIndex = anchor
        ? newSiblings.findIndex((item) => item.id === anchor.id)
        : newSiblings.length;
      newSiblings.splice(insertionIndex, 0, current);
      const movedSortOrder =
        (newSiblings.findIndex((item) => item.id === current.id) + 1) * 100;

      const moved = await tx.workItem.update({
        where: { id: current.id },
        data: {
          parentId: command.parentId,
          sortOrder: movedSortOrder,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      const resequence = async (siblings: typeof records) => {
        for (const [index, sibling] of siblings.entries()) {
          const sortOrder = (index + 1) * 100;
          if (sibling.id === current.id || sibling.sortOrder === sortOrder)
            continue;
          await tx.workItem.update({
            where: { id: sibling.id },
            data: { sortOrder },
          });
        }
      };
      if (current.parentId !== command.parentId) await resequence(oldSiblings);
      await resequence(newSiblings);

      const affectedParentIds = [
        ...new Set(
          [current.parentId, command.parentId].filter(
            (id): id is string => id !== null,
          ),
        ),
      ];
      const affectedParents = await this.mapItems(
        tx,
        project.key,
        await Promise.all(
          affectedParentIds.map((id) => this.record(tx, project.id, id)),
        ),
      );
      const correlationId = randomUUID();
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "move_item",
          itemId: current.id,
          correlationId,
          data: {
            before: {
              parentId: current.parentId,
              sortOrder: current.sortOrder,
              version: current.version,
            },
            after: {
              parentId: moved.parentId,
              sortOrder: moved.sortOrder,
              version: moved.version,
            },
            beforeSiblingId: command.beforeSiblingId,
            affectedParentIds,
            oldSiblingIds: oldSiblings.map((item) => item.id),
            newSiblingIds: newSiblings.map((item) => item.id),
          },
        },
      });
      const result: CommandResult = {
        data: (
          await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, current.id),
          ])
        )[0],
        affectedParents,
        correlationId,
      };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "move_item",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  async promoteChildren(actor: Actor, input: unknown) {
    const parsed = promoteChildrenSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a group, its current version, and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireRestructure(tx, actor, command.projectId);
      const replay = await this.replay<ArchiveCommandResult>(
        tx,
        actor,
        command.projectId,
        "promote_children",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      const records = await tx.workItem.findMany({
        where: { projectId: project.id, archivedAt: null },
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      });
      const group = records.find((item) => item.id === command.groupId);
      if (!group) throw DomainError.notFound();
      if (group.version !== command.expectedVersion)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This group changed after you loaded it. Reload before removing the grouping level.",
          { currentVersion: group.version },
        );
      const children = records.filter((item) => item.parentId === group.id);
      if (children.length === 0)
        throw DomainError.validation(
          "A grouping level must have active children before it can be removed.",
          { reasonCode: "EMPTY_GROUP" },
        );

      // M5 installs active review/lease fencing here. Neither record family
      // exists in this milestone, so there is no execution state to simulate.
      const siblings = records.filter(
        (item) => item.parentId === group.parentId,
      );
      const groupIndex = siblings.findIndex((item) => item.id === group.id);
      const reordered = [
        ...siblings.slice(0, groupIndex),
        ...children,
        ...siblings.slice(groupIndex + 1),
      ];
      const correlationId = randomUUID();
      const batch = await tx.archiveBatch.create({
        data: {
          projectId: project.id,
          rootItemId: group.id,
          kind: "promotion",
          reason: command.reason,
          actorId: actor.id,
          correlationId,
        },
      });
      await tx.archiveBatchItem.create({
        data: {
          batchId: batch.id,
          projectId: project.id,
          itemId: group.id,
          wasArchived: false,
          originalParentId: group.parentId,
          originalSortOrder: group.sortOrder,
        },
      });
      const childIds = new Set(children.map((item) => item.id));
      for (const [index, sibling] of reordered.entries()) {
        const sortOrder = (index + 1) * 100;
        if (childIds.has(sibling.id)) {
          await tx.workItem.update({
            where: { id: sibling.id },
            data: {
              parentId: group.parentId,
              sortOrder,
              version: { increment: 1 },
              updatedById: actor.id,
            },
          });
        } else if (sibling.sortOrder !== sortOrder) {
          await tx.workItem.update({
            where: { id: sibling.id },
            data: { sortOrder },
          });
        }
      }
      await tx.workItem.update({
        where: { id: group.id },
        data: {
          archivedAt: batch.createdAt,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      const affectedParents = group.parentId
        ? await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, group.parentId),
          ])
        : [];
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "promote_children",
          itemId: group.id,
          correlationId,
          data: {
            batchId: batch.id,
            reason: command.reason,
            before: {
              parentId: group.parentId,
              sortOrder: group.sortOrder,
              version: group.version,
              childIds: children.map((item) => item.id),
            },
            after: {
              archivedAt: batch.createdAt.toISOString(),
              version: group.version + 1,
              siblingIds: reordered.map((item) => item.id),
            },
          },
        },
      });
      const result: ArchiveCommandResult = {
        data: (
          await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, group.id, true),
          ])
        )[0],
        affectedParents,
        batchId: batch.id,
        promotedItemIds: children.map((item) => item.id),
        correlationId,
      };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "promote_children",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  async previewArchive(actor: Actor, input: unknown) {
    const parsed = archivePreviewSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation("Provide a valid subtree root.");
    const query = parsed.data;
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, query.projectId);
      await requireAdmin(tx, actor, query.projectId);
      const project = await tx.project.findUniqueOrThrow({
        where: { id: query.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      const records = await this.collectSubtree(
        tx,
        query.projectId,
        query.itemId,
      );
      const root = records.find((item) => item.id === query.itemId);
      if (!root || root.archivedAt) throw DomainError.notFound();
      const activeItems = records.filter((item) => !item.archivedAt).length;
      const previouslyArchivedItems = records.length - activeItems;
      return {
        itemId: root.id,
        expectedVersion: root.version,
        counts: {
          activeItems,
          previouslyArchivedItems,
          totalItems: records.length,
          activeAssignments: 0,
          activeLeases: 0,
          pendingReviews: 0,
          externalBlockingEdges: 0,
        },
        boundaryEdges: [],
        canArchive: true,
      };
    });
  }

  async archiveItems(actor: Actor, input: unknown) {
    const parsed = archiveItemsSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a subtree root, current version, reason, and idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireAdmin(tx, actor, command.projectId);
      const replay = await this.replay<ArchiveCommandResult>(
        tx,
        actor,
        command.projectId,
        "archive_items",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      const records = await this.collectSubtree(
        tx,
        command.projectId,
        command.itemId,
      );
      const root = records.find((item) => item.id === command.itemId);
      if (!root || root.archivedAt) throw DomainError.notFound();
      if (root.version !== command.expectedVersion)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This subtree changed after the archive preview. Reload the preview before archiving.",
          { currentVersion: root.version },
        );

      // M3 adds real dependency-boundary checks and M5 adds execution fencing
      // inside this transaction. The current schema contains neither family.
      const activeIds = records
        .filter((item) => !item.archivedAt)
        .map((item) => item.id);
      const previouslyArchivedIds = records
        .filter((item) => item.archivedAt)
        .map((item) => item.id);
      const correlationId = randomUUID();
      const batch = await tx.archiveBatch.create({
        data: {
          projectId: project.id,
          rootItemId: root.id,
          kind: "subtree",
          reason: command.reason,
          actorId: actor.id,
          correlationId,
        },
      });
      await tx.archiveBatchItem.createMany({
        data: records.map((item) => ({
          batchId: batch.id,
          projectId: project.id,
          itemId: item.id,
          wasArchived: item.archivedAt !== null,
          originalParentId: item.parentId,
          originalSortOrder: item.sortOrder,
        })),
      });
      await tx.workItem.updateMany({
        where: { projectId: project.id, id: { in: activeIds } },
        data: {
          archivedAt: batch.createdAt,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      const affectedParents = root.parentId
        ? await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, root.parentId),
          ])
        : [];
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "archive_items",
          itemId: root.id,
          correlationId,
          data: {
            batchId: batch.id,
            reason: command.reason,
            before: { activeItemIds: activeIds },
            after: {
              archivedItemIds: activeIds,
              archivedAt: batch.createdAt.toISOString(),
            },
            previouslyArchivedItemIds: previouslyArchivedIds,
          },
        },
      });
      const result: ArchiveCommandResult = {
        data: (
          await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, root.id, true),
          ])
        )[0],
        affectedParents,
        batchId: batch.id,
        archivedItemIds: activeIds,
        correlationId,
      };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "archive_items",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  async restoreItems(actor: Actor, input: unknown) {
    const parsed = restoreItemsSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide an archive batch, reason, and idempotency key. Use destinationParentId: null to explicitly select project root.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireAdmin(tx, actor, command.projectId);
      const replay = await this.replay<ArchiveCommandResult>(
        tx,
        actor,
        command.projectId,
        "restore_items",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      const batch = await tx.archiveBatch.findFirst({
        where: { id: command.batchId, projectId: project.id },
      });
      if (!batch) throw DomainError.notFound();
      if (batch.restoredAt)
        throw DomainError.conflict(
          "ARCHIVE_STATE_CONFLICT",
          "This archive batch has already been restored.",
          { batchId: batch.id, restoredAt: batch.restoredAt.toISOString() },
        );
      const entries = await tx.archiveBatchItem.findMany({
        where: { batchId: batch.id, projectId: project.id },
      });
      const rootEntry = entries.find(
        (entry) => entry.itemId === batch.rootItemId && !entry.wasArchived,
      );
      if (!rootEntry)
        throw DomainError.conflict(
          "ARCHIVE_STATE_CONFLICT",
          "The archive batch root is not restorable.",
          { batchId: batch.id },
        );
      const restorableIds = entries
        .filter((entry) => !entry.wasArchived)
        .map((entry) => entry.itemId);
      const currentRecords = await tx.workItem.findMany({
        where: { projectId: project.id, id: { in: restorableIds } },
      });
      if (
        currentRecords.length !== restorableIds.length ||
        currentRecords.some((item) => !item.archivedAt)
      )
        throw DomainError.conflict(
          "ARCHIVE_STATE_CONFLICT",
          "The archive batch no longer matches the current item states. Reload before restoring.",
          { batchId: batch.id },
        );

      let destinationParentId: string | null;
      if (command.destinationParentId === undefined) {
        const originalParent = rootEntry.originalParentId
          ? await tx.workItem.findFirst({
              where: {
                id: rootEntry.originalParentId,
                projectId: project.id,
                archivedAt: null,
              },
            })
          : null;
        if (rootEntry.originalParentId && !originalParent)
          throw DomainError.validation(
            "The original parent is archived. Choose a live destination or explicitly select project root.",
            {
              reasonCode: "RESTORE_DESTINATION_REQUIRED",
              originalParentId: rootEntry.originalParentId,
            },
          );
        destinationParentId = originalParent?.id ?? null;
      } else {
        destinationParentId = command.destinationParentId;
        if (destinationParentId) {
          const destination = await tx.workItem.findFirst({
            where: {
              id: destinationParentId,
              projectId: project.id,
              archivedAt: null,
            },
          });
          if (!destination)
            throw DomainError.notFound(
              "The restore destination must be a live item in this project.",
            );
        }
      }
      const maxSort = await tx.workItem.aggregate({
        where: {
          projectId: project.id,
          parentId: destinationParentId,
          archivedAt: null,
        },
        _max: { sortOrder: true },
      });
      await tx.workItem.updateMany({
        where: { projectId: project.id, id: { in: restorableIds } },
        data: {
          archivedAt: null,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      await tx.workItem.update({
        where: { id: batch.rootItemId },
        data: {
          parentId: destinationParentId,
          sortOrder: (maxSort._max.sortOrder ?? 0) + 100,
        },
      });
      const correlationId = randomUUID();
      const [{ restoredAt }] = await tx.$queryRaw<
        Array<{ restoredAt: Date }>
      >`SELECT now() AS "restoredAt"`;
      await tx.archiveBatch.update({
        where: { id: batch.id },
        data: {
          restoredAt,
          restoredById: actor.id,
          restoreCorrelationId: correlationId,
        },
      });
      const affectedParents = destinationParentId
        ? await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, destinationParentId),
          ])
        : [];
      const sequence = await this.nextEvent(tx, project.id);
      await tx.auditEvent.create({
        data: {
          projectId: project.id,
          sequence,
          actorId: actor.id,
          operation: "restore_items",
          itemId: batch.rootItemId,
          correlationId,
          data: {
            batchId: batch.id,
            reason: command.reason,
            before: { archivedItemIds: restorableIds },
            after: {
              restoredItemIds: restorableIds,
              destinationParentId,
            },
          },
        },
      });
      const result: ArchiveCommandResult = {
        data: (
          await this.mapItems(tx, project.key, [
            await this.record(tx, project.id, batch.rootItemId),
          ])
        )[0],
        affectedParents,
        batchId: batch.id,
        restoredItemIds: restorableIds,
        correlationId,
      };
      await tx.commandReceipt.create({
        data: {
          projectId: project.id,
          principalId: actor.id,
          command: "restore_items",
          key: command.idempotencyKey,
          fingerprint: commandFingerprint,
          result: result as unknown as Prisma.InputJsonValue,
          correlationId,
        },
      });
      return result;
    });
  }

  private async collectSubtree(
    tx: Prisma.TransactionClient,
    projectId: string,
    rootItemId: string,
  ) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      WITH RECURSIVE subtree AS (
        SELECT id FROM work_item
        WHERE project_id = ${projectId}::uuid AND id = ${rootItemId}::uuid
        UNION ALL
        SELECT child.id FROM work_item child
        JOIN subtree parent ON child.parent_id = parent.id
        WHERE child.project_id = ${projectId}::uuid
      )
      SELECT id FROM subtree`;
    if (!rows.some((row) => row.id === rootItemId))
      throw DomainError.notFound();
    return tx.workItem.findMany({
      where: { projectId, id: { in: rows.map((row) => row.id) } },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });
  }

  async getItem(actor: Actor, projectId: string, itemId: string) {
    await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const item = await this.record(this.db, projectId, itemId, true);
    const [mapped] = await this.mapItems(this.db, project.key, [item]);
    return mapped;
  }

  async getSubtree(actor: Actor, input: unknown) {
    const parsed = getSubtreeSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Subtree depth must be 1–5, limit must be 1–200, and the cursor must be valid.",
      );
    const query = parsed.data;
    return this.db.$transaction(
      async (tx) => {
        await requireRead(tx, actor, query.projectId);
        const project = await tx.project.findUniqueOrThrow({
          where: { id: query.projectId },
        });
        if (query.parentId)
          await this.record(tx, query.projectId, query.parentId);
        const parentId = query.parentId ?? null;
        const treeRevision = project.nextEventSequence.toString();
        const offset = this.subtreeCursorOffset(actor, query, treeRevision);
        const start = parentId
          ? Prisma.sql`id = ${parentId}::uuid`
          : Prisma.sql`parent_id IS NULL`;
        const maximumDepth = parentId ? query.depth : query.depth - 1;

        // Filter to the requested branch before applying the page bound. The
        // materialized sibling path gives deterministic depth-first ordering.
        // Repeatable read keeps the revision, page, and mapped records on one snapshot.
        const rows = await tx.$queryRaw<Array<{ id: string; depth: number }>>`
          WITH RECURSIVE subtree AS (
            SELECT
              id,
              parent_id,
              sort_order,
              0 AS depth,
              LPAD(sort_order::text, 10, '0') || ':' || id::text AS path
            FROM work_item
            WHERE project_id = ${query.projectId}::uuid
              AND archived_at IS NULL
              AND ${start}
            UNION ALL
            SELECT
              child.id,
              child.parent_id,
              child.sort_order,
              parent.depth + 1,
              parent.path || '/' || LPAD(child.sort_order::text, 10, '0') || ':' || child.id::text
            FROM work_item child
            JOIN subtree parent ON child.parent_id = parent.id
            WHERE child.project_id = ${query.projectId}::uuid
              AND child.archived_at IS NULL
              AND parent.depth < ${maximumDepth}
          )
          SELECT id, depth FROM subtree
          ORDER BY path ASC, id ASC
          OFFSET ${offset}
          LIMIT ${query.limit + 1}`;
        const hasMore = rows.length > query.limit;
        const pageRows = rows.slice(0, query.limit);
        const records = await tx.workItem.findMany({
          where: {
            projectId: query.projectId,
            archivedAt: null,
            id: { in: pageRows.map((row) => row.id) },
          },
          include: {
            status: true,
            parent: true,
            _count: { select: { children: { where: { archivedAt: null } } } },
          },
        });
        const byId = new Map(records.map((item) => [item.id, item]));
        const orderedRecords = pageRows.map((row) => {
          const record = byId.get(row.id);
          if (!record)
            throw DomainError.notFound(
              "A work item in this subtree is no longer available. Restart the subtree read.",
            );
          return record;
        });
        const mapped = await this.mapItems(
          tx,
          project.key,
          orderedRecords,
          false,
        );
        const items = mapped.map((item, index) => ({
          ...item,
          depth: pageRows[index].depth,
        }));
        return {
          items,
          nextCursor: hasMore
            ? this.signSubtreeCursor({
                v: 2,
                actorId: actor.id,
                projectId: query.projectId,
                parentId,
                depth: query.depth,
                limit: query.limit,
                offset: offset + query.limit,
                treeRevision,
              })
            : null,
          truncated: hasMore,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private subtreeCursorOffset(
    actor: Actor,
    query: GetSubtreeInput,
    treeRevision: string,
  ): number {
    if (!query.cursor) return 0;
    let payload: SubtreeCursor;
    try {
      const [encoded, signature, extra] = query.cursor.split(".");
      if (!encoded || !signature || extra) throw new Error("Invalid cursor");
      const actual = Buffer.from(signature);
      const expected = Buffer.from(this.subtreeCursorSignature(encoded));
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new Error("Invalid signature");
      payload = JSON.parse(
        Buffer.from(encoded, "base64url").toString("utf8"),
      ) as SubtreeCursor;
      if (
        payload.v !== 2 ||
        payload.actorId !== actor.id ||
        payload.projectId !== query.projectId ||
        payload.parentId !== (query.parentId ?? null) ||
        payload.depth !== query.depth ||
        payload.limit !== query.limit ||
        !Number.isInteger(payload.offset) ||
        payload.offset < 0 ||
        typeof payload.treeRevision !== "string" ||
        !/^[1-9][0-9]*$/.test(payload.treeRevision)
      )
        throw new Error("Mismatched cursor");
    } catch {
      throw DomainError.validation(
        "This continuation cursor is invalid or does not match the actor and subtree query. Restart the subtree read.",
      );
    }
    if (payload.treeRevision !== treeRevision) {
      throw DomainError.conflict(
        "CURSOR_EXPIRED",
        "The tree changed after this page was issued. Restart the subtree read from the first page without a cursor.",
        { restartRequired: true },
      );
    }
    return payload.offset;
  }

  private signSubtreeCursor(payload: SubtreeCursor): string {
    const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${encoded}.${this.subtreeCursorSignature(encoded)}`;
  }

  private subtreeCursorSignature(encoded: string): string {
    return createHmac(
      "sha256",
      process.env.SESSION_SECRET ?? "dev-session-secret-change-me",
    )
      .update(encoded)
      .digest("base64url");
  }

  async searchByKey(actor: Actor, projectId: string, key: string) {
    await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const match = new RegExp(`^${project.key}-([1-9][0-9]*)$`).exec(key);
    if (!match) throw DomainError.notFound();
    const item = await this.db.workItem.findUnique({
      where: { projectId_number: { projectId, number: Number(match[1]) } },
    });
    if (!item) throw DomainError.notFound();
    return this.getItem(actor, projectId, item.id);
  }

  private async lockProject(tx: Prisma.TransactionClient, projectId: string) {
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (!rows[0]) throw DomainError.notFound();
  }

  private async replay<T extends CommandResult = CommandResult>(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    command: string,
    key: string,
    commandFingerprint: string,
  ): Promise<T | null> {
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
    if (receipt.fingerprint !== commandFingerprint) {
      throw DomainError.conflict(
        "IDEMPOTENCY_CONFLICT",
        "This idempotency key was already used with different input.",
      );
    }
    return receipt.result as unknown as T;
  }

  private async nextEvent(
    tx: Prisma.TransactionClient,
    projectId: string,
  ): Promise<bigint> {
    const rows = await tx.$queryRaw<Array<{ sequence: bigint }>>`
      UPDATE project SET next_event_sequence = next_event_sequence + 1
      WHERE id = ${projectId}::uuid RETURNING next_event_sequence - 1 AS sequence`;
    return rows[0].sequence;
  }

  private async record(
    db: Db,
    projectId: string,
    itemId: string,
    includeArchived = false,
  ): Promise<ItemRecord> {
    const item = await db.workItem.findFirst({
      where: {
        id: itemId,
        projectId,
        ...(includeArchived ? {} : { archivedAt: null }),
      },
      include: {
        status: true,
        parent: true,
        _count: { select: { children: { where: { archivedAt: null } } } },
      },
    });
    if (!item) throw DomainError.notFound();
    return item;
  }

  private async mapItems(
    db: Db,
    projectKey: string,
    records: ItemRecord[],
    includeFields = true,
  ): Promise<WorkItemDto[]> {
    const principalIds = [
      ...new Set(
        records.flatMap((item) => [item.createdById, item.updatedById]),
      ),
    ];
    const [principals, fieldsByItem] = await Promise.all([
      db.principal.findMany({ where: { id: { in: principalIds } } }),
      includeFields && records.length > 0
        ? mapWorkItemFields(
            db,
            records[0].projectId,
            records.map((item) => item.id),
          )
        : Promise.resolve(new Map()),
    ]);
    const byId = new Map(
      principals.map((principal) => [principal.id, principal]),
    );
    const actorDto = (id: string) => {
      const principal = byId.get(id);
      return {
        id,
        displayName: principal?.displayName ?? "Unknown actor",
        kind: principal?.kind ?? "unknown",
      };
    };
    return records.map((item) => ({
      id: item.id,
      projectId: item.projectId,
      key: `${projectKey}-${item.number}`,
      number: item.number,
      parentId: item.parentId,
      parentKey: item.parent ? `${projectKey}-${item.parent.number}` : null,
      sortOrder: item.sortOrder,
      depth: 0,
      title: item.title,
      description: item.description,
      workflowId: item.workflowId,
      statusId: item.statusId,
      status: item.status.name,
      statusCategory: item.status.category,
      version: item.version,
      archivedAt: item.archivedAt?.toISOString() ?? null,
      hasChildren: item._count.children > 0,
      createdBy: actorDto(item.createdById),
      updatedBy: actorDto(item.updatedById),
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
      ...(includeFields ? { fields: fieldsByItem.get(item.id) ?? [] } : {}),
    }));
  }
}
