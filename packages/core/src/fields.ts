import { createHash, randomUUID } from "node:crypto";
import {
  createFieldSchema,
  updateFieldSchema,
  type FieldCatalogDto,
  type FieldDefinitionDto,
  type FieldKind,
  type WorkItemFieldDto,
} from "@nodera/contracts";
import { Prisma, type PrismaClient } from "@nodera/db";
import { requireAdmin, requireRead, type Actor } from "./access.js";
import { DomainError } from "./errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
type CommandResult<T> = { data: T; correlationId: string };
type ProjectScope = { id: string; workspaceId: string };
type FieldRecord = any;

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function mapDefinition(field: FieldRecord): FieldDefinitionDto {
  return {
    id: field.id,
    projectId: field.projectId,
    name: field.name,
    kind: field.kind as FieldKind,
    position: field.position,
    requiredOnTransition: field.requiredOnTransition,
    options: [...(field.options ?? [])]
      .sort(
        (left, right) =>
          left.position - right.position ||
          left.label.localeCompare(right.label) ||
          left.id.localeCompare(right.id),
      )
      .map((option) => ({
        id: option.id,
        fieldId: option.fieldId,
        label: option.label,
        position: option.position,
      })),
  };
}

function validateOptions(
  kind: FieldKind,
  options: Array<{ id?: string; label: string }>,
) {
  if (kind !== "singleSelect" && options.length > 0)
    throw DomainError.validation(
      "Only single-select fields can have options.",
      {
        reasonCode: "FIELD_KIND_OPTIONS_CONFLICT",
      },
    );
  if (kind === "singleSelect" && options.length === 0)
    throw DomainError.validation(
      "A single-select field needs at least one option.",
      {
        reasonCode: "FIELD_OPTIONS_REQUIRED",
      },
    );
  const labels = options.map((option) => option.label.toLocaleLowerCase());
  if (new Set(labels).size !== labels.length)
    throw DomainError.validation(
      "Option labels must be unique within a field.",
      {
        reasonCode: "FIELD_OPTION_NAME_CONFLICT",
      },
    );
  const ids = options.flatMap((option) => (option.id ? [option.id] : []));
  if (new Set(ids).size !== ids.length)
    throw DomainError.validation(
      "An option ID can appear only once in an edit.",
      {
        reasonCode: "FIELD_OPTION_DUPLICATE",
      },
    );
}

function validIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function invalidValue(
  fieldId: string,
  message: string,
  reasonCode = "INVALID_FIELD_VALUE",
) {
  return DomainError.validation(message, { fieldId, reasonCode });
}

async function typedValue(
  db: Db,
  project: ProjectScope,
  field: FieldRecord,
  input: unknown,
): Promise<Record<string, unknown> | null> {
  if (input === null) return null;
  const data: Record<string, unknown> = {
    textValue: null,
    numberValue: null,
    dateValue: null,
    booleanValue: null,
    memberId: null,
    optionId: null,
  };
  switch (field.kind as FieldKind) {
    case "text":
      if (typeof input !== "string" || Array.from(input).length > 4000)
        throw invalidValue(
          field.id,
          `${field.name} must be text of at most 4,000 characters.`,
        );
      data.textValue = input;
      break;
    case "decimal":
      if (typeof input !== "number" || !Number.isFinite(input))
        throw invalidValue(
          field.id,
          `${field.name} must be a finite decimal number.`,
        );
      data.numberValue = new Prisma.Decimal(input.toString());
      break;
    case "date":
      if (typeof input !== "string" || !validIsoDate(input))
        throw invalidValue(
          field.id,
          `${field.name} must be a real calendar date in YYYY-MM-DD format.`,
        );
      data.dateValue = new Date(`${input}T00:00:00.000Z`);
      break;
    case "boolean":
      if (typeof input !== "boolean")
        throw invalidValue(field.id, `${field.name} must be true or false.`);
      data.booleanValue = input;
      break;
    case "member": {
      if (typeof input !== "string")
        throw invalidValue(
          field.id,
          `${field.name} must use an active workspace member ID.`,
        );
      const membership = await db.membership.findFirst({
        where: {
          workspaceId: project.workspaceId,
          projectId: null,
          principalId: input,
          principal: { revokedAt: null },
        },
      });
      if (!membership)
        throw invalidValue(
          field.id,
          `${field.name} must reference an active member of this workspace.`,
          "INACTIVE_WORKSPACE_MEMBER",
        );
      data.memberId = input;
      break;
    }
    case "singleSelect": {
      if (typeof input !== "string")
        throw invalidValue(
          field.id,
          `${field.name} must use one of its option IDs.`,
        );
      const option = await db.fieldOption.findFirst({
        where: { id: input, fieldId: field.id, projectId: project.id },
      });
      if (!option)
        throw invalidValue(
          field.id,
          `${field.name} does not contain the submitted option.`,
          "UNKNOWN_FIELD_OPTION",
        );
      data.optionId = option.id;
      break;
    }
  }
  return data;
}

export async function applyFieldValues(
  db: Db,
  project: ProjectScope,
  itemId: string,
  values: Record<string, unknown>,
) {
  const entries = Object.entries(values);
  if (entries.length === 0) return;
  const ids = entries.map(([fieldId]) => fieldId);
  const definitions = await db.fieldDefinition.findMany({
    where: { projectId: project.id, id: { in: ids } },
  });
  if (definitions.length !== ids.length)
    throw DomainError.notFound(
      "A custom field definition is unavailable in this project.",
    );
  const byId = new Map(definitions.map((field) => [field.id, field]));

  // Resolve every value, including option/member ownership, before the first write.
  const writes: Array<{
    fieldId: string;
    data: Record<string, unknown> | null;
  }> = [];
  for (const [fieldId, input] of entries) {
    const field = byId.get(fieldId);
    if (!field) throw DomainError.notFound();
    writes.push({ fieldId, data: await typedValue(db, project, field, input) });
  }
  for (const write of writes) {
    if (write.data === null) {
      await db.workItemFieldValue.deleteMany({
        where: { projectId: project.id, itemId, fieldId: write.fieldId },
      });
      continue;
    }
    await db.workItemFieldValue.upsert({
      where: { itemId_fieldId: { itemId, fieldId: write.fieldId } },
      create: {
        projectId: project.id,
        itemId,
        fieldId: write.fieldId,
        ...write.data,
      },
      update: write.data,
    });
  }
}

export async function mapWorkItemFields(
  db: Db,
  projectId: string,
  itemIds: string[],
): Promise<Map<string, WorkItemFieldDto[]>> {
  const result = new Map<string, WorkItemFieldDto[]>(
    itemIds.map((id) => [id, []]),
  );
  if (itemIds.length === 0) return result;
  const [definitions, values] = await Promise.all([
    db.fieldDefinition.findMany({
      where: { projectId },
      include: { options: true },
      orderBy: [{ position: "asc" }, { name: "asc" }, { id: "asc" }],
    }),
    db.workItemFieldValue.findMany({
      where: { projectId, itemId: { in: itemIds } },
      include: { option: true, member: true },
    }),
  ]);
  const byItem = new Map<string, Map<string, FieldRecord>>();
  for (const value of values) {
    const itemValues =
      byItem.get(value.itemId) ?? new Map<string, FieldRecord>();
    itemValues.set(value.fieldId, value);
    byItem.set(value.itemId, itemValues);
  }
  for (const itemId of itemIds) {
    const itemValues = byItem.get(itemId) ?? new Map<string, FieldRecord>();
    result.set(
      itemId,
      definitions.map((field) => {
        const row = itemValues.get(field.id);
        let value: WorkItemFieldDto["value"] = null;
        let displayValue: string | null = null;
        if (row) {
          switch (field.kind as FieldKind) {
            case "text":
              value = row.textValue;
              displayValue = row.textValue;
              break;
            case "decimal":
              value = Number(row.numberValue.toString());
              displayValue = row.numberValue.toString();
              break;
            case "date":
              displayValue = row.dateValue.toISOString().slice(0, 10);
              value = displayValue;
              break;
            case "boolean":
              value = row.booleanValue;
              displayValue = row.booleanValue ? "Yes" : "No";
              break;
            case "member":
              value = row.memberId;
              displayValue = row.member?.displayName ?? "Unavailable member";
              break;
            case "singleSelect":
              value = row.optionId;
              displayValue = row.option?.label ?? "Unavailable option";
              break;
          }
        }
        return {
          fieldId: field.id,
          name: field.name,
          kind: field.kind as FieldKind,
          requiredOnTransition: field.requiredOnTransition,
          value,
          displayValue,
        };
      }),
    );
  }
  return result;
}

export async function missingRequiredFields(
  db: Db,
  projectId: string,
  itemId: string,
): Promise<Array<{ fieldId: string; name: string }>> {
  const definitions = await db.fieldDefinition.findMany({
    where: { projectId, requiredOnTransition: true },
    orderBy: [{ position: "asc" }, { name: "asc" }, { id: "asc" }],
  });
  if (definitions.length === 0) return [];
  const values = await db.workItemFieldValue.findMany({
    where: {
      projectId,
      itemId,
      fieldId: { in: definitions.map((field) => field.id) },
    },
  });
  const byField = new Map(values.map((value) => [value.fieldId, value]));
  return definitions
    .filter((field) => {
      const value = byField.get(field.id);
      if (!value) return true;
      return field.kind === "text" && !(value.textValue ?? "").trim();
    })
    .map((field) => ({ fieldId: field.id, name: field.name }));
}

export async function assertRequiredFields(
  db: Db,
  projectId: string,
  itemId: string,
) {
  const missing = await missingRequiredFields(db, projectId, itemId);
  if (missing.length > 0)
    throw DomainError.validation(
      "Complete the required custom fields before requesting this transition.",
      { reasonCode: "REQUIRED_FIELD_MISSING", fields: missing },
    );
}

export class FieldService {
  constructor(private readonly db: PrismaClient) {}

  async listFields(actor: Actor, projectId: string): Promise<FieldCatalogDto> {
    const access = await requireRead(this.db, actor, projectId);
    const [fields, memberships] = await Promise.all([
      this.db.fieldDefinition.findMany({
        where: { projectId },
        include: { options: true },
        orderBy: [{ position: "asc" }, { name: "asc" }, { id: "asc" }],
      }),
      this.db.membership.findMany({
        where: {
          workspaceId: access.workspaceId,
          projectId: null,
          principal: { revokedAt: null },
        },
        include: { principal: true },
      }),
    ]);
    const members = [
      ...new Map(
        memberships.map((membership) => [
          membership.principal.id,
          {
            id: membership.principal.id,
            displayName: membership.principal.displayName,
            kind: membership.principal.kind,
          },
        ]),
      ).values(),
    ].sort(
      (left, right) =>
        left.displayName.localeCompare(right.displayName) ||
        left.id.localeCompare(right.id),
    );
    return { fields: fields.map(mapDefinition), members };
  }

  async createField(
    actor: Actor,
    input: unknown,
  ): Promise<CommandResult<FieldDefinitionDto>> {
    const parsed = createFieldSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a field name, supported kind, valid options, and an idempotency key.",
      );
    const command = parsed.data;
    validateOptions(command.kind, command.options);
    if (command.options.some((option) => option.id))
      throw DomainError.validation(
        "Option IDs are assigned when options are created.",
        {
          reasonCode: "FIELD_OPTION_ID_IMMUTABLE",
        },
      );
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireAdmin(tx, actor, command.projectId);
      const replay = await this.replay<FieldDefinitionDto>(
        tx,
        actor,
        command.projectId,
        "create_field",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.assertProjectWritable(tx, command.projectId);
      await this.assertUniqueName(tx, command.projectId, command.name);
      const position =
        command.position ??
        ((
          await tx.fieldDefinition.aggregate({
            where: { projectId: command.projectId },
            _max: { position: true },
          })
        )._max.position ?? 0) + 100;
      const field = await tx.fieldDefinition.create({
        data: {
          projectId: command.projectId,
          name: command.name,
          kind: command.kind,
          position,
          requiredOnTransition: command.requiredOnTransition,
        },
      });
      for (const [index, option] of command.options.entries()) {
        await tx.fieldOption.create({
          data: {
            projectId: command.projectId,
            fieldId: field.id,
            label: option.label,
            position: (index + 1) * 100,
          },
        });
      }
      const data = mapDefinition(
        await this.requireDefinition(tx, command.projectId, field.id),
      );
      return this.commit(
        tx,
        actor,
        command.projectId,
        "create_field",
        command.idempotencyKey,
        commandFingerprint,
        data,
        { before: null, after: data },
      );
    });
  }

  async updateField(
    actor: Actor,
    input: unknown,
  ): Promise<CommandResult<FieldDefinitionDto>> {
    const parsed = updateFieldSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a project field, valid labels/options, and an idempotency key.",
      );
    const command = parsed.data;
    if (
      command.name === undefined &&
      command.position === undefined &&
      command.requiredOnTransition === undefined &&
      command.options === undefined
    )
      throw DomainError.validation("No custom field changes were submitted.");
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.lockProject(tx, command.projectId);
      await requireAdmin(tx, actor, command.projectId);
      const replay = await this.replay<FieldDefinitionDto>(
        tx,
        actor,
        command.projectId,
        "update_field",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.assertProjectWritable(tx, command.projectId);
      const current = await this.requireDefinition(
        tx,
        command.projectId,
        command.fieldId,
      );
      const before = mapDefinition(current);
      const name = command.name ?? current.name;
      await this.assertUniqueName(tx, command.projectId, name, current.id);
      if (command.options)
        validateOptions(current.kind as FieldKind, command.options);
      if (command.options) {
        const existingIds = new Set(
          current.options.map((option: FieldRecord) => option.id),
        );
        for (const option of command.options) {
          if (option.id && !existingIds.has(option.id))
            throw DomainError.validation(
              "An option does not belong to this field.",
              {
                reasonCode: "UNKNOWN_FIELD_OPTION",
                fieldId: current.id,
                optionId: option.id,
              },
            );
        }
      }
      await tx.fieldDefinition.update({
        where: { id: current.id },
        data: {
          name,
          position: command.position ?? current.position,
          requiredOnTransition:
            command.requiredOnTransition ?? current.requiredOnTransition,
        },
      });
      if (command.options) {
        for (const [index, option] of command.options.entries()) {
          if (option.id) {
            await tx.fieldOption.update({
              where: { id: option.id },
              data: { label: option.label, position: (index + 1) * 100 },
            });
          } else {
            await tx.fieldOption.create({
              data: {
                projectId: command.projectId,
                fieldId: current.id,
                label: option.label,
                position: (index + 1) * 100,
              },
            });
          }
        }
      }
      const data = mapDefinition(
        await this.requireDefinition(tx, command.projectId, current.id),
      );
      return this.commit(
        tx,
        actor,
        command.projectId,
        "update_field",
        command.idempotencyKey,
        commandFingerprint,
        data,
        { before, after: data },
      );
    });
  }

  private async requireDefinition(db: Db, projectId: string, fieldId: string) {
    const field = await db.fieldDefinition.findFirst({
      where: { id: fieldId, projectId },
      include: { options: true },
    });
    if (!field)
      throw DomainError.notFound(
        "The custom field is unavailable in this project.",
      );
    return field;
  }

  private async assertUniqueName(
    db: Db,
    projectId: string,
    name: string,
    excludeId?: string,
  ) {
    const duplicate = await db.fieldDefinition.findFirst({
      where: {
        projectId,
        name: { equals: name, mode: "insensitive" },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
    });
    if (duplicate)
      throw DomainError.validation(
        "That field name is already used in this project.",
        {
          reasonCode: "FIELD_NAME_CONFLICT",
        },
      );
  }

  private async assertProjectWritable(db: Db, projectId: string) {
    const project = await db.project.findUniqueOrThrow({
      where: { id: projectId },
    });
    if (project.archivedAt)
      throw DomainError.forbidden("The project is archived and read-only.", {
        reasonCode: "PROJECT_ARCHIVED",
      });
  }

  private async lockProject(tx: Prisma.TransactionClient, projectId: string) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (!rows[0]) throw DomainError.notFound();
  }

  private async replay<T>(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    command: string,
    key: string,
    commandFingerprint: string,
  ): Promise<CommandResult<T> | null> {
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
    if (receipt.fingerprint !== commandFingerprint)
      throw DomainError.conflict(
        "IDEMPOTENCY_CONFLICT",
        "This idempotency key was already used with different input.",
      );
    return receipt.result as unknown as CommandResult<T>;
  }

  private async commit(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    operation: "create_field" | "update_field",
    key: string,
    commandFingerprint: string,
    data: FieldDefinitionDto,
    eventData: Record<string, unknown>,
  ): Promise<CommandResult<FieldDefinitionDto>> {
    const correlationId = randomUUID();
    const rows = await tx.$queryRaw<Array<{ sequence: bigint }>>`
      UPDATE project SET next_event_sequence = next_event_sequence + 1
      WHERE id = ${projectId}::uuid RETURNING next_event_sequence - 1 AS sequence`;
    await tx.auditEvent.create({
      data: {
        projectId,
        sequence: rows[0].sequence,
        actorId: actor.id,
        operation,
        correlationId,
        data: {
          fieldId: data.id,
          optionIds: data.options.map((option) => option.id),
          ...eventData,
        },
      },
    });
    const result = { data, correlationId };
    await tx.commandReceipt.create({
      data: {
        projectId,
        principalId: actor.id,
        command: operation,
        key,
        fingerprint: commandFingerprint,
        result: result as unknown as Prisma.InputJsonValue,
        correlationId,
      },
    });
    return result;
  }
}
