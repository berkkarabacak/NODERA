import { notFound } from "next/navigation";
import type { MemberDto, ProjectDto, WorkflowDto } from "@nodera/contracts";
import { apiFetch, jsonOrThrow, sessionOrRedirect } from "./server";
export async function projectData(projectId: string) {
  const session = await sessionOrRedirect();
  const [overview, members, workflows] = await Promise.all(
    ["", "/members", "/workflows"].map((path) =>
      apiFetch("/api/v1/projects/" + projectId + path),
    ),
  );
  if (!overview.ok && [403, 404].includes(overview.status)) notFound();
  const { project } = await jsonOrThrow<{ project: ProjectDto }>(overview);
  return {
    session,
    props: {
      project,
      workflows: await jsonOrThrow<WorkflowDto[]>(workflows),
      members: await jsonOrThrow<MemberDto[]>(members),
      csrf: session.csrf,
      apiOrigin: process.env.API_ORIGIN ?? "http://127.0.0.1:3001",
    },
  };
}
