import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { createDatabase } from "@nodera/db";
import { browserApi, signIn } from "../support/browser";

async function createProject(page: Page, name: string, key: string) {
  // Keep Mira's tenant empty for the original M1 walking-skeleton acceptance.
  await signIn(page, "owner-b");
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await page.getByLabel("Project name").fill(name);
  await page.getByLabel("Project key").fill(key);
  await page
    .getByRole("button", { name: "Create project", exact: true })
    .click();
  await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/tree/);
  return page.url().split("/p/")[1].split("/")[0];
}

test("M1 tree pagination: browser reaches a late parent and later child pages", async ({
  page,
}) => {
  const projectId = await createProject(page, "Browser pagination", "PG");
  const create = async (title: string, parentId: string | null = null) => {
    const result = await browserApi(
      page,
      `/api/v1/projects/${projectId}/commands/create_item`,
      {
        method: "POST",
        body: { parentId, title, idempotencyKey: randomUUID() },
      },
    );
    expect(result.status).toBe(200);
    return result.body.data;
  };
  for (const title of ["Root one", "Root two", "Root three", "Late parent"])
    await create(title);
  const tree = await browserApi(page, `/api/v1/projects/${projectId}/tree`, {
    method: "GET",
  });
  const parent = tree.body.items.find(
    (item: any) => item.title === "Late parent",
  );
  for (let index = 0; index < 5; index += 1)
    await create(`Paged child ${index + 1}`, parent.id);

  await page.reload();
  await expect(page.getByTestId("work-item-row-PG-1")).toBeVisible();
  await expect(page.getByTestId("work-item-row-PG-2")).toBeVisible();
  await expect(page.getByTestId("work-item-row-PG-4")).toHaveCount(0);
  await page.getByRole("button", { name: "Load more root work items" }).click();
  await expect(page.getByTestId("work-item-row-PG-4")).toBeVisible();

  await page.getByRole("button", { name: "Expand PG-4" }).click();
  await expect(page.getByTestId("work-item-row-PG-5")).toBeVisible();
  await expect(page.getByTestId("work-item-row-PG-6")).toHaveCount(0);
  const moreChildren = page.getByRole("button", {
    name: "Load more children under PG-4",
  });
  await moreChildren.click();
  await expect(page.getByTestId("work-item-row-PG-7")).toBeVisible();
  await expect(page.getByTestId("work-item-row-PG-9")).toHaveCount(0);
  await moreChildren.click();
  await expect(page.getByTestId("work-item-row-PG-9")).toBeVisible();
  await expect(page.getByTestId("work-item-row-PG-9")).toHaveCount(1);
  await expect(page.getByTestId("parent-PG-9")).toHaveText("PG-4");
});

test("M1 child create: automatic expansion loads existing siblings and later pages", async ({
  page,
}) => {
  const projectId = await createProject(
    page,
    "Collapsed parent create",
    "AUTO",
  );
  const create = async (title: string, parentId: string | null = null) => {
    const result = await browserApi(
      page,
      `/api/v1/projects/${projectId}/commands/create_item`,
      {
        method: "POST",
        body: { parentId, title, idempotencyKey: randomUUID() },
      },
    );
    expect(result.status).toBe(200);
    return result.body.data;
  };
  const parent = await create("Collapsed parent");
  for (const title of ["Existing one", "Existing two", "Existing three"])
    await create(title, parent.id);

  await page.reload();
  await expect(
    page.getByRole("button", { name: "Expand AUTO-1" }),
  ).toBeVisible();
  await expect(page.getByTestId("work-item-row-AUTO-2")).toHaveCount(0);
  await page.getByRole("button", { name: "Add child to AUTO-1" }).click();
  await page
    .getByLabel("Work item title")
    .fill("Created from collapsed parent");
  await page.getByRole("button", { name: "Save work item" }).click();

  await expect(
    page.getByRole("button", { name: "Collapse AUTO-1" }),
  ).toBeVisible();
  await expect(page.getByTestId("work-item-row-AUTO-2")).toBeVisible();
  await expect(page.getByTestId("work-item-row-AUTO-5")).toBeVisible();
  await expect(page.getByTestId("work-item-row-AUTO-3")).toHaveCount(0);
  const moreChildren = page.getByRole("button", {
    name: "Load more children under AUTO-1",
  });
  await moreChildren.click();
  await expect(page.getByTestId("work-item-row-AUTO-3")).toBeVisible();
  await expect(page.getByTestId("work-item-row-AUTO-4")).toBeVisible();
  await moreChildren.click();
  await expect(page.getByTestId("work-item-row-AUTO-5")).toHaveCount(1);
  await expect(moreChildren).toHaveCount(0);
});

test("M1 create retry: a lost response replays one committed item and a new create gets a new key", async ({
  page,
}) => {
  const db = createDatabase();
  try {
    const projectId = await createProject(page, "Lost response retry", "RETRY");
    const requests: any[] = [];
    let firstItem: any;
    let dropResponse = true;
    await page.route(
      "**/api/v1/projects/*/commands/create_item",
      async (route) => {
        const payload = route.request().postDataJSON();
        requests.push(payload);
        if (dropResponse) {
          dropResponse = false;
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          firstItem = (await response.json()).data;
          await route.abort("failed");
          return;
        }
        await route.continue();
      },
    );

    await page.getByRole("button", { name: "Create root work item" }).click();
    await page.getByLabel("Work item title").fill("Lost response item");
    await page.getByRole("button", { name: "Save work item" }).click();
    await expect.poll(() => requests.length).toBe(1);
    await expect(
      page.getByRole("button", { name: "Save work item" }),
    ).toBeEnabled();
    await expect(page.getByLabel("Work item title")).toHaveValue(
      "Lost response item",
    );
    await expect(
      page.locator(".create-panel").getByRole("alert"),
    ).toBeVisible();

    await page.getByRole("button", { name: "Save work item" }).click();
    await expect(
      page.getByTestId(`work-item-row-${firstItem.key}`),
    ).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(firstItem.key).toBe("RETRY-1");
    expect(
      await db.workItem.count({
        where: { projectId, title: "Lost response item" },
      }),
    ).toBe(1);
    expect(
      await db.auditEvent.count({
        where: {
          projectId,
          itemId: firstItem.id,
          operation: "create_item",
        },
      }),
    ).toBe(1);

    await page.getByRole("button", { name: "Create root work item" }).click();
    await page.getByLabel("Work item title").fill("Lost response item");
    await page.getByRole("button", { name: "Save work item" }).click();
    await expect(page.getByTestId("work-item-row-RETRY-2")).toBeVisible();
    expect(requests).toHaveLength(3);
    expect(requests[2].idempotencyKey).not.toBe(requests[0].idempotencyKey);
    expect(requests[2].title).toBe(requests[0].title);
    expect(
      await db.workItem.count({
        where: { projectId, title: "Lost response item" },
      }),
    ).toBe(2);
    expect(
      await db.auditEvent.count({
        where: { projectId, operation: "create_item" },
      }),
    ).toBe(2);
  } finally {
    await db.$disconnect();
  }
});
