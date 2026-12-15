"use client";

import { useState, useEffect, useRef } from "react";
import type {
  FieldCatalogDto,
  ItemCollaborationDto,
  ItemTransitionDto,
  WorkItemDto,
} from "@nodera/contracts";
import { ItemCollaborationClient } from "./collaboration-client";
import { ItemDescriptionClient } from "./description-client";
import { ItemFieldsClient } from "./fields-client";
import { ItemTransitionsClient } from "./transitions-client";

import Link from "next/link";
import {
  errorMessage,
  requestClient,
  loadItems,
} from "../../../../../lib/tracker";
import { Status, usePolling } from "../../../../../components/Work";
import { Bot, Link2, Plus, X } from "lucide-react";
import { SafeMarkdown } from "./safe-markdown";

export function ItemDetailsClient({
  projectId,
  initialItem,
  initialTransitions,
  initialCollaboration,
  catalog,
  actorId,
  canWrite,
  canAdminister,
  csrf,
  apiOrigin,
}: {
  projectId: string;
  initialItem: WorkItemDto;
  initialTransitions: ItemTransitionDto[];
  initialCollaboration: ItemCollaborationDto;
  catalog: FieldCatalogDto;
  actorId: string;
  canWrite: boolean;
  canAdminister: boolean;
  csrf: string;
  apiOrigin: string;
}) {
  const [item, setItem] = useState(initialItem);
  const [transitions, setTransitions] = useState(initialTransitions);
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [children, setChildren] = useState<WorkItemDto[]>([]);
  const [command, setCommand] = useState("");
  const [draft, setDraft] = useState("");
  const [options, setOptions] = useState<WorkItemDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [syncError, setSyncError] = useState("");
  const request = requestClient({ apiOrigin, csrf });
  const root = "/api/v1/projects/" + projectId;
  const base = root + "/items/" + item.id;
  const itemUrl = "/p/" + projectId + "/items/";
  const attempt = useRef({ key: "", payload: "" });
  const sequence = useRef(0);
  async function refresh() {
    const seq = ++sequence.current;
    try {
      const [next, choices] = await Promise.all([
        request<WorkItemDto>(base),
        request<{ transitions: ItemTransitionDto[] }>(base + "/transitions"),
      ]);
      const rows: WorkItemDto[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({
          parentId: item.id,
          depth: "1",
          limit: "100",
        });
        if (cursor) params.set("cursor", cursor);
        const branch: { items: WorkItemDto[]; nextCursor: string | null } =
          await request(root + "/tree?" + params);
        // The first subtree page includes the selected parent as its anchor.
        rows.push(...branch.items.filter((row) => row.parentId === item.id));
        cursor = branch.nextCursor;
      } while (cursor);
      if (seq !== sequence.current) return;
      setItem((old) => (next.version >= old.version ? next : old));
      setChildren(rows);
      setTransitions(choices.transitions);
      setRefreshSignal((r) => r + 1);
      setSyncError("");
    } catch (e) {
      setSyncError(errorMessage(e));
    }
  }
  useEffect(() => {
    void refresh();
    return () => {
      sequence.current++;
    };
  }, [item.id]);
  usePolling(refresh, busy || !!command, 5000);
  async function open(name: string) {
    sequence.current++;
    setNotice("");
    setError("");
    setDraft("");
    setCommand(name);
    if (name === "add_dependency") {
      try {
        const rows = await loadItems({ apiOrigin, csrf }, projectId);
        setOptions(
          rows.filter(
            (i) =>
              i.id !== item.id && !item.predecessors.some((p) => p.id === i.id),
          ),
        );
      } catch (e) {
        setError(errorMessage(e));
      }
    }
  }
  async function save(name: string, fields: object) {
    if (busy) return;
    sequence.current++;
    setBusy(true);
    setError("");
    setNotice("");
    const input =
      name === "create_item"
        ? { parentId: item.id, ...fields }
        : { itemId: item.id, expectedVersion: item.version, ...fields };
    const payload = JSON.stringify({ name, input });
    if (payload !== attempt.current.payload)
      attempt.current = { payload, key: crypto.randomUUID() };
    try {
      const result = await request<{ data: WorkItemDto }>(
        root + "/commands/" + name,
        { ...input, idempotencyKey: attempt.current.key },
      );
      attempt.current = { key: "", payload: "" };
      setCommand("");
      setDraft("");
      if (name !== "create_item") itemChanged(result.data);
      setNotice(
        name === "create_item"
          ? "Created " + result.data.key + "."
          : name === "report_result"
            ? "Result reported."
            : "Changes saved.",
      );
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const itemChanged = (nextItem: WorkItemDto) => {
    sequence.current++;
    setItem(nextItem);
    setRefreshSignal((current) => current + 1);
  };
  return (
    <article className="detail-card">
      <span className="project-key">{item.key}</span>
      <h1 data-testid="item-detail-title">{item.title}</h1>
      {syncError && (
        <p className="error" role="alert">
          {syncError}
        </p>
      )}
      <div className="detail-layout">
        <div className="detail-main">
          <ItemDescriptionClient
            projectId={projectId}
            item={item}
            canWrite={canWrite}
            csrf={csrf}
            apiOrigin={apiOrigin}
            onSaved={itemChanged}
          />
          <section className="related">
            <div className="split">
              <h2>
                Children <span className="muted">{children.length}</span>
              </h2>
              {canWrite && (
                <button
                  className="button small"
                  disabled={!!command || busy}
                  onClick={() => void open("create_item")}
                >
                  <Plus size={14} />
                  Add child
                </button>
              )}
            </div>
            {children.map((child) => (
              <Link
                className="child-row"
                href={itemUrl + child.key}
                key={child.id}
              >
                <span className="item-key">{child.key}</span>
                <span>{child.title}</span>
                <Status item={child} />
              </Link>
            ))}
            {command === "create_item" && (
              <form
                className="controls"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(command, { title: draft });
                }}
              >
                <input
                  aria-label="Child title"
                  placeholder="Child title"
                  maxLength={240}
                  autoFocus
                  required
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <button className="button primary" disabled={busy}>
                  Create child
                </button>
                <button
                  type="button"
                  className="button"
                  onClick={() => setCommand("")}
                >
                  Cancel
                </button>
              </form>
            )}
          </section>
          <section className="related">
            <div className="split">
              <h2>Dependencies</h2>
              {canWrite && (
                <button
                  className="button small"
                  disabled={!!command || busy}
                  onClick={() => void open("add_dependency")}
                >
                  <Link2 size={14} />
                  Add blocker
                </button>
              )}
            </div>
            {item.predecessors.length === 0 && item.successors.length === 0 && (
              <span className="muted">No dependencies</span>
            )}
            {item.predecessors.map((p) => (
              <div key={p.id} className="child-row">
                <span
                  className={p.statusCategory === "done" ? "muted" : "blocked"}
                >
                  {p.statusCategory === "done" ? "Resolved" : "Blocked by"}
                </span>
                <Link href={itemUrl + p.key}>
                  {p.key} {p.title}
                </Link>
                {canWrite && (
                  <button
                    className="icon-button"
                    disabled={busy || !!command}
                    aria-label={"Remove blocker " + p.key}
                    onClick={() =>
                      void save("remove_dependency", { predecessorId: p.id })
                    }
                  >
                    <X size={15} />
                  </button>
                )}
              </div>
            ))}
            {item.successors.map((p) => (
              <Link key={p.id} className="child-row" href={itemUrl + p.key}>
                <span>Blocks</span>
                <span>
                  {p.key} {p.title}
                </span>
              </Link>
            ))}
            {command === "add_dependency" && (
              <form
                className="controls"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(command, { predecessorId: draft });
                }}
              >
                <select
                  value={draft}
                  aria-label="Predecessor"
                  required
                  onChange={(e) => setDraft(e.target.value)}
                >
                  <option value="">Select a work item</option>
                  {options.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.key} · {i.title}
                    </option>
                  ))}
                </select>
                <button className="button primary" disabled={busy || !draft}>
                  Link blocker
                </button>
                <button
                  type="button"
                  className="button"
                  onClick={() => setCommand("")}
                >
                  Cancel
                </button>
              </form>
            )}
          </section>
          <section className="related">
            <div className="split">
              <h2>Result</h2>
              {canWrite && (
                <button
                  className="button small"
                  disabled={!!command || busy}
                  onClick={() => void open("report_result")}
                >
                  Report result
                </button>
              )}
            </div>
            {item.result ? (
              <div data-testid="item-result">
                <strong>{item.result.actor.displayName}</strong>{" "}
                <span className="muted">
                  {new Date(item.result.createdAt).toISOString().slice(0, 10)}
                </span>
                <SafeMarkdown testId="result-body" body={item.result.body} />
              </div>
            ) : (
              <span className="muted">No result reported</span>
            )}
            {command === "report_result" && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(command, { body: draft });
                }}
              >
                <label className="field">
                  Work completed
                  <textarea
                    autoFocus
                    value={draft}
                    required
                    maxLength={65536}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                </label>
                <div className="controls">
                  <button className="button primary" disabled={busy}>
                    Post result
                  </button>
                  <button
                    type="button"
                    className="button"
                    onClick={() => setCommand("")}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
          </section>
          {catalog.fields.length > 0 && (
            <ItemFieldsClient
              projectId={projectId}
              item={item}
              catalog={catalog}
              canWrite={canWrite}
              csrf={csrf}
              apiOrigin={apiOrigin}
              onSaved={(nextItem, nextTransitions) => {
                setTransitions(nextTransitions);
                itemChanged(nextItem);
              }}
            />
          )}
        </div>
        <aside className="detail-side">
          <ItemTransitionsClient
            projectId={projectId}
            item={item}
            transitions={transitions}
            onItemChange={itemChanged}
            onTransitionsChange={setTransitions}
            csrf={csrf}
            apiOrigin={apiOrigin}
          />
          <div className="split">
            <h2>Details</h2>
            {canWrite && (
              <button
                className="button small"
                disabled={busy || !!command}
                onClick={() => void open("update_item")}
              >
                Edit details
              </button>
            )}
          </div>
          {command === "update_item" ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                void save(command, {
                  assigneeId: data.get("assignee") || null,
                  startDate: data.get("start") || null,
                  dueDate: data.get("due") || null,
                  priority: data.get("priority"),
                });
              }}
            >
              <label className="field">
                Assignee
                <select name="assignee" defaultValue={item.assignee?.id ?? ""}>
                  <option value="">Unassigned</option>
                  {initialCollaboration.members.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                Priority
                <select name="priority" defaultValue={item.priority}>
                  {["low", "normal", "high", "urgent"].map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                Start date
                <input
                  type="date"
                  name="start"
                  defaultValue={item.startDate ?? ""}
                />
              </label>
              <label className="field">
                Due date
                <input
                  type="date"
                  name="due"
                  defaultValue={item.dueDate ?? ""}
                />
              </label>
              <div className="controls">
                <button className="button primary" disabled={busy}>
                  Save details
                </button>
                <button
                  className="button"
                  type="button"
                  onClick={() => setCommand("")}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <dl className="detail-grid">
              <dt>Assignee</dt>
              <dd>{item.assignee?.displayName ?? "Unassigned"}</dd>
              {item.claim && (
                <>
                  <dt>Claimed by</dt>
                  <dd data-testid="claim-owner">
                    {item.claim.actor.kind === "agent" && <Bot size={14} />}{" "}
                    {item.claim.actor.displayName}
                    <small>
                      Until{" "}
                      {new Date(item.claim.expiresAt)
                        .toISOString()
                        .slice(11, 16)}{" "}
                      UTC
                    </small>
                  </dd>
                </>
              )}
              <dt>Priority</dt>
              <dd className="capitalize">{item.priority}</dd>
              <dt>Start date</dt>
              <dd>{item.startDate ?? "—"}</dd>
              <dt>Due date</dt>
              <dd>{item.dueDate ?? "—"}</dd>
              <dt>Parent</dt>
              <dd data-testid="item-detail-parent">
                {item.parentKey ? (
                  <Link href={itemUrl + item.parentKey}>{item.parentKey}</Link>
                ) : (
                  "Project root"
                )}
              </dd>
              <dt>Created by</dt>
              <dd data-testid="item-detail-creator">
                <span data-testid="item-detail-owner">
                  {item.createdBy.displayName}
                </span>
                {item.createdBy.kind === "agent" ? " · MCP" : ""}
              </dd>
              <dt>Item ID</dt>
              <dd className="item-key">{item.id}</dd>
            </dl>
          )}
        </aside>
        {(notice || error) && (
          <p
            className={
              error ? "error detail-feedback" : "notice detail-feedback"
            }
            role={error ? "alert" : "status"}
          >
            {error || notice}
          </p>
        )}
        <div className="detail-conversation">
          <ItemCollaborationClient
            projectId={projectId}
            itemId={item.id}
            initialComments={initialCollaboration.comments}
            initialActivity={initialCollaboration.activity}
            members={initialCollaboration.members}
            actorId={actorId}
            canWrite={canWrite}
            canAdminister={canAdminister}
            refreshSignal={refreshSignal}
            csrf={csrf}
            apiOrigin={apiOrigin}
          />
        </div>
      </div>
    </article>
  );
}
