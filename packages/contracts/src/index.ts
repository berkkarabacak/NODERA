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
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const idSchema = z.string().uuid();
export const idempotencyKeySchema = z.string().uuid();
export const titleSchema = z.string().trim().min(1).max(240);

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  key: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/),
});

export const createItemSchema = z.object({
  projectId: idSchema,
  parentId: idSchema.nullable().default(null),
  title: titleSchema,
  description: z.string().max(65_536).default(""),
  idempotencyKey: idempotencyKeySchema,
});

export const updateItemSchema = z.object({
  projectId: idSchema,
  itemId: idSchema,
  title: titleSchema,
  expectedVersion: z.number().int().positive(),
  idempotencyKey: idempotencyKeySchema,
});

export const moveItemSchema = z.object({
  projectId: idSchema,
  itemId: idSchema,
  parentId: idSchema.nullable(),
  beforeSiblingId: idSchema.nullable().default(null),
  expectedVersion: z.number().int().positive(),
  idempotencyKey: idempotencyKeySchema,
});

export type MoveItemInput = z.infer<typeof moveItemSchema>;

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
export type GetSubtreeInput = z.infer<typeof getSubtreeSchema>;
export type PromoteChildrenInput = z.infer<typeof promoteChildrenSchema>;
export type ArchiveItemsInput = z.infer<typeof archiveItemsSchema>;
export type RestoreItemsInput = z.infer<typeof restoreItemsSchema>;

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
  status: string;
  statusCategory: string;
  version: number;
  archivedAt: string | null;
  hasChildren: boolean;
  createdBy: { id: string; displayName: string; kind: string };
  updatedBy: { id: string; displayName: string; kind: string };
  createdAt: string;
  updatedAt: string;
}

export function validateUtf8DescriptionSize(value: string): boolean {
  return new TextEncoder().encode(value).byteLength <= 65_536;
}
