import { describe, expect, it } from "vitest";
import {
  addCommentSchema,
  archiveItemsSchema,
  createFieldSchema,
  createItemSchema,
  createWorkflowTransitionSchema,
  getSubtreeSchema,
  moderateCommentSchema,
  moveItemSchema,
  projectArchiveSchema,
  promoteChildrenSchema,
  restoreItemsSchema,
  transitionItemSchema,
  updateCommentSchema,
  updateItemSchema,
  updateWorkflowSchema,
} from "@nodera/contracts";

describe("M1 shared contracts", () => {
  it("normalizes a valid create command", () => {
    const result = createItemSchema.parse({
      projectId: "10000000-0000-4000-8000-000000000001",
      title: "  Publish app  ",
      parentId: null,
      idempotencyKey: "00000000-0000-4000-8000-000000000010",
    });
    expect(result.title).toBe("Publish app");
    expect(result.description).toBe("");
  });

  it("rejects an empty title and invalid UUID", () => {
    expect(
      createItemSchema.safeParse({
        projectId: "not-a-uuid",
        title: " ",
        idempotencyKey: "bad",
      }).success,
    ).toBe(false);
  });

  it("requires expectedVersion for a rename", () => {
    expect(
      updateItemSchema.safeParse({
        projectId: "x",
        itemId: "y",
        title: "Valid",
      }).success,
    ).toBe(false);
  });

  it("bounds subtree reads to five levels and 200 rows", () => {
    expect(
      getSubtreeSchema.safeParse({
        projectId: "10000000-0000-4000-8000-000000000001",
        depth: 6,
      }).success,
    ).toBe(false);
    expect(
      getSubtreeSchema.safeParse({
        projectId: "10000000-0000-4000-8000-000000000001",
        limit: 201,
      }).success,
    ).toBe(false);
    expect(
      getSubtreeSchema.parse({
        projectId: "10000000-0000-4000-8000-000000000001",
      }).depth,
    ).toBe(1);
  });
});

describe("M2.01 ordered move contract", () => {
  it("accepts a root move and defaults the sibling anchor to append", () => {
    const result = moveItemSchema.parse({
      projectId: "10000000-0000-4000-8000-000000000001",
      itemId: "10000000-0000-4000-8000-000000000002",
      parentId: null,
      expectedVersion: 1,
      idempotencyKey: "00000000-0000-4000-8000-000000000010",
    });
    expect(result.parentId).toBeNull();
    expect(result.beforeSiblingId).toBeNull();
  });

  it("requires a destination, valid anchor, and optimistic version", () => {
    const command = {
      projectId: "10000000-0000-4000-8000-000000000001",
      itemId: "10000000-0000-4000-8000-000000000002",
      beforeSiblingId: "not-a-uuid",
      expectedVersion: 0,
      idempotencyKey: "00000000-0000-4000-8000-000000000010",
    };
    expect(moveItemSchema.safeParse(command).success).toBe(false);
    expect(
      moveItemSchema.safeParse({
        ...command,
        parentId: null,
        beforeSiblingId: null,
        expectedVersion: 1,
      }).success,
    ).toBe(true);
  });
});

describe("M2.02 hierarchy and archive contracts", () => {
  const ids = {
    projectId: "10000000-0000-4000-8000-000000000001",
    itemId: "10000000-0000-4000-8000-000000000002",
    batchId: "10000000-0000-4000-8000-000000000003",
    idempotencyKey: "00000000-0000-4000-8000-000000000010",
  };

  it("accepts a promotion with an optimistic version and a default reason", () => {
    const result = promoteChildrenSchema.parse({
      projectId: ids.projectId,
      groupId: ids.itemId,
      expectedVersion: 1,
      idempotencyKey: ids.idempotencyKey,
    });
    expect(result.reason).toBe("Promote children");
    expect(
      promoteChildrenSchema.safeParse({
        ...ids,
        groupId: ids.itemId,
        expectedVersion: 0,
      }).success,
    ).toBe(false);
  });

  it("requires an archive version, reason, and idempotency key", () => {
    expect(
      archiveItemsSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        expectedVersion: 1,
        reason: " ",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      archiveItemsSchema.parse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        expectedVersion: 1,
        reason: " Archive this subtree ",
        idempotencyKey: ids.idempotencyKey,
      }).reason,
    ).toBe("Archive this subtree");
  });

  it("distinguishes an omitted restore destination from an explicit root", () => {
    const command = {
      projectId: ids.projectId,
      batchId: ids.batchId,
      reason: "Restore the group",
      idempotencyKey: ids.idempotencyKey,
    };
    expect(
      restoreItemsSchema.parse(command).destinationParentId,
    ).toBeUndefined();
    expect(
      restoreItemsSchema.parse({ ...command, destinationParentId: null })
        .destinationParentId,
    ).toBeNull();
  });

  it("requires a reason for project archive and restore commands", () => {
    expect(
      projectArchiveSchema.safeParse({
        projectId: ids.projectId,
        reason: "",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      projectArchiveSchema.parse({
        projectId: ids.projectId,
        reason: "Pause execution",
        idempotencyKey: ids.idempotencyKey,
      }).projectId,
    ).toBe(ids.projectId);
  });
});

describe("M2.03 workflow and transition contracts", () => {
  const ids = {
    projectId: "10000000-0000-4000-8000-000000000001",
    itemId: "10000000-0000-4000-8000-000000000002",
    workflowId: "10000000-0000-4000-8000-000000000003",
    fromStatusId: "10000000-0000-4000-8000-000000000004",
    toStatusId: "10000000-0000-4000-8000-000000000005",
    idempotencyKey: "00000000-0000-4000-8000-000000000010",
  };

  it("accepts explicit creation workflow and entry status without changing defaults", () => {
    const command = {
      projectId: ids.projectId,
      title: "Workflow-selected item",
      idempotencyKey: ids.idempotencyKey,
    };
    expect(createItemSchema.parse(command)).not.toHaveProperty("workflowId");
    expect(
      createItemSchema.parse({
        ...command,
        workflowId: ids.workflowId,
        statusId: ids.fromStatusId,
      }),
    ).toMatchObject({ workflowId: ids.workflowId, statusId: ids.fromStatusId });
  });

  it("rejects direct workflow fields and unknown fields on update_item", () => {
    expect(
      updateItemSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        title: "Direct status edit",
        statusId: ids.toStatusId,
        expectedVersion: 1,
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
  });

  it("requires one direct destination and optimistic version for a transition", () => {
    expect(
      transitionItemSchema.parse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        toStatusId: ids.toStatusId,
        expectedVersion: 2,
        idempotencyKey: ids.idempotencyKey,
      }).toStatusId,
    ).toBe(ids.toStatusId);
    expect(
      transitionItemSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        toStatusId: ids.toStatusId,
        expectedVersion: 0,
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
  });

  it("defaults an ordinary edge to all write roles and validates entries", () => {
    const edge = createWorkflowTransitionSchema.parse({
      projectId: ids.projectId,
      workflowId: ids.workflowId,
      fromStatusId: ids.fromStatusId,
      toStatusId: ids.toStatusId,
      idempotencyKey: ids.idempotencyKey,
    });
    expect(edge.action).toBeNull();
    expect(edge.allowedRoles).toEqual(["owner", "admin", "member", "agent"]);
    expect(
      updateWorkflowSchema.safeParse({
        projectId: ids.projectId,
        workflowId: ids.workflowId,
        entryTodoStatusId: "not-a-uuid",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
  });
});

describe("M2.04 typed custom field contracts", () => {
  const ids = {
    projectId: "10000000-0000-4000-8000-000000000001",
    itemId: "10000000-0000-4000-8000-000000000002",
    fieldId: "10000000-0000-4000-8000-000000000003",
    optionId: "10000000-0000-4000-8000-000000000004",
    idempotencyKey: "00000000-0000-4000-8000-000000000010",
  };

  it("accepts typed field values by stable UUID without changing legacy defaults", () => {
    const legacy = createItemSchema.parse({
      projectId: ids.projectId,
      title: "Legacy create",
      idempotencyKey: ids.idempotencyKey,
    });
    expect(legacy).not.toHaveProperty("fields");
    const updated = updateItemSchema.parse({
      projectId: ids.projectId,
      itemId: ids.itemId,
      title: "Typed update",
      fields: {
        [ids.fieldId]: ids.optionId,
      },
      expectedVersion: 3,
      idempotencyKey: ids.idempotencyKey,
    });
    expect(updated.fields).toEqual({ [ids.fieldId]: ids.optionId });
    expect(
      updateItemSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        title: "Invalid field ID",
        fields: { "not-a-uuid": true },
        expectedVersion: 3,
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
  });

  it("supports all six definition kinds and single-select option input", () => {
    for (const kind of [
      "text",
      "decimal",
      "date",
      "boolean",
      "member",
      "singleSelect",
    ] as const) {
      const result = createFieldSchema.parse({
        projectId: ids.projectId,
        name: `${kind} field`,
        kind,
        options: kind === "singleSelect" ? [{ label: "First option" }] : [],
        idempotencyKey: ids.idempotencyKey,
      });
      expect(result.kind).toBe(kind);
      expect(result.requiredOnTransition).toBe(false);
      expect(result.options).toHaveLength(kind === "singleSelect" ? 1 : 0);
    }
  });

  it("rejects unsupported kinds and unexpected definition properties", () => {
    expect(
      createFieldSchema.safeParse({
        projectId: ids.projectId,
        name: "Invalid kind",
        kind: "multiSelect",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      createFieldSchema.safeParse({
        projectId: ids.projectId,
        name: "Unexpected property",
        kind: "text",
        retiredAt: null,
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
  });
});

describe("M2.05 comment and description contracts", () => {
  const ids = {
    projectId: "10000000-0000-4000-8000-000000000001",
    itemId: "10000000-0000-4000-8000-000000000002",
    commentId: "10000000-0000-4000-8000-000000000003",
    memberId: "10000000-0000-4000-8000-000000000004",
    idempotencyKey: "00000000-0000-4000-8000-000000000010",
  };

  it("defaults a comment to a top-level append and normalizes mention IDs", () => {
    const topLevel = addCommentSchema.parse({
      projectId: ids.projectId,
      itemId: ids.itemId,
      body: "A **Markdown** comment",
      idempotencyKey: ids.idempotencyKey,
    });
    expect(topLevel.parentCommentId).toBeNull();
    expect(topLevel.mentions).toEqual([]);
    const reply = addCommentSchema.parse({
      projectId: ids.projectId,
      itemId: ids.itemId,
      parentCommentId: ids.commentId,
      body: "Reply",
      mentions: [ids.memberId, ids.memberId],
      idempotencyKey: ids.idempotencyKey,
    });
    expect(reply.parentCommentId).toBe(ids.commentId);
    expect(reply.mentions).toEqual([ids.memberId]);
  });

  it("rejects blank or oversized comments and does not couple appends to item versions", () => {
    expect(
      addCommentSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        body: "  ",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      addCommentSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        body: "x".repeat(65_537),
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      addCommentSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        body: "Independent append",
        expectedVersion: 1,
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
  });

  it("requires comment versions for edits and moderation plus an admin reason", () => {
    expect(
      updateCommentSchema.parse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        commentId: ids.commentId,
        body: "Revised",
        expectedVersion: 2,
        idempotencyKey: ids.idempotencyKey,
      }).expectedVersion,
    ).toBe(2);
    expect(
      updateCommentSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        commentId: ids.commentId,
        body: "Missing version",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      moderateCommentSchema.safeParse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        commentId: ids.commentId,
        expectedVersion: 2,
        reason: " ",
        idempotencyKey: ids.idempotencyKey,
      }).success,
    ).toBe(false);
    expect(
      moderateCommentSchema.parse({
        projectId: ids.projectId,
        itemId: ids.itemId,
        commentId: ids.commentId,
        expectedVersion: 2,
        reason: " Moderation reason ",
        idempotencyKey: ids.idempotencyKey,
      }).reason,
    ).toBe("Moderation reason");
  });

  it("accepts a bounded description on the existing versioned update command", () => {
    const result = updateItemSchema.parse({
      projectId: ids.projectId,
      itemId: ids.itemId,
      title: "Description edit",
      description: "A safe **Markdown** description",
      expectedVersion: 1,
      idempotencyKey: ids.idempotencyKey,
    });
    expect(result.description).toBe("A safe **Markdown** description");
    expect(
      updateItemSchema.safeParse({
        ...result,
        description: "x".repeat(65_537),
      }).success,
    ).toBe(false);
  });
});
