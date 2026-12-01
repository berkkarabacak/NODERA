"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { ProjectDto } from "@nodera/contracts";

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
  const [name, setName] = useState("Mobile launch");
  const [key, setKey] = useState("APP");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function createProject(event: React.FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");
    try {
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
      setError(
        cause instanceof Error ? cause.message : "Project creation failed.",
      );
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
              {pending ? "Creating…" : "Create project"}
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

  if (initialProjects.length === 0) {
    return (
      <section className="empty-state" data-testid="empty-projects">
        <span className="empty-icon" aria-hidden="true">
          ▦
        </span>
        <h2>Create your first project</h2>
        <p>A project brings its work items, members, and agents together.</p>
        <div>
          <button
            className="button primary"
            onClick={() => setCreating(true)}
            disabled={!workspaceId}
          >
            Create project
          </button>
        </div>
      </section>
    );
  }

  return (
    <>
      <div className="toolbar">
        <span className="muted">
          {initialProjects.length} project
          {initialProjects.length === 1 ? "" : "s"}
        </span>
        {workspaceId && (
          <button className="button primary" onClick={() => setCreating(true)}>
            Create project
          </button>
        )}
      </div>
      <div className="project-list">
        {initialProjects.map((project) => (
          <Link
            className="project-card"
            href={`/p/${project.id}/tree`}
            key={project.id}
          >
            <span className="project-key">{project.key}</span>
            <strong>{project.name}</strong>
            <span className="muted">Open work hierarchy →</span>
          </Link>
        ))}
      </div>
    </>
  );
}
