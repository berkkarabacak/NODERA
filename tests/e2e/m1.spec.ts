import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { browserApi, signIn } from "../support/browser";
import { machineToken, principals } from "../support/http";
import { realMcpClient } from "../support/mcp";

test("M1.06: human root, authenticated MCP child, and durable restart acceptance", async ({
  page,
}, testInfo) => {
  await signIn(page, "mira");
  await expect(page.getByTestId("empty-projects")).toBeVisible();
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await page.getByLabel("Project name").fill("Mobile launch");
  await page.getByLabel("Project key").fill("APP");
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/tree/);
  const projectId = page.url().split("/p/")[1].split("/")[0];
  await expect(page.getByRole("heading", { name: "Work items" })).toBeVisible();

  await page.getByRole("button", { name: "Create root work item" }).click();
  await page.getByLabel("Work item title").fill("Publish mobile application");
  await page.getByRole("button", { name: "Save work item" }).click();
  await expect(page.getByTestId("work-item-row-APP-1")).toBeVisible();
  await page.getByRole("button", { name: "Rename APP-1" }).click();
  await page.getByLabel("New title for APP-1").fill("Publish mobile app");
  await page.getByRole("button", { name: "Save rename" }).click();
  await expect(
    page
      .getByTestId("work-item-row-APP-1")
      .getByText("Publish mobile app", { exact: true }),
  ).toBeVisible();

  await page.getByRole("link", { name: "APP-1", exact: true }).click();
  await expect(page.getByTestId("item-detail-title")).toHaveText(
    "Publish mobile app",
  );
  await expect(page.getByTestId("item-detail-parent")).toHaveText(
    "Project root",
  );
  await page.getByRole("link", { name: "← Back to work items" }).click();
  await expect(page).toHaveURL(`/p/${projectId}/tree`);
  await expect(page.getByRole("heading", { name: "Work items" })).toBeVisible();

  for (const [principalId, role] of [
    [principals.planner, "agent"],
    [principals.viewer, "viewer"],
  ] as const) {
    const enrolled = await browserApi(
      page,
      `/api/v1/projects/${projectId}/members`,
      {
        method: "POST",
        body: { principalId, role, scopes: ["work:read", "work:write"] },
      },
    );
    expect(enrolled.status).toBe(200);
  }
  const tree = await browserApi(page, `/api/v1/projects/${projectId}/tree`);
  const root = tree.body.items.find((item: any) => item.key === "APP-1");
  const connected = await realMcpClient(
    await machineToken(),
    "mcp-browser-transcript.json",
  );
  const tools = await connected.client.listTools();
  expect(tools.tools.map((tool) => tool.name)).toContain("create_item");
  const created = await connected.client.callTool({
    name: "create_item",
    arguments: {
      projectId,
      parentId: root.id,
      title: "Sign-in",
      description: "Added by the separately authenticated external planner.",
      idempotencyKey: randomUUID(),
    },
  });
  expect(created.isError).not.toBe(true);
  const child = (created.structuredContent as any).data;
  expect(child.key).toBe("APP-2");
  expect(child.parentId).toBe(root.id);
  expect(child.createdBy.displayName).toBe("External planner");
  await connected.client.close();

  await page.reload();
  await page.getByRole("button", { name: "Expand APP-1" }).click();
  await expect(page.getByTestId("work-item-row-APP-1")).toContainText(
    "Mira Chen",
  );
  await expect(page.getByTestId("work-item-row-APP-2")).toContainText(
    "Sign-in",
  );
  await expect(page.getByTestId("parent-APP-2")).toHaveText("APP-1");
  await expect(page.getByTestId("creator-APP-2")).toHaveText(
    "External planner · MCP",
  );
  await page.getByRole("button", { name: "Collapse APP-1" }).click();
  await expect(page.getByTestId("work-item-row-APP-2")).toHaveCount(0);
  await page.getByRole("button", { name: "Expand APP-1" }).click();
  await expect(page.getByTestId("work-item-row-APP-2")).toBeVisible();

  const control = (url: string) =>
    fetch(`http://127.0.0.1:4920${url}`, {
      headers: { "x-test-control-token": process.env.TEST_STACK_TOKEN! },
    });
  const beforeRestart = await (await control("/status")).json();
  const restart = await fetch("http://127.0.0.1:4920/restart", {
    method: "POST",
    headers: { "x-test-control-token": process.env.TEST_STACK_TOKEN! },
  });
  expect(restart.status).toBe(200);
  const restarted = await restart.json();
  expect(restarted.apiPid).not.toBe(beforeRestart.pids.api);
  expect(restarted.workerPid).not.toBe(beforeRestart.pids.worker);

  await page.reload();
  await page.getByRole("button", { name: "Expand APP-1" }).click();
  await expect(page.getByTestId("work-item-row-APP-1")).toContainText(
    "Publish mobile app",
  );
  await expect(page.getByTestId("work-item-row-APP-2")).toContainText(
    "Sign-in",
  );
  await expect(page.getByTestId("parent-APP-2")).toHaveText("APP-1");
  await expect(page.getByTestId("creator-APP-1")).toHaveText("Mira Chen");
  await expect(page.getByTestId("creator-APP-2")).toHaveText(
    "External planner · MCP",
  );
  await page.getByRole("link", { name: "APP-2", exact: true }).click();
  await expect(page.getByTestId("item-detail-parent")).toHaveText("APP-1");
  await expect(page.getByTestId("item-detail-creator")).toHaveText(
    "External planner · MCP",
  );

  await page.getByRole("button", { name: "Sign out" }).click();
  await signIn(page, "viewer");
  await page.goto(`/p/${projectId}/tree`);
  await expect(page.getByTestId("read-only")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create root work item" }),
  ).toHaveCount(0);
  const viewerDenied = await browserApi(
    page,
    `/api/v1/projects/${projectId}/commands/create_item`,
    {
      method: "POST",
      body: {
        parentId: null,
        title: "Viewer must not persist",
        idempotencyKey: randomUUID(),
      },
    },
  );
  expect(viewerDenied.status).toBe(403);
  expect(viewerDenied.body.error.code).toBe("FORBIDDEN");

  const evidenceDirectory =
    process.env.EVIDENCE_DIR ?? path.resolve("artifacts");
  fs.mkdirSync(evidenceDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(evidenceDirectory, "browser-mcp-journey.json"),
    JSON.stringify(
      {
        protocolVersion: "2025-11-25",
        projectId,
        root: { id: root.id, key: "APP-1", creator: "Mira Chen" },
        child: {
          id: child.id,
          key: child.key,
          parentId: root.id,
          parentKey: "APP-1",
          creator: "External planner",
        },
        restart: { before: beforeRestart.pids, after: restarted },
        viewerMutation: { status: 403, code: "FORBIDDEN" },
        videoTest: testInfo.title,
      },
      null,
      2,
    ),
  );
});
