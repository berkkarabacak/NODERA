import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@nodera/db";
import { DomainError, ProjectService, WorkItemService } from "@nodera/core";
import { actors } from "../support/http.js";

const db = createDatabase();
const projects = new ProjectService(db);
const items = new WorkItemService(db);
const workspaceA = "10000000-0000-4000-8000-000000000001";
const workspaceB = "10000000-0000-4000-8000-000000000002";
let project: { id: string; key: string };

async function create(title: string, parentId: string | null = null) {
  const result = await items.createItem(actors.mira, {
    projectId: project.id,
    parentId,
    title,
    idempotencyKey: randomUUID(),
  });
  return result.data;
}

async function move(
  itemId: string,
  parentId: string | null,
  expectedVersion: number,
  beforeSiblingId: string | null = null,
  idempotencyKey = randomUUID(),
) {
  return items.moveItem(actors.mira, {
    projectId: project.id,
    itemId,
    parentId,
    beforeSiblingId,
    expectedVersion,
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
      updatedAt: true,
    },
  });
}

beforeEach(async () => {
  const result = await projects.createProject(actors.mira, workspaceA, {
    name: "Ordered move integration",
    key: `M${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
  });
  project = result.data;
});

afterAll(async () => {
  await db.$disconnect();
});

describe("M2.01 ordered subtree moves", () => {
  it("moves a branch under an item and back to root without changing identities", async () => {
    const branch = await create("Branch");
    const leaf = await create("Leaf", branch.id);
    const destination = await create("Destination");

    const beneath = await move(branch.id, destination.id, branch.version);
    expect(beneath.data.id).toBe(branch.id);
    expect(beneath.data.key).toBe(branch.key);
    expect(beneath.data.parentId).toBe(destination.id);
    expect(beneath.data.version).toBe(2);
    expect(beneath.affectedParents?.map((item) => item.id)).toEqual([
      destination.id,
    ]);

    const atRoot = await move(
      branch.id,
      null,
      beneath.data.version,
      destination.id,
    );
    expect(atRoot.data.parentId).toBeNull();
    expect(atRoot.data.version).toBe(3);
    expect(atRoot.affectedParents?.map((item) => item.id)).toEqual([
      destination.id,
    ]);
    expect(atRoot.affectedParents?.[0].hasChildren).toBe(false);
    expect((await orderedChildren(null)).map((item) => item.id)).toEqual([
      branch.id,
      destination.id,
    ]);

    const persistedLeaf = await items.getItem(actors.mira, project.id, leaf.id);
    expect(persistedLeaf.key).toBe(leaf.key);
    expect(persistedLeaf.parentId).toBe(branch.id);
    expect(persistedLeaf.createdBy.id).toBe(actors.mira.id);
  });

  it("reorders before a sibling, returns the affected parent, and replays once", async () => {
    const parent = await create("Parent");
    const first = await create("First", parent.id);
    const second = await create("Second", parent.id);
    const third = await create("Third", parent.id);
    const idempotencyKey = randomUUID();

    const result = await move(
      third.id,
      parent.id,
      third.version,
      first.id,
      idempotencyKey,
    );
    expect(result.affectedParents?.map((item) => item.id)).toEqual([parent.id]);
    const ordered = await orderedChildren(parent.id);
    expect(ordered.map((item) => item.id)).toEqual([
      third.id,
      first.id,
      second.id,
    ]);
    expect(ordered.map((item) => item.sortOrder)).toEqual([100, 200, 300]);

    const replay = await move(
      third.id,
      parent.id,
      third.version,
      first.id,
      idempotencyKey,
    );
    expect(replay).toEqual(result);
    await expect(
      move(third.id, parent.id, third.version, second.id, idempotencyKey),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "move_item" },
      }),
    ).toBe(1);
    expect((await orderedChildren(parent.id)).map((item) => item.id)).toEqual([
      third.id,
      first.id,
      second.id,
    ]);
  });

  it("rejects self and descendant destinations without changing display order", async () => {
    const parent = await create("Parent");
    const child = await create("Child", parent.id);
    await create("Sibling");
    const before = await topologySnapshot();

    await expect(move(parent.id, parent.id, 1)).rejects.toMatchObject({
      code: "TREE_CYCLE",
      status: 409,
    });
    await expect(move(parent.id, child.id, 1)).rejects.toMatchObject({
      code: "TREE_CYCLE",
      status: 409,
    });
    expect(await topologySnapshot()).toEqual(before);
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "move_item" },
      }),
    ).toBe(0);
  });

  it("rejects stale versions and misplaced anchors without a partial update", async () => {
    const first = await create("First");
    const second = await create("Second");
    const parent = await create("Parent");
    const nestedAnchor = await create("Nested anchor", parent.id);
    const before = await topologySnapshot();

    await expect(move(first.id, null, 99, second.id)).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { currentVersion: 1, currentParentId: null },
    });
    await expect(
      move(first.id, null, first.version, nestedAnchor.id),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED", status: 422 });
    expect(await topologySnapshot()).toEqual(before);
  });

  it("conceals a foreign destination and preserves the source project tree", async () => {
    const source = await create("Source");
    const foreignProject = await projects.createProject(
      actors.ownerB,
      workspaceB,
      {
        name: "Foreign move destination",
        key: `F${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
      },
    );
    const foreignItems = new WorkItemService(db);
    const foreignParent = await foreignItems.createItem(actors.ownerB, {
      projectId: foreignProject.data.id,
      parentId: null,
      title: "Foreign parent",
      idempotencyKey: randomUUID(),
    });
    const before = await topologySnapshot();

    await expect(
      move(source.id, foreignParent.data.id, source.version),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    expect(await topologySnapshot()).toEqual(before);
    expect(
      await db.workItem.findUnique({ where: { id: foreignParent.data.id } }),
    ).toMatchObject({ projectId: foreignProject.data.id, parentId: null });
  });

  it("serializes opposing moves from independent database clients", async () => {
    const leftDb = createDatabase();
    const rightDb = createDatabase();
    await Promise.all([leftDb.$connect(), rightDb.$connect()]);
    const left = new WorkItemService(leftDb);
    const right = new WorkItemService(rightDb);
    const pairs: Array<{ a: string; b: string }> = [];

    try {
      for (let index = 0; index < 6; index += 1) {
        const a = await create(`Race A${index}`);
        const b = await create(`Race B${index}`);
        pairs.push({ a: a.id, b: b.id });
      }
      // Exercise six independent two-command races, rather than turning this
      // domain regression into a twelve-transaction connection-pool stress test.
      for (const pair of pairs) {
        const outcomes = await Promise.allSettled([
          left.moveItem(actors.mira, {
            projectId: project.id,
            itemId: pair.a,
            parentId: pair.b,
            beforeSiblingId: null,
            expectedVersion: 1,
            idempotencyKey: randomUUID(),
          }),
          right.moveItem(actors.mira, {
            projectId: project.id,
            itemId: pair.b,
            parentId: pair.a,
            beforeSiblingId: null,
            expectedVersion: 1,
            idempotencyKey: randomUUID(),
          }),
        ]);
        expect(
          outcomes.filter((outcome) => outcome.status === "fulfilled"),
        ).toHaveLength(1);
        const rejected = outcomes.find(
          (outcome) => outcome.status === "rejected",
        ) as PromiseRejectedResult;
        expect(rejected.reason).toMatchObject({
          code: "TREE_CYCLE",
          status: 409,
        });
        expect(rejected.reason).toBeInstanceOf(DomainError);

        const [a, b] = await Promise.all([
          db.workItem.findUniqueOrThrow({ where: { id: pair.a } }),
          db.workItem.findUniqueOrThrow({ where: { id: pair.b } }),
        ]);
        expect(Number(a.parentId === b.id) + Number(b.parentId === a.id)).toBe(
          1,
        );
      }

      const records = await db.workItem.findMany({
        where: { projectId: project.id, archivedAt: null },
      });
      const byId = new Map(records.map((item) => [item.id, item]));
      for (const item of records) {
        const visited = new Set<string>();
        let current: (typeof records)[number] | undefined = item;
        while (current) {
          expect(visited.has(current.id)).toBe(false);
          visited.add(current.id);
          current = current.parentId ? byId.get(current.parentId) : undefined;
        }
      }
      expect(
        await db.auditEvent.count({
          where: { projectId: project.id, operation: "move_item" },
        }),
      ).toBe(pairs.length);
    } finally {
      await Promise.all([leftDb.$disconnect(), rightDb.$disconnect()]);
    }
  });
});
