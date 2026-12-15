import Link from "next/link";
import { notFound } from "next/navigation";
import type {
  ProjectDto,
  WorkflowDto,
  MemberDto,
  FieldCatalogDto,
} from "@nodera/contracts";
import { Shell } from "../../../../components/Shell";
import {
  apiFetch,
  jsonOrThrow,
  sessionOrRedirect,
} from "../../../../lib/server";
import { FieldSettingsClient } from "./field-settings-client";
import { WorkflowSettingsClient } from "./settings-client";
import { AccessClient } from "./access-client";
import "./settings.css";

const sections = {
  members: "Members & agents",
  workflows: "Workflows",
  fields: "Custom fields",
};

export default async function ProjectSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{ section?: string }>;
}) {
  const { projectId } = await params;
  const { section } = await searchParams;
  const tab =
    section === "workflows" || section === "fields" ? section : "members";
  const session = await sessionOrRedirect();
  const base = `/api/v1/projects/${projectId}`;
  const [overviewResponse, response] = await Promise.all([
    apiFetch(base),
    apiFetch(base + "/" + tab),
  ]);
  if (overviewResponse.status === 404 || response.status === 404) notFound();
  const { project } = await jsonOrThrow<{ project: ProjectDto }>(
    overviewResponse,
  );
  const common = {
    project,
    csrf: session.csrf,
    apiOrigin: process.env.API_ORIGIN ?? "http://127.0.0.1:3001",
  };
  return (
    <Shell
      actor={session.principal}
      workspace={session.workspaces[0]?.name ?? "Workspace"}
      context="Settings"
      project={project}
    >
      <div className="project-settings">
        <h1>Project settings</h1>
        <nav aria-label="Project settings" className="settings-nav">
          {Object.entries(sections).map(([key, label]) => (
            <Link
              key={key}
              href={`/p/${project.id}/settings?section=${key}`}
              aria-current={tab === key ? "page" : undefined}
            >
              {label}
            </Link>
          ))}
        </nav>
        {tab === "members" ? (
          <AccessClient
            {...common}
            actorId={session.principal.id}
            issuer={process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010"}
            initialMembers={await jsonOrThrow<MemberDto[]>(response)}
          />
        ) : tab === "workflows" ? (
          <WorkflowSettingsClient
            {...common}
            initialWorkflows={await jsonOrThrow<WorkflowDto[]>(response)}
          />
        ) : (
          <FieldSettingsClient
            {...common}
            initialCatalog={await jsonOrThrow<FieldCatalogDto>(response)}
          />
        )}
      </div>
    </Shell>
  );
}
