"use client";

import Link from "next/link";
import { useMemo, useState, useEffect, useRef } from "react";
import type { WorkItemDto } from "@nodera/contracts";
import {
  Priority,
  Status,
  Responsible,
  usePolling,
} from "../../../../components/Work";
import {
  errorMessage,
  loadItems,
  ordered,
  type ViewProps,
} from "../../../../lib/tracker";
import {
  Check,
  ChevronRight,
  ChevronDown,
  Plus,
  Pencil,
  Move,
  Search,
  SquareCheck,
  X,
  CircleSlash,
} from "lucide-react";

const ROOT_BRANCH = "root";

function mergeItems(current: WorkItemDto[], incoming: WorkItemDto[]) {
  const byId = new Map(current.map((item) => [item.id, item]));
  for (const item of incoming) byId.set(item.id, item);
  return [...byId.values()];
}

export function TreeClient({
  project,
  members,
  workflows,
  startCreate,
  initialWorkflow,
  initialItems,
  initialNextCursor,
  pageSize,
  csrf,
  apiOrigin,
}: ViewProps & {
  startCreate: boolean;
  initialWorkflow?: string;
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
    startCreate ? null : undefined,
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
  const [workflowId, setWorkflowId] = useState(
    workflows.find((w) => w.id === initialWorkflow)?.id ?? workflows[0]?.id,
  );
  const [moving, setMoving] = useState<WorkItemDto | null>(null);
  const [choices, setChoices] = useState<WorkItemDto[]>([]);
  const [destination, setDestination] = useState("");
  const [anchor, setAnchor] = useState("");
  const [filters, setFilters] = useState({
    query: "",
    statusId: "",
    assigneeId: "",
    priority: "",
    blocked: "",
  });
  const filtered = !!Object.values(filters).some(Boolean);
  const [matches, setMatches] = useState<WorkItemDto[]>([]);
  const [searching, setSearching] = useState(false);
  const [revision, setRevision] = useState(0);
  const epoch = useRef(0);
  const isEditing =
    renaming !== null || creatingFor !== undefined || moving !== null;
  useEffect(() => {
    if (startCreate)
      window.history.replaceState(null, "", window.location.pathname);
  }, [startCreate]);
  useEffect(() => {
    if (!filtered) return;
    const controller = new AbortController();
    setSearching(true);
    const handle = setTimeout(async () => {
      try {
        const rows = await loadItems(
          { apiOrigin, csrf },
          project.id,
          {
            query: filters.query || undefined,
            statusId: filters.statusId || undefined,
            assigneeId:
              filters.assigneeId === "none"
                ? null
                : filters.assigneeId || undefined,
            priority: filters.priority || undefined,
            blocked: filters.blocked ? true : undefined,
          },
          controller.signal,
        );
        if (!controller.signal.aborted) {
          setMatches(rows);
          setTreeError("");
        }
      } catch (e) {
        if (!controller.signal.aborted) setTreeError(errorMessage(e));
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 200);
    return () => {
      controller.abort();
      clearTimeout(handle);
    };
  }, [filtered, filters, project.id, csrf, apiOrigin, revision]);
  async function refreshTree() {
    if (filtered) {
      setRevision((r) => r + 1);
      return;
    }
    const stamp = ++epoch.current;
    const updates = await Promise.all(
      [...loadedBranches].map(async (branch) => {
        const parentId = branch === ROOT_BRANCH ? null : branch;
        const limit = Math.max(
          pageSize,
          items.filter((i) => i.parentId === parentId).length,
        );
        const results: WorkItemDto[] = [];
        let cursor: string | null = null;
        do {
          const query = new URLSearchParams({
            depth: "1",
            limit: String(pageSize),
          });
          if (parentId) query.set("parentId", parentId);
          if (cursor) query.set("cursor", cursor);
          const data = await request(
            `/api/v1/projects/${project.id}/tree?${query}`,
          );
          results.push(...data.items);
          cursor = data.nextCursor;
        } while (cursor && results.length < limit);
        return { branch, results, cursor };
      }),
    );
    if (stamp !== epoch.current) return;
    setItems(
      mergeItems(
        [],
        updates.flatMap((u) => u.results),
      ),
    );
    setBranchCursors(
      Object.fromEntries(updates.map((u) => [u.branch, u.cursor])),
    );
  }
  usePolling(
    async () => {
      try {
        await refreshTree();
      } catch (e) {
        setTreeError(errorMessage(e));
      }
    },
    isEditing || pending || loadingBranches.size > 0,
  );
  async function openMove(item: WorkItemDto) {
    setError("");
    setTreeError("");
    setPending(true);
    try {
      const all = ordered(await loadItems({ apiOrigin, csrf }, project.id));
      const excluded = new Set([item.id]);
      for (const row of all)
        if (row.parentId && excluded.has(row.parentId)) excluded.add(row.id);
      setChoices(all.filter((row) => !excluded.has(row.id)));
      setMoving(item);
      setDestination(item.parentId ?? "");
      setAnchor("");
    } catch (e) {
      setTreeError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }
  async function move(event: React.FormEvent) {
    event.preventDefault();
    if (!moving) return;
    setPending(true);
    setError("");
    try {
      await request(`/api/v1/projects/${project.id}/commands/move_item`, {
        method: "POST",
        body: JSON.stringify({
          itemId: moving.id,
          parentId: destination || null,
          beforeSiblingId: anchor || null,
          expectedVersion: moving.version,
          idempotencyKey: crypto.randomUUID(),
        }),
      });
      const all = ordered(await loadItems({ apiOrigin, csrf }, project.id));
      const parents = new Set(expanded);
      let parent = destination;
      while (parent) {
        parents.add(parent);
        parent = all.find((i) => i.id === parent)?.parentId ?? "";
      }
      setItems(all);
      setLoadedBranches(
        new Set([
          ROOT_BRANCH,
          ...all.filter((i) => i.hasChildren).map((i) => i.id),
        ]),
      );
      setBranchCursors({});
      setExpanded(parents);
      setMoving(null);
      setRevision((r) => r + 1);
      setConfirmed("Moved " + moving.key + " and its children.");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPending(false);
    }
  }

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
    epoch.current++;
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
    epoch.current++;
    setCreatingFor(parentId);
    setCreateAttempt(null);
    setTitle(suggestedTitle);
    setError("");
  }

  async function createItem(event: React.FormEvent) {
    event.preventDefault();
    if (creatingFor === undefined) return;
    const parentId = creatingFor;
    const payload = { parentId, title, description: "", workflowId };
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
      setConfirmed(`Created ${result.data.key}.`);
      setRevision((r) => r + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Creation failed.");
    } finally {
      setPending(false);
    }
  }

  async function renameItem(event: React.FormEvent) {
    event.preventDefault();
    const item = (filtered ? matches : items).find(
      (candidate) => candidate.id === renaming,
    );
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
      setConfirmed("Renamed " + result.data.key + ".");
      setRevision((r) => r + 1);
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
      <div className="view-heading">
        <h1>Work items</h1>
        <div className="controls">
          <Link
            className="button"
            href={`/p/${project.id}/settings?section=workflows`}
          >
            Workflow settings
          </Link>
          {canWrite ? (
            <button
              className="button primary"
              aria-label="Create root work item"
              disabled={isEditing || pending}
              onClick={() => openCreate(null, "")}
            >
              <Plus size={16} />
              Create item
            </button>
          ) : (
            <span className="readonly" data-testid="read-only">
              Read-only
            </span>
          )}
        </div>
      </div>
      <div className="controls filters">
        <label className="search">
          <Search size={16} />
          <input
            type="search"
            maxLength={240}
            aria-label="Search work items"
            placeholder="Search by key or text"
            value={filters.query}
            disabled={isEditing}
            onChange={(e) => setFilters({ ...filters, query: e.target.value })}
          />
        </label>
        <select
          aria-label="Filter by status"
          disabled={isEditing}
          value={filters.statusId}
          onChange={(e) => setFilters({ ...filters, statusId: e.target.value })}
        >
          <option value="">All statuses</option>
          {workflows.map((w) => (
            <optgroup key={w.id} label={w.name}>
              {w.statuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <select
          aria-label="Filter by assignee"
          disabled={isEditing}
          value={filters.assigneeId}
          onChange={(e) =>
            setFilters({ ...filters, assigneeId: e.target.value })
          }
        >
          <option value="">All assignees</option>
          <option value="none">Unassigned</option>
          {members.map((m) => (
            <option key={m.principalId} value={m.principalId}>
              {m.displayName}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by priority"
          disabled={isEditing}
          value={filters.priority}
          onChange={(e) => setFilters({ ...filters, priority: e.target.value })}
        >
          <option value="">All priorities</option>
          {["urgent", "high", "normal", "low"].map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <button
          className={"button" + (filters.blocked ? " selected" : "")}
          disabled={isEditing}
          aria-pressed={!!filters.blocked}
          onClick={() =>
            setFilters({ ...filters, blocked: filters.blocked ? "" : "1" })
          }
        >
          <CircleSlash size={14} />
          Blocked
        </button>
        {filtered && (
          <button
            className="text-button"
            disabled={isEditing}
            onClick={() =>
              setFilters({
                query: "",
                statusId: "",
                assigneeId: "",
                priority: "",
                blocked: "",
              })
            }
          >
            Clear filters
          </button>
        )}
      </div>
      {moving && (
        <form className="create-panel" onSubmit={move}>
          <h2>Move {moving.key}</h2>
          <div className="controls">
            <label className="field">
              New parent
              <select
                value={destination}
                onChange={(e) => {
                  setDestination(e.target.value);
                  setAnchor("");
                }}
              >
                <option value="">Project root</option>
                {choices.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.key} · {i.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Position
              <select
                value={anchor}
                onChange={(e) => setAnchor(e.target.value)}
              >
                <option value="">Last</option>
                {choices
                  .filter((i) => i.parentId === (destination || null))
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      Before {i.key} · {i.title}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <div className="controls">
            <button className="button primary" disabled={pending}>
              Move branch
            </button>
            <button
              className="button"
              type="button"
              onClick={() => setMoving(null)}
            >
              Cancel
            </button>
          </div>
        </form>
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
      {creatingFor !== undefined && (
        <section className="create-panel">
          <h2>
            {creatingFor
              ? `Create child under ${(filtered ? matches : items).find((item) => item.id === creatingFor)?.key}`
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
            {workflows.length > 1 && (
              <label className="field">
                Workflow
                <select
                  value={workflowId}
                  onChange={(e) => setWorkflowId(e.target.value)}
                >
                  {workflows.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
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
      {filtered && (
        <p className="muted">
          {searching ? "Searching…" : matches.length + " matching items"}
        </p>
      )}
      <div className="tree-wrap">
        <table className="tree-table">
          <thead>
            <tr>
              <th>Work item</th>
              <th>Parent</th>
              <th>Status</th>
              <th>Responsible</th>
              <th>Created by</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {(filtered ? matches : visible).map((item) => (
              <tr key={item.id} data-testid={`work-item-row-${item.key}`}>
                <td>
                  <div
                    className="item-name"
                    style={{ paddingLeft: filtered ? 0 : item.depth * 18 }}
                  >
                    {item.hasChildren && !filtered ? (
                      <button
                        className="icon-button"
                        aria-label={`${expanded.has(item.id) ? "Collapse" : "Expand"} ${item.key}`}
                        onClick={() => toggle(item)}
                      >
                        {expanded.has(item.id) ? (
                          <ChevronDown size={15} />
                        ) : (
                          <ChevronRight size={15} />
                        )}
                      </button>
                    ) : (
                      <span style={{ width: 28 }} aria-hidden="true">
                        <SquareCheck size={15} color="#3566ca" />
                      </span>
                    )}
                    <Link
                      className="item-key"
                      href={`/p/${project.id}/items/${item.key}`}
                    >
                      {item.key}
                    </Link>
                    {item.blocked && (
                      <CircleSlash
                        size={14}
                        className="blocked"
                        aria-label="Blocked"
                      />
                    )}
                    {renaming === item.id ? (
                      <form onSubmit={renameItem}>
                        <div className="controls">
                          <input
                            aria-label={"New title for " + item.key}
                            value={title}
                            onChange={(e) => setTitle(e.target.value)}
                            autoFocus
                            required
                            maxLength={240}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") setRenaming(null);
                            }}
                          />
                          <button
                            className="icon-button"
                            aria-label="Save rename"
                            disabled={pending}
                          >
                            <Check size={15} />
                          </button>
                          <button
                            className="icon-button"
                            type="button"
                            aria-label="Cancel"
                            onClick={() => setRenaming(null)}
                          >
                            <X size={15} />
                          </button>
                        </div>
                        {error && (
                          <span className="error" role="alert">
                            {error}
                          </span>
                        )}
                      </form>
                    ) : (
                      <Link
                        className="item-title"
                        href={`/p/${project.id}/items/${item.key}`}
                      >
                        {item.title}
                      </Link>
                    )}
                    <Priority item={item} />
                  </div>
                </td>
                <td className="muted" data-testid={`parent-${item.key}`}>
                  {item.parentKey ?? "Project root"}
                </td>
                <td>
                  <Status item={item} />
                </td>
                <td>
                  <Responsible item={item} />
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
                          className="icon-button"
                          title="Add child"
                          disabled={pending || isEditing}
                          aria-label={"Add child to " + item.key}
                          onClick={() => openCreate(item.id, "")}
                        >
                          <Plus size={15} />
                        </button>
                        <button
                          className="icon-button"
                          title="Rename"
                          disabled={pending || isEditing}
                          aria-label={"Rename " + item.key}
                          onClick={() => {
                            epoch.current++;
                            setRenaming(item.id);
                            setTitle(item.title);
                            setError("");
                          }}
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          className="icon-button"
                          title="Move or reorder"
                          disabled={pending || isEditing}
                          aria-label={"Move " + item.key}
                          onClick={() => void openMove(item)}
                        >
                          <Move size={15} />
                        </button>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
            {(filtered ? matches : visible).length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  {filtered
                    ? "No matches. Try changing a filter."
                    : "No work yet. Create an item to get started."}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {!filtered && (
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
      )}
    </>
  );
}
