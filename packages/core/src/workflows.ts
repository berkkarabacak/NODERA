import { createHash, randomUUID } from "node:crypto";
import {
  createWorkflowSchema,
  createWorkflowStatusSchema,
  createWorkflowTransitionSchema,
  updateWorkflowSchema,
  type StatusCategory,
  type WorkflowAction,
  type WorkflowDto,
  type WorkflowRole,
  type WorkflowStatusDto,
  type WorkflowTransitionDto,
} from "@nodera/contracts";
import { Prisma, type PrismaClient } from "@nodera/db";
import { requireAdmin, requireRead, type Actor } from "./access.js";
import { DomainError } from "./errors.js";

type Db = PrismaClient | Prisma.TransactionClient;
type CommandResult<T> = { data: T; correlationId: string };
type WorkflowRecord = any;
type StatusRecord = any;
type TransitionRecord = any;

function fingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class WorkflowService {
  constructor(private readonly db: PrismaClient) {}

  async listWorkflows(actor: Actor, projectId: string): Promise<WorkflowDto[]> {
    await requireRead(this.db, actor, projectId);
    const workflows = await this.db.workflow.findMany({
      where: { projectId },
      orderBy: [{ isDefault: "desc" }, { name: "asc" }, { id: "asc" }],
    });
    return Promise.all(
      workflows.map((workflow) =>
        this.loadWorkflow(this.db, projectId, workflow.id).then((result) => {
          if (!result) throw DomainError.notFound();
          return result;
        }),
      ),
    );
  }

  async createWorkflow(
    actor: Actor,
    input: unknown,
  ): Promise<CommandResult<WorkflowDto>> {
    const parsed = createWorkflowSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a workflow name and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.authorizeMutation(tx, actor, command.projectId);
      const replay = await this.replay<WorkflowDto>(
        tx,
        actor,
        command.projectId,
        "create_workflow",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const duplicate = await tx.workflow.findFirst({
        where: { projectId: command.projectId, name: command.name },
      });
      if (duplicate)
        throw DomainError.validation("That workflow name is already in use.", {
          reasonCode: "WORKFLOW_NAME_CONFLICT",
        });
      const workflow = await tx.workflow.create({
        data: { projectId: command.projectId, name: command.name },
      });
      const data = await this.requireWorkflow(
        tx,
        command.projectId,
        workflow.id,
      );
      return this.commit(
        tx,
        actor,
        command.projectId,
        "create_workflow",
        command.idempotencyKey,
        commandFingerprint,
        data,
        { workflowId: workflow.id, name: workflow.name },
      );
    });
  }

  async createStatus(
    actor: Actor,
    input: unknown,
  ): Promise<CommandResult<WorkflowStatusDto>> {
    const parsed = createWorkflowStatusSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide a workflow, status name, category, position, and idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.authorizeMutation(tx, actor, command.projectId);
      const replay = await this.replay<WorkflowStatusDto>(
        tx,
        actor,
        command.projectId,
        "create_workflow_status",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.requireWorkflowRecord(
        tx,
        command.projectId,
        command.workflowId,
      );
      const duplicate = await tx.workflowStatus.findFirst({
        where: { workflowId: command.workflowId, name: command.name },
      });
      if (duplicate)
        throw DomainError.validation(
          "That status name is already used in this workflow.",
          { reasonCode: "STATUS_NAME_CONFLICT" },
        );
      const status = await tx.workflowStatus.create({
        data: {
          workflowId: command.workflowId,
          name: command.name,
          category: command.category,
          position: command.position,
        },
      });
      return this.commit(
        tx,
        actor,
        command.projectId,
        "create_workflow_status",
        command.idempotencyKey,
        commandFingerprint,
        this.mapStatus(status),
        {
          workflowId: command.workflowId,
          statusId: status.id,
          name: status.name,
          category: status.category,
        },
      );
    });
  }

  async createTransition(
    actor: Actor,
    input: unknown,
  ): Promise<CommandResult<WorkflowTransitionDto>> {
    const parsed = createWorkflowTransitionSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide same-workflow endpoints, an optional system action, at least one role, and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.authorizeMutation(tx, actor, command.projectId);
      const replay = await this.replay<WorkflowTransitionDto>(
        tx,
        actor,
        command.projectId,
        "create_workflow_transition",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      await this.requireWorkflowRecord(
        tx,
        command.projectId,
        command.workflowId,
      );
      if (command.fromStatusId === command.toStatusId)
        throw DomainError.validation(
          "A transition must connect two different statuses.",
          { reasonCode: "SELF_TRANSITION" },
        );
      const statuses = await tx.workflowStatus.findMany({
        where: {
          workflowId: command.workflowId,
          id: { in: [command.fromStatusId, command.toStatusId] },
        },
      });
      if (statuses.length !== 2)
        throw DomainError.validation(
          "Both statuses must belong to the selected workflow.",
          { reasonCode: "WORKFLOW_STATUS_MISMATCH" },
        );
      const duplicate = await tx.transition.findFirst({
        where: {
          workflowId: command.workflowId,
          fromStatusId: command.fromStatusId,
          toStatusId: command.toStatusId,
        },
      });
      if (duplicate)
        throw DomainError.validation(
          "That directed transition already exists.",
          {
            reasonCode: "TRANSITION_CONFLICT",
          },
        );
      if (command.action) {
        const action = await tx.transition.findFirst({
          where: {
            workflowId: command.workflowId,
            fromStatusId: command.fromStatusId,
            action: command.action,
          },
        });
        if (action)
          throw DomainError.validation(
            "That system action already has a direct edge from this status.",
            { reasonCode: "ACTION_CONFLICT" },
          );
      }
      const transition = await tx.transition.create({
        data: {
          workflowId: command.workflowId,
          fromStatusId: command.fromStatusId,
          toStatusId: command.toStatusId,
          action: command.action,
          allowedRoles: [...new Set(command.allowedRoles)],
        },
      });
      return this.commit(
        tx,
        actor,
        command.projectId,
        "create_workflow_transition",
        command.idempotencyKey,
        commandFingerprint,
        this.mapTransition(transition),
        {
          workflowId: command.workflowId,
          transitionId: transition.id,
          fromStatusId: transition.fromStatusId,
          toStatusId: transition.toStatusId,
          action: transition.action,
          allowedRoles: transition.allowedRoles,
        },
      );
    });
  }

  async updateWorkflow(
    actor: Actor,
    input: unknown,
  ): Promise<CommandResult<WorkflowDto>> {
    const parsed = updateWorkflowSchema.safeParse(input);
    if (!parsed.success)
      throw DomainError.validation(
        "Provide valid workflow settings and an idempotency key.",
      );
    const command = parsed.data;
    const commandFingerprint = fingerprint(command);
    return this.db.$transaction(async (tx) => {
      await this.authorizeMutation(tx, actor, command.projectId);
      const replay = await this.replay<WorkflowDto>(
        tx,
        actor,
        command.projectId,
        "update_workflow",
        command.idempotencyKey,
        commandFingerprint,
      );
      if (replay) return replay;
      const current = await this.requireWorkflowRecord(
        tx,
        command.projectId,
        command.workflowId,
      );
      const statuses = await tx.workflowStatus.findMany({
        where: { workflowId: current.id },
        orderBy: [{ position: "asc" }, { name: "asc" }, { id: "asc" }],
      });
      const transitions = await tx.transition.findMany({
        where: { workflowId: current.id },
      });
      const next = {
        entryTodoStatusId:
          command.entryTodoStatusId === undefined
            ? current.entryTodoStatusId
            : command.entryTodoStatusId,
        entryActiveStatusId:
          command.entryActiveStatusId === undefined
            ? current.entryActiveStatusId
            : command.entryActiveStatusId,
        entryReviewStatusId:
          command.entryReviewStatusId === undefined
            ? current.entryReviewStatusId
            : command.entryReviewStatusId,
        entryDoneStatusId:
          command.entryDoneStatusId === undefined
            ? current.entryDoneStatusId
            : command.entryDoneStatusId,
      };
      for (const [field, category] of [
        ["entryTodoStatusId", "todo"],
        ["entryActiveStatusId", "active"],
        ["entryReviewStatusId", "review"],
        ["entryDoneStatusId", "done"],
      ] as const) {
        const statusId = next[field];
        if (!statusId) continue;
        const status = statuses.find((candidate) => candidate.id === statusId);
        if (!status || status.category !== category)
          throw DomainError.validation(
            `The ${category} entry must be a ${category} status in this workflow.`,
            { reasonCode: "INVALID_CATEGORY_ENTRY", field },
          );
      }
      const isDefault = command.isDefault ?? current.isDefault;
      if (current.isDefault && command.isDefault === false)
        throw DomainError.validation(
          "Make another workflow default instead of removing the project default.",
          { reasonCode: "DEFAULT_WORKFLOW_REQUIRED" },
        );
      if (
        isDefault &&
        Object.values(next).some((statusId) => statusId === null)
      )
        throw DomainError.validation(
          "A default workflow needs one entry status in every category.",
          { reasonCode: "MISSING_CATEGORY_ENTRIES" },
        );
      if (command.executionEnabled)
        this.assertExecutable(statuses, transitions, next);

      if (command.isDefault)
        await tx.workflow.updateMany({
          where: { projectId: command.projectId, id: { not: current.id } },
          data: { isDefault: false },
        });
      await tx.workflow.update({
        where: { id: current.id },
        data: {
          name: command.name ?? current.name,
          ...next,
          isDefault,
          executionEnabled:
            command.executionEnabled ?? current.executionEnabled,
        },
      });
      const data = await this.requireWorkflow(
        tx,
        command.projectId,
        current.id,
      );
      return this.commit(
        tx,
        actor,
        command.projectId,
        "update_workflow",
        command.idempotencyKey,
        commandFingerprint,
        data,
        {
          workflowId: current.id,
          before: this.configuration(current),
          after: this.configuration(data),
        },
      );
    });
  }

  private assertExecutable(
    statuses: StatusRecord[],
    transitions: TransitionRecord[],
    entries: {
      entryTodoStatusId: string | null;
      entryActiveStatusId: string | null;
      entryReviewStatusId: string | null;
      entryDoneStatusId: string | null;
    },
  ) {
    const required: Array<{
      fromStatusId: string | null;
      toStatusId: string | null;
      action: WorkflowAction;
    }> = [
      {
        fromStatusId: entries.entryTodoStatusId,
        toStatusId: entries.entryActiveStatusId,
        action: "start",
      },
      ...statuses
        .filter((status) => status.category === "active")
        .map((status) => ({
          fromStatusId: status.id as string | null,
          toStatusId: entries.entryReviewStatusId,
          action: "submit" as const,
        })),
      {
        fromStatusId: entries.entryReviewStatusId,
        toStatusId: entries.entryDoneStatusId,
        action: "accept",
      },
      {
        fromStatusId: entries.entryReviewStatusId,
        toStatusId: entries.entryActiveStatusId,
        action: "requestChanges",
      },
      {
        fromStatusId: entries.entryDoneStatusId,
        toStatusId: entries.entryTodoStatusId,
        action: "reopen",
      },
    ];
    const missing = required
      .filter(
        (edge) =>
          !edge.fromStatusId ||
          !edge.toStatusId ||
          !transitions.some(
            (candidate) =>
              candidate.fromStatusId === edge.fromStatusId &&
              candidate.toStatusId === edge.toStatusId &&
              candidate.action === edge.action,
          ),
      )
      .map((edge) => ({
        fromStatusId: edge.fromStatusId,
        toStatusId: edge.toStatusId,
        action: edge.action,
      }));
    if (missing.length)
      throw DomainError.validation(
        "The workflow is missing direct system-action edges required for execution.",
        { reasonCode: "WORKFLOW_NOT_EXECUTABLE", missing },
      );
  }

  private async authorizeMutation(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
  ) {
    const rows = await tx.$queryRaw<Array<{ archived_at: Date | null }>>`
      SELECT archived_at FROM project WHERE id = ${projectId}::uuid FOR UPDATE`;
    if (!rows[0]) throw DomainError.notFound();
    await requireAdmin(tx, actor, projectId);
    if (rows[0].archived_at)
      throw DomainError.forbidden("The project is archived and read-only.", {
        reasonCode: "PROJECT_ARCHIVED",
      });
  }

  private async requireWorkflowRecord(
    db: Db,
    projectId: string,
    workflowId: string,
  ): Promise<WorkflowRecord> {
    const workflow = await db.workflow.findFirst({
      where: { id: workflowId, projectId },
    });
    if (!workflow)
      throw DomainError.notFound("The selected workflow is unavailable.");
    return workflow;
  }

  private async requireWorkflow(
    db: Db,
    projectId: string,
    workflowId: string,
  ): Promise<WorkflowDto> {
    const workflow = await this.loadWorkflow(db, projectId, workflowId);
    if (!workflow) throw DomainError.notFound();
    return workflow;
  }

  private async loadWorkflow(
    db: Db,
    projectId: string,
    workflowId: string,
  ): Promise<WorkflowDto | null> {
    const workflow = await db.workflow.findFirst({
      where: { id: workflowId, projectId },
    });
    if (!workflow) return null;
    const [statuses, transitions] = await Promise.all([
      db.workflowStatus.findMany({
        where: { workflowId },
        orderBy: [{ position: "asc" }, { name: "asc" }, { id: "asc" }],
      }),
      db.transition.findMany({
        where: { workflowId },
        orderBy: [
          { fromStatusId: "asc" },
          { toStatusId: "asc" },
          { id: "asc" },
        ],
      }),
    ]);
    return {
      ...this.configuration(workflow),
      statuses: statuses.map((status) => this.mapStatus(status)),
      transitions: transitions.map((transition) =>
        this.mapTransition(transition),
      ),
    };
  }

  private configuration(workflow: WorkflowRecord) {
    return {
      id: workflow.id,
      projectId: workflow.projectId,
      name: workflow.name,
      isDefault: workflow.isDefault,
      executionEnabled: workflow.executionEnabled,
      entryTodoStatusId: workflow.entryTodoStatusId,
      entryActiveStatusId: workflow.entryActiveStatusId,
      entryReviewStatusId: workflow.entryReviewStatusId,
      entryDoneStatusId: workflow.entryDoneStatusId,
    };
  }

  private mapStatus(status: StatusRecord): WorkflowStatusDto {
    return {
      id: status.id,
      workflowId: status.workflowId,
      name: status.name,
      category: status.category as StatusCategory,
      position: status.position,
    };
  }

  private mapTransition(transition: TransitionRecord): WorkflowTransitionDto {
    return {
      id: transition.id,
      workflowId: transition.workflowId,
      fromStatusId: transition.fromStatusId,
      toStatusId: transition.toStatusId,
      action: transition.action as WorkflowAction | null,
      allowedRoles: transition.allowedRoles as WorkflowRole[],
    };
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

  private async commit<T>(
    tx: Prisma.TransactionClient,
    actor: Actor,
    projectId: string,
    operation: string,
    key: string,
    commandFingerprint: string,
    data: T,
    eventData: Record<string, unknown>,
  ): Promise<CommandResult<T>> {
    const correlationId = randomUUID();
    const rows = await tx.$queryRaw<Array<{ sequence: bigint }>>`
      UPDATE project SET next_event_sequence = next_event_sequence + 1
      WHERE id = ${projectId}::uuid
      RETURNING next_event_sequence - 1 AS sequence`;
    await tx.auditEvent.create({
      data: {
        projectId,
        sequence: rows[0].sequence,
        actorId: actor.id,
        operation,
        correlationId,
        data: eventData as Prisma.InputJsonValue,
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
