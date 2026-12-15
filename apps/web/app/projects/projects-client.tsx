"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { ProjectDto } from "@nodera/contracts";

import {
  ArrowRight,
  CalendarClock,
  CircleSlash,
  Pencil,
  Plus,
  FolderPlus,
} from "lucide-react";
import { requestClient, errorMessage, type Summary } from "../../lib/tracker";
import { usePolling } from "../../components/Work";

export function ProjectsClient({
  initialProjects,
  workspaceId,
  csrf,
  apiOrigin,
}: {
  initialProjects: ProjectDto[];
  workspaceId?: string;
  csrf: string;
  apiOrigin: string;
}) {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const [editing, setEditing] = useState<ProjectDto | null>(null);
  const [projects, setProjects] = useState(initialProjects);
  const [summaries, setSummaries] = useState<Record<string, Summary | null>>(
    {},
  );
  async function refresh() {
    const request = requestClient({ apiOrigin, csrf });
    const loaded: Record<string, Summary | null> = {};
    for (let i = 0; i < projects.length; i += 4) {
      await Promise.all(
        projects.slice(i, i + 4).map(async (p) => {
          loaded[p.id] = await request<Summary>(
            "/api/v1/projects/" + p.id + "/summary",
          ).catch(() => null);
        }),
      );
      setSummaries({ ...loaded });
    }
  }
  useEffect(() => {
    void refresh();
  }, [apiOrigin, csrf, projects]);
  usePolling(refresh, creating, 15000);
  function open(project: ProjectDto | null) {
    setEditing(project);
    setName(project?.name ?? "");
    setKey(project?.key ?? "");
    setError("");
    setCreating(true);
  }
  async function createProject(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
      if (editing) {
        const updated = await requestClient({ apiOrigin, csrf })<ProjectDto>(
          "/api/v1/projects/" + editing.id,
          { name },
          "PATCH",
        );
        setProjects(
          projects.map((p) =>
            p.id === editing.id ? { ...p, name: updated.name } : p,
          ),
        );
        setCreating(false);
        setPending(false);
        return;
      }
      const response = await fetch(
        `${apiOrigin}/api/v1/workspaces/${workspaceId}/projects`,
        {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "x-csrf-token": csrf },
          body: JSON.stringify({ name, key }),
        },
      );
      const body = await response.json();
      if (!response.ok)
        throw new Error(body.error?.message ?? "Project creation failed.");
      router.push(`/p/${body.data.id}/tree`);
    } catch (cause) {
      setError(errorMessage(cause));
      setPending(false);
    }
  }

  if (creating) {
    return (
      <section
        className="project-panel"
        aria-labelledby="create-project-heading"
      >
        <h2 id="create-project-heading">Project details</h2>
        <form onSubmit={createProject}>
          <div className="field">
            <label htmlFor="project-name">Project name</label>
            <input
              id="project-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
              maxLength={120}
              autoFocus
            />
          </div>
          <div className="field">
            <label htmlFor="project-key">Project key</label>
            <input
              id="project-key"
              disabled={!!editing}
              value={key}
              onChange={(event) => setKey(event.target.value.toUpperCase())}
              required
              pattern="[A-Z][A-Z0-9]{1,9}"
              maxLength={10}
            />
            <small>
              Keys are permanent and appear on every work item, for example
              APP-1.
            </small>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="actions">
            <button className="button primary" type="submit" disabled={pending}>
              {pending ? "Saving…" : editing ? "Save name" : "Create project"}
            </button>
            <button
              className="button"
              type="button"
              onClick={() => setCreating(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      </section>
    );
  }

  return (
    <>
      <div className="view-heading">
        <h1>Projects</h1>
        {workspaceId && projects.length > 0 && (
          <button className="button primary" onClick={() => open(null)}>
            <Plus size={16} />
            Create project
          </button>
        )}
      </div>
      {projects.length === 0 ? (
        <section className="empty-state" data-testid="empty-projects">
          <span className="empty-icon" aria-hidden>
            <FolderPlus size={26} />
          </span>
          <h2>
            {workspaceId ? "Create your first project" : "No projects yet"}
          </h2>
          <p>
            {workspaceId
              ? "Organize work, invite people and connect agents."
              : "Ask your workspace owner for project access."}
          </p>
          {workspaceId && (
            <div>
              <button className="button primary" onClick={() => open(null)}>
                Create project
              </button>
            </div>
          )}
        </section>
      ) : (
        <div className="project-list">
          {projects.map((p, i) => {
            const summary = summaries[p.id];
            return (
              <article className="project-card" key={p.id}>
                <div className="split">
                  <Link className="project-link" href={`/p/${p.id}/tree`}>
                    <span className={"project-tile tint" + (i % 4)}>
                      {p.key.slice(0, 2)}
                    </span>
                    <span>
                      <strong>{p.name}</strong>
                      <small>{p.key}</small>
                    </span>
                  </Link>
                  {p.permissions.canAdminister && (
                    <button
                      aria-label={"Rename " + p.name}
                      title="Rename project"
                      className="icon-button"
                      onClick={() => open(p)}
                    >
                      <Pencil size={15} />
                    </button>
                  )}
                </div>
                {summary ? (
                  <>
                    <div className="split">
                      <span className="muted">
                        {summary.done} of {summary.leaves} tasks done
                      </span>
                      <strong>{summary.progress}%</strong>
                    </div>
                    <progress
                      max="100"
                      value={summary.progress}
                      aria-label={p.name + " progress"}
                    />
                    <div className="count-strip">
                      <span className={summary.overdue ? "late" : ""}>
                        <CalendarClock size={14} />
                        {summary.overdue} overdue
                      </span>
                      <span className={summary.blocked ? "blocked" : ""}>
                        <CircleSlash size={14} />
                        {summary.blocked} blocked
                      </span>
                    </div>
                  </>
                ) : (
                  <p className="muted">
                    {p.id in summaries
                      ? "Summary unavailable"
                      : "Loading progress…"}
                  </p>
                )}
                <Link className="project-open" href={`/p/${p.id}/tree`}>
                  Open work items <ArrowRight size={14} />
                </Link>
              </article>
            );
          })}
        </div>
      )}
    </>
  );
}
