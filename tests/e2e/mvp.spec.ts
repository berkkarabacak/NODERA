import { randomUUID } from "node:crypto";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { signIn } from "../support/browser";
import { realMcpClient } from "../support/mcp";
import type { WorkItemDto, WorkflowDto } from "@nodera/contracts";

test.use({
  actionTimeout: 15000,
  video: "off",
  trace: "off",
  screenshot: "off",
});
test("A person plans a release, a scoped MCP agent delivers it, and the person reviews across all views", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signIn(page);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  const link = (name: string) => page.getByRole("link", { name, exact: true });
  const shot = async (name: string) => {
    if (process.env.EVIDENCE_DIR)
      await page.screenshot({
        path: path.join(process.env.EVIDENCE_DIR, name + ".png"),
        fullPage: true,
      });
  };
  const prefix = "R" + randomUUID().slice(0, 4).toUpperCase();
  const key = (i: number) => prefix + "-" + i;
  await button("Create project").click();
  await page.getByLabel("Project name").fill("Mobile launch");
  await page.getByLabel("Project key").fill(prefix);
  await button("Create project").click();
  await button("Create root work item").click();
  const projectId = page.url().split("/p/")[1].split("/")[0];
  await page.getByLabel("Work item title").fill("Publish the iOS app");
  await button("Save work item").click();
  await expect(link(key(1))).toBeVisible();
  await link("Settings").click();
  await button("Connect agent").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Agent name").fill("Release assistant");
  await dialog.getByLabel("Agent permissions").selectOption("write");
  await dialog.getByRole("button", { name: "Create token" }).click();
  const token = await dialog.getByLabel("Agent token").inputValue();
  await dialog.getByRole("button", { name: "Done" }).click();
  await link("Work items").click();
  const { client } = await realMcpClient(token);
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("claim_work");
    const call = async (name: string, args: object = {}, scoped = true) => {
      const result = await client.callTool({
        name,
        arguments: scoped ? { projectId, ...args } : { ...args },
      });
      expect(result.isError, JSON.stringify(result.structuredContent)).not.toBe(
        true,
      );
      return (result.structuredContent as { data: any }).data;
    };
    const projects = await call("list_projects", {}, false);
    expect(projects.map((p: { id: string }) => p.id)).toEqual([projectId]);
    const root = (await call("get_subtree", { depth: 1, limit: 1 })).items[0];
    expect(root.key).toBe(key(1));
    const changes = await call("get_changes");
    const batch = {
      items: [
        {
          parentId: root.id,
          title: "Verify the release candidate",
          priority: "high",
          startDate: "2026-12-14",
          dueDate: "2026-12-23",
        },
        {
          parentId: root.id,
          title: "Send release notes",
          startDate: "2026-12-24",
          dueDate: "2026-12-29",
        },
        { parentId: root.id, title: "Review customer feedback" },
      ],
      idempotencyKey: randomUUID(),
    };
    const [task, next] = await call("bulk_create_items", batch);
    expect(await call("bulk_create_items", batch)).toEqual(
      expect.arrayContaining([task, next]),
    );
    const write = (i: WorkItemDto) => ({
      itemId: i.id,
      expectedVersion: i.version,
      idempotencyKey: randomUUID(),
    });
    await call("add_dependency", { ...write(next), predecessorId: task.id });
    const assigned = await call("assign_item", {
      ...write(task),
      assigneeId: task.createdBy.id,
    });
    const claimed = await call("claim_work", write(assigned));
    const workflow: WorkflowDto = (await call("list_workflows")).find(
      (w: WorkflowDto) => w.id === task.workflowId,
    );
    const status = (category: string) =>
      workflow.statuses.find((s) => s.category === category)!;
    const active = await call("transition_item", {
      ...write(claimed),
      toStatusId: status("active").id,
    });
    await call("add_comment", {
      itemId: task.id,
      body: "Testing on two devices.",
      idempotencyKey: randomUUID(),
    });
    await button("Expand " + key(1)).click();
    await expect(page.getByTestId("work-item-row-" + key(2))).toContainText(
      "In progress",
    );
    await expect(page.getByTestId("work-item-row-" + key(2))).toContainText(
      "Release assistant",
    );
    await button("Load more children under " + key(1)).click();
    await shot("work-items");
    await link(key(2)).click();
    await expect(page.getByTestId("claim-owner")).toContainText(
      "Release assistant",
    );
    await expect(
      page.getByText("Testing on two devices.", { exact: true }),
    ).toBeVisible();
    const result = await call("report_result", {
      ...write(active),
      body: "Both smoke tests passed.",
    });
    await call("transition_item", {
      ...write(result),
      toStatusId: status("review").id,
    });
    await expect(page.getByTestId("item-result")).toContainText(
      "Both smoke tests passed.",
    );
    await expect(page.getByTestId("item-detail-status")).toHaveText(
      "In review",
    );
    expect((await call("get_project_overview")).counts.pendingReviews).toBe(1);
    await expect(page.getByTestId("activity-list")).toContainText(
      "Release assistant",
    );
    await expect(page.getByTestId("claim-owner")).toHaveCount(0);
    await expect(
      page.locator(".child-row").filter({ hasText: task.title }),
    ).toHaveCount(0);
    await button("Edit details").click();
    await page.getByLabel("Due date", { exact: true }).fill("2026-12-22");
    await page
      .getByRole("combobox", { name: "Priority" })
      .selectOption("urgent");
    await button("Save details").click();
    await expect(page.getByText("Changes saved.")).toBeVisible();
    await shot("item-details");
    await link("Roadmap").click();
    const timeline = page.getByTestId("timeline-" + key(2));
    await expect(timeline).toContainText("22 Dec");
    await expect(page.getByTestId("timeline-" + key(3))).toContainText(
      "After " + key(2),
    );
    await expect(page.getByTestId("timeline-" + key(4))).toContainText(
      "Unscheduled",
    );
    await button("Collapse " + key(1)).click();
    await expect(timeline).toHaveCount(0);
    await button("Expand " + key(1)).click();
    await shot("roadmap");
    await link("Board").click();
    const lane = (category: string) =>
      page.getByRole("region", { name: status(category).name, exact: true });
    const card = (i: number) => page.getByTestId("card-" + key(i));
    await expect(lane("review")).toContainText(key(2));
    await expect(card(3)).toContainText("Blocked");
    await shot("board");
    await card(3).dragTo(lane("active"));
    await expect(page.getByRole("status")).toContainText(/block|depend/i);
    await expect(lane("todo")).toContainText(key(3));
    const select = page.getByLabel("Move " + key(2) + " to", { exact: true });
    await select.focus();
    const index = await select
      .locator("option")
      .evaluateAll(
        (options, done) =>
          options.findIndex((o) => (o as HTMLOptionElement).value === done),
        status("done").id,
      );
    expect(index).toBeGreaterThan(0);
    await select.press(status("done").name[0]);
    await expect(lane("done")).toContainText(key(2));
    await expect(card(3)).not.toContainText("Blocked");
    await card(3).dragTo(lane("active"));
    await expect(lane("active")).toContainText(key(3));
    await link("Roadmap").click();
    await expect(page.getByTestId("timeline-" + key(1))).toContainText("33%");
    await expect(timeline).toContainText("Done");
    await link("Work items").click();
    await page.getByLabel("Search work items").fill("release candidate");
    await page.getByLabel("Filter by priority").selectOption("urgent");
    await expect(page.getByTestId("work-item-row-" + key(2))).toContainText(
      "Done",
    );
    await button("Clear filters").click();
    await button("Expand " + key(1)).click();
    await button("Load more children under " + key(1)).click();
    await button("Move " + key(3)).click();
    await page
      .getByRole("combobox", { name: "Position" })
      .selectOption(task.id);
    await button("Move branch").click();
    await expect(page.locator("tbody tr").nth(1)).toContainText(key(3));
    await button("Move " + key(4)).click();
    await page.getByLabel("New parent").selectOption("");
    await button("Move branch").click();
    await expect(page.getByTestId("parent-" + key(4))).toHaveText(
      "Project root",
    );
    expect(await call("get_item", { itemId: task.id })).toMatchObject({
      status: "Done",
      dueDate: "2026-12-22",
    });
    expect(
      (await call("get_changes", { after: changes.nextSequence })).events.some(
        (event: { operation: string }) => event.operation === "report_result",
      ),
    ).toBe(true);
    await link("Projects").click();
    const project = page.locator(".project-card").filter({ hasText: prefix });
    await expect(project).toContainText("33%");
    await project.getByRole("button", { name: "Rename Mobile launch" }).click();
    await page.getByLabel("Project name").fill("Mobile release");
    await button("Save name").click();
    await expect(project).toContainText("Mobile release");
    await shot("projects");
  } finally {
    await client.close();
  }
});
