import { notFound } from "next/navigation";
import { Shell } from "../../../../components/Shell";
import {
  apiFetch,
  jsonOrThrow,
  sessionOrRedirect,
} from "../../../../lib/server";
import { FieldSettingsClient } from "./field-settings-client";
import { WorkflowSettingsClient } from "./settings-client";

export default async function ProjectSettingsPage({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  const session = await sessionOrRedirect();
  const [overviewResponse, workflowsResponse, fieldsResponse] =
    await Promise.all([
      apiFetch(`/api/v1/projects/${projectId}`),
      apiFetch(`/api/v1/projects/${projectId}/workflows`),
      apiFetch(`/api/v1/projects/${projectId}/fields`),
    ]);
  if (
    overviewResponse.status === 404 ||
    workflowsResponse.status === 404 ||
    fieldsResponse.status === 404
  )
    notFound();
  const overview = await jsonOrThrow<any>(overviewResponse);
  const workflows = await jsonOrThrow<any>(workflowsResponse);
  const catalog = await jsonOrThrow<any>(fieldsResponse);
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
      context={`${overview.project.name} settings`}
    >
      <h1>Project settings</h1>
      <p className="subtitle">
        Configure workflows and typed custom fields for {overview.project.name}.
      </p>
      <FieldSettingsClient
        project={overview.project}
        initialCatalog={catalog}
        csrf={session.csrf}
        apiOrigin={process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}
      />
      <WorkflowSettingsClient
        project={overview.project}
        initialWorkflows={workflows}
        csrf={session.csrf}
        apiOrigin={process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}
      />
    </Shell>
  );
}
