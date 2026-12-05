import { createDatabase } from "./index.js";

const issuer = process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010";
const db = createDatabase();

const ids = {
  workspaceA: "10000000-0000-4000-8000-000000000001",
  workspaceB: "10000000-0000-4000-8000-000000000002",
  mira: "20000000-0000-4000-8000-000000000001",
  viewer: "20000000-0000-4000-8000-000000000002",
  outsider: "20000000-0000-4000-8000-000000000003",
  planner: "20000000-0000-4000-8000-000000000004",
  revoked: "20000000-0000-4000-8000-000000000005",
  ownerB: "20000000-0000-4000-8000-000000000006",
  outsiderAgent: "20000000-0000-4000-8000-000000000007",
  shortLived: "20000000-0000-4000-8000-000000000008",
  projectB: "40000000-0000-4000-8000-000000000001",
};

async function principal(
  id: string,
  kind: string,
  displayName: string,
  subject: string,
  revoked = false,
) {
  await db.principal.upsert({
    where: { issuer_subject: { issuer, subject } },
    update: { displayName, kind, revokedAt: revoked ? new Date() : null },
    create: {
      id,
      kind,
      displayName,
      issuer,
      subject,
      revokedAt: revoked ? new Date() : null,
    },
  });
}

async function main() {
  await db.workspace.upsert({
    where: { id: ids.workspaceA },
    update: { name: "Studio workspace" },
    create: { id: ids.workspaceA, name: "Studio workspace" },
  });
  await db.workspace.upsert({
    where: { id: ids.workspaceB },
    update: { name: "Other workspace" },
    create: { id: ids.workspaceB, name: "Other workspace" },
  });

  await principal(ids.mira, "human", "Mira Chen", "mira");
  await principal(ids.viewer, "human", "Vera Viewer", "viewer");
  await principal(ids.outsider, "human", "Olivia Outsider", "outsider");
  await principal(ids.planner, "agent", "External planner", "planner");
  await principal(ids.revoked, "agent", "Revoked planner", "revoked", true);
  await principal(ids.ownerB, "human", "Blake Owner", "owner-b");
  await principal(
    ids.outsiderAgent,
    "agent",
    "Outsider agent",
    "outsider-agent",
  );
  await principal(
    ids.shortLived,
    "agent",
    "Short-lived agent",
    "planner-short",
  );

  await db.membership.upsert({
    where: { id: "30000000-0000-4000-8000-000000000001" },
    update: { role: "owner" },
    create: {
      id: "30000000-0000-4000-8000-000000000001",
      workspaceId: ids.workspaceA,
      principalId: ids.mira,
      role: "owner",
    },
  });
  await db.membership.upsert({
    where: { id: "30000000-0000-4000-8000-000000000002" },
    update: { role: "owner" },
    create: {
      id: "30000000-0000-4000-8000-000000000002",
      workspaceId: ids.workspaceB,
      principalId: ids.ownerB,
      role: "owner",
    },
  });

  await db.project.upsert({
    where: { id: ids.projectB },
    update: { name: "Private beta", key: "BETA" },
    create: {
      id: ids.projectB,
      workspaceId: ids.workspaceB,
      name: "Private beta",
      key: "BETA",
    },
  });
  const workflow = await db.workflow.upsert({
    where: { id: "50000000-0000-4000-8000-000000000001" },
    update: { isDefault: true },
    create: {
      id: "50000000-0000-4000-8000-000000000001",
      projectId: ids.projectB,
      name: "Default workflow",
      isDefault: true,
    },
  });
  const statuses = [
    ["To do", "todo"],
    ["In progress", "active"],
    ["In review", "review"],
    ["Done", "done"],
  ] as const;
  const statusIds = new Map<string, string>();
  for (const [index, [name, category]] of statuses.entries()) {
    const id = `60000000-0000-4000-8000-00000000000${index + 1}`;
    statusIds.set(category, id);
    await db.workflowStatus.upsert({
      where: { id },
      update: { name, category, position: index },
      create: { id, workflowId: workflow.id, name, category, position: index },
    });
  }
  await db.workflow.update({
    where: { id: workflow.id },
    data: {
      entryTodoStatusId: statusIds.get("todo"),
      entryActiveStatusId: statusIds.get("active"),
      entryReviewStatusId: statusIds.get("review"),
      entryDoneStatusId: statusIds.get("done"),
    },
  });
  const edges = [
    ["todo", "active", "start"],
    ["active", "review", "submit"],
    ["review", "active", "requestChanges"],
    ["review", "done", "accept"],
    ["done", "todo", "reopen"],
  ] as const;
  for (const [index, [from, to, action]] of edges.entries()) {
    await db.transition.upsert({
      where: { id: `70000000-0000-4000-8000-00000000000${index + 1}` },
      update: { action, allowedRoles: ["owner", "admin", "member", "agent"] },
      create: {
        id: `70000000-0000-4000-8000-00000000000${index + 1}`,
        workflowId: workflow.id,
        fromStatusId: statusIds.get(from)!,
        toStatusId: statusIds.get(to)!,
        action,
        allowedRoles: ["owner", "admin", "member", "agent"],
      },
    });
  }

  console.log(
    "Seeded two workspaces, eight principals, roles, and one isolated private project.",
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
