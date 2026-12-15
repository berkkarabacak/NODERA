import { randomUUID } from "node:crypto";
import type { DependencyDto, UpdateItemInput } from "@nodera/contracts";
import type { Prisma } from "@nodera/db";
import type { Actor } from "./access.js";
import { DomainError } from "./errors.js";

type Tx = Prisma.TransactionClient;
type ClaimFields = { claimedById: string | null; claimExpiresAt: Date | null };

const endpoint = {
  id: true,
  number: true,
  title: true,
  startDate: true,
  dueDate: true,
  status: { select: { category: true } },
  claimExpiresAt: true,
} satisfies Prisma.WorkItemSelect;
export const itemRelations = {
  status: true,
  parent: { select: { number: true } },
  _count: { select: { children: { where: { archivedAt: null } } } },
  predecessors: {
    select: { predecessor: { select: endpoint } },
    orderBy: { predecessor: { number: "asc" } },
  },
  successors: {
    select: { successor: { select: endpoint } },
    orderBy: { successor: { number: "asc" } },
  },
} satisfies Prisma.WorkItemInclude;
export type ItemRecord = Prisma.WorkItemGetPayload<{
  include: typeof itemRelations;
}>;

export const dateOnly = (date: Date | null) =>
  date?.toISOString().slice(0, 10) ?? null;
export function linkDto(
  key: string,
  item: Prisma.WorkItemGetPayload<{ select: typeof endpoint }>,
): DependencyDto {
  return {
    id: item.id,
    key: `${key}-${item.number}`,
    title: item.title,
    statusCategory: item.status.category,
    startDate: dateOnly(item.startDate),
    dueDate: dateOnly(item.dueDate),
  };
}

export function metadata(
  item: Pick<ItemRecord, "priority" | "startDate" | "dueDate" | "assigneeId">,
) {
  return {
    priority: item.priority,
    startDate: dateOnly(item.startDate),
    dueDate: dateOnly(item.dueDate),
    assigneeId: item.assigneeId,
  };
}

export function metadataForWrite(
  command: Pick<
    UpdateItemInput,
    "priority" | "startDate" | "dueDate" | "assigneeId"
  >,
  current?: Pick<
    ItemRecord,
    "priority" | "startDate" | "dueDate" | "assigneeId"
  > &
    ClaimFields,
) {
  const asDate = (
    value: string | null | undefined,
    existing: Date | null | undefined,
  ) =>
    value === undefined
      ? (existing ?? null)
      : value === null
        ? null
        : new Date(value);
  const startDate = asDate(command.startDate, current?.startDate);
  const dueDate = asDate(command.dueDate, current?.dueDate);
  if (startDate && dueDate && dueDate < startDate)
    throw DomainError.validation(
      "The due date must be on or after the start date.",
      { reasonCode: "INVALID_DATE_RANGE" },
    );
  const assigneeId =
    command.assigneeId === undefined
      ? (current?.assigneeId ?? null)
      : command.assigneeId;
  if (
    current &&
    hasClaim(current) &&
    assigneeId !== current.assigneeId &&
    assigneeId !== current.claimedById
  )
    throw DomainError.conflict(
      "CLAIM_CONFLICT",
      "Release the live claim before reassigning this item.",
    );
  return {
    startDate,
    dueDate,
    assigneeId,
    priority: command.priority ?? current?.priority ?? "normal",
  };
}

export async function assertAssignees(
  tx: Tx,
  project: { id: string; workspaceId: string },
  assigneeIds: (string | null)[],
) {
  const ids = [
    ...new Set(
      assigneeIds
        .filter((id): id is string => !!id)
        .map((id) => id.toLowerCase()),
    ),
  ];
  if (!ids.length) return;
  const members = await tx.membership.findMany({
    where: {
      workspaceId: project.workspaceId,
      principalId: { in: ids },
      principal: { revokedAt: null },
      OR: [
        { projectId: null, role: "owner" },
        { projectId: project.id, role: { in: ["admin", "member", "owner"] } },
        {
          projectId: project.id,
          role: "agent",
          scopes: { hasEvery: ["work:read", "work:write"] },
        },
      ],
    },
    select: { principalId: true },
  });
  if (new Set(members.map((member) => member.principalId)).size !== ids.length)
    throw DomainError.validation(
      "Choose an active project member with write access.",
      { reasonCode: "INVALID_ASSIGNEE" },
    );
}

export const clearClaim = { claimedById: null, claimExpiresAt: null };
export const clearResult = {
  resultBody: null,
  resultById: null,
  resultAt: null,
};
export function hasClaim(item: ClaimFields): boolean {
  return (
    !!item.claimedById &&
    !!item.claimExpiresAt &&
    item.claimExpiresAt.getTime() > Date.now()
  );
}
export function assertClaimAuthority(item: ClaimFields, actor: Actor) {
  if (hasClaim(item) && item.claimedById !== actor.id)
    throw DomainError.conflict(
      "CLAIM_CONFLICT",
      "Another person or agent has claimed this work.",
      {
        claimedById: item.claimedById,
        expiresAt: item.claimExpiresAt?.toISOString(),
      },
    );
}

export function isBlocked(item: ItemRecord) {
  return item.predecessors.some(
    ({ predecessor }) => predecessor.status.category !== "done",
  );
}
export function dependencyBlocksTransition(
  item: ItemRecord,
  destination: string,
) {
  return (
    (destination !== "todo" && isBlocked(item)) ||
    (item.status.category === "done" &&
      destination !== "done" &&
      item.successors.some(
        ({ successor }) =>
          successor.status.category !== "todo" ||
          (successor.claimExpiresAt &&
            successor.claimExpiresAt.getTime() > Date.now()),
      ))
  );
}
export async function assertCanParent(
  tx: Tx,
  projectId: string,
  target: string | string[],
) {
  const ids = new Set(
    (typeof target === "string" ? [target] : target).map((id) =>
      id.toLowerCase(),
    ),
  );
  if (ids.size === 0) return;
  const parents = await tx.workItem.findMany({
    where: { id: { in: [...ids] }, projectId, archivedAt: null },
    select: {
      claimedById: true,
      claimExpiresAt: true,
      status: { select: { category: true } },
      _count: { select: { predecessors: true, successors: true } },
    },
  });
  if (parents.length !== ids.size)
    throw DomainError.notFound("Choose a live parent in this project.");
  if (parents.some(hasClaim))
    throw DomainError.conflict(
      "CLAIM_CONFLICT",
      "Release the claim before adding children.",
    );
  if (parents.some((parent) => parent.status.category === "review"))
    throw DomainError.conflict(
      "REVIEW_REQUIRED",
      "Resolve the review before adding children.",
    );
  if (
    parents.some(
      (parent) => parent._count.predecessors || parent._count.successors,
    )
  )
    throw DomainError.conflict(
      "DEPENDENCY_BLOCKED",
      "Remove the dependencies before adding children.",
    );
}
export async function boundaryDependencies(
  tx: Tx,
  projectId: string,
  ids: string[],
) {
  return tx.dependency.findMany({
    where: {
      projectId,
      OR: [
        { predecessorId: { in: ids }, successorId: { notIn: ids } },
        { successorId: { in: ids }, predecessorId: { notIn: ids } },
      ],
    },
    select: { predecessorId: true, successorId: true },
  });
}

// Every topology writer takes the project lock first, so two concurrent edge
// insertions cannot both pass the cycle check on an out-of-date graph.
export async function changeDependency(
  tx: Tx,
  item: ItemRecord,
  predecessorId: string,
  add: boolean,
) {
  const edge = {
    projectId: item.projectId,
    predecessorId,
    successorId: item.id,
  };
  if (!add) {
    const removed = await tx.dependency.deleteMany({ where: edge });
    if (!removed.count)
      throw DomainError.notFound("This dependency no longer exists.");
    return;
  }
  if (item.id === predecessorId)
    throw DomainError.conflict(
      "DEPENDENCY_CYCLE",
      "An item cannot depend on itself.",
    );
  const predecessor = await tx.workItem.findFirst({
    where: { projectId: item.projectId, id: predecessorId, archivedAt: null },
    select: {
      status: { select: { category: true } },
      _count: { select: { children: { where: { archivedAt: null } } } },
    },
  });
  if (!predecessor)
    throw DomainError.notFound("Choose an active item from this project.");
  if (item._count.children || predecessor._count.children)
    throw DomainError.validation(
      "Dependencies can only connect items without children.",
      { reasonCode: "LEAF_REQUIRED" },
    );
  if (item.predecessors.some((link) => link.predecessor.id === predecessorId))
    throw DomainError.validation("This dependency already exists.", {
      reasonCode: "DUPLICATE_DEPENDENCY",
    });
  if (
    predecessor.status.category !== "done" &&
    (item.status.category !== "todo" || hasClaim(item))
  )
    throw DomainError.conflict(
      "DEPENDENCY_BLOCKED",
      "Return this item to To do and release any claim before adding a blocker.",
    );
  const cycle = await tx.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE reachable(id) AS (
      SELECT ${item.id}::uuid
      UNION
      SELECT d.successor_id FROM dependency d JOIN reachable r ON r.id = d.predecessor_id
      WHERE d.project_id = ${item.projectId}::uuid
    ) SELECT id FROM reachable WHERE id = ${predecessorId}::uuid LIMIT 1`;
  if (cycle.length)
    throw DomainError.conflict(
      "DEPENDENCY_CYCLE",
      "This link would create a dependency cycle.",
    );
  await tx.dependency.create({ data: edge });
}

// Called inside the membership transaction, after locking the project.
export async function releaseClaims(
  tx: Tx,
  projectId: string,
  principalId: string,
  actor: Actor,
) {
  const items = await tx.workItem.findMany({
    where: {
      projectId,
      OR: [{ claimedById: principalId }, { assigneeId: principalId }],
    },
    select: { id: true, version: true, claimedById: true, assigneeId: true },
    orderBy: { number: "asc" },
  });
  if (!items.length) return;
  const project = await tx.project.update({
    where: { id: projectId },
    data: { nextEventSequence: { increment: items.length } },
  });
  const correlationId = randomUUID();
  await tx.workItem.updateMany({
    where: { projectId, id: { in: items.map((item) => item.id) } },
    data: { version: { increment: 1 }, updatedById: actor.id },
  });
  await tx.workItem.updateMany({
    where: { projectId, claimedById: principalId },
    data: clearClaim,
  });
  await tx.workItem.updateMany({
    where: { projectId, assigneeId: principalId },
    data: { assigneeId: null },
  });
  await tx.auditEvent.createMany({
    data: items.map((item, index) => ({
      projectId,
      itemId: item.id,
      actorId: actor.id,
      correlationId,
      operation: "release_responsibility",
      sequence: project.nextEventSequence - BigInt(items.length - index),
      data: {
        principalId,
        version: item.version + 1,
        wasAssignee: item.assigneeId === principalId,
        wasClaimant: item.claimedById === principalId,
      },
    })),
  });
}
