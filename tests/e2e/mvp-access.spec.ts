import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { signIn } from "../support/browser";
import { api, createProjectAsMira } from "../support/http";

// Credentials must never be saved to browser traces or videos.
test.use({ video: "off", trace: "off", screenshot: "off" });

test("Project admins grant roles, connect an agent, rotate and revoke its token", async ({
  page,
}) => {
  const project = await createProjectAsMira(
    "Access controls",
    "U" + randomUUID().slice(0, 8).toUpperCase(),
  );
  const path = "/p/" + project.id + "/settings";
  await signIn(page);
  // Verify the copied object without writing a live credential to the host clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async writeText(text: string) {
          const server = JSON.parse(text).mcpServers.nodera;
          if (
            server.type !== "http" ||
            !server.url.endsWith("/mcp") ||
            !server.headers.Authorization.startsWith("Bearer nodera_")
          )
            throw new Error("Invalid MCP configuration");
        },
      },
    });
  });
  await page.goto(path);
  await expect(
    page.getByRole("heading", { name: "Project settings" }),
  ).toBeVisible();
  const dialog = page.getByRole("dialog");
  await page.getByRole("button", { name: "Add person" }).click();
  await dialog.getByLabel("Display name").fill("Vera Viewer");
  await dialog.getByLabel("OpenID Connect subject").fill("viewer");
  await dialog.getByRole("button", { name: "Add person" }).click();
  const person = page.getByRole("listitem").filter({ hasText: "Vera Viewer" });
  await expect(person.locator(".member-level")).toHaveText("Member");
  await person.getByRole("button", { name: "Edit access" }).click();
  await dialog.getByLabel("Project role").selectOption("viewer");
  await dialog.getByRole("button", { name: "Save access" }).click();
  await expect(person.locator(".member-level")).toHaveText("Viewer");
  await page.getByRole("button", { name: "Connect agent" }).click();
  await dialog.getByLabel("Agent name").fill("Build planner");
  await dialog.getByLabel("Agent permissions").selectOption("write");
  await dialog.getByRole("button", { name: "Create token" }).click();
  const token = await dialog.getByLabel("Agent token").inputValue();
  await expect(dialog.getByLabel("Agent token")).toHaveAttribute(
    "type",
    "password",
  );
  await dialog.getByRole("button", { name: "Copy MCP config" }).click();
  await expect(dialog.getByRole("status")).toContainText(
    "MCP configuration copied",
  );
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByLabel("Agent token")).toHaveCount(0);
  const check = async (secret: string) =>
    (
      await api("/api/v1/projects/" + project.id + "/members", {
        headers: { authorization: "Bearer " + secret },
      })
    ).response.status;
  expect(await check(token)).toBe(200);
  await page.reload();
  const agent = page.getByRole("listitem").filter({ hasText: "Build planner" });
  await expect(agent).toContainText("Read and write");
  await agent.getByRole("button", { name: "Edit access" }).click();
  await dialog.getByLabel("Agent permissions").selectOption("read");
  await dialog.getByRole("button", { name: "Save access" }).click();
  await expect(agent).toContainText("Read only");
  await agent.getByRole("button", { name: "Rotate token" }).click();
  await dialog.getByRole("button", { name: "Rotate token" }).click();
  const replacement = await dialog.getByLabel("Agent token").inputValue();
  await dialog.getByRole("button", { name: "Done" }).click();
  expect(await check(token)).toBe(401);
  expect(await check(replacement)).toBe(200);
  await agent.getByRole("button", { name: "Revoke" }).click();
  await dialog.getByRole("button", { name: "Revoke access" }).click();
  await expect(agent).toHaveCount(0);
  expect(await check(replacement)).toBe(401);
  await page.context().clearCookies();
  await signIn(page, "viewer");
  await page.goto(path);
  await expect(
    page.getByText(
      "Only project admins and workspace owners can change access.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect agent" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Edit access" })).toHaveCount(
    0,
  );
});
