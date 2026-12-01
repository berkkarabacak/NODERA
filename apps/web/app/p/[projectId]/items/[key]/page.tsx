import Link from "next/link";
import { notFound } from "next/navigation";
import { Shell } from "../../../../../components/Shell";
import {
  apiFetch,
  jsonOrThrow,
  sessionOrRedirect,
} from "../../../../../lib/server";

export default async function ItemPage({
  params,
}: {
  params: Promise<{ projectId: string; key: string }>;
}) {
  const { projectId, key } = await params;
  const session = await sessionOrRedirect();
  const [itemResponse, overviewResponse] = await Promise.all([
    apiFetch(
      `/api/v1/projects/${projectId}/search?key=${encodeURIComponent(key)}`,
    ),
    apiFetch(`/api/v1/projects/${projectId}`),
  ]);
  if (itemResponse.status === 404 || overviewResponse.status === 404)
    notFound();
  const item = await jsonOrThrow<any>(itemResponse);
  const overview = await jsonOrThrow<any>(overviewResponse);
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
      context={item.key}
    >
      <Link className="item-key" href={`/p/${projectId}/tree`}>
        ← Back to work items
      </Link>
      <article className="detail-card" style={{ marginTop: 24 }}>
        <span className="project-key">{item.key}</span>
        <h1 data-testid="item-detail-title">{item.title}</h1>
        <span className="status">{item.status}</span>
        <dl className="detail-grid">
          <dt>Parent</dt>
          <dd data-testid="item-detail-parent">
            {item.parentKey ?? "Project root"}
          </dd>
          <dt>Created by</dt>
          <dd data-testid="item-detail-creator">
            {item.createdBy.displayName}
            {item.createdBy.kind === "agent" ? " · MCP" : ""}
          </dd>
          <dt>Version</dt>
          <dd>{item.version}</dd>
          <dt>Stable UUID</dt>
          <dd className="item-key">{item.id}</dd>
        </dl>
        <Link className="button" href={`/p/${projectId}/tree`}>
          View {overview.project.name} hierarchy
        </Link>
      </article>
    </Shell>
  );
}
