import { Shell } from "../../../../components/Shell";
import { apiFetch, jsonOrThrow } from "../../../../lib/server";
import { projectData } from "../../../../lib/project-data";
import { TreeClient } from "./tree-client";
import type { WorkItemDto } from "@nodera/contracts";

export default async function TreePage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ create?: string; workflow?: string }>;
}) {
  const { projectId } = await params;
  const query = await searchParams;
  const pageSize = Number(process.env.TREE_PAGE_SIZE ?? "25");
  const [{ session, props }, response] = await Promise.all([
    projectData(projectId),
    apiFetch(`/api/v1/projects/${projectId}/tree?depth=1&limit=${pageSize}`),
  ]);
  const tree = await jsonOrThrow<{
    items: WorkItemDto[];
    nextCursor: string | null;
  }>(response);
  return (
    <Shell
      actor={session.principal}
      project={props.project}
      workspace={session.workspaces[0]?.name}
      context="Work items"
    >
      <TreeClient
        key={projectId}
        {...props}
        initialItems={tree.items}
        initialNextCursor={tree.nextCursor}
        pageSize={pageSize}
        startCreate={query.create === "1" && props.project.permissions.canWrite}
        initialWorkflow={query.workflow}
      />
    </Shell>
  );
}
