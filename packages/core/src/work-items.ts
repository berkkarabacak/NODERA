import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  archiveItemsSchema,
  archivePreviewSchema,
  addDependencySchema,
  assignItemSchema,
  bulkCreateItemsSchema,
  claimWorkSchema,
  createItemSchema,
  getChangesSchema,
  getOverviewSchema,
  getSubtreeSchema,
  idSchema,
  moveItemSchema,
  promoteChildrenSchema,
  releaseClaimSchema,
  removeDependencySchema,
  reportResultSchema,
  restoreItemsSchema,
  searchItemsSchema,
  transitionItemSchema,
  updateItemSchema,
  validateUtf8DescriptionSize,
  type ActivityDto,
  type ProjectOverviewDto,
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
  type ProjectAccess,
} from "./access.js";
import {
  applyFieldValues,
  assertRequiredFields,
  mapWorkItemFields,
  missingRequiredFields,
} from "./fields.js";
import {
  assertAssignees,
  assertCanParent,
  assertClaimAuthority,
  boundaryDependencies,
  changeDependency,
  clearClaim,
  clearResult,
  dateOnly,
  dependencyBlocksTransition,
  hasClaim,
  isBlocked,
  itemRelations,
  linkDto,
  metadata,
  metadataForWrite,
  type ItemRecord,
} from "./tracking.js";

type Db = PrismaClient | Prisma.TransactionClient;
// Topology scans never need descriptions or result bodies (up to 64 KiB each).
const topologyFields = {
  id: true,
  parentId: true,
  version: true,
  sortOrder: true,
  claimedById: true,
  claimExpiresAt: true,
} satisfies Prisma.WorkItemSelect;
interface BulkResult {
  data: WorkItemDto[];
  correlationId: string;
}
type TrackingCommand =
  | ({ operation: "claim_work" } & ReturnType<typeof claimWorkSchema.parse>)
  | ({ operation: "release_claim" } & ReturnType<
      typeof releaseClaimSchema.parse
    >)
  | ({ operation: "report_result" } & ReturnType<
      typeof reportResultSchema.parse
    >)
  | ({ operation: "add_dependency" | "remove_dependency" } & ReturnType<
      typeof addDependencySchema.parse
    >);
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
      const correlationId = randomUUID();
      const [data] = await this.insertItems(
        tx,
        project,
        actor,
        [command],
        correlationId,
      );
      const result = { data, correlationId };
      await this.saveReceipt(tx, actor, "create_item", command, result);
      return result;
    });
  }

  async bulkCreateItems(actor: Actor, input: unknown): Promise<BulkResult> {
    const parsed = bulkCreateItemsSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide 1–100 items and one idempotency key.",
      );
    const command = parsed.data;
    return this.db.$transaction(
      async (tx) => {
        await this.lockProject(tx, command.projectId);
        await requireWrite(tx, actor, command.projectId);
        const replay = await this.replay<BulkResult>(
          tx,
          actor,
          command.projectId,
          "bulk_create_items",
          command.idempotencyKey,
          fingerprint(command),
        );
        if (replay) return replay;
        const project = await tx.project.findUniqueOrThrow({
          where: { id: command.projectId },
        });
        if (project.archivedAt)
          throw DomainError.forbidden("The project is archived and read-only.");
        const correlationId = randomUUID();
        const data = await this.insertItems(
          tx,
          project,
          actor,
          command.items,
          correlationId,
        );
        const result = { data, correlationId };
        await this.saveReceipt(tx, actor, "bulk_create_items", command, result);
        return result;
      },
      { timeout: 30_000 },
    );
  }

  private async insertItems(
    tx: Prisma.TransactionClient,
    project: {
      id: string;
      key: string;
      workspaceId: string;
      nextItemNumber: number;
      nextEventSequence: bigint;
    },
    actor: Actor,
    entries: ReturnType<typeof bulkCreateItemsSchema.parse>["items"],
    correlationId: string,
  ) {
    // The caller holds the project lock. Allocate contiguous item numbers and
    // event sequences once, then write the entire hierarchy in input order.
    const ids = entries.map(() => randomUUID());
    const parentIds = entries.map((entry, index) => {
      if (!validateUtf8DescriptionSize(entry.description))
        throw DomainError.validation(
          "Each description must fit within 64 KiB.",
          { index },
        );
      if (entry.parentIndex === undefined)
        return entry.parentId?.toLowerCase() ?? null;
      if (entry.parentIndex >= index || entry.parentId)
        throw DomainError.validation(
          "Use a parent ID or the zero-based index of an earlier item.",
          { index },
        );
      return ids[entry.parentIndex];
    });
    const attributes = entries.map((entry) => metadataForWrite(entry));
    const existingParents = entries.flatMap((entry) =>
      entry.parentId ? [entry.parentId] : [],
    );
    await assertCanParent(tx, project.id, existingParents);
    await assertAssignees(
      tx,
      project,
      attributes.map((value) => value.assigneeId),
    );
    const workflows = await tx.workflow.findMany({
      where: {
        projectId: project.id,
        OR: [
          { isDefault: true },
          {
            id: {
              in: entries.flatMap((entry) =>
                entry.workflowId ? [entry.workflowId] : [],
              ),
            },
          },
        ],
      },
      select: {
        id: true,
        isDefault: true,
        entryTodoStatusId: true,
        statuses: { where: { category: "todo" }, select: { id: true } },
      },
    });
    const maxima = await tx.workItem.groupBy({
      by: ["parentId"],
      where: {
        projectId: project.id,
        OR: [
          { parentId: { in: existingParents } },
          ...(parentIds.includes(null) ? [{ parentId: null }] : []),
        ],
      },
      _max: { sortOrder: true },
    });
    const lastOrder = new Map(
      maxima.map((row) => [row.parentId, row._max.sortOrder ?? 0]),
    );
    const rows = entries.map((entry, index) => {
      const workflow = workflows.find((candidate) =>
        entry.workflowId
          ? candidate.id === entry.workflowId.toLowerCase()
          : candidate.isDefault,
      );
      if (!workflow)
        throw DomainError.notFound("The selected workflow is unavailable.");
      const statusId = workflow.entryTodoStatusId;
      if (
        !statusId ||
        !workflow.statuses.some((status) => status.id === statusId)
      )
        throw DomainError.validation(
          "The selected workflow needs a to-do entry status before it can accept items.",
          { reasonCode: "WORKFLOW_NOT_READY" },
        );
      if (entry.statusId && entry.statusId.toLowerCase() !== statusId)
        throw DomainError.validation(
          "A new item must use the selected workflow's to-do entry status.",
          { reasonCode: "INVALID_ENTRY_STATUS", entryStatusId: statusId },
        );
      const parentId = parentIds[index];
      const sortOrder = (lastOrder.get(parentId) ?? 0) + 100;
      lastOrder.set(parentId, sortOrder);
      return {
        id: ids[index],
        projectId: project.id,
        parentId,
        number: project.nextItemNumber + index,
        sortOrder,
        title: entry.title,
        description: entry.description,
        ...attributes[index],
        workflowId: workflow.id,
        statusId,
        createdById: actor.id,
        updatedById: actor.id,
      };
    });
    await tx.$executeRaw`UPDATE project SET next_item_number = next_item_number + ${rows.length},
      next_event_sequence = next_event_sequence + ${rows.length} WHERE id = ${project.id}::uuid`;
    await tx.workItem.createMany({ data: rows });
    for (const [index, entry] of entries.entries()) {
      if (entry.fields)
        await applyFieldValues(tx, project, ids[index], entry.fields);
    }
    const records = await tx.workItem.findMany({
      where: { projectId: project.id, id: { in: ids } },
      include: itemRelations,
      orderBy: { number: "asc" },
    });
    const data = await this.mapItems(tx, project.key, records);
    await tx.auditEvent.createMany({
      data: records.map((item, index) => ({
        projectId: project.id,
        sequence: project.nextEventSequence + BigInt(index),
        actorId: actor.id,
        operation: "create_item",
        itemId: item.id,
        correlationId,
        data: {
          number: item.number,
          parentId: item.parentId,
          title: item.title,
          ...metadata(item),
          version: 1,
          fields:
            data[index].fields?.filter((field) => field.value !== null) ?? [],
        } as unknown as Prisma.InputJsonValue,
      })),
    });
    return data;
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
          this.disabledReason(actor, access, project, current, edge, status) ??
          (requiredMissing.length > 0 ? "REQUIRED_FIELD_MISSING" : null);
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
        actor,
        access,
        project,
        current,
        edge,
        destination,
      );
      if (reasonCode === "REVIEW_REQUIRED")
        throw DomainError.conflict(
          "REVIEW_REQUIRED",
          "Post a result before submitting this item for human review.",
          { reasonCode },
        );
      if (reasonCode === "CLAIM_CONFLICT")
        throw DomainError.conflict(
          "CLAIM_CONFLICT",
          "Another person or agent has claimed this item.",
          { reasonCode },
        );
      if (reasonCode === "DEPENDENCY_BLOCKED")
        throw DomainError.conflict(
          "DEPENDENCY_BLOCKED",
          current.status.category === "done"
            ? "Return dependent work to To do and release its claims before reopening."
            : "Finish the blocking items before starting this work.",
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
          ...(["review", "done"].includes(destination.category)
            ? clearClaim
            : {}),
          ...(["review", "done"].includes(current.status.category) &&
          ["todo", "active"].includes(destination.category)
            ? clearResult
            : {}),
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
            successorIds: current.successors.map(
              ({ successor }) => successor.id,
            ),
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
    actor: Actor,
    access: ProjectAccess,
    project: { archivedAt: Date | null },
    item: ItemRecord,
    edge: { action: string | null; allowedRoles: string[] } | null,
    toStatus: { category: string } | undefined,
  ): string | null {
    if (project.archivedAt || item.archivedAt) return "ARCHIVE_STATE_CONFLICT";
    if (!access.canWrite) return "FORBIDDEN";
    if (!edge || !toStatus) return "TRANSITION_NOT_ALLOWED";
    if (!edge.allowedRoles.includes(access.role)) return "FORBIDDEN";
    if (item.status.category === "review" && actor.kind !== "human")
      return "FORBIDDEN";
    if (hasClaim(item) && item.claimedById !== actor.id)
      return "CLAIM_CONFLICT";
    if (dependencyBlocksTransition(item, toStatus.category))
      return "DEPENDENCY_BLOCKED";
    if (
      (toStatus.category === "review" ||
        edge.action === "submit" ||
        edge.action === "accept") &&
      !item.resultBody
    )
      return "REVIEW_REQUIRED";
    return null;
  }

  async assignItem(actor: Actor, input: unknown): Promise<CommandResult> {
    const parsed = assignItemSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide an item, assignee or null, version and idempotency key.",
      );
    return this.editItem(actor, parsed.data, "assign_item");
  }

  async updateItem(actor: Actor, input: unknown): Promise<CommandResult> {
    return this.editItem(actor, input, "update_item");
  }

  private async editItem(
    actor: Actor,
    input: unknown,
    operation: "update_item" | "assign_item",
  ): Promise<CommandResult> {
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
        "Check the item fields, date format, version and idempotency key. Descriptions must fit within 64 KiB.",
      );
    const command = parsed.data;
    if (
      command.title === undefined &&
      command.description === undefined &&
      command.fields === undefined &&
      command.priority === undefined &&
      command.assigneeId === undefined &&
      command.startDate === undefined &&
      command.dueDate === undefined
    )
      throw DomainError.validation("Provide at least one field to update.");
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireWrite(tx, actor, command.projectId);
      const replay = await this.replay(
        tx,
        actor,
        command.projectId,
        operation,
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
      assertClaimAuthority(current, actor);
      const attributes = metadataForWrite(command, current);
      if (attributes.assigneeId !== current.assigneeId)
        await assertAssignees(tx, project, [attributes.assigneeId]);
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
          ...attributes,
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
          operation,
          itemId: item.id,
          correlationId,
          data: {
            before: {
              title: current.title,
              version: current.version,
              ...metadata(current),
              fields: beforeFields,
            },
            after: {
              title: item.title,
              version: item.version,
              ...metadata(item),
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

  async claimWork(actor: Actor, input: unknown) {
    const parsed = claimWorkSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide an item, version, key and lease of 60–3600 seconds.",
      );
    return this.changeTracking(actor, {
      operation: "claim_work",
      ...parsed.data,
    });
  }

  async releaseClaim(actor: Actor, input: unknown) {
    const parsed = releaseClaimSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide the claimed item, version and idempotency key.",
      );
    return this.changeTracking(actor, {
      operation: "release_claim",
      ...parsed.data,
    });
  }

  async reportResult(actor: Actor, input: unknown) {
    const parsed = reportResultSchema.safeParse(input);
    if (!parsed.success || !validateUtf8DescriptionSize(parsed.data.body))
      throw DomainError.validation(
        "Provide a non-empty result within 64 KiB, item, version and idempotency key.",
      );
    return this.changeTracking(actor, {
      operation: "report_result",
      ...parsed.data,
    });
  }

  async addDependency(actor: Actor, input: unknown) {
    const parsed = addDependencySchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a predecessor, dependent item, version and idempotency key.",
      );
    return this.changeTracking(actor, {
      operation: "add_dependency",
      ...parsed.data,
    });
  }

  async removeDependency(actor: Actor, input: unknown) {
    const parsed = removeDependencySchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a predecessor, dependent item, version and idempotency key.",
      );
    return this.changeTracking(actor, {
      operation: "remove_dependency",
      ...parsed.data,
    });
  }

  private async changeTracking(
    actor: Actor,
    command: TrackingCommand,
  ): Promise<CommandResult> {
    const { projectId, operation, itemId } = command;
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, projectId);
      const access = await requireWrite(tx, actor, projectId);
      const replay = await this.replay(
        tx,
        actor,
        projectId,
        operation,
        command.idempotencyKey,
        fingerprint(command),
      );
      if (replay) return replay;
      const project = await tx.project.findUniqueOrThrow({
        where: { id: projectId },
      });
      if (project.archivedAt)
        throw DomainError.forbidden("The project is archived and read-only.");
      const item = await this.record(tx, projectId, itemId);
      if (item.version !== command.expectedVersion)
        throw DomainError.conflict(
          "VERSION_CONFLICT",
          "This item changed. Refresh it and retry.",
          { currentVersion: item.version },
        );
      if (operation !== "release_claim" || !access.canAdminister)
        assertClaimAuthority(item, actor);
      const patch: Prisma.WorkItemUncheckedUpdateInput = {
        version: { increment: 1 },
        updatedById: actor.id,
      };
      const event: Record<string, Prisma.InputJsonValue> = {
        version: item.version + 1,
      };
      switch (command.operation) {
        case "claim_work": {
          if (
            item._count.children ||
            !["todo", "active"].includes(item.status.category)
          )
            throw DomainError.validation(
              "Claim an open item without children.",
              { reasonCode: "LEAF_REQUIRED" },
            );
          if (item.assigneeId && item.assigneeId !== actor.id)
            throw DomainError.forbidden(
              "This item is assigned to another member.",
            );
          if (isBlocked(item))
            throw DomainError.conflict(
              "DEPENDENCY_BLOCKED",
              "Finish the blocking items before claiming this work.",
            );
          if (hasClaim(item))
            throw DomainError.conflict(
              "CLAIM_CONFLICT",
              "This item is already claimed.",
            );
          const expiresAt = new Date(Date.now() + command.leaseSeconds * 1000);
          // An earlier result remains in history but cannot satisfy a new run.
          Object.assign(patch, clearResult);
          patch.claimedById = actor.id;
          patch.claimExpiresAt = expiresAt;
          event.expiresAt = expiresAt.toISOString();
          break;
        }
        case "release_claim": {
          if (!item.claimedById || !hasClaim(item))
            throw DomainError.conflict(
              "CLAIM_CONFLICT",
              "There is no active claim to release.",
            );
          Object.assign(patch, clearClaim);
          event.claimedById = item.claimedById;
          break;
        }
        case "report_result": {
          if (actor.kind === "agent" && !hasClaim(item))
            throw DomainError.conflict(
              "CLAIM_CONFLICT",
              "Claim this work before reporting a result.",
            );
          if (isBlocked(item))
            throw DomainError.conflict(
              "DEPENDENCY_BLOCKED",
              "Resolve the blocking items before reporting a result.",
            );
          if (!["todo", "active"].includes(item.status.category))
            throw DomainError.validation(
              "Reopen this work before reporting a new result.",
            );
          Object.assign(patch, clearClaim, {
            resultBody: command.body,
            resultById: actor.id,
            resultAt: new Date(),
          });
          event.body = command.body;
          break;
        }
        case "add_dependency":
        case "remove_dependency":
          await changeDependency(
            tx,
            item,
            command.predecessorId,
            operation === "add_dependency",
          );
          event.predecessorId = command.predecessorId;
          event.successorId = itemId;
          break;
      }
      const updated = await tx.workItem.update({
        where: { id: itemId },
        data: patch,
        include: itemRelations,
      });
      const correlationId = randomUUID();
      const sequence = await this.nextEvent(tx, projectId);
      await tx.auditEvent.create({
        data: {
          actorId: actor.id,
          projectId,
          operation,
          itemId,
          sequence,
          correlationId,
          data: event,
        },
      });
      const [data] = await this.mapItems(tx, project.key, [updated]);
      const result = { data, correlationId };
      await this.saveReceipt(tx, actor, operation, command, result);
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
        select: topologyFields,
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
      assertClaimAuthority(current, actor);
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

      if (destination && current.parentId !== destination.id)
        await assertCanParent(tx, project.id, destination.id);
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
        select: topologyFields,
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

      for (const child of children) assertClaimAuthority(child, actor);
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
          ...clearClaim,
          assigneeId: null,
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
      const boundaryEdges = await boundaryDependencies(
        tx,
        project.id,
        records.filter((item) => !item.archivedAt).map((item) => item.id),
      );
      const pendingReviews = await tx.workItem.count({
        where: {
          projectId: project.id,
          id: { in: records.map((item) => item.id) },
          archivedAt: null,
          status: { category: "review" },
        },
      });
      return {
        itemId: root.id,
        expectedVersion: root.version,
        counts: {
          activeItems,
          previouslyArchivedItems,
          totalItems: records.length,
          activeAssignments: records.filter(
            (item) => !item.archivedAt && item.assigneeId,
          ).length,
          activeLeases: records.filter(
            (item) => !item.archivedAt && hasClaim(item),
          ).length,
          pendingReviews,
          externalBlockingEdges: boundaryEdges.length,
        },
        boundaryEdges,
        canArchive: boundaryEdges.length === 0,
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

      const activeIds = records
        .filter((item) => !item.archivedAt)
        .map((item) => item.id);
      const crossing = await boundaryDependencies(tx, project.id, activeIds);
      if (crossing.length)
        throw DomainError.conflict(
          "DEPENDENCY_BLOCKED",
          "Remove dependencies crossing the archive boundary first.",
          { boundaryEdges: crossing },
        );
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
          ...clearClaim,
          assigneeId: null,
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
        select: { archivedAt: true },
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
      if (destinationParentId)
        await assertCanParent(tx, project.id, destinationParentId);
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
      select: { ...topologyFields, archivedAt: true, assigneeId: true },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    });
  }

  async getItem(actor: Actor, projectId: string, itemId: string) {
    return this.db.$transaction(
      async (tx) => {
        await requireRead(tx, actor, projectId);
        const project = await tx.project.findUniqueOrThrow({
          where: { id: projectId },
        });
        const item = await this.record(tx, projectId, itemId, true);
        const [mapped] = await this.mapItems(tx, project.key, [item]);
        return mapped;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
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
          include: itemRelations,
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

  async searchItems(actor: Actor, input: unknown) {
    const parsed = searchItemsSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Check the search filters, offset and page size (1–200).",
      );
    const query = parsed.data;
    const { projectId, offset, limit } = query;
    return this.db.$transaction(
      async (tx) => {
        const access = await requireRead(tx, actor, projectId);
        const project = await tx.project.findUniqueOrThrow({
          where: { id: projectId },
        });
        const conditions = [
          Prisma.sql`w.project_id = ${projectId}::uuid`,
          Prisma.sql`w.archived_at IS NULL`,
        ];
        if (query.query)
          conditions.push(Prisma.sql`(
        strpos(lower(w.title), lower(${query.query}::text)) > 0
        OR upper(${query.query}::text) = ${project.key}::text || '-' || w.number::text)`);
        if (query.priority)
          conditions.push(Prisma.sql`w.priority = ${query.priority}`);
        if (query.statusId)
          conditions.push(Prisma.sql`w.status_id = ${query.statusId}::uuid`);
        if (query.assigneeId !== undefined)
          conditions.push(
            Prisma.sql`w.assignee_id IS NOT DISTINCT FROM ${query.assigneeId}::uuid`,
          );
        const blocked = Prisma.sql`EXISTS (
        SELECT 1 FROM dependency d
        JOIN work_item p ON p.id = d.predecessor_id AND p.project_id = d.project_id
        JOIN workflow_status s ON s.id = p.status_id
        WHERE d.project_id = w.project_id AND d.successor_id = w.id AND s.category <> 'done'
      )`;
        if (query.blocked !== undefined)
          conditions.push(Prisma.sql`(${blocked}) = ${query.blocked}`);
        if (query.ready !== undefined)
          conditions.push(Prisma.sql`(
        ${access.canWrite && !project.archivedAt} AND status.category IN ('todo','active')
        AND (w.assignee_id IS NULL OR w.assignee_id = ${actor.id}::uuid)
        AND (w.claim_expires_at IS NULL OR w.claim_expires_at <= CURRENT_TIMESTAMP)
        AND NOT EXISTS (SELECT 1 FROM work_item c WHERE c.project_id = w.project_id AND c.parent_id = w.id AND c.archived_at IS NULL)
        AND NOT ${blocked}
      ) = ${query.ready}`);
        const order = query.ready
          ? Prisma.sql`
        CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
        due_date ASC NULLS LAST, number ASC`
          : Prisma.sql`number ASC`;
        const [{ ids, total }] = await tx.$queryRaw<
          Array<{ ids: string[]; total: number }>
        >`
        WITH matches AS (
          SELECT w.id, w.number, w.priority, w.due_date
          FROM work_item w JOIN workflow_status status ON status.id = w.status_id
          WHERE ${Prisma.join(conditions, " AND ")}
        )
        SELECT count(*)::int AS total, ARRAY(
          SELECT id FROM matches ORDER BY ${order} OFFSET ${offset} LIMIT ${limit}
        ) AS ids FROM matches`;
        const records = await tx.workItem.findMany({
          where: { projectId, id: { in: ids } },
          include: itemRelations,
        });
        const byId = new Map(records.map((item) => [item.id, item]));
        const items = await this.mapItems(
          tx,
          project.key,
          ids.map((id) => byId.get(id)!),
        );
        return {
          items,
          total,
          nextOffset: offset + limit < total ? offset + limit : null,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  async getOverview(actor: Actor, input: unknown): Promise<ProjectOverviewDto> {
    const parsed = getOverviewSchema.safeParse(input);
    if (!parsed.success) throw DomainError.validation("Provide a project ID.");
    const { projectId } = parsed.data;
    await requireRead(this.db, actor, projectId);
    const [counts] = await this.db.$queryRaw<
      Array<Omit<ProjectOverviewDto, "progress">>
    >`
      WITH day AS (
        SELECT (CURRENT_TIMESTAMP AT TIME ZONE time_zone)::date AS today
        FROM project WHERE id = ${projectId}::uuid
      ), tasks AS (
        SELECT w.id, w.due_date, s.category,
          NOT EXISTS (SELECT 1 FROM work_item c WHERE c.project_id = w.project_id AND c.parent_id = w.id AND c.archived_at IS NULL) AS leaf,
          EXISTS (
            SELECT 1 FROM dependency d
            JOIN work_item p ON p.id = d.predecessor_id AND p.project_id = d.project_id
            JOIN workflow_status ps ON ps.id = p.status_id
            WHERE d.project_id = w.project_id AND d.successor_id = w.id AND ps.category <> 'done'
          ) AS blocked
        FROM work_item w JOIN workflow_status s ON s.id = w.status_id
        WHERE w.project_id = ${projectId}::uuid AND w.archived_at IS NULL
      )
      SELECT to_char(day.today,'YYYY-MM-DD') AS today,
        count(t.id)::int AS total,
        count(*) FILTER (WHERE t.leaf)::int AS leaves,
        count(*) FILTER (WHERE t.leaf AND t.category='done')::int AS done,
        count(*) FILTER (WHERE t.leaf AND t.category<>'done' AND t.due_date < day.today)::int AS overdue,
        count(*) FILTER (WHERE t.blocked)::int AS blocked
      FROM day LEFT JOIN tasks t ON TRUE GROUP BY day.today`;
    return {
      ...counts,
      progress: counts.leaves
        ? Math.round((100 * counts.done) / counts.leaves)
        : 0,
    };
  }

  async getChanges(actor: Actor, input: unknown) {
    const parsed = getChangesSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a non-negative sequence and a page size of 1–200.",
      );
    const { projectId, after, limit } = parsed.data;
    await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { nextEventSequence: true },
    });
    if (BigInt(after) >= project.nextEventSequence)
      throw DomainError.validation(
        "The requested sequence is ahead of this project's latest event.",
      );
    const records = await this.db.auditEvent.findMany({
      where: { projectId, sequence: { gt: BigInt(after) } },
      orderBy: { sequence: "asc" },
      take: limit + 1,
    });
    const actors = await this.db.principal.findMany({
      where: { id: { in: records.map((record) => record.actorId) } },
      select: { id: true, displayName: true, kind: true },
    });
    const byId = new Map(actors.map((principal) => [principal.id, principal]));
    const events: ActivityDto[] = records
      .slice(0, limit)
      .map(({ actorId, sequence, createdAt, ...event }) => ({
        ...event,
        sequence: sequence.toString(),
        createdAt: createdAt.toISOString(),
        actor: byId.get(actorId) ?? {
          id: actorId,
          displayName: "Unknown actor",
          kind: "unknown",
        },
      }));
    return {
      events,
      nextSequence: events.at(-1)?.sequence ?? after,
      hasMore: records.length > limit,
    };
  }

  async searchByKey(actor: Actor, projectId: string, key: string) {
    await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const match = new RegExp(`^${project.key}-([1-9][0-9]*)$`).exec(key);
    if (!match || Number(match[1]) > 2_147_483_647)
      throw DomainError.notFound();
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

  private async saveReceipt(
    tx: Prisma.TransactionClient,
    actor: Actor,
    operation: string,
    command: { projectId: string; idempotencyKey: string },
    result: CommandResult | BulkResult,
  ) {
    await tx.commandReceipt.create({
      data: {
        projectId: command.projectId,
        principalId: actor.id,
        command: operation,
        key: command.idempotencyKey,
        fingerprint: fingerprint(command),
        result: result as unknown as Prisma.InputJsonValue,
        correlationId: result.correlationId,
      },
    });
  }

  private async replay<T extends CommandResult | BulkResult = CommandResult>(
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
    if (!idSchema.safeParse(itemId).success) throw DomainError.notFound();
    const item = await db.workItem.findFirst({
      where: {
        id: itemId,
        projectId,
        ...(includeArchived ? {} : { archivedAt: null }),
      },
      include: itemRelations,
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
        records
          .flatMap((item) => [
            item.createdById,
            item.updatedById,
            item.assigneeId,
            item.claimedById,
            item.resultById,
          ])
          .filter((id): id is string => id !== null),
      ),
    ];
    const [principals, fieldsByItem] = await Promise.all([
      db.principal.findMany({
        where: { id: { in: principalIds } },
        select: { id: true, displayName: true, kind: true },
      }),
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
      priority: item.priority as WorkItemDto["priority"],
      startDate: dateOnly(item.startDate),
      dueDate: dateOnly(item.dueDate),
      assignee: item.assigneeId ? actorDto(item.assigneeId) : null,
      claim:
        item.claimedById && item.claimExpiresAt && hasClaim(item)
          ? {
              actor: actorDto(item.claimedById),
              expiresAt: item.claimExpiresAt.toISOString(),
            }
          : null,
      result:
        item.resultById && item.resultAt && item.resultBody
          ? {
              actor: actorDto(item.resultById),
              body: item.resultBody,
              createdAt: item.resultAt.toISOString(),
            }
          : null,
      predecessors: item.predecessors.map(({ predecessor }) =>
        linkDto(projectKey, predecessor),
      ),
      successors: item.successors.map(({ successor }) =>
        linkDto(projectKey, successor),
      ),
      blocked: isBlocked(item),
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
