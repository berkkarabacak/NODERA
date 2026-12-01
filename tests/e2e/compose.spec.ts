import { expect, test } from "@playwright/test";
import { signIn } from "../support/browser";

test("Compose: Mira signs in through the containerized OIDC issuer", async ({
  page,
}) => {
  await signIn(page, "mira");
  await expect(
    page.getByRole("heading", { name: "Projects", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create project", exact: true }),
  ).toBeVisible();
  expect(new URL(page.url()).origin).toBe(process.env.WEB_ORIGIN);
});
