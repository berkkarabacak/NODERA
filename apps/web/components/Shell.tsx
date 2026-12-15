"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  ChevronRight,
  Columns3,
  FolderKanban,
  ListTree,
  ChartNoAxesGantt,
  Settings2,
  LogOut,
} from "lucide-react";
import type { ProjectDto } from "@nodera/contracts";

const pages = [
  ["tree", "Work items", ListTree],
  ["board", "Board", Columns3],
  ["roadmap", "Roadmap", ChartNoAxesGantt],
  ["settings", "Settings", Settings2],
] as const;
export function Shell({
  children,
  actor,
  workspace = "Workspace",
  context = "Projects",
  project,
}: {
  children: React.ReactNode;
  actor: { displayName: string; kind: string };
  project?: ProjectDto;
  workspace?: string;
  context?: string;
}) {
  const path = usePathname();
  const current = path.includes("/items/") ? "tree" : path.split("/").at(-1);
  const initials = actor.displayName
    .split(" ")
    .map((word) => word[0])
    .join("")
    .slice(0, 2);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Link className="brand" href="/projects" aria-label="Nodera projects">
          <svg
            aria-hidden
            width="30"
            height="30"
            viewBox="0 0 32 32"
            fill="none"
          >
            <rect width="32" height="32" rx="8" fill="#265BDB" />
            <path
              d="M8 24V9L24 23V8"
              stroke="white"
              strokeWidth="3.4"
              strokeLinejoin="round"
            />
            <circle cx="8" cy="23" r="3" fill="#8FF3EA" />
            <circle cx="24" cy="9" r="3" fill="#8FF3EA" />
          </svg>
          Nodera
        </Link>
        <nav aria-label="Workspace">
          <Link
            className={"nav-item" + (!project ? " active" : "")}
            href="/projects"
          >
            <FolderKanban size={17} /> Projects
          </Link>
          {project && (
            <>
              <div className="project-context">
                <span className="project-tile">{project.key.slice(0, 2)}</span>
                <span>
                  <strong>{project.name}</strong>
                  <small>{project.key}</small>
                </span>
              </div>
              {pages.map(([slug, name, Icon]) => (
                <Link
                  key={slug}
                  className={"nav-item" + (current === slug ? " active" : "")}
                  href={`/p/${project.id}/${slug}`}
                  aria-current={current === slug ? "page" : undefined}
                >
                  <Icon size={17} />
                  {name}
                </Link>
              ))}
            </>
          )}
        </nav>
        <div className="actor-card">
          <span className="avatar">{initials}</span>
          <span>
            <strong>{actor.displayName}</strong>
            <small>{project?.role ?? workspace}</small>
          </span>
          <form action="/logout" method="post">
            <button
              className="icon-button"
              type="submit"
              aria-label="Sign out"
              title="Sign out"
            >
              <LogOut size={16} />
            </button>
          </form>
        </div>
      </aside>
      <div className="main-column">
        <header className="breadcrumb">
          <Link href="/projects">{workspace}</Link>
          <ChevronRight size={14} />
          {project && context !== project.name && (
            <>
              <Link href={`/p/${project.id}/tree`}>{project.name}</Link>
              <ChevronRight size={14} />
            </>
          )}
          <strong>{context}</strong>
        </header>
        <main id="main-content" className="main-content">
          {children}
        </main>
      </div>
    </div>
  );
}
