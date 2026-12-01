import { Shell } from "../../components/Shell";
import { apiFetch, jsonOrThrow, sessionOrRedirect } from "../../lib/server";
import { ProjectsClient } from "./projects-client";

export default async function ProjectsPage() {
  const session = await sessionOrRedirect();
  const projects = await jsonOrThrow<any[]>(await apiFetch("/api/v1/projects"));
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
    >
      <h1>Projects</h1>
      <p className="subtitle">
        {session.workspaces[0]?.name ?? "Your workspace"}
      </p>
      <ProjectsClient
        initialProjects={projects}
        workspaceId={session.workspaces[0]?.id}
        csrf={session.csrf}
        apiOrigin={process.env.API_ORIGIN ?? "http://127.0.0.1:3001"}
      />
    </Shell>
  );
}
