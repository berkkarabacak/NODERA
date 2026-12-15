import type {
  WorkItemDto,
  ProjectDto,
  WorkflowDto,
  MemberDto,
} from "@nodera/contracts";

export interface Connection {
  apiOrigin: string;
  csrf: string;
}
export interface ViewProps extends Connection {
  project: ProjectDto;
  workflows: WorkflowDto[];
  members: MemberDto[];
}
export interface SearchPage {
  items: WorkItemDto[];
  total: number;
  nextOffset: number | null;
}
export interface Summary {
  total: number;
  done: number;
  leaves: number;
  progress: number;
  overdue: number;
  blocked: number;
  today: string;
}
export function requestClient({ apiOrigin, csrf }: Connection) {
  return async function request<T>(
    path: string,
    payload?: object,
    method = payload === undefined ? "GET" : "POST",
  ): Promise<T> {
    const response = await fetch(apiOrigin + path, {
      credentials: "include",
      method,
      headers: payload
        ? { "content-type": "application/json", "x-csrf-token": csrf }
        : {},
      body: payload ? JSON.stringify(payload) : undefined,
      cache: "no-store",
    });
    const data = await response.json();
    if (!response.ok) {
      const reason = data.error?.details?.reasonCode;
      const message =
        response.status === 409 && data.error?.code === "VERSION_CONFLICT"
          ? "This item changed. Refresh to review the latest version."
          : (data.error?.message ?? "Request failed.");
      throw new Error(message + (reason ? " (" + reason + ")" : ""));
    }
    return data as T;
  };
}
export function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : "Request failed. Try again.";
}

export async function loadItems(
  connection: Connection,
  projectId: string,
  filters: object = {},
  signal?: AbortSignal,
) {
  const items = new Map<string, WorkItemDto>();
  let offset: number | null = 0;
  do {
    signal?.throwIfAborted();
    const page: SearchPage = await requestClient(connection)<SearchPage>(
      `/api/v1/projects/${projectId}/search`,
      { ...filters, offset, limit: 200 },
    );
    for (const item of page.items) items.set(item.id, item);
    offset = page.nextOffset;
  } while (offset !== null);
  return [...items.values()];
}
export function ordered(items: WorkItemDto[], collapsed = new Set<string>()) {
  const byParent = new Map<string | null, WorkItemDto[]>();
  for (const item of items) {
    const group = byParent.get(item.parentId) ?? [];
    group.push(item);
    byParent.set(item.parentId, group);
  }
  const rows: WorkItemDto[] = [];
  function visit(parent: string | null, depth: number) {
    for (const item of (byParent.get(parent) ?? []).sort(
      (a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id),
    )) {
      rows.push({ ...item, depth });
      if (!collapsed.has(item.id)) visit(item.id, depth + 1);
    }
  }
  visit(null, 0);
  return rows;
}
