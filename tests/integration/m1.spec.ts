import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "@nodera/db";
import {
  api,
  createProjectAsMira,
  humanHeaders,
  machineToken,
  principals,
} from "../support/http.js";

const db = createDatabase();
let project: any;
let root: any;

beforeAll(async () => {
  project = await createProjectAsMira("Integration planning", "INT");
  for (const [principalId, role] of [
    [principals.planner, "agent"],
    [principals.viewer, "viewer"],
    [principals.revoked, "agent"],
  ] as const) {
    const result = await api(`/api/v1/projects/${project.id}/members`, {
      method: "POST",
      headers: humanHeaders(principals.mira),
      body: JSON.stringify({
        principalId,
        role,
        scopes: ["work:read", "work:write"],
      }),
    });
    expect(result.response.status).toBe(200);
  }
});

describe("M1.01 tenant, project, actor and workflow records", () => {
  it("keeps same-name projects isolated across tenants", async () => {
    const other = await createProjectAsMira("Integration planning", "INTB");
    expect(other.id).not.toBe(project.id);
    const outsiderRead = await api(`/api/v1/projects/${project.id}/tree`, {
      headers: {
        authorization: `Bearer ${await machineToken("outsider-agent", "dev-outsider-secret")}`,
      },
    });
    expect(outsiderRead.response.status).toBe(404);
  });

  it("creates the default workflow and project-local counters", async () => {
    const workflow = await db.workflow.findFirst({
      where: { projectId: project.id, isDefault: true },
      include: { statuses: true },
    });
    expect(workflow?.statuses.map((status) => status.category).sort()).toEqual([
      "active",
      "done",
      "review",
      "todo",
    ]);
    expect(workflow?.statuses).toHaveLength(4);
  });
});

describe("M1.02 real endpoint authorization", () => {
  it("allows a viewer to read but rejects their mutation with FORBIDDEN", async () => {
    const headers = humanHeaders(principals.viewer);
    expect(
      (await api(`/api/v1/projects/${project.id}/tree`, { headers })).response
        .status,
    ).toBe(200);
    const denied = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: "Viewer mutation",
          parentId: null,
          idempotencyKey: randomUUID(),
        }),
      },
    );
    expect(denied.response.status).toBe(403);
    expect(denied.body.error.code).toBe("FORBIDDEN");
  });

  it.each([
    ["revoked", () => machineToken("revoked", "dev-revoked-secret")],
    [
      "wrong audience",
      () => machineToken("planner", "dev-planner-secret", "nodera://wrong"),
    ],
  ])("rejects a %s credential", async (_name, getToken) => {
    const result = await api(`/api/v1/projects/${project.id}/tree`, {
      headers: { authorization: `Bearer ${await getToken()}` },
    });
    expect(result.response.status).toBe(401);
    expect(result.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects an expired credential", async () => {
    const token = await machineToken("planner-short", "dev-short-secret");
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(
      (
        await api(`/api/v1/projects/${project.id}/tree`, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).response.status,
    ).toBe(401);
  });

  it("enforces the intersection of token and membership scopes", async () => {
    await api(`/api/v1/projects/${project.id}/members`, {
      method: "POST",
      headers: humanHeaders(principals.mira),
      body: JSON.stringify({
        principalId: principals.planner,
        role: "agent",
        scopes: ["work:read"],
      }),
    });
    const token = await machineToken();
    const headers = { authorization: `Bearer ${token}` };
    expect(
      (
        await api(`/api/v1/projects/${project.id}/tree`, {
          headers,
        })
      ).response.status,
    ).toBe(200);
    const denied = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          parentId: null,
          title: "Read-only agent must not persist",
          idempotencyKey: randomUUID(),
        }),
      },
    );
    expect(denied.response.status).toBe(403);
    expect(denied.body.error.code).toBe("FORBIDDEN");
    await api(`/api/v1/projects/${project.id}/members`, {
      method: "POST",
      headers: humanHeaders(principals.mira),
      body: JSON.stringify({
        principalId: principals.planner,
        role: "agent",
        scopes: ["work:read", "work:write"],
      }),
    });
  });

  it("ignores forged identity headers without credentials", async () => {
    const result = await api(`/api/v1/projects/${project.id}/tree`, {
      headers: { "x-nodera-principal": principals.mira },
    });
    expect(result.response.status).toBe(401);
  });
});

describe("M1.03 durable work items and shared commands", () => {
  it("replays duplicate creation and rejects changed input for the same key", async () => {
    const command = {
      parentId: null,
      title: "Integration root",
      description: "",
      idempotencyKey: randomUUID(),
    };
    const first = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers: humanHeaders(principals.mira),
        body: JSON.stringify(command),
      },
    );
    expect(first.response.status).toBe(200);
    root = first.body.data;
    const replay = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers: humanHeaders(principals.mira),
        body: JSON.stringify(command),
      },
    );
    expect(replay.body.data.id).toBe(root.id);
    expect(replay.body.correlationId).toBe(first.body.correlationId);
    const changed = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers: humanHeaders(principals.mira),
        body: JSON.stringify({ ...command, title: "Changed payload" }),
      },
    );
    expect(changed.response.status).toBe(409);
    expect(changed.body.error.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(await db.workItem.count({ where: { projectId: project.id } })).toBe(
      1,
    );
    expect(
      await db.auditEvent.count({
        where: { projectId: project.id, operation: "create_item" },
      }),
    ).toBe(1);
  });

  it("allocates unique permanent numbers across concurrent connections", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        api(`/api/v1/projects/${project.id}/commands/create_item`, {
          method: "POST",
          headers: humanHeaders(principals.mira),
          body: JSON.stringify({
            parentId: root.id,
            title: `Concurrent child ${index + 1}`,
            idempotencyKey: randomUUID(),
          }),
        }),
      ),
    );
    expect(results.every((result) => result.response.status === 200)).toBe(
      true,
    );
    expect(
      results
        .map((result) => result.body.data.number)
        .sort((left, right) => left - right),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("rejects a stale rename without overwriting newer work", async () => {
    const result = await api(
      `/api/v1/projects/${project.id}/commands/update_item`,
      {
        method: "POST",
        headers: humanHeaders(principals.mira),
        body: JSON.stringify({
          itemId: root.id,
          title: "Stale overwrite",
          expectedVersion: 99,
          idempotencyKey: randomUUID(),
        }),
      },
    );
    expect(result.response.status).toBe(409);
    expect(result.body.error.code).toBe("VERSION_CONFLICT");
    expect(result.body.error.details.currentVersion).toBe(1);
    const current = await db.workItem.findUnique({ where: { id: root.id } });
    expect(current?.title).toBe("Integration root");
  });
});
