import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { WorkItemDto } from "@nodera/contracts";
import { createDatabase } from "@nodera/db";
import {
  CollaborationService,
  ProjectService,
  WorkItemService,
  WorkflowService,
  type Actor,
} from "@nodera/core";
import { actors, principals } from "../support/http.js";

const db = createDatabase();
const projects = new ProjectService(db);
const items = new WorkItemService(db);
const workflow = new WorkflowService(db);
const collaboration = new CollaborationService(db);
const workspaceId = "10000000-0000-4000-8000-000000000001";
const human = actors.mira;
const agent = actors.planner;
const key = () => "M" + randomUUID().slice(0, 8).toUpperCase();
let projectId: string;
let status: Record<string, string>;

beforeEach(async () => {
  projectId = (
    await projects.createProject(human, workspaceId, {
      name: "Tracker",
      key: key(),
    })
  ).data.id;
  await db.membership.createMany({
    data: [
      {
        workspaceId,
        projectId,
        principalId: agent.id,
        role: "agent",
        scopes: agent.scopes,
      },
      {
        workspaceId,
        projectId,
        principalId: principals.viewer,
        role: "viewer",
        scopes: [],
      },
    ],
  });
  const [definition] = await workflow.listWorkflows(human, projectId);
  status = Object.fromEntries(
    definition.statuses.map((s) => [s.category, s.id]),
  );
});
afterAll(async () => {
  await db.$disconnect();
});

const write = (item: WorkItemDto) => ({
  projectId,
  itemId: item.id,
  expectedVersion: item.version,
  idempotencyKey: randomUUID(),
});
async function create(title: string, parentId?: string) {
  return (
    await items.createItem(human, {
      projectId,
      title,
      parentId,
      idempotencyKey: randomUUID(),
    })
  ).data;
}
async function transition(
  item: WorkItemDto,
  category: string,
  actor: Actor = human,
) {
  return (
    await items.transitionItem(actor, {
      ...write(item),
      toStatusId: status[category],
    })
  ).data;
}

describe("MVP tracking", () => {
  it("commits ordered children atomically, validates dates, and replays batches and assignments", async () => {
    const root = await create("Root");
    const bulk = {
      projectId,
      idempotencyKey: randomUUID(),
      items: [
        { parentId: root.id, title: "Release" },
        {
          parentIndex: 0,
          title: "Deploy 100%",
          priority: "urgent",
          startDate: "2028-02-29",
          dueDate: "2028-02-29",
        },
        { parentIndex: 0, title: "Deploy docs", priority: "low" },
      ],
    };
    for (const bad of [
      { parentIndex: 4 },
      { startDate: "2029-02-29" },
      { startDate: "2030-01-02", dueDate: "2030-01-01" },
      { assigneeId: principals.ownerB },
    ]) {
      await expect(
        items.bulkCreateItems(agent, {
          ...bulk,
          items: [...bulk.items, { title: "Invalid", ...bad }],
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    // A bad field is discovered after the insert. Both project counters,
    // every sibling and the receipt must be rolled back together.
    await expect(
      items.bulkCreateItems(agent, {
        ...bulk,
        items: [
          ...bulk.items,
          {
            title: "Missing custom field",
            fields: { [randomUUID()]: "No definition" },
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await items.getOverview(human, { projectId })).toMatchObject({
      total: 1,
      leaves: 1,
    });
    const result = await items.bulkCreateItems(agent, bulk);
    expect(await items.bulkCreateItems(agent, bulk)).toEqual(result);
    await expect(
      items.bulkCreateItems(agent, {
        ...bulk,
        items: [{ title: "Different" }],
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    const [group, task, other] = result.data;
    expect(group).toMatchObject({ hasChildren: true, number: 2 });
    expect(task).toMatchObject({
      parentId: group.id,
      number: 3,
      priority: "urgent",
      dueDate: "2028-02-29",
    });
    expect(other).toMatchObject({ parentId: group.id, number: 4 });
    const assignment = { ...write(task), assigneeId: agent.id };
    const assigned = await items.assignItem(human, assignment);
    expect(await items.assignItem(human, assignment)).toEqual(assigned);
    expect(assigned.data.assignee?.id).toBe(agent.id);
    await expect(
      items.updateItem(agent, { ...write(task), priority: "high" }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
    await expect(
      items.updateItem(agent, {
        ...write(assigned.data),
        dueDate: "2028-02-28",
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const changed = (
      await items.updateItem(agent, {
        ...write(assigned.data),
        startDate: null,
        priority: "high",
      })
    ).data;
    expect(changed).toMatchObject({
      startDate: null,
      dueDate: "2028-02-29",
      priority: "high",
      title: task.title,
    });
    const tree = await items.getSubtree(human, { projectId, depth: 3 });
    expect(tree.items.map((i) => i.id)).toEqual([
      root.id,
      group.id,
      task.id,
      other.id,
    ]);
    expect(tree.items[2]).toMatchObject({
      assignee: { id: agent.id },
      priority: "high",
    });
    const search = await items.searchItems(agent, {
      projectId,
      query: "dEPloY",
      limit: 1,
    });
    expect(search).toMatchObject({
      total: 2,
      nextOffset: 1,
      items: [{ id: task.id }],
    });
    expect(
      (
        await items.searchItems(agent, {
          projectId,
          query: "Deploy",
          limit: 1,
          offset: search.nextOffset,
        })
      ).items[0].id,
    ).toBe(other.id);
    for (const filter of [
      { query: "%" },
      { query: task.key.toLowerCase() },
      { statusId: task.statusId, priority: "high", assigneeId: agent.id },
    ]) {
      expect(
        (await items.searchItems(human, { projectId, ...filter })).items,
      ).toEqual([changed]);
    }
    expect(
      (await items.searchItems(agent, { projectId, ready: true })).items.map(
        (i) => i.id,
      ),
    ).toEqual([task.id, other.id]);
    expect(
      (await items.searchItems(human, { projectId, ready: true })).items.map(
        (i) => i.id,
      ),
    ).toEqual([other.id]);
    await expect(items.claimWork(human, write(changed))).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("paginates a full batch in branch order and serializes opposing dependency writes", async () => {
    const root = await create("Rollout");
    const earlier = await create("First task", root.id);
    const entries = Array.from({ length: 100 }, (_, index) => ({
      title: "Task " + index,
      ...(index === 0 ? { parentId: root.id } : { parentIndex: 0 }),
      assigneeId: agent.id,
    }));
    const command = { projectId, items: entries, idempotencyKey: randomUUID() };
    await expect(
      items.bulkCreateItems(human, {
        ...command,
        items: [...entries, entries[0]],
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const result = await items.bulkCreateItems(human, command);
    const [group, first, second] = result.data;
    expect(result.data.length).toBe(100);
    expect(group).toMatchObject({
      parentId: root.id,
      hasChildren: true,
      number: 3,
    });
    expect(group.sortOrder).toBeGreaterThan(earlier.sortOrder);
    const racingLinks = await Promise.allSettled([
      items.addDependency(human, { ...write(first), predecessorId: second.id }),
      items.addDependency(agent, { ...write(second), predecessorId: first.id }),
    ]);
    expect(racingLinks.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(racingLinks.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "DEPENDENCY_CYCLE" },
    });
    const pageIds: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await items.getSubtree(agent, {
        projectId,
        depth: 3,
        limit: 17,
        cursor: cursor ?? undefined,
      });
      pageIds.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(pageIds).toEqual([
      root.id,
      earlier.id,
      ...result.data.map((item) => item.id),
    ]);
    expect(
      (await items.searchItems(agent, { projectId, ready: true })).total,
    ).toBe(99);
    const events = (await items.getChanges(agent, { projectId, limit: 200 }))
      .events;
    expect(
      events
        .filter((event) => event.correlationId === result.correlationId)
        .map((event) => event.itemId),
    ).toEqual(result.data.map((item) => item.id));
    expect(events.map((event) => event.sequence)).toEqual(
      events.map((_, index) => String(index + 1)),
    );
  });

  it("serializes competing claims, prevents takeover and fences expired submissions", async () => {
    const item = await create("Contended work");
    const actors = [agent, human];
    const commands = actors.map(() => write(item));
    const results = await Promise.allSettled(
      actors.map((actor, i) => items.claimWork(actor, commands[i])),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({
      reason: { code: "VERSION_CONFLICT" },
    });
    const winner = results.findIndex((r) => r.status === "fulfilled");
    const holder = actors[winner];
    const rival = actors[1 - winner];
    const claimed = await items.getItem(human, projectId, item.id);
    expect(claimed.claim?.actor.id).toBe(holder.id);
    expect((await items.claimWork(holder, commands[winner])).data).toEqual(
      claimed,
    );
    await expect(items.claimWork(rival, write(claimed))).rejects.toMatchObject({
      code: "CLAIM_CONFLICT",
    });
    await expect(
      items.updateItem(rival, { ...write(claimed), title: "Takeover" }),
    ).rejects.toMatchObject({ code: "CLAIM_CONFLICT" });
    await expect(transition(claimed, "active", rival)).rejects.toMatchObject({
      code: "CLAIM_CONFLICT",
    });
    await expect(create("Child", item.id)).rejects.toMatchObject({
      code: "CLAIM_CONFLICT",
    });
    const released = (await items.releaseClaim(holder, write(claimed))).data;
    const next = (
      await items.claimWork(agent, { ...write(released), leaseSeconds: 60 })
    ).data;
    await db.workItem.update({
      where: { id: item.id },
      data: { claimExpiresAt: new Date(0) },
    });
    expect((await items.getItem(human, projectId, item.id)).claim).toBeNull();
    await expect(
      items.reportResult(agent, { ...write(next), body: "Too late" }),
    ).rejects.toMatchObject({ code: "CLAIM_CONFLICT" });
    const adopted = (await items.claimWork(human, write(next))).data;
    expect(adopted.claim?.actor.id).toBe(human.id);
  });

  it("gates review on a claim-backed agent result, supports human acceptance and replays incremental history", async () => {
    const item = await create("Prepare release");
    const claimed = (await items.claimWork(agent, write(item))).data;
    const active = await transition(claimed, "active", agent);
    await collaboration.addComment(agent, {
      projectId,
      itemId: item.id,
      body: "Verifying",
      idempotencyKey: randomUUID(),
    });
    await expect(transition(active, "review", agent)).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
    });
    const command = { ...write(active), body: "First pass" };
    const reported = await items.reportResult(agent, command);
    expect(await items.reportResult(agent, command)).toEqual(reported);
    expect(reported.data).toMatchObject({
      claim: null,
      result: { actor: { id: agent.id }, body: command.body },
    });
    const review = await transition(reported.data, "review", agent);
    await expect(transition(review, "done", agent)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const revision = await transition(review, "active");
    expect(revision.result).toBeNull();
    await expect(transition(revision, "review", agent)).rejects.toMatchObject({
      code: "REVIEW_REQUIRED",
    });
    const reclaimed = (await items.claimWork(agent, write(revision))).data;
    const final = (
      await items.reportResult(agent, {
        ...write(reclaimed),
        body: "All checks pass",
      })
    ).data;
    const done = await transition(
      await transition(final, "review", agent),
      "done",
    );
    expect(done.statusCategory).toBe("done");
    expect((await items.getOverview(human, { projectId })).progress).toBe(100);
    const events = [];
    let after = "0";
    for (;;) {
      const page = await items.getChanges(agent, {
        projectId,
        after,
        limit: 3,
      });
      events.push(...page.events);
      after = page.nextSequence;
      if (!page.hasMore) break;
    }
    expect(events.map((e) => e.sequence)).toEqual(
      events.map((_, i) => String(i + 1)),
    );
    expect(events.filter((e) => e.operation === "report_result")).toMatchObject(
      [
        { actor: { id: agent.id }, data: { body: "First pass" } },
        { actor: { id: agent.id }, data: { body: "All checks pass" } },
      ],
    );
    expect(await items.getChanges(human, { projectId, after })).toEqual({
      events: [],
      nextSequence: after,
      hasMore: false,
    });
    expect(
      (await items.getSubtree(human, { projectId })).items[0].result,
    ).toEqual(done.result);
  });

  it("prevents dependency cycles and boundary archives, and recomputes blockers and leaf progress after completion", async () => {
    const parent = await create("Group");
    const a = await create("A", parent.id);
    const b = await create("B", parent.id);
    const c = await create("C", parent.id);
    const dated = (
      await items.updateItem(human, { ...write(a), dueDate: "2000-01-01" })
    ).data;
    const link = { ...write(b), predecessorId: a.id };
    const second = (await items.addDependency(agent, link)).data;
    expect((await items.addDependency(agent, link)).data).toEqual(second);
    const third = (
      await items.addDependency(human, { ...write(c), predecessorId: b.id })
    ).data;
    await expect(
      items.addDependency(human, { ...write(dated), predecessorId: c.id }),
    ).rejects.toMatchObject({ code: "DEPENDENCY_CYCLE" });
    await expect(items.claimWork(agent, write(second))).rejects.toMatchObject({
      code: "DEPENDENCY_BLOCKED",
    });
    await expect(transition(second, "active")).rejects.toMatchObject({
      code: "DEPENDENCY_BLOCKED",
    });
    await expect(create("Nested", c.id)).rejects.toMatchObject({
      code: "DEPENDENCY_BLOCKED",
    });
    expect(
      (await items.getTransitions(human, projectId, b.id)).transitions,
    ).toContainEqual(
      expect.objectContaining({
        reasonCode: "DEPENDENCY_BLOCKED",
        allowed: false,
      }),
    );
    expect(
      await items.previewArchive(human, { projectId, itemId: b.id }),
    ).toMatchObject({
      canArchive: false,
      counts: { externalBlockingEdges: 2 },
    });
    await expect(
      items.archiveItems(human, { ...write(second), reason: "Unsafe" }),
    ).rejects.toMatchObject({ code: "DEPENDENCY_BLOCKED" });
    expect(await items.getOverview(human, { projectId })).toMatchObject({
      total: 4,
      leaves: 3,
      done: 0,
      blocked: 2,
      overdue: 1,
    });
    expect(
      (await items.searchItems(human, { projectId, blocked: true })).items.map(
        (i) => i.id,
      ),
    ).toEqual([b.id, c.id]);
    const active = await transition(dated, "active");
    const reported = (
      await items.reportResult(human, { ...write(active), body: "Completed A" })
    ).data;
    const done = await transition(await transition(reported, "review"), "done");
    expect(await items.getOverview(human, { projectId })).toMatchObject({
      progress: 33,
      done: 1,
      blocked: 1,
      overdue: 0,
    });
    expect(await items.getItem(agent, projectId, b.id)).toMatchObject({
      blocked: false,
      predecessors: [{ key: a.key, statusCategory: "done" }],
    });
    const claimed = (await items.claimWork(agent, write(second))).data;
    await expect(transition(done, "todo")).rejects.toMatchObject({
      code: "DEPENDENCY_BLOCKED",
    });
    await transition(claimed, "active", agent);
    await expect(transition(done, "todo")).rejects.toMatchObject({
      code: "DEPENDENCY_BLOCKED",
    });
    const unlinked = (
      await items.removeDependency(human, {
        ...write(third),
        predecessorId: b.id,
      })
    ).data;
    expect(unlinked).toMatchObject({ blocked: false, predecessors: [] });
    const preview = await items.previewArchive(human, {
      projectId,
      itemId: parent.id,
    });
    expect(preview).toMatchObject({
      canArchive: true,
      counts: { externalBlockingEdges: 0, activeLeases: 1 },
    });
    const archived = await items.archiveItems(human, {
      ...write(parent),
      reason: "Complete",
    });
    expect((await items.getOverview(human, { projectId })).total).toBe(0);
    await items.restoreItems(human, {
      projectId,
      batchId: archived.batchId,
      reason: "Restore",
      idempotencyKey: randomUUID(),
    });
    expect((await items.getItem(human, projectId, b.id)).claim).toBeNull();
  });

  it("retains assignment through a project archive without reviving a live claim", async () => {
    const item = await create("Hold until next quarter");
    const assigned = (
      await items.assignItem(human, { ...write(item), assigneeId: agent.id })
    ).data;
    const claimed = (await items.claimWork(agent, write(assigned))).data;
    await projects.archiveProject(human, {
      projectId,
      reason: "Paused",
      idempotencyKey: randomUUID(),
    });
    await expect(
      items.reportResult(agent, { ...write(claimed), body: "Archived" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await projects.restoreProject(human, {
      projectId,
      reason: "Restart",
      idempotencyKey: randomUUID(),
    });
    expect(await items.getItem(human, projectId, item.id)).toMatchObject({
      assignee: { id: agent.id },
      claim: null,
      version: claimed.version + 1,
    });
    await expect(
      items.reportResult(agent, { ...write(claimed), body: "Old claim" }),
    ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  });

  it("checks tenant access before reads and replay, and removes stale responsibility on revocation", async () => {
    const item = await create("Private");
    const siblingProject = (
      await projects.createProject(human, workspaceId, {
        name: "Other",
        key: key(),
      })
    ).data;
    const outside = (
      await items.createItem(human, {
        projectId: siblingProject.id,
        title: "Other",
        idempotencyKey: randomUUID(),
      })
    ).data;
    await expect(
      items.addDependency(human, { ...write(item), predecessorId: outside.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      items.claimWork({ ...agent, scopes: ["work:read"] }, write(item)),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      items.assignItem(human, {
        ...write(item),
        assigneeId: principals.viewer,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const assigned = (
      await items.assignItem(human, { ...write(item), assigneeId: agent.id })
    ).data;
    const claim = write(assigned);
    await items.claimWork(agent, claim);
    await projects.removeMember(human, projectId, agent.id);
    expect(await items.getItem(human, projectId, item.id)).toMatchObject({
      claim: null,
      assignee: null,
      version: 4,
    });
    await expect(items.claimWork(agent, claim)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    for (const read of ["getChanges", "getOverview", "searchItems"] as const)
      await expect(items[read](agent, { projectId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
  });
});
