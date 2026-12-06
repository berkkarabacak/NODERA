import Link from "next/link";
import { notFound } from "next/navigation";
import { Shell } from "../../../../../components/Shell";
import {
  apiFetch,
  jsonOrThrow,
  sessionOrRedirect,
} from "../../../../../lib/server";
import { ItemDetailsClient } from "./item-details-client";

export default async function ItemPage({
  params,
}: {
  params: Promise<{ projectId: string; key: string }>;
}) {
  const { projectId, key } = await params;
  const session = await sessionOrRedirect();
  const [itemResponse, overviewResponse, fieldsResponse] = await Promise.all([
    apiFetch(
      `/api/v1/projects/${projectId}/search?key=${encodeURIComponent(key)}`,
    ),
    apiFetch(`/api/v1/projects/${projectId}`),
    apiFetch(`/api/v1/projects/${projectId}/fields`),
  ]);
  if (
    itemResponse.status === 404 ||
    overviewResponse.status === 404 ||
    fieldsResponse.status === 404
  )
    notFound();
  const item = await jsonOrThrow<any>(itemResponse);
  const overview = await jsonOrThrow<any>(overviewResponse);
  const catalog = await jsonOrThrow<any>(fieldsResponse);
  const [transitionsResponse, collaborationResponse] = await Promise.all([
    apiFetch(`/api/v1/projects/${projectId}/items/${item.id}/transitions`),
    apiFetch(`/api/v1/projects/${projectId}/items/${item.id}/collaboration`),
  ]);
  if (
    transitionsResponse.status === 404 ||
    collaborationResponse.status === 404
  )
    notFound();
  const transitionData = await jsonOrThrow<any>(transitionsResponse);
  const collaboration = await jsonOrThrow<any>(collaborationResponse);
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
      context={item.key}
    >
      <Link className="item-key" href={`/p/${projectId}/tree`}>
        ← Back to work items
      </Link>
      <nav className="ancestor-trail" aria-label="Ancestor trail">
        <Link href={`/p/${projectId}/tree`}>{overview.project.name}</Link>
        {collaboration.ancestors.map((ancestor: any) => (
          <span key={ancestor.id}>
            <span aria-hidden="true"> / </span>
            <Link href={`/p/${projectId}/items/${ancestor.key}`}>
              {ancestor.key} {ancestor.title}
            </Link>
          </span>
        ))}
        <span aria-current="page"> / {item.key}</span>
      </nav>
      <article className="detail-card" style={{ marginTop: 24 }}>
        <span className="project-key">{item.key}</span>
        <h1 data-testid="item-detail-title">{item.title}</h1>
        <dl className="detail-grid">
          <dt>Parent</dt>
          <dd data-testid="item-detail-parent">
            {item.parentKey ?? "Project root"}
          </dd>
          <dt>Owner</dt>
          <dd data-testid="item-detail-owner">{item.createdBy.displayName}</dd>
          <dt>Created by</dt>
          <dd data-testid="item-detail-creator">
            {item.createdBy.displayName}
            {item.createdBy.kind === "agent" ? " · MCP" : ""}
          </dd>
          <dt>Stable UUID</dt>
          <dd className="item-key">{item.id}</dd>
        </dl>
        <ItemDetailsClient
          key={item.id}
          projectId={projectId}
          initialItem={item}
          initialTransitions={transitionData.transitions}
          initialCollaboration={collaboration}
          catalog={catalog}
          actorId={session.principal.id}
          canWrite={
            overview.project.permissions.canWrite &&
            !overview.project.archivedAt &&
            !item.archivedAt
          }
          canAdminister={
            overview.project.permissions.canAdminister &&
            !overview.project.archivedAt &&
            !item.archivedAt
          }
          csrf={session.csrf}
          apiOrigin={process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}
        />
        <div className="actions">
          <Link className="button" href={`/p/${projectId}/tree`}>
            View {overview.project.name} hierarchy
          </Link>
          <Link className="button" href={`/p/${projectId}/settings`}>
            Workflow settings
          </Link>
        </div>
      </article>
    </Shell>
  );
}
