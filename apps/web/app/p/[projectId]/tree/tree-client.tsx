"use client";

import Link from "next/link";
import { useState } from "react";
import type { ProjectDto, WorkItemDto } from "@nodera/contracts";

export function TreeClient({
  project,
  initialItems,
  csrf,
  apiOrigin,
}: {
  project: ProjectDto;
  initialItems: WorkItemDto[];
  csrf: string;
  apiOrigin: string;
}) {
  const [items, setItems] = useState(initialItems);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [creatingFor, setCreatingFor] = useState<string | null | undefined>(
    undefined,
  );
  const [renaming, setRenaming] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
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

  async function refresh(message?: string) {
    const tree = await request(`/api/v1/projects/${project.id}/tree`);
    setItems(tree.items);
    if (message) setConfirmed(message);
  }

  async function createItem(event: React.FormEvent) {
    event.preventDefault();
    if (creatingFor === undefined) return;
    setPending(true);
    setError("");
    try {
      const result = await request(
        `/api/v1/projects/${project.id}/commands/create_item`,
        {
          method: "POST",
          body: JSON.stringify({
            parentId: creatingFor,
            title,
            description: "",
            idempotencyKey: crypto.randomUUID(),
          }),
        },
      );
      setTitle("");
      setCreatingFor(undefined);
      await refresh(`Created ${result.data.key} as a persisted work item.`);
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
      setRenaming(null);
      setTitle("");
      await refresh(
        `Renamed ${result.data.key}; its permanent key is unchanged.`,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Rename failed.");
    } finally {
      setPending(false);
    }
  }

  function toggle(id: string) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const visible = items.filter((item) => {
    let parentId = item.parentId;
    while (parentId) {
      if (!expanded.has(parentId)) return false;
      parentId =
        items.find((candidate) => candidate.id === parentId)?.parentId ?? null;
    }
    return true;
  });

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
      <div className="toolbar">
        <div>
          <Link className="item-key" href="/projects">
            ← Projects
          </Link>{" "}
          <span className="muted">· {project.key} project</span>
        </div>
        <div>
          {canWrite ? (
            <button
              className="button primary"
              onClick={() => {
                setCreatingFor(null);
                setTitle("Publish mobile app");
                setError("");
              }}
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
                onClick={() => setCreatingFor(undefined)}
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
                        onClick={() => toggle(item.id)}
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
                          onClick={() => {
                            setCreatingFor(item.id);
                            setTitle("Sign-in");
                            setError("");
                          }}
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
      <p className="help">
        Expand a row to reveal persisted children. Item keys open stable direct
        links.
      </p>
    </>
  );
}
