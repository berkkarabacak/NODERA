"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  CalendarDays,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  CircleSlash,
  GripVertical,
  Plus,
  RefreshCw,
  Search,
  CornerDownRight,
} from "lucide-react";
import type { WorkItemDto, WorkflowDto } from "@nodera/contracts";
import {
  loadItems,
  ordered,
  errorMessage,
  requestClient,
  type ViewProps,
} from "../lib/tracker";
import { Priority, Responsible, Status, usePolling } from "./Work";
import { schedule, dayNumber, dateLabel } from "../lib/timeline";

export function ProjectView(props: ViewProps & { view: "board" | "roadmap" }) {
  const { view, project, workflows, members } = props;
  const [items, setItems] = useState<WorkItemDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [query, setQuery] = useState("");
  const [person, setPerson] = useState("");
  const [workflowId, setWorkflowId] = useState(workflows[0]?.id);
  const [drag, setDrag] = useState<WorkItemDto | null>(null);
  const [message, setMessage] = useState("");
  const [rejected, setRejected] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef(0);
  const workflow = workflows.find((w) => w.id === workflowId);
  const isBoard = view === "board";
  async function refresh() {
    const id = ++requestId.current;
    try {
      const data = await loadItems(props, project.id);
      if (id === requestId.current) {
        setItems(data);
        setError("");
      }
    } catch (e) {
      if (id === requestId.current) setError(errorMessage(e));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }
  useEffect(() => {
    void refresh();
    return () => {
      requestId.current++;
    };
  }, [project.id]);
  usePolling(refresh, pending || !!drag);
  const canWrite = project.permissions.canWrite && !project.archivedAt;
  async function transition(item: WorkItemDto, target: string) {
    if (!canWrite || pending || item.statusId === target) return;
    setPending(true);
    setMessage("");
    setRejected(false);
    setError("");
    requestId.current++;
    try {
      const result = await requestClient(props)<{ data: WorkItemDto }>(
        `/api/v1/projects/${project.id}/commands/transition_item`,
        {
          itemId: item.id,
          toStatusId: target,
          expectedVersion: item.version,
          idempotencyKey: crypto.randomUUID(),
        },
      );
      setItems((current) =>
        current.map((old) => (old.id === item.id ? result.data : old)),
      );
      await refresh();
      setMessage(item.key + " moved to " + result.data.status + ".");
    } catch (e) {
      await refresh();
      setRejected(true);
      setMessage(errorMessage(e) + " Open " + item.key + " for requirements.");
    } finally {
      setPending(false);
    }
  }
  const cards = items.filter(
    (item) =>
      item.workflowId === workflowId &&
      (!person ||
        (person === "none"
          ? !item.assignee && !item.claim
          : item.assignee?.id === person || item.claim?.actor.id === person)) &&
      (item.key + " " + item.title)
        .toLowerCase()
        .includes(query.toLowerCase().trim()),
  );
  const base = "/p/" + project.id;
  return (
    <>
      <div className="view-heading">
        <h1>{isBoard ? "Board" : "Roadmap"}</h1>
        <div className="controls">
          <button
            className="icon-button"
            title="Refresh"
            aria-label="Refresh"
            onClick={() => void refresh()}
            disabled={pending}
          >
            <RefreshCw size={16} />
          </button>
          {canWrite && (
            <Link
              className="button primary"
              href={
                base + "/tree?create=1&workflow=" + (isBoard ? workflowId : "")
              }
            >
              <Plus size={16} />
              Create item
            </Link>
          )}
        </div>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className={rejected ? "error" : "notice"} role="status">
          {message}
        </p>
      )}
      {loading ? (
        <p className="muted">Loading work…</p>
      ) : isBoard && workflow ? (
        <>
          <div className="controls filters">
            <label className="search">
              <Search size={16} />
              <input
                type="search"
                aria-label="Search board"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search board"
              />
            </label>
            <select
              aria-label="Workflow"
              value={workflowId}
              onChange={(e) => setWorkflowId(e.target.value)}
            >
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Assignee"
              value={person}
              onChange={(e) => setPerson(e.target.value)}
            >
              <option value="">All assignees</option>
              <option value="none">Unassigned</option>
              {members.map((m) => (
                <option key={m.principalId} value={m.principalId}>
                  {m.displayName}
                </option>
              ))}
            </select>
            <span className="muted">{cards.length} items</span>
          </div>
          <div
            className="board"
            style={{
              gridTemplateColumns: `repeat(${workflow.statuses.length}, minmax(235px,1fr))`,
            }}
          >
            {workflow.statuses.map((status) => {
              const list = cards.filter((item) => item.statusId === status.id);
              return (
                <section
                  className={"lane " + status.category}
                  key={status.id}
                  aria-label={status.name}
                  onDragOver={(e) => {
                    if (drag) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDrag(null);
                    if (drag) void transition(drag, status.id);
                  }}
                >
                  <h2>
                    <i />
                    {status.name}
                    <span>{list.length}</span>
                  </h2>
                  {list.length === 0 && (
                    <div className="lane-empty">
                      {drag ? "Drop here" : "No items"}
                    </div>
                  )}
                  {list.map((item) => (
                    <article
                      key={item.id}
                      data-testid={"card-" + item.key}
                      className={
                        "work-card" + (item.id === drag?.id ? " dragging" : "")
                      }
                      draggable={canWrite && !pending}
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/plain", item.key);
                        e.dataTransfer.effectAllowed = "move";
                        setDrag(item);
                      }}
                      onDragEnd={() => setDrag(null)}
                    >
                      <div className="split">
                        <Link
                          className="item-key"
                          href={base + "/items/" + item.key}
                        >
                          {item.key}
                        </Link>
                        {canWrite && (
                          <GripVertical size={15} className="muted" />
                        )}
                      </div>
                      <Link
                        className="card-title"
                        href={base + "/items/" + item.key}
                      >
                        {item.title}
                      </Link>
                      {item.parentKey && (
                        <div className="parent-tag">
                          <CornerDownRight size={13} />
                          {item.parentKey}
                        </div>
                      )}
                      {(item.blocked || item.dueDate) && (
                        <div className="count-strip">
                          {item.blocked && (
                            <span className="blocked">
                              <CircleSlash size={14} />
                              Blocked
                            </span>
                          )}
                          {item.dueDate && (
                            <span
                              className={
                                item.statusCategory !== "done" &&
                                item.dueDate < today(project.timeZone)
                                  ? "late"
                                  : ""
                              }
                            >
                              <CalendarDays size={14} />
                              {dateLabel(dayNumber(item.dueDate))}
                            </span>
                          )}
                        </div>
                      )}
                      <div className="split">
                        <Priority item={item} />
                        <Responsible item={item} />
                      </div>
                      {canWrite && (
                        <MoveSelect
                          workflow={workflow}
                          item={item}
                          pending={pending}
                          move={transition}
                        />
                      )}
                    </article>
                  ))}
                </section>
              );
            })}
          </div>
        </>
      ) : (
        <Timeline
          items={items}
          base={base}
          currentDay={today(project.timeZone)}
        />
      )}
    </>
  );
}

function MoveSelect({
  workflow,
  item,
  pending,
  move,
}: {
  workflow: WorkflowDto;
  item: WorkItemDto;
  pending: boolean;
  move: (i: WorkItemDto, id: string) => Promise<void>;
}) {
  const targets = workflow.statuses.filter((s) =>
    workflow.transitions.some(
      (t) => t.fromStatusId === item.statusId && t.toStatusId === s.id,
    ),
  );
  return (
    <select
      className="card-move"
      aria-label={"Move " + item.key + " to"}
      disabled={pending || !targets.length}
      value=""
      onChange={(e) => void move(item, e.target.value)}
    >
      <option value="" disabled>
        {targets.length ? "Move to…" : "No transitions"}
      </option>
      {targets.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  );
}

function today(zone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function Timeline({
  items,
  base,
  currentDay,
}: {
  items: WorkItemDto[];
  base: string;
  currentDay: string;
}) {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [span, setSpan] = useState(42);
  const [anchor, setAnchor] = useState<number | null>(null);
  const rows = ordered(items, collapsed);
  const plan = schedule(ordered(items));
  const now = dayNumber(currentDay);
  const first = Math.min(
    ...Array.from(plan.values(), (p) => p.start ?? Infinity),
  );
  const center =
    anchor ??
    (Number.isFinite(first) && Math.abs(first - now) > span ? first : now);
  const start = center - 7;
  const step = span / 6;
  const percent = (day: number) => ((day - start) * 100) / span;
  const toggle = (id: string) =>
    setCollapsed((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <>
      <div className="timeline-tools">
        <div className="controls">
          <button
            className="button"
            onClick={() =>
              setCollapsed(
                new Set(
                  collapsed.size
                    ? []
                    : items.filter((i) => i.hasChildren).map((i) => i.id),
                ),
              )
            }
          >
            {collapsed.size ? "Expand all" : "Collapse all"}
          </button>
          <span className="muted">
            {
              items.filter((i) => !i.startDate && !i.dueDate && !i.hasChildren)
                .length
            }{" "}
            unscheduled
          </span>
        </div>
        <div className="controls">
          <select
            aria-label="Zoom"
            value={span}
            onChange={(e) => setSpan(Number(e.target.value))}
          >
            <option value={42}>6 weeks</option>
            <option value={84}>12 weeks</option>
            <option value={168}>24 weeks</option>
          </select>
          <button
            className="icon-button"
            aria-label="Earlier"
            onClick={() => setAnchor(center - span + step)}
          >
            <ChevronLeft size={16} />
          </button>
          <button className="button" onClick={() => setAnchor(now)}>
            Today
          </button>
          <button
            className="icon-button"
            aria-label="Later"
            onClick={() => setAnchor(center + span - step)}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>
      <div className="tree-wrap">
        <div className="timeline">
          <div className="timeline-row timeline-head">
            <span>Work item</span>
            <span>Progress</span>
            <div className="scale">
              {Array.from({ length: 6 }, (_, i) => (
                <span key={i}>{dateLabel(start + i * step, true)}</span>
              ))}
            </div>
          </div>
          {!rows.length && (
            <p className="empty-list">Create a work item to start planning.</p>
          )}
          {rows.map((item) => {
            const entry = plan.get(item.id)!;
            const { start: from, end: to } = entry;
            const left = from === null ? 0 : Math.max(0, percent(from));
            const right = to === null ? 0 : Math.min(100, percent(to + 1));
            return (
              <div
                className="timeline-row"
                data-testid={"timeline-" + item.key}
                key={item.id}
              >
                <div
                  className="timeline-name"
                  style={{ paddingLeft: 10 + Math.min(item.depth, 10) * 14 }}
                >
                  {item.hasChildren ? (
                    <button
                      className="icon-button"
                      aria-label={
                        (collapsed.has(item.id) ? "Expand " : "Collapse ") +
                        item.key
                      }
                      aria-expanded={!collapsed.has(item.id)}
                      onClick={() => toggle(item.id)}
                    >
                      {collapsed.has(item.id) ? (
                        <ChevronRight size={15} />
                      ) : (
                        <ChevronDown size={15} />
                      )}
                    </button>
                  ) : (
                    <span className="indent" />
                  )}
                  <div>
                    <Link href={base + "/items/" + item.key}>
                      <span className="item-key">{item.key}</span> {item.title}
                    </Link>
                    <div className="dependencies">
                      {item.predecessors.map((p) => (
                        <Link
                          key={p.id}
                          href={base + "/items/" + p.key}
                          className={
                            p.statusCategory !== "done" ? "blocked" : ""
                          }
                        >
                          After {p.key}
                        </Link>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="timeline-progress">
                  {item.hasChildren ? (
                    <>
                      <progress value={entry.done} max={entry.total} />
                      {Math.round((entry.done * 100) / entry.total)}%
                    </>
                  ) : (
                    <Status item={item} />
                  )}
                </div>
                <div className="track">
                  {percent(now) >= 0 && percent(now) < 100 && (
                    <span
                      className="today"
                      style={{ left: percent(now) + "%" }}
                    />
                  )}
                  {from === null || to === null ? (
                    <Link
                      className="unscheduled"
                      href={base + "/items/" + item.key}
                    >
                      Unscheduled
                    </Link>
                  ) : (
                    <button
                      className="schedule-date"
                      title="Show dates"
                      onClick={() => setAnchor(from)}
                    >
                      {dateLabel(from)}
                      {to !== from ? " – " + dateLabel(to) : ""}
                    </button>
                  )}
                  {from !== null && right > left && (
                    <Link
                      href={base + "/items/" + item.key}
                      title={
                        item.key +
                        " · " +
                        dateLabel(from, true) +
                        " – " +
                        dateLabel(to!, true)
                      }
                      className={
                        "bar " +
                        item.statusCategory +
                        (item.hasChildren ? " rollup" : "")
                      }
                      style={{ left: left + "%", width: right - left + "%" }}
                    >
                      <i
                        style={{
                          width: (100 * entry.done) / entry.total + "%",
                        }}
                      />
                    </Link>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
