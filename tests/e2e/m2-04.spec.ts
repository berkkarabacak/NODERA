import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createDatabase } from "@nodera/db";
import { browserApi, signIn } from "../support/browser";

test("M2.04: typed field settings and nested item editing preserve stable IDs", async ({
  page,
}, testInfo) => {
  const db = createDatabase();
  try {
    await signIn(page, "mira");
    const projectKey = `F${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await page
      .getByLabel("Project name")
      .fill("Typed field browser acceptance");
    await page.getByLabel("Project key").fill(projectKey);
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/tree/);
    const projectId = page.url().split("/p/")[1].split("/")[0];

    await page
      .getByRole("link", { name: "Workflow settings", exact: true })
      .click();
    await page
      .getByRole("link", { name: "Custom fields", exact: true })
      .click();
    await page.getByLabel("Field name", { exact: true }).fill("Release note");
    await page.getByTestId("new-field-required").check();
    await page
      .getByRole("button", { name: "Create field", exact: true })
      .click();
    await expect(page.getByTestId("field-settings-notice")).toContainText(
      "Created Release note",
    );
    let catalogResponse = await browserApi(
      page,
      `/api/v1/projects/${projectId}/fields`,
    );
    expect(catalogResponse.status).toBe(200);
    const requiredText = catalogResponse.body.fields.find(
      (field: any) => field.name === "Release note",
    );
    expect(requiredText.requiredOnTransition).toBe(true);

    await page.getByLabel("Field name", { exact: true }).fill("Severity");
    await page
      .getByLabel("Field kind", { exact: true })
      .selectOption("singleSelect");
    await page.getByLabel("Option 1", { exact: true }).fill("Low");
    await page.getByRole("button", { name: "Add option", exact: true }).click();
    await page.getByLabel("Option 2", { exact: true }).fill("High");
    await page
      .getByRole("button", { name: "Create field", exact: true })
      .click();
    await expect(page.getByTestId("field-settings-notice")).toContainText(
      "Created Severity",
    );
    catalogResponse = await browserApi(
      page,
      `/api/v1/projects/${projectId}/fields`,
    );
    const select = catalogResponse.body.fields.find(
      (field: any) => field.name === "Severity",
    );
    const stableOptionId = select.options[0].id;

    await page.getByTestId(`field-name-${select.id}`).fill("Customer severity");
    await page.getByTestId(`option-${stableOptionId}`).fill("Critical");
    await page.getByTestId(`save-field-${select.id}`).click();
    await expect(page.getByTestId("field-settings-notice")).toContainText(
      `Saved Customer severity; field ID ${select.id}`,
    );
    catalogResponse = await browserApi(
      page,
      `/api/v1/projects/${projectId}/fields`,
    );
    const renamed = catalogResponse.body.fields.find(
      (field: any) => field.id === select.id,
    );
    expect(renamed.name).toBe("Customer severity");
    expect(renamed.options[0]).toMatchObject({
      id: stableOptionId,
      label: "Critical",
    });

    const scalarDefinitions: Record<string, { id: string }> = {};
    for (const [name, kind] of [
      ["Estimate", "decimal"],
      ["Target date", "date"],
      ["Customer visible", "boolean"],
      ["Coordinator", "member"],
    ] as const) {
      const result = await browserApi(
        page,
        `/api/v1/projects/${projectId}/commands/create_field`,
        {
          method: "POST",
          body: { name, kind, idempotencyKey: randomUUID() },
        },
      );
      expect(result.status).toBe(200);
      scalarDefinitions[kind] = result.body.data;
    }
    catalogResponse = await browserApi(
      page,
      `/api/v1/projects/${projectId}/fields`,
    );
    const memberId = catalogResponse.body.members.find(
      (member: any) => member.displayName === "Mira Chen",
    ).id;

    async function createItem(title: string, parentId: string | null) {
      const result = await browserApi(
        page,
        `/api/v1/projects/${projectId}/commands/create_item`,
        {
          method: "POST",
          body: { title, parentId, idempotencyKey: randomUUID() },
        },
      );
      expect(result.status).toBe(200);
      return result.body.data;
    }
    const root = await createItem("Typed browser root", null);
    const child = await createItem("Typed browser child", root.id);
    const workflows = await browserApi(
      page,
      `/api/v1/projects/${projectId}/workflows`,
    );
    const workflow = workflows.body.find(
      (candidate: any) => candidate.isDefault,
    );
    const active = workflow.statuses.find(
      (status: any) => status.category === "active",
    );

    const itemUrl = `/p/${projectId}/items/${child.key}`;
    await page.goto(itemUrl);
    await expect(page.getByTestId("item-detail-parent")).toHaveText(root.key);
    await expect(page.getByTestId(`transition-reason-${active.id}`)).toHaveText(
      "REQUIRED_FIELD_MISSING",
    );
    await expect(page.getByTestId(`transition-${active.id}`)).toBeDisabled();

    await page
      .getByTestId(`item-field-${requiredText.id}`)
      .fill("Release candidate approved");
    await page
      .getByTestId(`item-field-${scalarDefinitions.decimal.id}`)
      .fill("8.25");
    await page
      .getByTestId(`item-field-${scalarDefinitions.date.id}`)
      .fill("2027-04-15");
    await page
      .getByTestId(`item-field-${scalarDefinitions.boolean.id}`)
      .selectOption("false");
    await page
      .getByTestId(`item-field-${scalarDefinitions.member.id}`)
      .selectOption(memberId);
    await page
      .getByTestId(`item-field-${select.id}`)
      .selectOption(stableOptionId);
    await page.getByTestId("save-custom-fields").click();
    await expect(page.getByTestId("item-fields-notice")).toContainText(
      `Saved typed custom fields for ${child.key}`,
    );
    await expect(page.getByTestId("item-detail-version")).toHaveText("2");
    await expect(page.getByTestId(`transition-${active.id}`)).toBeEnabled();

    await page.reload();
    await expect(page.getByTestId("item-detail-parent")).toHaveText(root.key);
    await expect(page.getByTestId(`item-field-${requiredText.id}`)).toHaveValue(
      "Release candidate approved",
    );
    await expect(
      page.getByTestId(`item-field-${scalarDefinitions.decimal.id}`),
    ).toHaveValue("8.25");
    await expect(
      page.getByTestId(`item-field-${scalarDefinitions.date.id}`),
    ).toHaveValue("2027-04-15");
    await expect(
      page.getByTestId(`item-field-${scalarDefinitions.boolean.id}`),
    ).toHaveValue("false");
    await expect(
      page.getByTestId(`item-field-${scalarDefinitions.member.id}`),
    ).toHaveValue(memberId);
    await expect(page.getByTestId(`item-field-${select.id}`)).toHaveValue(
      stableOptionId,
    );
    await expect(
      page.getByTestId(`item-field-${select.id}`).locator("option:checked"),
    ).toHaveText("Critical");
    await expect(page.getByTestId(`transition-${active.id}`)).toBeEnabled();
    await page.getByTestId(`transition-${active.id}`).click();
    await expect(page.getByTestId("item-detail-status")).toHaveText(
      "In progress",
    );
    await expect(page.getByTestId("item-detail-version")).toHaveText("3");

    const persisted = await db.workItem.findUniqueOrThrow({
      where: { id: child.id },
    });
    expect(persisted).toMatchObject({ parentId: root.id, version: 3 });
    const typedRows = await db.workItemFieldValue.findMany({
      where: { projectId, itemId: child.id },
    });
    expect(typedRows).toHaveLength(6);
    expect(typedRows.find((row) => row.fieldId === select.id)?.optionId).toBe(
      stableOptionId,
    );
    expect(
      typedRows.find((row) => row.fieldId === scalarDefinitions.boolean.id)
        ?.booleanValue,
    ).toBe(false);
    expect(
      await db.auditEvent.count({
        where: { projectId, itemId: child.id, operation: "transition_item" },
      }),
    ).toBe(1);

    const evidenceDirectory =
      process.env.EVIDENCE_DIR ?? path.resolve("artifacts", "m2-04");
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDirectory, "browser-fields.json"),
      JSON.stringify(
        {
          projectId,
          root: { id: root.id, key: root.key },
          child: { id: child.id, key: child.key, parentKey: root.key },
          definitions: {
            text: requiredText.id,
            decimal: scalarDefinitions.decimal.id,
            date: scalarDefinitions.date.id,
            boolean: scalarDefinitions.boolean.id,
            member: scalarDefinitions.member.id,
            singleSelect: select.id,
          },
          renamedField: { id: select.id, name: renamed.name },
          renamedOption: { id: stableOptionId, label: "Critical" },
          values: {
            text: "Release candidate approved",
            decimal: 8.25,
            date: "2027-04-15",
            boolean: false,
            memberId,
            optionId: stableOptionId,
          },
          reloadConfirmed: true,
          typedValueRows: typedRows.length,
          requiredTransition: {
            before: "REQUIRED_FIELD_MISSING",
            after: "ALLOWED",
            finalStatus: "In progress",
            finalVersion: 3,
          },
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
        path.join(evidenceDirectory, "typed-custom-fields.webm"),
      );
    }
  } finally {
    await db.$disconnect();
  }
});
