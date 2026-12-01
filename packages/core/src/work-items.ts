import { createHash, randomUUID } from "node:crypto";
import {
  createItemSchema,
  getSubtreeSchema,
  updateItemSchema,
  validateUtf8DescriptionSize,
  type WorkItemDto,
} from "@nodera/contracts";
import type { Prisma, PrismaClient } from "@nodera/db";
import { DomainError } from "./errors.js";
import { requireRead, requireWrite, type Actor } from "./access.js";

type Db = PrismaClient | Prisma.TransactionClient;
type ItemRecord = any;
interface CommandResult {
  data: WorkItemDto;
  correlationId: string;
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
        where: { projectId: project.id, isDefault: true },
        include: { statuses: { where: { category: "todo" } } },
      });
      const entryStatus = workflow?.statuses[0];
      if (!workflow || !entryStatus)
        throw new Error(`Project ${project.id} has no default to-do status.`);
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
          },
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

  async updateItem(actor: Actor, input: unknown): Promise<CommandResult> {
    const parsed = updateItemSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a title, current version, and idempotency key.",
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
      const item = await tx.workItem.update({
        where: { id: current.id },
        data: {
          title: command.title,
          version: { increment: 1 },
          updatedById: actor.id,
        },
      });
      const project = await tx.project.findUniqueOrThrow({
        where: { id: command.projectId },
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
            before: { title: current.title, version: current.version },
            after: { title: item.title, version: item.version },
          },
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

  async getItem(actor: Actor, projectId: string, itemId: string) {
    await requireRead(this.db, actor, projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    const item = await this.record(this.db, projectId, itemId);
    const [mapped] = await this.mapItems(this.db, project.key, [item]);
    return mapped;
  }

  async getSubtree(actor: Actor, input: unknown) {
    const parsed = getSubtreeSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Subtree depth must be 1–5 and limit must be 1–200.",
      );
    const query = parsed.data;
    await requireRead(this.db, actor, query.projectId);
    const project = await this.db.project.findUniqueOrThrow({
      where: { id: query.projectId },
    });
    if (query.parentId)
      await this.record(this.db, query.projectId, query.parentId);
    const records = await this.db.workItem.findMany({
      where: { projectId: query.projectId, archivedAt: null },
      include: {
        status: true,
        parent: true,
        _count: { select: { children: { where: { archivedAt: null } } } },
      },
      orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
      take: query.limit,
    });
    const items = await this.mapItems(this.db, project.key, records);
    const byId = new Map(items.map((item) => [item.id, item]));
    const depth = (item: WorkItemDto): number => {
      let value = 0;
      let parentId = item.parentId;
      const seen = new Set<string>();
      while (parentId && byId.has(parentId) && !seen.has(parentId)) {
        seen.add(parentId);
        value += 1;
        parentId = byId.get(parentId)!.parentId;
      }
      return value;
    };
    const visible = items
      .map((item) => ({ ...item, depth: depth(item) }))
      .filter((item) => {
        if (!query.parentId) return item.depth < query.depth;
        if (item.id === query.parentId) return true;
        let parentId = item.parentId;
        let distance = 1;
        while (parentId && distance <= query.depth) {
          if (parentId === query.parentId) return distance <= query.depth;
          parentId = byId.get(parentId)?.parentId ?? null;
          distance += 1;
        }
        return false;
      });
    return {
      items: visible,
      nextCursor: null,
      truncated: records.length === query.limit,
    };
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
    if (!item || item.archivedAt) throw DomainError.notFound();
    return this.getItem(actor, projectId, item.id);
  }

  private async lockProject(tx: Prisma.TransactionClient, projectId: string) {
    const rows = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (!rows[0]) throw DomainError.notFound();
  }

  private async replay(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    command: string,
    key: string,
    commandFingerprint: string,
  ): Promise<CommandResult | null> {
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
    return receipt.result as unknown as CommandResult;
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
  ): Promise<ItemRecord> {
    const item = await db.workItem.findFirst({
      where: { id: itemId, projectId, archivedAt: null },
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
  ): Promise<WorkItemDto[]> {
    const principalIds = [
      ...new Set(
        records.flatMap((item) => [item.createdById, item.updatedById]),
      ),
    ];
    const principals = await db.principal.findMany({
      where: { id: { in: principalIds } },
    });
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
      status: item.status.name,
      statusCategory: item.status.category,
      version: item.version,
      hasChildren: item._count.children > 0,
      createdBy: actorDto(item.createdById),
      updatedBy: actorDto(item.updatedById),
      createdAt: item.createdAt.toISOString(),
      updatedAt: item.updatedAt.toISOString(),
    }));
  }
}
