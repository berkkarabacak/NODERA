import Link from "next/link";

export function Shell({
  children,
  actor,
  workspace = "Studio workspace",
  context = "Projects",
}: {
  children: React.ReactNode;
  actor: { displayName: string; kind: string };
  workspace?: string;
  context?: string;
}) {
  const initials = actor.displayName
    .split(" ")
    .map((part) => part[0])
    .join("")
    .slice(0, 2);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Link className="brand" href="/projects" aria-label="Nodera projects">
          <span className="brand-mark" aria-hidden="true">
            N
          </span>
          <span>Nodera</span>
        </Link>
        <p className="nav-label">WORKSPACE</p>
        <Link className="nav-item active" href="/projects">
          <span aria-hidden="true">▦</span> Projects
        </Link>
        <div className="actor-card">
          <span className="avatar">{initials}</span>
          <span>
            <strong>{actor.displayName}</strong>
            <small>
              {actor.kind === "human" ? "Signed in person" : "External agent"}
            </small>
          </span>
          <form action="/logout" method="post">
            <button className="text-button" type="submit">
              Sign out
            </button>
          </form>
        </div>
      </aside>
      <div className="main-column">
        <header className="breadcrumb">
          <span>{workspace}</span>
          <span aria-hidden="true">›</span>
          <strong>{context}</strong>
        </header>
        <main id="main-content" className="main-content">
          {children}
        </main>
      </div>
    </div>
  );
}
