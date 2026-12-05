import { notFound } from "next/navigation";
import { Shell } from "../../../../components/Shell";
import {
  apiFetch,
  jsonOrThrow,
  sessionOrRedirect,
} from "../../../../lib/server";
import { TreeClient } from "./tree-client";

export default async function TreePage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  const session = await sessionOrRedirect();
  const pageSize = Number(process.env.TREE_PAGE_SIZE ?? "25");
  const treeQuery = new URLSearchParams({
    depth: "1",
    limit: String(pageSize),
  });
  const [overviewResponse, treeResponse] = await Promise.all([
    apiFetch(`/api/v1/projects/${projectId}`),
    apiFetch(`/api/v1/projects/${projectId}/tree?${treeQuery}`),
  ]);
  if (overviewResponse.status === 404 || treeResponse.status === 404)
    notFound();
  const overview = await jsonOrThrow<any>(overviewResponse);
  const tree = await jsonOrThrow<any>(treeResponse);
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
      context={overview.project.name}
    >
      <h1>Work items</h1>
      <p className="subtitle">
        {overview.project.name} <span aria-hidden="true">/</span> Hierarchy
      </p>
      <TreeClient
        project={overview.project}
        initialItems={tree.items}
        initialNextCursor={tree.nextCursor}
        pageSize={pageSize}
        csrf={session.csrf}
        apiOrigin={process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}
      />
    </Shell>
  );
}
