import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type {
  FieldDefinitionDto,
  FieldKind,
  WorkItemDto,
} from "@nodera/contracts";
import { createDatabase } from "@nodera/db";
import {
  FieldService,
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
const fields = new FieldService(db);
const workspaceA = "10000000-0000-4000-8000-000000000001";
let project: { id: string; key: string };

async function makeField(
  name: string,
  kind: FieldKind,
  options: {
    requiredOnTransition?: boolean;
    options?: Array<{ id?: string; label: string }>;
  } = {},
): Promise<FieldDefinitionDto> {
  const result = await fields.createField(actors.mira, {
    projectId: project.id,
    name,
    kind,
    requiredOnTransition: options.requiredOnTransition ?? false,
    options:
      options.options ?? (kind === "singleSelect" ? [{ label: "One" }] : []),
    idempotencyKey: randomUUID(),
  });
  return result.data;
}

async function create(
  title: string,
  options: {
    parentId?: string | null;
    actor?: Actor;
    fields?: Record<string, unknown>;
  } = {},
): Promise<WorkItemDto> {
  const result = await items.createItem(options.actor ?? actors.mira, {
    projectId: project.id,
    parentId: options.parentId ?? null,
    title,
    ...(options.fields ? { fields: options.fields } : {}),
    idempotencyKey: randomUUID(),
  });
  return result.data;
}

function fieldValue(item: WorkItemDto, fieldId: string) {
  const field = item.fields?.find((candidate) => candidate.fieldId === fieldId);
  if (!field) throw new Error(`Missing field ${fieldId} on ${item.key}`);
  return field;
}

async function defaultWorkflow() {
  const all = await workflows.listWorkflows(actors.mira, project.id);
  const workflow = all.find((candidate) => candidate.isDefault);
  if (!workflow) throw new Error("Missing default workflow");
  return workflow;
}

beforeEach(async () => {
  const result = await projects.createProject(actors.mira, workspaceA, {
    name: "Typed field integration",
    key: `F${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
  });
  project = result.data;
});

afterAll(async () => {
  await db.$disconnect();
});

describe("M2.04 typed custom fields", () => {
  it("stores all six kinds at two depths and preserves values when depth changes", async () => {
    const text = await makeField("Delivery note", "text");
    const decimal = await makeField("Estimate", "decimal");
    const date = await makeField("Target date", "date");
    const boolean = await makeField("Customer visible", "boolean");
    const member = await makeField("Coordinator", "member");
    const select = await makeField("Severity", "singleSelect", {
      options: [{ label: "Low" }, { label: "High" }],
    });
    const rootValues = {
      [text.id]: "Root note",
      [decimal.id]: 12.75,
      [date.id]: "2027-03-05",
      [boolean.id]: false,
      [member.id]: principals.mira,
      [select.id]: select.options[0].id,
    };
    const root = await create("Root with typed values", { fields: rootValues });
    const child = await create("Child with typed values", {
      parentId: root.id,
      fields: {
        ...rootValues,
        [text.id]: "Child note",
        [decimal.id]: -0.25,
        [boolean.id]: true,
        [select.id]: select.options[1].id,
      },
    });

    expect(child.parentId).toBe(root.id);
    expect(fieldValue(root, text.id)).toMatchObject({
      name: "Delivery note",
      kind: "text",
      value: "Root note",
      displayValue: "Root note",
    });
    expect(fieldValue(root, decimal.id)).toMatchObject({
      kind: "decimal",
      value: 12.75,
      displayValue: "12.75",
    });
    expect(fieldValue(root, date.id)).toMatchObject({
      kind: "date",
      value: "2027-03-05",
    });
    expect(fieldValue(root, boolean.id)).toMatchObject({
      kind: "boolean",
      value: false,
      displayValue: "No",
    });
    expect(fieldValue(root, member.id)).toMatchObject({
      kind: "member",
      value: principals.mira,
      displayValue: "Mira Chen",
    });
    expect(fieldValue(root, select.id)).toMatchObject({
      kind: "singleSelect",
      value: select.options[0].id,
      displayValue: "Low",
    });
    expect(fieldValue(child, text.id).value).toBe("Child note");
    expect(fieldValue(child, decimal.id).value).toBe(-0.25);
    expect(fieldValue(child, boolean.id).value).toBe(true);
    expect(fieldValue(child, select.id)).toMatchObject({
      value: select.options[1].id,
      displayValue: "High",
    });
    expect(
      await db.workItemFieldValue.count({
        where: { projectId: project.id, itemId: { in: [root.id, child.id] } },
      }),
    ).toBe(12);
    const typedRows = await db.workItemFieldValue.findMany({
      where: { projectId: project.id, itemId: root.id },
    });
    expect(
      typedRows.find((row) => row.fieldId === decimal.id)?.numberValue,
    ).not.toBeNull();
    expect(
      typedRows.find((row) => row.fieldId === date.id)?.dateValue,
    ).not.toBeNull();
    expect(
      typedRows.find((row) => row.fieldId === boolean.id)?.booleanValue,
    ).toBe(false);

    const moved = await items.moveItem(actors.mira, {
      projectId: project.id,
      itemId: child.id,
      parentId: null,
      beforeSiblingId: null,
      expectedVersion: child.version,
      idempotencyKey: randomUUID(),
    });
    expect(moved.data.parentId).toBeNull();
    expect(fieldValue(moved.data, select.id).value).toBe(select.options[1].id);
    const reopened = await items.getItem(actors.mira, project.id, child.id);
    expect(fieldValue(reopened, decimal.id).value).toBe(-0.25);
    expect(fieldValue(reopened, member.id).displayValue).toBe("Mira Chen");
  });

  it("renames field and option labels without changing IDs or stored values", async () => {
    const select = await makeField("Severity", "singleSelect", {
      options: [{ label: "Low" }, { label: "High" }],
    });
    const item = await create("Stable option value", {
      fields: { [select.id]: select.options[0].id },
    });
    const optionId = select.options[0].id;
    const eventCount = await db.auditEvent.count({
      where: { projectId: project.id, itemId: item.id },
    });

    await expect(
      fields.updateField(actors.mira, {
        projectId: project.id,
        fieldId: select.id,
        name: "Must not save",
        options: [{ id: randomUUID(), label: "Unknown" }],
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "UNKNOWN_FIELD_OPTION" },
    });
    let catalog = await fields.listFields(actors.mira, project.id);
    expect(catalog.fields[0].name).toBe("Severity");

    const renamed = await fields.updateField(actors.mira, {
      projectId: project.id,
      fieldId: select.id,
      name: "Customer severity",
      options: [
        { id: optionId, label: "Critical" },
        { id: select.options[1].id, label: "Routine" },
      ],
      idempotencyKey: randomUUID(),
    });
    expect(renamed.data.id).toBe(select.id);
    expect(renamed.data.options.map((option) => option.id)).toEqual([
      optionId,
      select.options[1].id,
    ]);
    catalog = await fields.listFields(actors.mira, project.id);
    expect(catalog.fields[0].name).toBe("Customer severity");
    const reopened = await items.getItem(actors.mira, project.id, item.id);
    expect(reopened.version).toBe(item.version);
    expect(fieldValue(reopened, select.id)).toMatchObject({
      name: "Customer severity",
      value: optionId,
      displayValue: "Critical",
    });
    expect(
      await db.workItemFieldValue.count({
        where: { projectId: project.id, itemId: item.id, optionId },
      }),
    ).toBe(1);
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, itemId: item.id },
      }),
    ).toBe(eventCount);
  });

  it("rejects an unknown option and another project's definition without partial updates", async () => {
    const text = await makeField("Notes", "text");
    const select = await makeField("Severity", "singleSelect", {
      options: [{ label: "Low" }],
    });
    const item = await create("Atomic item", {
      fields: { [text.id]: "Before", [select.id]: select.options[0].id },
    });
    const other = await projects.createProject(actors.mira, workspaceA, {
      name: "Other field scope",
      key: `F${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    });
    const foreign = await fields.createField(actors.mira, {
      projectId: other.data.id,
      name: "Foreign field",
      kind: "text",
      idempotencyKey: randomUUID(),
    });

    await expect(
      items.updateItem(actors.mira, {
        projectId: project.id,
        itemId: item.id,
        title: "Must not rename",
        fields: { [text.id]: "After", [foreign.data.id]: "Foreign" },
        expectedVersion: item.version,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    let snapshot = await items.getItem(actors.mira, project.id, item.id);
    expect(snapshot.title).toBe("Atomic item");
    expect(snapshot.version).toBe(1);
    expect(fieldValue(snapshot, text.id).value).toBe("Before");

    await expect(
      items.updateItem(actors.mira, {
        projectId: project.id,
        itemId: item.id,
        title: "Must not rename",
        fields: { [text.id]: "After", [select.id]: randomUUID() },
        expectedVersion: item.version,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reasonCode: "UNKNOWN_FIELD_OPTION", fieldId: select.id },
    });
    snapshot = await items.getItem(actors.mira, project.id, item.id);
    expect(snapshot.title).toBe("Atomic item");
    expect(snapshot.version).toBe(1);
    expect(fieldValue(snapshot, text.id).value).toBe("Before");
    expect(fieldValue(snapshot, select.id).value).toBe(select.options[0].id);
    expect(
      await db.auditEvent.count({
        where: {
          projectId: project.id,
          itemId: item.id,
          operation: "update_item",
        },
      }),
    ).toBe(0);
  });

  it("validates every submitted type and requires an active workspace member", async () => {
    const text = await makeField("Text", "text");
    const decimal = await makeField("Decimal", "decimal");
    const date = await makeField("Date", "date");
    const boolean = await makeField("Boolean", "boolean");
    const member = await makeField("Member", "member");
    const item = await create("Strict values");
    const invalid = [
      [text.id, "x".repeat(4001)],
      [decimal.id, "12.5"],
      [date.id, "2027-02-30"],
      [boolean.id, "false"],
      [member.id, principals.ownerB],
      [member.id, principals.revoked],
    ] as const;
    for (const [fieldId, value] of invalid) {
      await expect(
        items.updateItem(actors.mira, {
          projectId: project.id,
          itemId: item.id,
          title: item.title,
          fields: { [fieldId]: value },
          expectedVersion: 1,
          idempotencyKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED", status: 422 });
    }
    const snapshot = await items.getItem(actors.mira, project.id, item.id);
    expect(snapshot.version).toBe(1);
    expect(snapshot.fields?.every((field) => field.value === null)).toBe(true);
    expect(
      await db.auditEvent.count({
        where: {
          projectId: project.id,
          itemId: item.id,
          operation: "update_item",
        },
      }),
    ).toBe(0);
  });

  it("blocks a required-field transition atomically and accepts an explicit false boolean", async () => {
    const requiredText = await makeField("Start evidence", "text", {
      requiredOnTransition: true,
    });
    const requiredBoolean = await makeField("Start acknowledged", "boolean", {
      requiredOnTransition: true,
    });
    const item = await create("Required fields");
    const workflow = await defaultWorkflow();
    const active = workflow.statuses.find(
      (status) => status.category === "active",
    );
    if (!active) throw new Error("Missing active entry");
    const choices = await items.getTransitions(
      actors.mira,
      project.id,
      item.id,
    );
    expect(
      choices.transitions.find((choice) => choice.status.id === active.id),
    ).toMatchObject({
      allowed: false,
      reasonCode: "REQUIRED_FIELD_MISSING",
    });
    await expect(
      items.transitionItem(actors.mira, {
        projectId: project.id,
        itemId: item.id,
        toStatusId: active.id,
        expectedVersion: 1,
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: {
        reasonCode: "REQUIRED_FIELD_MISSING",
        fields: [
          { fieldId: requiredText.id, name: "Start evidence" },
          { fieldId: requiredBoolean.id, name: "Start acknowledged" },
        ],
      },
    });
    let snapshot = await items.getItem(actors.mira, project.id, item.id);
    expect(snapshot).toMatchObject({ status: "To do", version: 1 });
    expect(
      await db.auditEvent.count({
        where: {
          projectId: project.id,
          itemId: item.id,
          operation: "transition_item",
        },
      }),
    ).toBe(0);

    const updated = await items.updateItem(actors.mira, {
      projectId: project.id,
      itemId: item.id,
      title: item.title,
      fields: { [requiredText.id]: "Ready", [requiredBoolean.id]: false },
      expectedVersion: 1,
      idempotencyKey: randomUUID(),
    });
    expect(updated.data.version).toBe(2);
    const started = await items.transitionItem(actors.mira, {
      projectId: project.id,
      itemId: item.id,
      toStatusId: active.id,
      expectedVersion: 2,
      idempotencyKey: randomUUID(),
    });
    expect(started.data).toMatchObject({ status: "In progress", version: 3 });
    snapshot = await items.getItem(actors.mira, project.id, item.id);
    expect(fieldValue(snapshot, requiredBoolean.id).value).toBe(false);
  });

  it("enforces administration, replays definitions, and lets scoped agents write values", async () => {
    const key = randomUUID();
    const command = {
      projectId: project.id,
      name: "Replayable field",
      kind: "text" as const,
      idempotencyKey: key,
    };
    const created = await fields.createField(actors.mira, command);
    const replayed = await fields.createField(actors.mira, command);
    expect(replayed).toEqual(created);
    expect(
      await db.fieldDefinition.count({
        where: { projectId: project.id, name: "Replayable field" },
      }),
    ).toBe(1);
    await expect(
      fields.createField(actors.mira, { ...command, name: "Changed payload" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    await projects.addMember(actors.mira, project.id, {
      principalId: principals.viewer,
      role: "viewer",
      scopes: ["work:read"],
    });
    await expect(
      fields.createField(actors.viewer, {
        projectId: project.id,
        name: "Viewer field",
        kind: "text",
        idempotencyKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", status: 403 });

    await projects.addMember(actors.mira, project.id, {
      principalId: principals.planner,
      role: "agent",
      scopes: ["work:read", "work:write"],
    });
    const agentItem = await create("Agent typed value", {
      actor: actors.planner,
      fields: { [created.data.id]: "Written through shared agent command" },
    });
    expect(fieldValue(agentItem, created.data.id).value).toBe(
      "Written through shared agent command",
    );
    const catalog = await fields.listFields(actors.planner, project.id);
    expect(catalog.fields.map((field) => field.id)).toContain(created.data.id);
    expect(catalog.members).toEqual([
      { id: principals.mira, displayName: "Mira Chen", kind: "human" },
    ]);
  });
});
