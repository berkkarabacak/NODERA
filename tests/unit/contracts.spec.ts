import { describe, expect, it } from "vitest";
import {
  createItemSchema,
  getSubtreeSchema,
  moveItemSchema,
  updateItemSchema,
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
