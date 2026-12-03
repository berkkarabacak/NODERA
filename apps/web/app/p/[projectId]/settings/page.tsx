import { notFound } from "next/navigation";
import { Shell } from "../../../../components/Shell";
import {
  apiFetch,
  jsonOrThrow,
  sessionOrRedirect,
} from "../../../../lib/server";
import { WorkflowSettingsClient } from "./settings-client";

export default async function ProjectSettingsPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  const session = await sessionOrRedirect();
  const [overviewResponse, workflowsResponse] = await Promise.all([
    apiFetch(`/api/v1/projects/${projectId}`),
    apiFetch(`/api/v1/projects/${projectId}/workflows`),
  ]);
  if (overviewResponse.status === 404 || workflowsResponse.status === 404)
    notFound();
  const overview = await jsonOrThrow<any>(overviewResponse);
  const workflows = await jsonOrThrow<any>(workflowsResponse);
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
      context={`${overview.project.name} settings`}
    >
      <h1>Workflow settings</h1>
      <p className="subtitle">
        Configure statuses, directed transitions, category entries, and
        execution readiness for {overview.project.name}.
      </p>
      <WorkflowSettingsClient
        project={overview.project}
        initialWorkflows={workflows}
        csrf={session.csrf}
        apiOrigin={process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}
      />
    </Shell>
  );
}
