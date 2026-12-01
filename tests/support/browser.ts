import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";

export async function signIn(
  page: Page,
  identity: "mira" | "viewer" | "outsider" | "owner-b" = "mira",
) {
  await page.goto("/projects");
  await expect(page).toHaveURL(/\/interaction\//);
  await page.getByLabel("Local identity").selectOption(identity);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const consent = page.getByRole("button", { name: "Allow", exact: true });
  const projects = page.getByRole("heading", { name: "Projects", exact: true });
  await expect(consent.or(projects)).toBeVisible();
  if (await consent.isVisible()) await consent.click();
  await expect(page).toHaveURL(/\/projects$/);
  await page.waitForLoadState("networkidle");
}

export async function browserApi(
  page: Page,
  path: string,
  options: { method?: string; body?: unknown } = {},
) {
  return page.evaluate(
    async ({ path, options }) => {
      const session = await fetch("http://127.0.0.1:3001/api/v1/session", {
        credentials: "include",
      }).then((response) => response.json());
      const response = await fetch(`http://127.0.0.1:3001${path}`, {
        method: options.method ?? "GET",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": session.csrf,
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      return { status: response.status, body: await response.json() };
    },
    { path, options },
  );
}
