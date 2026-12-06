import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createDatabase } from "@nodera/db";
import { WorkItemService } from "@nodera/core";
import { browserApi, signIn } from "../support/browser";
import { actors } from "../support/http";

test("M2.02: a promoted child keeps its original browser deep link", async ({
  page,
}, testInfo) => {
  const db = createDatabase();
  try {
    await signIn(page, "mira");
    const projectKey = `P${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await page.getByLabel("Project name").fill("Hierarchy reduction browser");
    await page.getByLabel("Project key").fill(projectKey);
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/tree/);
    const projectId = page.url().split("/p/")[1].split("/")[0];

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
    const before = await create("Before");
    const group = await create("Group");
    const after = await create("After");
    const one = await create("One", group.id);
    const two = await create("Two", group.id);

    const originalUrl = `/p/${projectId}/items/${one.key}`;
    await page.goto(originalUrl);
    await expect(page.getByTestId("item-detail-title")).toHaveText("One");
    await expect(page.locator("article .project-key")).toHaveText(one.key);
    await expect(page.getByTestId("item-detail-parent")).toHaveText(group.key);
    await expect(page.locator("dd.item-key")).toHaveText(one.id);

    const items = new WorkItemService(db);
    const promotion = await items.promoteChildren(actors.mira, {
      projectId,
      groupId: group.id,
      expectedVersion: group.version,
      reason: "Remove the obsolete grouping level",
      idempotencyKey: randomUUID(),
    });
    expect(promotion.promotedItemIds).toEqual([one.id, two.id]);

    await page.goto(`/p/${projectId}/tree`);
    await page.goto(originalUrl);
    await expect(page).toHaveURL(originalUrl);
    await expect(page.getByTestId("item-detail-title")).toHaveText("One");
    await expect(page.locator("article .project-key")).toHaveText(one.key);
    await expect(page.getByTestId("item-detail-parent")).toHaveText(
      "Project root",
    );
    await expect(page.getByTestId("item-detail-creator")).toHaveText(
      "Mira Chen",
    );
    await expect(page.locator("dd.item-key")).toHaveText(one.id);

    const tree = await browserApi(
      page,
      `/api/v1/projects/${projectId}/tree?depth=1&limit=50`,
    );
    expect(tree.status).toBe(200);
    expect(tree.body.items.map((item: any) => item.title)).toEqual([
      "Before",
      "One",
      "Two",
      "After",
    ]);
    expect(tree.body.items.map((item: any) => item.id)).toEqual([
      before.id,
      one.id,
      two.id,
      after.id,
    ]);
    expect(tree.body.items).not.toContainEqual(
      expect.objectContaining({ id: group.id }),
    );
    expect(
      await db.workItem.findUniqueOrThrow({ where: { id: group.id } }),
    ).toMatchObject({ parentId: null });
    expect(
      (await db.workItem.findUniqueOrThrow({ where: { id: group.id } }))
        .archivedAt,
    ).not.toBeNull();
    expect(
      await db.workItem.findUniqueOrThrow({ where: { id: one.id } }),
    ).toMatchObject({ id: one.id, parentId: null, archivedAt: null });

    const evidenceDirectory =
      process.env.EVIDENCE_DIR ?? path.resolve("artifacts", "m2-02");
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDirectory, "browser-original-url.json"),
      JSON.stringify(
        {
          projectId,
          originalUrl,
          one: { id: one.id, key: one.key, creator: "Mira Chen" },
          beforePromotionParent: group.key,
          afterPromotionParent: "Project root",
          promotedItemIds: promotion.promotedItemIds,
          group: { id: group.id, key: group.key, archived: true },
          rootOrder: tree.body.items.map((item: any) => ({
            id: item.id,
            key: item.key,
            title: item.title,
          })),
          videoTest: testInfo.title,
        },
        null,
        2,
      ),
    );
  } finally {
    await db.$disconnect();
  }
});
