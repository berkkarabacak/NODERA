import { Shell } from "../../../../components/Shell";
import { ProjectView } from "../../../../components/ProjectView";
import { projectData } from "../../../../lib/project-data";

export default async function Page({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  const { session, props } = await projectData(projectId);
  return (
    <Shell
      actor={session.principal}
      project={props.project}
      workspace={session.workspaces[0]?.name}
      context="Roadmap"
    >
      <ProjectView key={projectId} {...props} view="roadmap" />
    </Shell>
  );
}
