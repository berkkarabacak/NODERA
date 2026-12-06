import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createDatabase } from "@nodera/db";
import { WorkItemService } from "@nodera/core";
import { browserApi, signIn } from "../support/browser";
import { actors, humanHeaders, principals } from "../support/http";

test("M2.05: deep-linked comments survive retries, edits, moderation and moves", async ({
  page,
}, testInfo) => {
  const db = createDatabase();
  try {
    await signIn(page, "mira");
    const projectKey = `C${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await page.getByLabel("Project name").fill("Comments browser acceptance");
    await page.getByLabel("Project key").fill(projectKey);
    await page
      .getByRole("button", { name: "Create project", exact: true })
      .click();
    await expect(page).toHaveURL(/\/p\/[0-9a-f-]+\/tree/);
    const projectId = page.url().split("/p/")[1].split("/")[0];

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
    const root = await createItem("Discussion ancestor root", null);
    const group = await createItem("Discussion ancestor group", root.id);
    const leaf = await createItem("Deep linked discussion leaf", group.id);
    const itemUrl = `/p/${projectId}/items/${leaf.key}`;
    await page.goto(itemUrl);
    await expect(page.getByTestId("item-detail-title")).toHaveText(leaf.title);
    await expect(page.getByTestId("item-detail-parent")).toHaveText(group.key);
    await expect(page.getByTestId("item-detail-owner")).toHaveText("Mira Chen");
    await expect(page.getByTestId("item-detail-status")).toHaveText("To do");
    const ancestors = page.getByRole("navigation", { name: "Ancestor trail" });
    await expect(
      ancestors.getByRole("link", { name: `${root.key} ${root.title}` }),
    ).toBeVisible();
    await expect(
      ancestors.getByRole("link", { name: `${group.key} ${group.title}` }),
    ).toBeVisible();

    await page.getByTestId("edit-description").click();
    await page
      .getByTestId("item-description-input")
      .fill(
        "**Release discussion** with [HTTPS evidence](https://example.com/item).",
      );
    await page.getByTestId("save-description").click();
    await expect(page.getByTestId("description-notice")).toContainText(
      `Saved the description for ${leaf.key}`,
    );
    await expect(
      page.getByTestId("item-description").getByRole("strong"),
    ).toHaveText("Release discussion");
    await expect(page.getByTestId("item-detail-version")).toHaveText("2");

    const initial = await browserApi(
      page,
      `/api/v1/projects/${projectId}/items/${leaf.id}/collaboration`,
    );
    expect(initial.status).toBe(200);
    const miraId = initial.body.members.find(
      (member: any) => member.displayName === "Mira Chen",
    ).id;
    const originalBody =
      "**Persisted comment** [evidence](https://example.com/evidence) <img src=x onerror=window.__noderaXss=true>";
    const submissions: Array<{
      key: string;
      parentId: string | null;
      body: string;
    }> = [];
    let dropFirst = true;
    let committedFirst: any;
    await page.route(
      "**/api/v1/projects/*/commands/add_comment",
      async (route) => {
        const payload = route.request().postDataJSON();
        submissions.push({
          key: payload.idempotencyKey,
          parentId: payload.parentCommentId,
          body: payload.body,
        });
        if (dropFirst && payload.parentCommentId === null) {
          dropFirst = false;
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          committedFirst = await response.json();
          await route.abort("failed");
          return;
        }
        await route.continue();
      },
    );

    await page.getByTestId("new-comment-body").fill(originalBody);
    await page.getByTestId("new-comment-mentions").selectOption([miraId]);
    await page.getByTestId("add-comment").click();
    await expect(page.getByTestId("new-comment-error")).toContainText(
      "Retry the unchanged draft",
    );
    expect(committedFirst.data.id).toBeTruthy();
    await page.getByTestId("add-comment").click();
    await expect(page.getByTestId("comment-notice")).toContainText(
      `Added comment ${committedFirst.data.id}`,
    );
    const firstCommentId = committedFirst.data.id;
    expect(submissions).toHaveLength(2);
    expect(submissions[1].key).toBe(submissions[0].key);
    expect(
      await db.comment.count({ where: { projectId, itemId: leaf.id } }),
    ).toBe(1);
    expect(
      await db.auditEvent.count({
        where: { projectId, itemId: leaf.id, operation: "add_comment" },
      }),
    ).toBe(1);

    await page.reload();
    await expect(page.getByTestId(`comment-${firstCommentId}`)).toBeVisible();
    await expect(
      page.getByTestId(`comment-body-${firstCommentId}`).getByRole("strong"),
    ).toHaveText("Persisted comment");
    await expect(
      page.getByTestId(`comment-body-${firstCommentId}`).getByRole("link", {
        name: "evidence",
      }),
    ).toHaveAttribute("href", "https://example.com/evidence");
    await expect(page.locator(".comment-card img")).toHaveCount(0);
    expect(
      await page.evaluate(() => (window as any).__noderaXss),
    ).toBeUndefined();
    await expect(
      page.getByTestId(`comment-mentions-${firstCommentId}`),
    ).toContainText("Mira Chen");

    await page.getByTestId(`reply-comment-${firstCommentId}`).click();
    await page
      .getByTestId(`reply-${firstCommentId}-body`)
      .fill("Same-item reply");
    await page.getByTestId("add-reply").click();
    await expect(page.getByTestId("comment-notice")).toContainText(
      "Added comment",
    );
    const reply = await db.comment.findFirstOrThrow({
      where: { projectId, itemId: leaf.id, parentId: firstCommentId },
    });
    await expect(page.getByTestId(`comment-${reply.id}`)).toHaveAttribute(
      "data-parent-id",
      firstCommentId,
    );

    await page.getByTestId(`edit-comment-${firstCommentId}`).click();
    await page
      .getByTestId(`edit-comment-body-${firstCommentId}`)
      .fill("**Edited persisted comment** with revision history");
    await page.getByTestId(`save-comment-${firstCommentId}`).click();
    await expect(
      page.getByTestId(`comment-version-${firstCommentId}`),
    ).toHaveText("Version 2");
    await expect(
      page.getByTestId(`comment-body-${firstCommentId}`).getByRole("strong"),
    ).toHaveText("Edited persisted comment");

    await page.getByTestId(`moderate-comment-${reply.id}`).click();
    await page
      .getByTestId(`moderation-reason-${reply.id}`)
      .fill("Browser moderation proof");
    await page.getByTestId(`confirm-moderation-${reply.id}`).click();
    await expect(page.getByTestId(`comment-${reply.id}`)).toContainText(
      "Comment removed by a moderator.",
    );
    await expect(page.getByTestId(`comment-${reply.id}`)).toContainText(
      "Browser moderation proof",
    );

    await page.getByTestId("new-comment-body").fill(originalBody);
    await page.getByTestId("add-comment").click();
    await expect(
      page.getByTestId("comment-list").locator(".comment-card"),
    ).toHaveCount(3);
    const intentional = submissions.filter(
      (submission) =>
        submission.parentId === null && submission.body === originalBody,
    );
    expect(intentional).toHaveLength(3);
    expect(intentional[2].key).not.toBe(intentional[0].key);
    expect(
      await db.comment.count({ where: { projectId, itemId: leaf.id } }),
    ).toBe(3);
    expect(
      await db.commentRevision.count({
        where: { projectId, commentId: { in: [firstCommentId, reply.id] } },
      }),
    ).toBe(4);

    const current = await browserApi(
      page,
      `/api/v1/projects/${projectId}/items/${leaf.id}`,
    );
    const moved = await new WorkItemService(db).moveItem(actors.mira, {
      projectId,
      itemId: leaf.id,
      parentId: null,
      beforeSiblingId: null,
      expectedVersion: current.body.version,
      idempotencyKey: randomUUID(),
    });
    expect(moved.data).toMatchObject({
      id: leaf.id,
      key: leaf.key,
      parentId: null,
    });
    await page.goto(itemUrl);
    await expect(page.getByTestId("item-detail-parent")).toHaveText(
      "Project root",
    );
    await expect(page.getByTestId(`comment-${firstCommentId}`)).toBeVisible();
    await expect(page.getByTestId(`comment-${reply.id}`)).toContainText(
      "Comment removed by a moderator.",
    );
    await expect(
      page.getByTestId(`comment-version-${firstCommentId}`),
    ).toHaveText("Version 2");
    const activity = page.getByTestId("activity-list").locator("li");
    await expect(activity.filter({ hasText: "moved this item" })).toHaveCount(
      1,
    );
    await expect(activity.filter({ hasText: "edited a comment" })).toHaveCount(
      1,
    );
    await expect(
      activity.filter({ hasText: "moderated a comment" }),
    ).toHaveCount(1);
    const sequences = await activity.evaluateAll((rows) =>
      rows.map((row) => Number(row.getAttribute("data-sequence"))),
    );
    expect(sequences).toEqual(
      [...sequences].sort((left, right) => left - right),
    );

    for (const suffix of [
      `/items/${leaf.id}`,
      `/items/${leaf.id}/collaboration`,
      `/items/${leaf.id}/activity`,
    ]) {
      const denied = await fetch(
        `http://127.0.0.1:3001/api/v1/projects/${projectId}${suffix}`,
        { headers: humanHeaders(principals.ownerB) },
      );
      expect(denied.status).toBe(404);
    }
    const stored = await db.workItem.findUniqueOrThrow({
      where: { id: leaf.id },
    });
    expect(stored).toMatchObject({ parentId: null, version: 3 });

    const evidenceDirectory =
      process.env.EVIDENCE_DIR ?? path.resolve("artifacts", "m2-05");
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(evidenceDirectory, "browser-comments.json"),
      JSON.stringify(
        {
          projectId,
          item: { id: leaf.id, key: leaf.key, finalParentId: null },
          originalCommentId: firstCommentId,
          reply: { id: reply.id, parentId: firstCommentId, moderated: true },
          retry: {
            committedResponseDropped: true,
            sameIdempotencyKey: submissions[0].key === submissions[1].key,
            originalIdReturned: true,
            commentsAfterRetry: 1,
            creationEventsAfterRetry: 1,
          },
          secondIntentionalCreate: {
            freshKey: intentional[2].key !== intentional[0].key,
            totalComments: 3,
          },
          revisions: { originalComment: 2, moderatedReply: 2 },
          safeMarkdown: {
            httpsLink: true,
            rawHtmlRendered: false,
            scriptExecuted: false,
          },
          movePreservedComments: true,
          activitySequences: sequences,
          crossProjectReads: 404,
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
        path.join(evidenceDirectory, "item-comments.webm"),
      );
    }
  } finally {
    await db.$disconnect();
  }
});
