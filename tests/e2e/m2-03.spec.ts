import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createDatabase } from "@nodera/db";
import { browserApi, signIn } from "../support/browser";

test("M2.03: workflow settings and transitions share API and UI policy", async ({
  page,
}, testInfo) => {
  const db = createDatabase();
  try {
    await signIn(page, "mira");
    const projectKey = `W${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await page.getByLabel("Project name").fill("Workflow browser acceptance");
    await page.getByLabel("Project key").fill(projectKey);
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/tree/);
    const projectId = page.url().split("/p/")[1].split("/")[0];

    await page
      .getByRole("link", { name: "Workflow settings", exact: true })
      .click();
    await page.getByRole("link", { name: "Workflows", exact: true }).click();
    await page.getByLabel("New workflow name").fill("Execution candidate");
    await page
      .getByRole("button", { name: "Create workflow", exact: true })
      .click();
    await expect(page.getByLabel("Workflow", { exact: true })).toHaveValue(/./);
    const customWorkflowId = await page
      .getByLabel("Workflow", { exact: true })
      .inputValue();
    const eventCountBeforeActivation = await db.auditEvent.count({
      where: { projectId },
    });
    await page.getByLabel(/Enable executable assignments/).check();
    await page
      .getByRole("button", { name: "Save workflow settings", exact: true })
      .click();
    await expect(page.getByTestId("workflow-settings-error")).toContainText(
      "WORKFLOW_NOT_EXECUTABLE",
    );
    expect(
      (await db.workflow.findUniqueOrThrow({ where: { id: customWorkflowId } }))
        .executionEnabled,
    ).toBe(false);
    expect(await db.auditEvent.count({ where: { projectId } })).toBe(
      eventCountBeforeActivation,
    );

    await page
      .getByLabel("Workflow", { exact: true })
      .selectOption({ label: "Default workflow (project default)" });
    await page.getByLabel("Status name", { exact: true }).fill("Blocked");
    await page
      .getByLabel("Status category", { exact: true })
      .selectOption("active");
    await page.getByRole("button", { name: "Add status", exact: true }).click();
    await expect(
      page
        .getByTestId("workflow-status-list")
        .getByText("Blocked", { exact: true }),
    ).toBeVisible();
    await page
      .getByLabel("From status", { exact: true })
      .selectOption({ label: "In progress" });
    await page
      .getByLabel("To status", { exact: true })
      .selectOption({ label: "Blocked" });
    await page
      .getByRole("button", { name: "Add transition", exact: true })
      .click();
    await expect(page.getByRole("status")).toContainText(
      "Added the directed transition",
    );

    const configured = await browserApi(
      page,
      `/api/v1/projects/${projectId}/workflows`,
    );
    expect(configured.status).toBe(200);
    const workflow = configured.body.find(
      (candidate: any) => candidate.isDefault,
    );
    const status = (name: string) =>
      workflow.statuses.find((candidate: any) => candidate.name === name);
    const created = await browserApi(
      page,
      `/api/v1/projects/${projectId}/commands/create_item`,
      {
        method: "POST",
        body: {
          parentId: null,
          title: "Browser workflow item",
          workflowId: workflow.id,
          statusId: status("To do").id,
          idempotencyKey: randomUUID(),
        },
      },
    );
    expect(created.status).toBe(200);
    const item = created.body.data;
    const started = await browserApi(
      page,
      `/api/v1/projects/${projectId}/commands/transition_item`,
      {
        method: "POST",
        body: {
          itemId: item.id,
          toStatusId: status("In progress").id,
          expectedVersion: 1,
          idempotencyKey: randomUUID(),
        },
      },
    );
    expect(started.status).toBe(200);
    expect(started.body.data).toMatchObject({
      status: "In progress",
      version: 2,
    });

    const itemUrl = `/p/${projectId}/items/${item.key}`;
    await page.goto(itemUrl);
    await expect(page.getByTestId("item-detail-status")).toHaveText(
      "In progress",
    );
    await expect(
      page.getByTestId(`transition-${status("Done").id}`),
    ).toBeDisabled();
    await expect(
      page.getByTestId(`transition-reason-${status("Done").id}`),
    ).toHaveText("TRANSITION_NOT_ALLOWED");
    await expect(
      page.getByTestId(`transition-${status("In review").id}`),
    ).toBeDisabled();
    await expect(
      page.getByTestId(`transition-reason-${status("In review").id}`),
    ).toHaveText("REVIEW_REQUIRED");
    await expect(
      page.getByTestId(`transition-${status("Blocked").id}`),
    ).toBeEnabled();

    const rejected: Array<{ operation: string; status: number; code: string }> =
      [];
    for (const destination of ["Done", "In review"]) {
      const result = await browserApi(
        page,
        `/api/v1/projects/${projectId}/commands/transition_item`,
        {
          method: "POST",
          body: {
            itemId: item.id,
            toStatusId: status(destination).id,
            expectedVersion: 2,
            idempotencyKey: randomUUID(),
          },
        },
      );
      rejected.push({
        operation: `transition to ${destination}`,
        status: result.status,
        code: result.body.error.details.reasonCode,
      });
    }
    const directEdit = await browserApi(
      page,
      `/api/v1/projects/${projectId}/commands/update_item`,
      {
        method: "POST",
        body: {
          itemId: item.id,
          title: item.title,
          statusId: status("Done").id,
          expectedVersion: 2,
          idempotencyKey: randomUUID(),
        },
      },
    );
    expect(directEdit.status).toBe(422);
    expect(directEdit.body.error.details.reasonCode).toBe(
      "STATUS_EDIT_REQUIRES_TRANSITION",
    );
    expect(rejected).toEqual([
      {
        operation: "transition to Done",
        status: 422,
        code: "TRANSITION_NOT_ALLOWED",
      },
      {
        operation: "transition to In review",
        status: 409,
        code: "REVIEW_REQUIRED",
      },
    ]);
    expect(
      await db.workItem.findUniqueOrThrow({ where: { id: item.id } }),
    ).toMatchObject({ statusId: status("In progress").id, version: 2 });
    expect(
      await db.auditEvent.count({
        where: { projectId, itemId: item.id, operation: "transition_item" },
      }),
    ).toBe(1);

    await page.getByTestId(`transition-${status("Blocked").id}`).click();
    await expect(page.getByTestId("item-detail-status")).toHaveText("Blocked");
    await expect(page.getByTestId("item-detail-version")).toHaveText("3");
    await expect(page.getByRole("status")).toContainText(
      "moved from In progress to Blocked",
    );
    const persisted = await db.workItem.findUniqueOrThrow({
      where: { id: item.id },
    });
    expect(persisted).toMatchObject({
      statusId: status("Blocked").id,
      version: 3,
    });
    expect(
      await db.auditEvent.count({
        where: { projectId, itemId: item.id, operation: "transition_item" },
      }),
    ).toBe(2);
    const latest = await db.auditEvent.findFirstOrThrow({
      where: { projectId, itemId: item.id, operation: "transition_item" },
      orderBy: { sequence: "desc" },
    });
    expect(latest.data).toMatchObject({
      before: { status: "In progress", version: 2 },
      after: { status: "Blocked", version: 3 },
    });

    const evidenceDirectory =
      process.env.EVIDENCE_DIR ?? path.resolve("artifacts", "m2-03");
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDirectory, "browser-workflows.json"),
      JSON.stringify(
        {
          projectId,
          item: { id: item.id, key: item.key },
          workflow: { id: workflow.id, name: workflow.name },
          activationRejection: {
            workflowId: customWorkflowId,
            reasonCode: "WORKFLOW_NOT_EXECUTABLE",
            executionEnabled: false,
            eventCountUnchanged: true,
          },
          permittedApiTransition: {
            from: "To do",
            to: "In progress",
            version: 2,
          },
          rejected,
          directEditRejection: directEdit.body.error.details.reasonCode,
          permittedUiTransition: {
            from: "In progress",
            to: "Blocked",
            version: 3,
          },
          finalTransitionEventCount: 2,
          videoTest: testInfo.title,
        },
        null,
        2,
      ),
    );
    const video = page.video();
    await page.context().close();
    if (video) {
      const recording = await video.path();
      fs.copyFileSync(
        recording,
        path.join(evidenceDirectory, "workflow-transitions.webm"),
      );
    }
  } finally {
    await db.$disconnect();
  }
});
