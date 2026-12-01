import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  createItemSchema,
  getSubtreeSchema,
  moveItemSchema,
  updateItemSchema,
  validateUtf8DescriptionSize,
  type GetSubtreeInput,
  type WorkItemDto,
} from "@nodera/contracts";
import { Prisma, type PrismaClient } from "@nodera/db";
import { DomainError } from "./errors.js";
import { requireRead, requireWrite, type Actor } from "./access.js";

type Db = PrismaClient | Prisma.TransactionClient;
type ItemRecord = any;
interface CommandResult {
  data: WorkItemDto;
  affectedParents?: WorkItemDto[];
  correlationId: string;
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
        const mapped = await this.mapItems(tx, project.key, orderedRecords);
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
