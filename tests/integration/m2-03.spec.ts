import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "@nodera/db";
import {
  ProjectService,
  WorkItemService,
  WorkflowService,
  type Actor,
} from "@nodera/core";
import { actors, principals } from "../support/http.js";

const db = createDatabase();
const projects = new ProjectService(db);
const items = new WorkItemService(db);
const workflows = new WorkflowService(db);
const workspaceA = "10000000-0000-4000-8000-000000000001";
let project: { id: string; key: string };

async function create(
  title: string,
  options: {
    parentId?: string | null;
    actor?: Actor;
    workflowId?: string;
    statusId?: string;
  } = {},
) {
  const result = await items.createItem(options.actor ?? actors.mira, {
    projectId: project.id,
    parentId: options.parentId ?? null,
    title,
    ...(options.workflowId ? { workflowId: options.workflowId } : {}),
    ...(options.statusId ? { statusId: options.statusId } : {}),
    idempotencyKey: randomUUID(),
  });
  return result.data;
}

async function transition(
  itemId: string,
  toStatusId: string,
  expectedVersion: number,
  actor: Actor = actors.mira,
  idempotencyKey = randomUUID(),
) {
  return items.transitionItem(actor, {
    projectId: project.id,
    itemId,
    toStatusId,
    expectedVersion,
    idempotencyKey,
  });
}

async function defaultWorkflow() {
  const all = await workflows.listWorkflows(actors.mira, project.id);
  const workflow = all.find((candidate) => candidate.isDefault);
  if (!workflow) throw new Error("Missing default workflow");
  return workflow;
}

async function customWorkflow(name = "Custom delivery") {
  const created = await workflows.createWorkflow(actors.mira, {
    projectId: project.id,
    name,
    idempotencyKey: randomUUID(),
  });
  const statusIds: Record<string, string> = {};
  for (const [index, [statusName, category]] of (
    [
      ["Custom to do", "todo"],
      ["Custom active", "active"],
      ["Custom review", "review"],
      ["Custom done", "done"],
    ] as const
  ).entries()) {
    const status = await workflows.createStatus(actors.mira, {
      projectId: project.id,
      workflowId: created.data.id,
      name: statusName,
      category,
      position: index,
      idempotencyKey: randomUUID(),
    });
    statusIds[category] = status.data.id;
  }
  await workflows.updateWorkflow(actors.mira, {
    projectId: project.id,
    workflowId: created.data.id,
    entryTodoStatusId: statusIds.todo,
    entryActiveStatusId: statusIds.active,
    entryReviewStatusId: statusIds.review,
    entryDoneStatusId: statusIds.done,
    idempotencyKey: randomUUID(),
  });
  return { id: created.data.id, statusIds };
}

async function addSystemEdges(
  workflowId: string,
  statusIds: Record<string, string>,
) {
  for (const [from, to, action] of [
    ["todo", "active", "start"],
    ["active", "review", "submit"],
    ["review", "active", "requestChanges"],
    ["review", "done", "accept"],
    ["done", "todo", "reopen"],
  ] as const) {
    await workflows.createTransition(actors.mira, {
      projectId: project.id,
      workflowId,
      fromStatusId: statusIds[from],
      toStatusId: statusIds[to],
      action,
      idempotencyKey: randomUUID(),
    });
  }
}

async function itemSnapshot(itemId: string) {
  const item = await db.workItem.findUniqueOrThrow({ where: { id: itemId } });
  const eventCount = await db.auditEvent.count({
    where: { projectId: project.id, itemId, operation: "transition_item" },
  });
  return {
    workflowId: item.workflowId,
    statusId: item.statusId,
    version: item.version,
    updatedAt: item.updatedAt,
    eventCount,
  };
}

beforeEach(async () => {
  const result = await projects.createProject(actors.mira, workspaceA, {
    name: "Workflow integration",
    key: `W${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
  });
  project = result.data;
});

afterAll(async () => {
  await db.$disconnect();
});

describe("M2.03 workflow definitions and transitions", () => {
  it("seeds entries and actions, and preserves an explicitly selected workflow on move", async () => {
    const seeded = await defaultWorkflow();
    expect(seeded.statuses).toHaveLength(4);
    expect(seeded.transitions.map((edge) => edge.action).sort()).toEqual([
      "accept",
      "reopen",
      "requestChanges",
      "start",
      "submit",
    ]);
    expect(seeded.entryTodoStatusId).toBe(
      seeded.statuses.find((status) => status.category === "todo")?.id,
    );

    const custom = await customWorkflow();
    const parent = await create("Default parent");
    const selected = await create("Explicit custom workflow", {
      workflowId: custom.id,
      statusId: custom.statusIds.todo,
    });
    expect(selected).toMatchObject({
      workflowId: custom.id,
      statusId: custom.statusIds.todo,
      status: "Custom to do",
    });
    const moved = await items.moveItem(actors.mira, {
      projectId: project.id,
      itemId: selected.id,
      parentId: parent.id,
      beforeSiblingId: null,
      expectedVersion: selected.version,
      idempotencyKey: randomUUID(),
    });
    expect(moved.data).toMatchObject({
      parentId: parent.id,
      workflowId: custom.id,
      statusId: custom.statusIds.todo,
    });
    await expect(
      create("Wrong initial category", {
        workflowId: custom.id,
        statusId: custom.statusIds.active,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "INVALID_ENTRY_STATUS" },
    });
  });

  it("rejects direct status and workflow edits without changing history", async () => {
    const item = await create("No direct status edit");
    const before = await itemSnapshot(item.id);
    for (const field of ["statusId", "workflowId"]) {
      await expect(
        items.updateItem(actors.mira, {
          projectId: project.id,
          itemId: item.id,
          title: item.title,
          [field]: item.statusId,
          expectedVersion: item.version,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reasonCode: "STATUS_EDIT_REQUIRES_TRANSITION" },
      });
    }
    expect(await itemSnapshot(item.id)).toEqual(before);
  });

  it("commits permitted direct edges once and stores before and after labels", async () => {
    const workflow = await defaultWorkflow();
    const status = (category: string) =>
      workflow.statuses.find((candidate) => candidate.category === category)!;
    await workflows.createTransition(actors.mira, {
      projectId: project.id,
      workflowId: workflow.id,
      fromStatusId: status("active").id,
      toStatusId: status("done").id,
      action: null,
      idempotencyKey: randomUUID(),
    });
    const item = await create("Direct completion");
    const key = randomUUID();
    const started = await transition(
      item.id,
      status("active").id,
      1,
      actors.mira,
      key,
    );
    expect(started.data).toMatchObject({ status: "In progress", version: 2 });
    expect(
      await transition(item.id, status("active").id, 1, actors.mira, key),
    ).toEqual(started);
    await expect(
      transition(item.id, status("review").id, 1, actors.mira, key),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    const completed = await transition(item.id, status("done").id, 2);
    expect(completed.data).toMatchObject({ status: "Done", version: 3 });
    const reopened = await transition(item.id, status("todo").id, 3);
    expect(reopened.data).toMatchObject({ status: "To do", version: 4 });
    const events = await db.auditEvent.findMany({
      where: {
        projectId: project.id,
        itemId: item.id,
        operation: "transition_item",
      },
      orderBy: { sequence: "asc" },
    });
    expect(events).toHaveLength(3);
    expect(events[0].data).toMatchObject({
      action: "start",
      before: { statusId: status("todo").id, status: "To do", version: 1 },
      after: {
        statusId: status("active").id,
        status: "In progress",
        version: 2,
      },
      workflow: { id: workflow.id, name: "Default workflow" },
    });
    expect(events[2].data).toMatchObject({
      action: "reopen",
      before: { status: "Done" },
      after: { status: "To do" },
    });
  });

  it("rejects forbidden jumps, stale versions, and review gates atomically", async () => {
    const workflow = await defaultWorkflow();
    const status = (category: string) =>
      workflow.statuses.find((candidate) => candidate.category === category)!;
    const item = await create("Reject invalid transitions");
    await transition(item.id, status("active").id, 1);
    const before = await itemSnapshot(item.id);

    await expect(
      transition(item.id, status("done").id, 2),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "TRANSITION_NOT_ALLOWED" },
    });
    await expect(
      transition(item.id, status("review").id, 2),
    ).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
      status: 409,
      details: { reasonCode: "REVIEW_REQUIRED" },
    });
    await expect(
      transition(item.id, status("active").id, 1),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { currentVersion: 2, currentStatus: "In progress" },
    });
    expect(await itemSnapshot(item.id)).toEqual(before);

    const choices = await items.getTransitions(
      actors.mira,
      project.id,
      item.id,
    );
    expect(choices.transitions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: expect.objectContaining({ id: status("done").id }),
          allowed: false,
          reasonCode: "TRANSITION_NOT_ALLOWED",
        }),
        expect.objectContaining({
          status: expect.objectContaining({ id: status("review").id }),
          allowed: false,
          reasonCode: "REVIEW_REQUIRED",
        }),
      ]),
    );
  });

  it("enforces role rules and agent scope intersections inside the command", async () => {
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
    const workflow = await defaultWorkflow();
    const active = workflow.statuses.find(
      (status) => status.category === "active",
    )!;
    const todo = workflow.statuses.find(
      (status) => status.category === "todo",
    )!;
    const waiting = await workflows.createStatus(actors.mira, {
      projectId: project.id,
      workflowId: workflow.id,
      name: "Waiting",
      category: "active",
      position: 100,
      idempotencyKey: randomUUID(),
    });
    await workflows.createTransition(actors.mira, {
      projectId: project.id,
      workflowId: workflow.id,
      fromStatusId: active.id,
      toStatusId: waiting.data.id,
      allowedRoles: ["owner", "admin"],
      idempotencyKey: randomUUID(),
    });

    const agentItem = await create("Agent start", { actor: actors.planner });
    await transition(agentItem.id, active.id, 1, actors.planner);
    const before = await itemSnapshot(agentItem.id);
    await expect(
      transition(agentItem.id, waiting.data.id, 2, actors.planner),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      details: { reasonCode: "FORBIDDEN" },
    });
    expect(await itemSnapshot(agentItem.id)).toEqual(before);
    expect(
      (await transition(agentItem.id, waiting.data.id, 2)).data.status,
    ).toBe("Waiting");

    const viewerItem = await create("Viewer denial");
    await expect(
      transition(viewerItem.id, active.id, 1, actors.viewer),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.planner,
      role: "agent",
      scopes: ["work:read"],
    });
    await expect(
      transition(viewerItem.id, active.id, 1, actors.planner),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await itemSnapshot(viewerItem.id)).statusId).toBe(todo.id);
  });

  it("rejects incomplete executable workflows atomically, then activates a valid graph", async () => {
    const custom = await customWorkflow("Execution candidate");
    const before = await db.workflow.findUniqueOrThrow({
      where: { id: custom.id },
    });
    const eventCount = await db.auditEvent.count({
      where: { projectId: project.id },
    });
    await expect(
      workflows.updateWorkflow(actors.mira, {
        projectId: project.id,
        workflowId: custom.id,
        executionEnabled: true,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "WORKFLOW_NOT_EXECUTABLE" },
    });
    expect(
      await db.workflow.findUniqueOrThrow({ where: { id: custom.id } }),
    ).toEqual(before);
    expect(
      await db.auditEvent.count({ where: { projectId: project.id } }),
    ).toBe(eventCount);

    await addSystemEdges(custom.id, custom.statusIds);
    const activated = await workflows.updateWorkflow(actors.mira, {
      projectId: project.id,
      workflowId: custom.id,
      executionEnabled: true,
      idempotencyKey: randomUUID(),
    });
    expect(activated.data.executionEnabled).toBe(true);
    expect(
      (await db.workflow.findUniqueOrThrow({ where: { id: custom.id } }))
        .executionEnabled,
    ).toBe(true);
  });

  it("keeps workflow administration tenant-safe and rejects cross-workflow edges", async () => {
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.viewer,
      role: "viewer",
      scopes: ["work:read"],
    });
    await expect(
      workflows.createWorkflow(actors.viewer, {
        projectId: project.id,
        name: "Viewer workflow",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const custom = await customWorkflow("Isolated custom workflow");
    const seeded = await defaultWorkflow();
    const before = await db.transition.count({
      where: { workflowId: seeded.id },
    });
    await expect(
      workflows.createTransition(actors.mira, {
        projectId: project.id,
        workflowId: seeded.id,
        fromStatusId: seeded.entryTodoStatusId,
        toStatusId: custom.statusIds.active,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "WORKFLOW_STATUS_MISMATCH" },
    });
    expect(
      await db.transition.count({ where: { workflowId: seeded.id } }),
    ).toBe(before);
  });
});
