import { expect, test } from "@playwright/test";
import { signIn } from "../support/browser";

test("M0.02: a person reaches the live empty Projects view through OIDC", async ({
  page,
}) => {
  await signIn(page, "mira");
  await expect(
    page.getByRole("heading", { name: "Projects", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("empty-projects")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Create your first project" }),
  ).toBeVisible();
  await expect(page.getByText("Mira Chen", { exact: true })).toBeVisible();
});
