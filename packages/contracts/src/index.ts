import { z } from "zod";

export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "VALIDATION_FAILED",
  "VERSION_CONFLICT",
  "IDEMPOTENCY_CONFLICT",
  "TREE_CYCLE",
  "CURSOR_EXPIRED",
  "ARCHIVE_STATE_CONFLICT",
  "REVIEW_REQUIRED",
  "DEPENDENCY_BLOCKED",
  "DEPENDENCY_CYCLE",
  "CLAIM_CONFLICT",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const idSchema = z.string().uuid();
export const idempotencyKeySchema = z.string().uuid();
export const titleSchema = z.string().trim().min(1).max(240);
export const fieldKindSchema = z.enum([
  "text",
  "decimal",
  "date",
  "boolean",
  "member",
  "singleSelect",
]);
export const fieldNameSchema = z.string().trim().min(1).max(120);
export const fieldValuesSchema = z.record(z.string().uuid(), z.unknown());
export const fieldOptionInputSchema = z
  .object({
    id: idSchema.optional(),
    label: fieldNameSchema,
  })
  .strict();

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  key: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/),
});

export const prioritySchema = z.enum(["low", "normal", "high", "urgent"]);
export type Priority = z.infer<typeof prioritySchema>;
const calendarDate = z
  .string()
  .date()
  .regex(/^(?!0000)/);
const itemMetadata = {
  priority: prioritySchema.optional(),
  startDate: calendarDate.nullable().optional(),
  dueDate: calendarDate.nullable().optional(),
  assigneeId: idSchema.nullable().optional(),
};

export const createItemSchema = z.object({
  projectId: idSchema,
  parentId: idSchema.nullable().default(null),
  title: titleSchema,
  description: z.string().max(65_536).default(""),
  workflowId: idSchema.optional(),
  statusId: idSchema.optional(),
  fields: fieldValuesSchema.optional(),
  ...itemMetadata,
  idempotencyKey: idempotencyKeySchema,
});

export const updateItemSchema = z
  .object({
    projectId: idSchema,
    itemId: idSchema,
    title: titleSchema.optional(),
    description: z.string().max(65_536).optional(),
    fields: fieldValuesSchema.optional(),
    ...itemMetadata,
    expectedVersion: z.number().int().positive(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const bulkCreateItemsSchema = z
  .object({
    projectId: idSchema,
    items: z
      .array(
        createItemSchema
          .omit({ projectId: true, idempotencyKey: true })
          .extend({
            parentIndex: z.number().int().nonnegative().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

const trackedItem = z
  .object({
    projectId: idSchema,
    itemId: idSchema,
    expectedVersion: z.number().int().positive(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const assignItemSchema = trackedItem.extend({
  assigneeId: idSchema.nullable(),
});
export const claimWorkSchema = trackedItem.extend({
  leaseSeconds: z.number().int().min(60).max(3600).default(900),
});
export const releaseClaimSchema = trackedItem;
export const reportResultSchema = trackedItem.extend({
  body: z.string().trim().min(1).max(65_536),
});
export const addDependencySchema = trackedItem.extend({
  predecessorId: idSchema,
});
export const removeDependencySchema = addDependencySchema;
export const getOverviewSchema = z.object({ projectId: idSchema }).strict();
const pageLimit = z.number().int().min(1).max(200).default(50);
export const searchItemsSchema = getOverviewSchema.extend({
  query: z.string().trim().max(240).optional(),
  statusId: idSchema.optional(),
  assigneeId: idSchema.nullable().optional(),
  priority: prioritySchema.optional(),
  blocked: z.boolean().optional(),
  ready: z.boolean().optional(),
  limit: pageLimit,
  offset: z.number().int().min(0).max(2_147_483_647).default(0),
});
export const getChangesSchema = getOverviewSchema.extend({
  after: z
    .string()
    .regex(/^(0|[1-9][0-9]{0,18})$/)
    .default("0"),
  limit: pageLimit,
});

export const commentBodySchema = z
  .string()
  .max(65_536)
  .refine((value) => value.trim().length > 0, "A comment cannot be empty.");
export const commentMentionsSchema = z
  .array(idSchema)
  .max(20)
  .default([])
  .transform((ids) => [...new Set(ids)].sort());

export const addCommentSchema = z
  .object({
    projectId: idSchema,
    itemId: idSchema,
    parentCommentId: idSchema.nullable().default(null),
    body: commentBodySchema,
    mentions: commentMentionsSchema,
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const updateCommentSchema = z
  .object({
    projectId: idSchema,
    itemId: idSchema,
    commentId: idSchema,
    body: commentBodySchema,
    mentions: commentMentionsSchema,
    expectedVersion: z.number().int().positive(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const moderateCommentSchema = z
  .object({
    projectId: idSchema,
    itemId: idSchema,
    commentId: idSchema,
    expectedVersion: z.number().int().positive(),
    reason: z.string().trim().min(1).max(2000),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const createFieldSchema = z
  .object({
    projectId: idSchema,
    name: fieldNameSchema,
    kind: fieldKindSchema,
    position: z.number().int().min(0).max(1_000_000).optional(),
    requiredOnTransition: z.boolean().default(false),
    options: z.array(fieldOptionInputSchema).max(100).default([]),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const updateFieldSchema = z
  .object({
    projectId: idSchema,
    fieldId: idSchema,
    name: fieldNameSchema.optional(),
    position: z.number().int().min(0).max(1_000_000).optional(),
    requiredOnTransition: z.boolean().optional(),
    options: z.array(fieldOptionInputSchema).max(100).optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const moveItemSchema = z.object({
  projectId: idSchema,
  itemId: idSchema,
  parentId: idSchema.nullable(),
  beforeSiblingId: idSchema.nullable().default(null),
  expectedVersion: z.number().int().positive(),
  idempotencyKey: idempotencyKeySchema,
});

export type MoveItemInput = z.infer<typeof moveItemSchema>;

export const statusCategorySchema = z.enum([
  "todo",
  "active",
  "review",
  "done",
]);
export const workflowRoleSchema = z.enum(["owner", "admin", "member", "agent"]);
export const workflowActionSchema = z.enum([
  "start",
  "submit",
  "accept",
  "requestChanges",
  "reopen",
]);
export const workflowNameSchema = z.string().trim().min(1).max(120);
export const defaultTransitionRoles = [
  "owner",
  "admin",
  "member",
  "agent",
] as const;

export const createWorkflowSchema = z.object({
  projectId: idSchema,
  name: workflowNameSchema,
  idempotencyKey: idempotencyKeySchema,
});

export const createWorkflowStatusSchema = z.object({
  projectId: idSchema,
  workflowId: idSchema,
  name: workflowNameSchema,
  category: statusCategorySchema,
  position: z.number().int().min(0).max(1_000_000),
  idempotencyKey: idempotencyKeySchema,
});

export const createWorkflowTransitionSchema = z.object({
  projectId: idSchema,
  workflowId: idSchema,
  fromStatusId: idSchema,
  toStatusId: idSchema,
  action: workflowActionSchema.nullable().default(null),
  allowedRoles: z
    .array(workflowRoleSchema)
    .min(1)
    .default([...defaultTransitionRoles]),
  idempotencyKey: idempotencyKeySchema,
});

export const updateWorkflowSchema = z
  .object({
    projectId: idSchema,
    workflowId: idSchema,
    name: workflowNameSchema.optional(),
    entryTodoStatusId: idSchema.nullable().optional(),
    entryActiveStatusId: idSchema.nullable().optional(),
    entryReviewStatusId: idSchema.nullable().optional(),
    entryDoneStatusId: idSchema.nullable().optional(),
    isDefault: z.boolean().optional(),
    executionEnabled: z.boolean().optional(),
    idempotencyKey: idempotencyKeySchema,
  })
  .strict();

export const transitionItemSchema = z.object({
  projectId: idSchema,
  itemId: idSchema,
  toStatusId: idSchema,
  expectedVersion: z.number().int().positive(),
  idempotencyKey: idempotencyKeySchema,
});

const reasonSchema = z.string().trim().min(1).max(2000);

export const promoteChildrenSchema = z.object({
  projectId: idSchema,
  groupId: idSchema,
  expectedVersion: z.number().int().positive(),
  reason: reasonSchema.default("Promote children"),
  idempotencyKey: idempotencyKeySchema,
});

export const archivePreviewSchema = z.object({
  projectId: idSchema,
  itemId: idSchema,
});

export const archiveItemsSchema = archivePreviewSchema.extend({
  expectedVersion: z.number().int().positive(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
});

export const restoreItemsSchema = z.object({
  projectId: idSchema,
  batchId: idSchema,
  destinationParentId: idSchema.nullable().optional(),
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
});

export const projectArchiveSchema = z.object({
  projectId: idSchema,
  reason: reasonSchema,
  idempotencyKey: idempotencyKeySchema,
});

export const getItemSchema = z.object({
  projectId: idSchema,
  itemId: idSchema,
});

export const getSubtreeSchema = z.object({
  projectId: idSchema,
  parentId: idSchema.nullable().optional(),
  depth: z.number().int().min(1).max(5).default(1),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().max(1024).optional(),
});

export const addMemberSchema = z.object({
  principalId: idSchema,
  role: z.enum(["admin", "member", "viewer", "agent"]),
  scopes: z
    .array(z.enum(["work:read", "work:write", "work:restructure"]))
    .default(["work:read"]),
});

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type CreateItemInput = z.infer<typeof createItemSchema>;
export type UpdateItemInput = z.infer<typeof updateItemSchema>;
export type CreateFieldInput = z.infer<typeof createFieldSchema>;
export type UpdateFieldInput = z.infer<typeof updateFieldSchema>;
export type GetSubtreeInput = z.infer<typeof getSubtreeSchema>;
export type PromoteChildrenInput = z.infer<typeof promoteChildrenSchema>;
export type ArchiveItemsInput = z.infer<typeof archiveItemsSchema>;
export type RestoreItemsInput = z.infer<typeof restoreItemsSchema>;
export type TransitionItemInput = z.infer<typeof transitionItemSchema>;
export type StatusCategory = z.infer<typeof statusCategorySchema>;
export type WorkflowRole = z.infer<typeof workflowRoleSchema>;
export type WorkflowAction = z.infer<typeof workflowActionSchema>;
export type FieldKind = z.infer<typeof fieldKindSchema>;
export type FieldValue = string | number | boolean | null;

export interface ProjectDto {
  id: string;
  workspaceId: string;
  name: string;
  key: string;
  timeZone: string;
  archivedAt: string | null;
  role: string;
  permissions: { canWrite: boolean; canAdminister: boolean };
}

export interface WorkflowStatusDto {
  id: string;
  workflowId: string;
  name: string;
  category: StatusCategory;
  position: number;
}

export interface WorkflowTransitionDto {
  id: string;
  workflowId: string;
  fromStatusId: string;
  toStatusId: string;
  action: WorkflowAction | null;
  allowedRoles: WorkflowRole[];
}

export interface WorkflowDto {
  id: string;
  projectId: string;
  name: string;
  isDefault: boolean;
  executionEnabled: boolean;
  entryTodoStatusId: string | null;
  entryActiveStatusId: string | null;
  entryReviewStatusId: string | null;
  entryDoneStatusId: string | null;
  statuses: WorkflowStatusDto[];
  transitions: WorkflowTransitionDto[];
}

export interface ItemTransitionDto {
  status: WorkflowStatusDto;
  action: WorkflowAction | null;
  allowed: boolean;
  reasonCode: string | null;
}

export interface FieldOptionDto {
  id: string;
  fieldId: string;
  label: string;
  position: number;
}

export interface FieldDefinitionDto {
  id: string;
  projectId: string;
  name: string;
  kind: FieldKind;
  position: number;
  requiredOnTransition: boolean;
  options: FieldOptionDto[];
}

export interface FieldMemberDto {
  id: string;
  displayName: string;
  kind: string;
}

export interface FieldCatalogDto {
  fields: FieldDefinitionDto[];
  members: FieldMemberDto[];
}

export interface WorkItemFieldDto {
  fieldId: string;
  name: string;
  kind: FieldKind;
  requiredOnTransition: boolean;
  value: FieldValue;
  displayValue: string | null;
}

export interface ActorDto {
  id: string;
  displayName: string;
  kind: string;
}

export interface MemberDto extends ActorDto {
  principalId: string;
  kind: "human" | "agent";
  role: string;
  scopes: string[];
  canRotateToken?: boolean;
}

export interface DependencyDto {
  id: string;
  key: string;
  title: string;
  statusCategory: string;
  startDate: string | null;
  dueDate: string | null;
}

export interface ProjectOverviewDto {
  total: number;
  leaves: number;
  done: number;
  overdue: number;
  blocked: number;
  progress: number;
  today: string;
}

export interface ItemAncestorDto {
  id: string;
  key: string;
  title: string;
  archivedAt: string | null;
}

export interface CommentDto {
  id: string;
  projectId: string;
  itemId: string;
  parentId: string | null;
  body: string | null;
  author: ActorDto;
  mentions: ActorDto[];
  version: number;
  createdAt: string;
  updatedAt: string;
  editedAt: string | null;
  removedAt: string | null;
  removedBy: ActorDto | null;
  removalReason: string | null;
}

export interface ActivityDto {
  sequence: string;
  projectId: string;
  itemId: string | null;
  operation: string;
  actor: ActorDto;
  correlationId: string;
  data: unknown;
  createdAt: string;
}

export interface ItemCollaborationDto {
  itemId: string;
  ancestors: ItemAncestorDto[];
  comments: CommentDto[];
  activity: ActivityDto[];
  members: ActorDto[];
}

export type AddCommentInput = z.infer<typeof addCommentSchema>;
export type UpdateCommentInput = z.infer<typeof updateCommentSchema>;
export type ModerateCommentInput = z.infer<typeof moderateCommentSchema>;

export interface WorkItemDto {
  id: string;
  projectId: string;
  key: string;
  number: number;
  parentId: string | null;
  parentKey: string | null;
  sortOrder: number;
  depth: number;
  title: string;
  description: string;
  workflowId: string;
  statusId: string;
  status: string;
  statusCategory: string;
  priority: Priority;
  startDate: string | null;
  dueDate: string | null;
  assignee: ActorDto | null;
  claim: { actor: ActorDto; expiresAt: string } | null;
  result: { actor: ActorDto; body: string; createdAt: string } | null;
  predecessors: DependencyDto[];
  successors: DependencyDto[];
  blocked: boolean;
  version: number;
  archivedAt: string | null;
  hasChildren: boolean;
  createdBy: { id: string; displayName: string; kind: string };
  updatedBy: { id: string; displayName: string; kind: string };
  createdAt: string;
  updatedAt: string;
  fields?: WorkItemFieldDto[];
}

export function validateUtf8DescriptionSize(value: string): boolean {
  return new TextEncoder().encode(value).byteLength <= 65_536;
}
