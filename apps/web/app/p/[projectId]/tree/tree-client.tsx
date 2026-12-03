"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import type { ProjectDto, WorkItemDto } from "@nodera/contracts";

const ROOT_BRANCH = "root";

function mergeItems(current: WorkItemDto[], incoming: WorkItemDto[]) {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()];
}

export function TreeClient({
  project,
  initialItems,
  initialNextCursor,
  pageSize,
  csrf,
  apiOrigin,
}: {
  project: ProjectDto;
  initialItems: WorkItemDto[];
  initialNextCursor: string | null;
  pageSize: number;
  csrf: string;
  apiOrigin: string;
}) {
  const [items, setItems] = useState(initialItems);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [branchCursors, setBranchCursors] = useState<
    Record<string, string | null>
  >({ [ROOT_BRANCH]: initialNextCursor });
  const [loadedBranches, setLoadedBranches] = useState<Set<string>>(
    new Set([ROOT_BRANCH]),
  );
  const [loadingBranches, setLoadingBranches] = useState<Set<string>>(
    new Set(),
  );
  const [creatingFor, setCreatingFor] = useState<string | null | undefined>(
    undefined,
  );
  const [createAttempt, setCreateAttempt] = useState<{
    idempotencyKey: string;
    payload: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [treeError, setTreeError] = useState("");
  const [confirmed, setConfirmed] = useState("");
  const canWrite = project.permissions.canWrite;
  const agentChildren = items.filter(
    (item) => item.createdBy.kind === "agent",
  ).length;

  async function request(path: string, options?: RequestInit) {
    const response = await fetch(`${apiOrigin}${path}`, {
      ...options,
      credentials: "include",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": csrf,
        ...options?.headers,
      },
    });
    const body = await response.json();
    if (!response.ok) {
      const failure = new Error(
        body.error?.message ?? "The request failed.",
      ) as Error & { status?: number };
      failure.status = response.status;
      throw failure;
    }
    return body;
  }

  async function loadBranch(parentId: string | null, cursor: string | null) {
    const branch = parentId ?? ROOT_BRANCH;
    setLoadingBranches((current) => new Set(current).add(branch));
    setTreeError("");
    const query = new URLSearchParams({
      depth: "1",
      limit: String(pageSize),
    });
    if (parentId) query.set("parentId", parentId);
    if (cursor) query.set("cursor", cursor);
    try {
      const tree = await request(
        `/api/v1/projects/${project.id}/tree?${query}`,
      );
      setItems((current) => mergeItems(current, tree.items));
      setBranchCursors((current) => ({
        ...current,
        [branch]: tree.nextCursor,
      }));
      setLoadedBranches((current) => new Set(current).add(branch));
    } catch (cause) {
      setTreeError(
        cause instanceof Error ? cause.message : "Loading children failed.",
      );
    } finally {
      setLoadingBranches((current) => {
        const next = new Set(current);
        next.delete(branch);
        return next;
      });
    }
  }

  function openCreate(parentId: string | null, suggestedTitle: string) {
    setCreatingFor(parentId);
    setCreateAttempt(null);
    setTitle(suggestedTitle);
    setError("");
  }

  async function createItem(event: React.FormEvent) {
    event.preventDefault();
    if (creatingFor === undefined) return;
    const parentId = creatingFor;
    const payload = { parentId, title, description: "" };
    const serializedPayload = JSON.stringify(payload);
    const attempt =
      createAttempt?.payload === serializedPayload
        ? createAttempt
        : { idempotencyKey: crypto.randomUUID(), payload: serializedPayload };
    setCreateAttempt(attempt);
    setPending(true);
    setError("");
    try {
      const result = await request(
        `/api/v1/projects/${project.id}/commands/create_item`,
        {
          method: "POST",
          body: JSON.stringify({
            ...payload,
            idempotencyKey: attempt.idempotencyKey,
          }),
        },
      );
      setItems((current) => {
        const merged = mergeItems(current, [result.data]);
        if (!parentId) return merged;
        return merged.map((item) =>
          item.id === parentId ? { ...item, hasChildren: true } : item,
        );
      });
      if (parentId) await expandBranch(parentId);
      setTitle("");
      setCreatingFor(undefined);
      setCreateAttempt(null);
      setConfirmed(`Created ${result.data.key} as a persisted work item.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Creation failed.");
    } finally {
      setPending(false);
    }
  }

  async function renameItem(event: React.FormEvent) {
    event.preventDefault();
    const item = items.find((candidate) => candidate.id === renaming);
    if (!item) return;
    setPending(true);
    setError("");
    try {
      const result = await request(
        `/api/v1/projects/${project.id}/commands/update_item`,
        {
          method: "POST",
          body: JSON.stringify({
            itemId: item.id,
            title,
            expectedVersion: item.version,
            idempotencyKey: crypto.randomUUID(),
          }),
        },
      );
      setItems((current) => mergeItems(current, [result.data]));
      setRenaming(null);
      setTitle("");
      setConfirmed(
        `Renamed ${result.data.key}; its permanent key is unchanged.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Rename failed.");
    } finally {
      setPending(false);
    }
  }

  async function expandBranch(parentId: string) {
    setExpanded((current) => new Set(current).add(parentId));
    if (!loadedBranches.has(parentId)) await loadBranch(parentId, null);
  }

  function toggle(item: WorkItemDto) {
    if (expanded.has(item.id)) {
      setExpanded((current) => {
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
      return;
    }
    void expandBranch(item.id);
  }

  const visible = useMemo(() => {
    const byParent = new Map<string | null, WorkItemDto[]>();
    for (const item of items) {
      const siblings = byParent.get(item.parentId) ?? [];
      siblings.push(item);
      byParent.set(item.parentId, siblings);
    }
    for (const siblings of byParent.values())
      siblings.sort(
        (left, right) =>
          left.sortOrder - right.sortOrder || left.id.localeCompare(right.id),
      );
    const rows: WorkItemDto[] = [];
    const visited = new Set<string>();
    const append = (parentId: string | null, depth: number) => {
      for (const item of byParent.get(parentId) ?? []) {
        if (visited.has(item.id)) continue;
        visited.add(item.id);
        rows.push({ ...item, depth });
        if (expanded.has(item.id)) append(item.id, depth + 1);
      }
    };
    append(null, 0);
    return rows;
  }, [items, expanded]);

  return (
    <>
      {agentChildren > 0 && (
        <div className="notice" data-testid="mcp-notice">
          <strong>{agentChildren} child added over MCP</strong>
          <span>
            The external planner added work under{" "}
            {
              items.find(
                (item) =>
                  item.id ===
                  items.find((child) => child.createdBy.kind === "agent")
                    ?.parentId,
              )?.key
            }
            . Both identities see the same persisted records.
          </span>
        </div>
      )}
      {confirmed && (
        <p className="notice" role="status">
          {confirmed}
        </p>
      )}
      {treeError && (
        <p className="error" role="alert">
          {treeError}
        </p>
      )}
      <div className="toolbar">
        <div>
          <Link className="item-key" href="/projects">
            ← Projects
          </Link>{" "}
          <span className="muted">· {project.key} project</span>
        </div>
        <div className="row-actions">
          <Link className="button" href={`/p/${project.id}/settings`}>
            Workflow settings
          </Link>
          {canWrite ? (
            <button
              className="button primary"
              onClick={() => openCreate(null, "Publish mobile app")}
            >
              Create root work item
            </button>
          ) : (
            <span className="readonly" data-testid="read-only">
              Read-only
            </span>
          )}
        </div>
      </div>
      {creatingFor !== undefined && (
        <section className="create-panel">
          <h2>
            {creatingFor
              ? `Create child under ${items.find((item) => item.id === creatingFor)?.key}`
              : "Create root work item"}
          </h2>
          <form onSubmit={createItem}>
            <div className="field">
              <label htmlFor="work-item-title">Work item title</label>
              <input
                id="work-item-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                required
                maxLength={240}
                autoFocus
              />
            </div>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="actions">
              <button
                className="button primary"
                disabled={pending}
                type="submit"
              >
                {pending ? "Saving…" : "Save work item"}
              </button>
              <button
                className="button"
                type="button"
                onClick={() => {
                  setCreatingFor(undefined);
                  setCreateAttempt(null);
                }}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}
      {renaming && (
        <section className="create-panel">
          <h2>Rename {items.find((item) => item.id === renaming)?.key}</h2>
          <form onSubmit={renameItem}>
            <div className="field">
              <label htmlFor="rename-title">
                New title for {items.find((item) => item.id === renaming)?.key}
              </label>
              <input
                id="rename-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                required
                maxLength={240}
                autoFocus
              />
            </div>
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <div className="actions">
              <button
                className="button primary"
                disabled={pending}
                type="submit"
              >
                Save rename
              </button>
              <button
                className="button"
                type="button"
                onClick={() => setRenaming(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </section>
      )}
      <div className="tree-wrap">
        <table className="tree-table">
          <thead>
            <tr>
              <th>Work item</th>
              <th>Parent</th>
              <th>Status</th>
              <th>Created by</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {visible.map((item) => (
              <tr key={item.id} data-testid={`work-item-row-${item.key}`}>
                <td>
                  <div
                    className="item-name"
                    style={{ paddingLeft: item.depth * 26 }}
                  >
                    {item.hasChildren ? (
                      <button
                        className="icon-button"
                        aria-label={`${expanded.has(item.id) ? "Collapse" : "Expand"} ${item.key}`}
                        onClick={() => toggle(item)}
                      >
                        {expanded.has(item.id) ? "⌄" : "›"}
                      </button>
                    ) : (
                      <span style={{ width: 28 }} aria-hidden="true">
                        □
                      </span>
                    )}
                    <Link
                      className="item-key"
                      href={`/p/${project.id}/items/${item.key}`}
                    >
                      {item.key}
                    </Link>
                    <Link
                      className="item-title"
                      href={`/p/${project.id}/items/${item.key}`}
                    >
                      {item.title}
                    </Link>
                  </div>
                </td>
                <td className="muted" data-testid={`parent-${item.key}`}>
                  {item.parentKey ?? "Project root"}
                </td>
                <td>
                  <span className="status">{item.status}</span>
                </td>
                <td className="creator" data-testid={`creator-${item.key}`}>
                  {item.createdBy.displayName}
                  {item.createdBy.kind === "agent" ? " · MCP" : ""}
                </td>
                <td>
                  <div className="row-actions">
                    {canWrite && (
                      <>
                        <button
                          className="button small"
                          aria-label={`Add child to ${item.key}`}
                          onClick={() => openCreate(item.id, "Sign-in")}
                        >
                          Add child
                        </button>
                        <button
                          className="button small"
                          aria-label={`Rename ${item.key}`}
                          onClick={() => {
                            setRenaming(item.id);
                            setTitle(item.title);
                            setError("");
                          }}
                        >
                          Rename
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {visible.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
                  No work yet. Create the first root item to begin this project.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="actions" aria-label="Tree pagination">
        {branchCursors[ROOT_BRANCH] && (
          <button
            className="button"
            disabled={loadingBranches.has(ROOT_BRANCH)}
            onClick={() =>
              void loadBranch(null, branchCursors[ROOT_BRANCH] ?? null)
            }
          >
            {loadingBranches.has(ROOT_BRANCH)
              ? "Loading…"
              : "Load more root work items"}
          </button>
        )}
        {[...expanded].map((parentId) => {
          const cursor = branchCursors[parentId];
          const parent = items.find((item) => item.id === parentId);
          if (!cursor || !parent) return null;
          return (
            <button
              className="button"
              key={parentId}
              disabled={loadingBranches.has(parentId)}
              onClick={() => void loadBranch(parentId, cursor)}
            >
              {loadingBranches.has(parentId)
                ? "Loading…"
                : `Load more children under ${parent.key}`}
            </button>
          );
        })}
      </div>
      <p className="help">
        Expand a row to fetch persisted children. Continuation buttons load the
        next sibling page, and item keys open stable direct links.
      </p>
    </>
  );
}
