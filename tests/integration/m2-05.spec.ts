import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Actor } from "@nodera/core";
import {
  CollaborationService,
  ProjectService,
  WorkItemService,
} from "@nodera/core";
import { createDatabase } from "@nodera/db";
import { actors, principals } from "../support/http.js";

const db = createDatabase();
const projects = new ProjectService(db);
const items = new WorkItemService(db);
const collaboration = new CollaborationService(db);
const workspaceA = "10000000-0000-4000-8000-000000000001";
const outsider: Actor = {
  id: principals.outsider,
  kind: "human",
  displayName: "Outsider",
  scopes: [],
};
let project: { id: string; key: string };

beforeEach(async () => {
  const result = await projects.createProject(actors.mira, workspaceA, {
    name: "Comments and activity integration",
    key: `C${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
  });
  project = result.data;
});

afterAll(async () => {
  await db.$disconnect();
});

async function create(title: string, parentId: string | null = null) {
  const result = await items.createItem(actors.mira, {
    projectId: project.id,
    parentId,
    title,
    idempotencyKey: randomUUID(),
  });
  return result.data;
}

describe("M2.05 item details, comments and activity", () => {
  it("returns an ordered ancestor trail, editable description, owner and chronological mutations", async () => {
    const root = await create("Ancestor root");
    const middle = await create("Ancestor group", root.id);
    const leaf = await create("Deep linked leaf", middle.id);
    const updated = await items.updateItem(actors.mira, {
      projectId: project.id,
      itemId: leaf.id,
      title: leaf.title,
      description: "**Safely rendered** description",
      expectedVersion: leaf.version,
      idempotencyKey: randomUUID(),
    });
    expect(updated.data).toMatchObject({
      description: "**Safely rendered** description",
      version: 2,
      status: "To do",
      createdBy: { id: principals.mira, displayName: "Mira Chen" },
    });

    const detail = await collaboration.getCollaboration(
      actors.mira,
      project.id,
      leaf.id,
    );
    expect(detail.ancestors.map((ancestor) => ancestor.key)).toEqual([
      root.key,
      middle.key,
    ]);
    expect(detail.ancestors.map((ancestor) => ancestor.title)).toEqual([
      "Ancestor root",
      "Ancestor group",
    ]);
    expect(detail.members).toContainEqual({
      id: principals.mira,
      displayName: "Mira Chen",
      kind: "human",
    });
    expect(detail.activity.map((event) => event.operation)).toEqual([
      "create_item",
      "update_item",
    ]);
    expect(detail.activity[1].data).toMatchObject({
      description: { changed: true, beforeBytes: 0 },
    });
    expect(Number(detail.activity[0].sequence)).toBeLessThan(
      Number(detail.activity[1].sequence),
    );
  });

  it("replays a lost comment response, keeps replies and mentions through a move, and leaves item metadata versions independent", async () => {
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.viewer,
      role: "viewer",
      scopes: ["work:read"],
    });
    const root = await create("Original parent");
    const leaf = await create("Commented child", root.id);
    const command = {
      projectId: project.id,
      itemId: leaf.id,
      parentCommentId: null,
      body: "One **logical** comment",
      mentions: [principals.viewer],
      idempotencyKey: randomUUID(),
    };
    const created = await collaboration.addComment(actors.mira, command);
    const replayed = await collaboration.addComment(actors.mira, command);
    expect(replayed).toEqual(created);
    expect(created.data.mentions.map((member) => member.id)).toEqual([
      principals.viewer,
    ]);
    await expect(
      collaboration.addComment(actors.mira, {
        ...command,
        body: "Changed payload",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(
      await db.comment.count({
        where: { projectId: project.id, itemId: leaf.id },
      }),
    ).toBe(1);
    expect(
      await db.auditEvent.count({
        where: {
          projectId: project.id,
          itemId: leaf.id,
          operation: "add_comment",
        },
      }),
    ).toBe(1);
    expect(
      (await items.getItem(actors.mira, project.id, leaf.id)).version,
    ).toBe(1);

    const reply = await collaboration.addComment(actors.mira, {
      projectId: project.id,
      itemId: leaf.id,
      parentCommentId: created.data.id,
      body: "Reply on the same item",
      idempotencyKey: randomUUID(),
    });
    expect(reply.data.parentId).toBe(created.data.id);
    const moved = await items.moveItem(actors.mira, {
      projectId: project.id,
      itemId: leaf.id,
      parentId: null,
      beforeSiblingId: null,
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    expect(moved.data).toMatchObject({
      id: leaf.id,
      key: leaf.key,
      parentId: null,
    });
    const reopened = await collaboration.getCollaboration(
      actors.mira,
      project.id,
      leaf.id,
    );
    expect(reopened.comments.map((comment) => comment.id)).toEqual([
      created.data.id,
      reply.data.id,
    ]);
    expect(reopened.comments[0].body).toBe("One **logical** comment");
    expect(reopened.comments[1].parentId).toBe(created.data.id);
    expect(
      await db.commentRevision.count({
        where: {
          projectId: project.id,
          commentId: { in: [created.data.id, reply.data.id] },
        },
      }),
    ).toBe(2);
  });

  it("keeps immutable edit revisions, enforces edit-own, and retains an admin moderation tombstone", async () => {
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.viewer,
      role: "member",
      scopes: ["work:read"],
    });
    const item = await create("Moderated discussion");
    const original = await collaboration.addComment(actors.viewer, {
      projectId: project.id,
      itemId: item.id,
      body: "Before editing",
      idempotencyKey: randomUUID(),
    });
    await expect(
      collaboration.updateComment(actors.mira, {
        projectId: project.id,
        itemId: item.id,
        commentId: original.data.id,
        body: "Admin cannot rewrite another user's words",
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });

    const edit = {
      projectId: project.id,
      itemId: item.id,
      commentId: original.data.id,
      body: "After editing with a mention",
      mentions: [principals.mira],
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    };
    const edited = await collaboration.updateComment(actors.viewer, edit);
    expect(await collaboration.updateComment(actors.viewer, edit)).toEqual(
      edited,
    );
    expect(edited.data).toMatchObject({
      body: "After editing with a mention",
      version: 2,
      author: { id: principals.viewer },
    });
    expect(edited.data.editedAt).not.toBeNull();
    await expect(
      collaboration.updateComment(actors.viewer, {
        ...edit,
        body: "Stale overwrite",
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VERSION_CONFLICT",
      details: { currentVersion: 2 },
    });
    let revisions = await db.commentRevision.findMany({
      where: { projectId: project.id, commentId: original.data.id },
      orderBy: { version: "asc" },
    });
    expect(revisions.map((revision) => revision.body)).toEqual([
      "Before editing",
      "After editing with a mention",
    ]);

    const moderation = {
      projectId: project.id,
      itemId: item.id,
      commentId: original.data.id,
      expectedVersion: 2,
      reason: "Removed sensitive project information",
      idempotencyKey: randomUUID(),
    };
    const moderated = await collaboration.moderateComment(
      actors.mira,
      moderation,
    );
    expect(
      await collaboration.moderateComment(actors.mira, moderation),
    ).toEqual(moderated);
    expect(moderated.data).toMatchObject({
      body: null,
      version: 3,
      removedBy: { id: principals.mira, displayName: "Mira Chen" },
      removalReason: "Removed sensitive project information",
    });
    revisions = await db.commentRevision.findMany({
      where: { projectId: project.id, commentId: original.data.id },
      orderBy: { version: "asc" },
    });
    expect(revisions).toHaveLength(3);
    expect(revisions.slice(0, 2).map((revision) => revision.body)).toEqual([
      "Before editing",
      "After editing with a mention",
    ]);
    expect(revisions[2].body).toBe("");
    const activity = await collaboration.getActivity(
      actors.mira,
      project.id,
      item.id,
    );
    expect(activity.activity.map((event) => event.operation)).toEqual([
      "create_item",
      "add_comment",
      "update_comment",
      "moderate_comment",
    ]);
    expect(JSON.stringify(activity)).not.toContain("Before editing");
    expect(JSON.stringify(activity)).not.toContain(
      "After editing with a mention",
    );
  });

  it("enforces read-only behavior and conceals private items, discussions and activity across projects", async () => {
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.viewer,
      role: "viewer",
      scopes: ["work:read"],
    });
    const item = await create("Private project item");
    await collaboration.addComment(actors.mira, {
      projectId: project.id,
      itemId: item.id,
      body: "Project-visible discussion",
      idempotencyKey: randomUUID(),
    });
    expect(
      (await collaboration.getCollaboration(actors.viewer, project.id, item.id))
        .comments,
    ).toHaveLength(1);
    await expect(
      collaboration.addComment(actors.viewer, {
        projectId: project.id,
        itemId: item.id,
        body: "Read-only denial",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });
    for (const actor of [outsider, actors.ownerB]) {
      await expect(
        items.getItem(actor, project.id, item.id),
      ).rejects.toMatchObject({
        code: "NOT_FOUND",
        status: 404,
      });
      await expect(
        collaboration.getCollaboration(actor, project.id, item.id),
      ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
      await expect(
        collaboration.getActivity(actor, project.id, item.id),
      ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    }
  });

  it("rejects foreign replies and non-member mentions without a partial comment or event", async () => {
    const item = await create("Atomic comment target");
    const otherProject = await projects.createProject(actors.mira, workspaceA, {
      name: "Foreign discussion scope",
      key: `C${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    });
    const foreignItemResult = await items.createItem(actors.mira, {
      projectId: otherProject.data.id,
      title: "Foreign item",
      idempotencyKey: randomUUID(),
    });
    const foreign = await collaboration.addComment(actors.mira, {
      projectId: otherProject.data.id,
      itemId: foreignItemResult.data.id,
      body: "Foreign parent comment",
      idempotencyKey: randomUUID(),
    });
    await expect(
      collaboration.addComment(actors.mira, {
        projectId: project.id,
        itemId: item.id,
        parentCommentId: foreign.data.id,
        body: "Must not attach across items",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    await expect(
      collaboration.addComment(actors.mira, {
        projectId: project.id,
        itemId: item.id,
        body: "Must not mention an outsider",
        mentions: [principals.outsider],
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "INVALID_COMMENT_MENTION" },
    });
    expect(
      await db.comment.count({
        where: { projectId: project.id, itemId: item.id },
      }),
    ).toBe(0);
    expect(
      await db.auditEvent.count({
        where: {
          projectId: project.id,
          itemId: item.id,
          operation: "add_comment",
        },
      }),
    ).toBe(0);
  });

  it("normalizes mention identity and lets an authorized scoped agent comment through the shared command", async () => {
    await projects.addMember(actors.mira, project.id, {
      principalId: principals.planner,
      role: "agent",
      scopes: ["work:read", "work:write"],
    });
    const item = await create("Agent discussion");
    const result = await collaboration.addComment(actors.planner, {
      projectId: project.id,
      itemId: item.id,
      body: "Authenticated agent update",
      mentions: [principals.mira, principals.mira],
      idempotencyKey: randomUUID(),
    });
    expect(result.data.author).toMatchObject({
      id: principals.planner,
      kind: "agent",
      displayName: "External planner",
    });
    expect(result.data.mentions.map((member) => member.id)).toEqual([
      principals.mira,
    ]);
    expect(
      await db.commentMention.count({
        where: { projectId: project.id, commentId: result.data.id },
      }),
    ).toBe(1);
  });
});
