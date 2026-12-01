import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@nodera/db";
import { ProjectService, WorkItemService, type Actor } from "@nodera/core";
import { actors, principals } from "../support/http.js";

const db = createDatabase();
const projects = new ProjectService(db);
const items = new WorkItemService(db);
const workspaceA = "10000000-0000-4000-8000-000000000001";
const workspaceB = "10000000-0000-4000-8000-000000000002";
let project: { id: string; key: string };

async function create(
  title: string,
  parentId: string | null = null,
  actor: Actor = actors.mira,
  projectId = project.id,
) {
  const result = await items.createItem(actor, {
    projectId,
    parentId,
    title,
    idempotencyKey: randomUUID(),
  });
  return result.data;
}

async function promote(
  groupId: string,
  expectedVersion: number,
  idempotencyKey = randomUUID(),
  actor: Actor = actors.mira,
) {
  return items.promoteChildren(actor, {
    projectId: project.id,
    groupId,
    expectedVersion,
    reason: "Remove an obsolete grouping level",
    idempotencyKey,
  });
}

async function archive(
  itemId: string,
  expectedVersion: number,
  idempotencyKey = randomUUID(),
  actor: Actor = actors.mira,
  reason = "Archive completed planning work",
) {
  return items.archiveItems(actor, {
    projectId: project.id,
    itemId,
    expectedVersion,
    reason,
    idempotencyKey,
  });
}

async function restore(
  batchId: string,
  destinationParentId?: string | null,
  idempotencyKey = randomUUID(),
) {
  return items.restoreItems(actors.mira, {
    projectId: project.id,
    batchId,
    ...(destinationParentId === undefined ? {} : { destinationParentId }),
    reason: "Restore this archived group for further planning",
    idempotencyKey,
  });
}

async function orderedChildren(parentId: string | null) {
  return db.workItem.findMany({
    where: { projectId: project.id, parentId, archivedAt: null },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
  });
}

async function topologySnapshot() {
  return db.workItem.findMany({
    where: { projectId: project.id },
    orderBy: { id: "asc" },
    select: {
      id: true,
      parentId: true,
      sortOrder: true,
      version: true,
      archivedAt: true,
      updatedAt: true,
    },
  });
}

beforeEach(async () => {
  const result = await projects.createProject(actors.mira, workspaceA, {
    name: "Hierarchy reduction and archive",
    key: `A${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
  });
  project = result.data;
});

afterAll(async () => {
  await db.$disconnect();
});

describe("M2.02 hierarchy reduction and archive", () => {
  it("promotes One and Two between Before and After while preserving identities and deep links", async () => {
    const before = await create("Before");
    const group = await create("Group");
    const after = await create("After");
    const one = await create("One", group.id);
    const two = await create("Two", group.id);
    const nested = await create("Nested", one.id);

    const result = await promote(group.id, group.version);
    expect(result.batchId).toBeTypeOf("string");
    expect(result.promotedItemIds).toEqual([one.id, two.id]);
    expect(result.data).toMatchObject({
      id: group.id,
      key: group.key,
      version: 2,
      hasChildren: false,
    });
    expect(result.data.archivedAt).not.toBeNull();

    const roots = await orderedChildren(null);
    expect(roots.map((item) => item.id)).toEqual([
      before.id,
      one.id,
      two.id,
      after.id,
    ]);
    expect(roots.map((item) => item.title)).toEqual([
      "Before",
      "One",
      "Two",
      "After",
    ]);
    expect(roots.map((item) => item.sortOrder)).toEqual([100, 200, 300, 400]);
    expect(roots.slice(1, 3).map((item) => item.version)).toEqual([2, 2]);

    const reopened = await items.getItem(actors.mira, project.id, one.id);
    expect(reopened).toMatchObject({
      id: one.id,
      key: one.key,
      parentId: null,
      archivedAt: null,
    });
    expect(
      await items.searchByKey(actors.mira, project.id, one.key),
    ).toMatchObject({ id: one.id, key: one.key });
    expect(
      await items.getItem(actors.mira, project.id, nested.id),
    ).toMatchObject({ id: nested.id, key: nested.key, parentId: one.id });

    const visible = await items.getSubtree(actors.mira, {
      projectId: project.id,
      depth: 3,
      limit: 50,
    });
    expect(visible.items.map((item) => item.id)).not.toContain(group.id);
    expect(visible.items.map((item) => item.id)).toContain(nested.id);
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "create_item" },
      }),
    ).toBe(6);
    const entries = await db.archiveBatchItem.findMany({
      where: { batchId: result.batchId },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      itemId: group.id,
      wasArchived: false,
      originalParentId: null,
    });
  });

  it("rejects empty, stale, and unauthorized promotions before allowing a scoped agent", async () => {
    const group = await create("Group");
    await expect(promote(group.id, 1)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "EMPTY_GROUP" },
    });
    const child = await create("Child", group.id);
    for (const [principalId, role, scopes] of [
      [principals.viewer, "viewer", ["work:read"]],
      [principals.planner, "agent", ["work:read", "work:write"]],
    ] as const) {
      await projects.addMember(actors.mira, project.id, {
        principalId,
        role,
        scopes,
      });
    }
    const before = await topologySnapshot();
    await expect(promote(group.id, 99)).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { currentVersion: 1 },
    });
    await expect(
      promote(group.id, 1, randomUUID(), actors.viewer),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      promote(group.id, 1, randomUUID(), actors.planner),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await topologySnapshot()).toEqual(before);

    await projects.addMember(actors.mira, project.id, {
      principalId: principals.planner,
      role: "agent",
      scopes: ["work:read", "work:write", "work:restructure"],
    });
    const restructureAgent: Actor = {
      ...actors.planner,
      scopes: ["work:read", "work:write", "work:restructure"],
    };
    const result = await promote(group.id, 1, randomUUID(), restructureAgent);
    expect(result.promotedItemIds).toEqual([child.id]);
    expect(
      await db.auditEvent.findFirstOrThrow({
        where: { projectId: project.id, operation: "promote_children" },
      }),
    ).toMatchObject({ actorId: principals.planner, itemId: group.id });
  });

  it("replays promotion once and restores only the empty group without reclaiming children", async () => {
    const container = await create("Container");
    const group = await create("Group", container.id);
    const one = await create("One", group.id);
    const two = await create("Two", group.id);
    const key = randomUUID();
    const result = await promote(group.id, 1, key);
    expect(await promote(group.id, 1, key)).toEqual(result);
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "promote_children" },
      }),
    ).toBe(1);

    const restoreKey = randomUUID();
    const restored = await restore(result.batchId, undefined, restoreKey);
    expect(restored.data).toMatchObject({
      id: group.id,
      key: group.key,
      parentId: container.id,
      version: 3,
      archivedAt: null,
      hasChildren: false,
    });
    expect(restored.restoredItemIds).toEqual([group.id]);
    expect(await restore(result.batchId, undefined, restoreKey)).toEqual(
      restored,
    );
    expect(
      (await orderedChildren(container.id)).map((item) => item.id),
    ).toEqual([one.id, two.id, group.id]);
    expect(
      (await items.getItem(actors.mira, project.id, one.id)).parentId,
    ).toBe(container.id);
    expect(
      (await items.getItem(actors.mira, project.id, two.id)).parentId,
    ).toBe(container.id);
    await expect(restore(result.batchId)).rejects.toMatchObject({
      code: "ARCHIVE_STATE_CONFLICT",
    });
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "restore_items" },
      }),
    ).toBe(1);
  });

  it("previews and restores only the batch's newly archived records", async () => {
    const root = await create("Root");
    const active = await create("Active child", root.id);
    const old = await create("Previously archived", root.id);
    const oldNested = await create("Previously archived nested", old.id);
    const oldBatch = await archive(old.id, 1);

    const preview = await items.previewArchive(actors.mira, {
      projectId: project.id,
      itemId: root.id,
    });
    expect(preview).toMatchObject({
      itemId: root.id,
      expectedVersion: 1,
      counts: {
        activeItems: 2,
        previouslyArchivedItems: 2,
        totalItems: 4,
        activeAssignments: 0,
        activeLeases: 0,
        pendingReviews: 0,
        externalBlockingEdges: 0,
      },
      boundaryEdges: [],
      canArchive: true,
    });
    const batch = await archive(root.id, preview.expectedVersion);
    expect(new Set(batch.archivedItemIds)).toEqual(
      new Set([root.id, active.id]),
    );
    expect(
      (await items.getSubtree(actors.mira, { projectId: project.id })).items,
    ).toEqual([]);
    expect(
      (await items.getItem(actors.mira, project.id, root.id)).archivedAt,
    ).not.toBeNull();
    expect(
      (await items.searchByKey(actors.mira, project.id, root.key)).archivedAt,
    ).not.toBeNull();

    await restore(batch.batchId);
    expect(
      await db.workItem.findMany({
        where: { projectId: project.id, archivedAt: null },
        orderBy: { number: "asc" },
      }),
    ).toMatchObject([
      { id: root.id, parentId: null },
      { id: active.id, parentId: root.id },
    ]);
    expect(
      (
        await db.workItem.findUniqueOrThrow({ where: { id: old.id } })
      ).archivedAt?.toISOString(),
    ).toBe(oldBatch.data.archivedAt);
    expect(
      (await db.workItem.findUniqueOrThrow({ where: { id: oldNested.id } }))
        .archivedAt,
    ).not.toBeNull();

    await restore(oldBatch.batchId);
    expect(
      await db.workItem.findMany({
        where: { projectId: project.id, archivedAt: null },
        orderBy: { number: "asc" },
      }),
    ).toMatchObject([
      { id: root.id },
      { id: active.id },
      { id: old.id, parentId: root.id },
      { id: oldNested.id, parentId: old.id },
    ]);
  });

  it("requires an explicit root or live destination when the original parent is archived", async () => {
    const container = await create("Container");
    const group = await create("Group", container.id);
    const leaf = await create("Leaf", group.id);
    const groupBatch = await archive(group.id, 1);
    const containerBatch = await archive(container.id, 1);
    const before = await topologySnapshot();

    await expect(restore(groupBatch.batchId)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: {
        reasonCode: "RESTORE_DESTINATION_REQUIRED",
        originalParentId: container.id,
      },
    });
    expect(await topologySnapshot()).toEqual(before);

    const restored = await restore(groupBatch.batchId, null);
    expect(restored.data).toMatchObject({
      id: group.id,
      parentId: null,
      archivedAt: null,
    });
    expect(
      await db.workItem.findUniqueOrThrow({ where: { id: leaf.id } }),
    ).toMatchObject({ parentId: group.id, archivedAt: null });
    expect(
      (await db.workItem.findUniqueOrThrow({ where: { id: container.id } }))
        .archivedAt,
    ).not.toBeNull();
    expect(
      await db.archiveBatch.findUniqueOrThrow({
        where: { id: containerBatch.batchId },
      }),
    ).toMatchObject({ restoredAt: null });
  });

  it("rejects stale and foreign archive changes atomically and replays one receipt", async () => {
    const root = await create("Root");
    await create("Child", root.id);
    const before = await topologySnapshot();
    await expect(archive(root.id, 99)).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { currentVersion: 1 },
    });
    expect(await topologySnapshot()).toEqual(before);

    const key = randomUUID();
    const result = await archive(root.id, 1, key);
    expect(await archive(root.id, 1, key)).toEqual(result);
    await expect(
      archive(root.id, 1, key, actors.mira, "Different payload"),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "archive_items" },
      }),
    ).toBe(1);

    const foreignProject = await projects.createProject(
      actors.ownerB,
      workspaceB,
      {
        name: "Foreign restore destination",
        key: `F${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      },
    );
    const foreign = await create(
      "Foreign destination",
      null,
      actors.ownerB,
      foreignProject.data.id,
    );
    const archivedSnapshot = await topologySnapshot();
    await expect(restore(result.batchId, foreign.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await topologySnapshot()).toEqual(archivedSnapshot);
  });

  it("makes an archived project read-only and restores it without reviving item batches", async () => {
    const active = await create("Active");
    const archived = await create("Archived branch");
    const itemBatch = await archive(archived.id, 1);
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.viewer,
      role: "viewer",
      scopes: ["work:read"],
    });
    await expect(
      projects.archiveProject(actors.viewer, {
        projectId: project.id,
        reason: "Viewer cannot archive",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const archiveKey = randomUUID();
    const archivedProject = await projects.archiveProject(actors.mira, {
      projectId: project.id,
      reason: "Pause this project for the quarter",
      idempotencyKey: archiveKey,
    });
    expect(archivedProject.data.archivedAt).not.toBeNull();
    expect(archivedProject.data.permissions.canWrite).toBe(false);
    expect(
      await projects.archiveProject(actors.mira, {
        projectId: project.id,
        reason: "Pause this project for the quarter",
        idempotencyKey: archiveKey,
      }),
    ).toEqual(archivedProject);
    expect(
      (await projects.overview(actors.mira, project.id)).project,
    ).toMatchObject({ archivedAt: archivedProject.data.archivedAt });
    expect(
      (await projects.listProjects(actors.mira)).map((item) => item.id),
    ).not.toContain(project.id);
    expect(
      (await items.getItem(actors.mira, project.id, active.id)).archivedAt,
    ).toBeNull();
    await expect(create("Blocked create")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      items.updateItem(actors.mira, {
        projectId: project.id,
        itemId: active.id,
        title: "Blocked rename",
        expectedVersion: active.version,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(archive(active.id, 1)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    const restoreKey = randomUUID();
    const restoredProject = await projects.restoreProject(actors.mira, {
      projectId: project.id,
      reason: "Resume planning for the next quarter",
      idempotencyKey: restoreKey,
    });
    expect(restoredProject.data).toMatchObject({
      archivedAt: null,
      permissions: { canWrite: true },
    });
    expect(
      await projects.restoreProject(actors.mira, {
        projectId: project.id,
        reason: "Resume planning for the next quarter",
        idempotencyKey: restoreKey,
      }),
    ).toEqual(restoredProject);
    expect(
      (await db.workItem.findUniqueOrThrow({ where: { id: archived.id } }))
        .archivedAt,
    ).not.toBeNull();
    expect(
      await db.archiveBatch.findUniqueOrThrow({
        where: { id: itemBatch.batchId },
      }),
    ).toMatchObject({ restoredAt: null });
    expect(await create("Allowed after project restore")).toMatchObject({
      parentId: null,
      archivedAt: null,
    });
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "archive_project" },
      }),
    ).toBe(1);
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "restore_project" },
      }),
    ).toBe(1);
  });
});
