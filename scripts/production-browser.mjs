import { chromium, expect } from "@playwright/test";
import { writeFile, readFile } from "node:fs/promises";

const phase = process.argv[2];
const origin = "https://nodera.test";
if (!["create", "verify"].includes(phase) || !process.env.SMOKE_SPKI)
  throw new Error("Use bash scripts/production-smoke.sh to run this check.");

const browser = await chromium.launch({
  args: [
    "--host-resolver-rules=MAP nodera.test 127.0.0.1, MAP issuer.nodera.test 127.0.0.1",
    `--ignore-certificate-errors-spki-list=${process.env.SMOKE_SPKI}`,
  ],
});
async function login(username) {
  const page = await browser.newPage();
  await page.goto(`${origin}/projects`);
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(process.env.SMOKE_PASSWORD);
  await page.locator("#kc-login").click();
  return page;
}

try {
  if (phase === "create") {
    const denied = await login("outsider");
    await expect(
      denied.getByRole("heading", { name: "Unable to sign in" }),
    ).toBeVisible();
    expect(
      (await denied.context().cookies(origin)).find(
        (c) => c.name === "nodera_session",
      ),
    ).toBeUndefined();
    await denied.close();
  }

  const page = await login("owner");
  await expect(page).toHaveURL(`${origin}/projects`);
  const cookie = (await page.context().cookies(origin)).find(
    (c) => c.name === "nodera_session",
  );
  expect(cookie?.secure && cookie.httpOnly && cookie.sameSite === "Lax").toBe(
    true,
  );
  const evidence = await page.evaluate(async (phase) => {
    async function api(path, status, body, csrf) {
      const response = await fetch(path, {
        method: body ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          ...(csrf ? { "x-csrf-token": csrf } : {}),
        },
        body: body && JSON.stringify(body),
      });
      if (response.status !== status)
        throw new Error(
          `${path} returned ${response.status}, expected ${status}`,
        );
      return response.json().catch(() => null);
    }
    await api("/health/live", 200);
    await api("/health/ready", 200);
    await api("/api/v1/auth/oidc", 404, {
      idToken: "invalid",
      nonce: "invalid",
    });
    const session = await api("/api/v1/session", 200);
    if (
      session.principal.displayName !== "Production Owner" ||
      session.workspaces.length !== 1
    )
      throw new Error("Expected exactly one provisioned owner workspace.");
    const url = `/api/v1/workspaces/${session.workspaces[0].id}/projects`;
    const project = { name: "Production smoke", key: "SMOKE" };
    if (phase === "create") {
      await api(url, 403, project);
      await api(url, 201, project, session.csrf);
    }
    const projects = await api("/api/v1/projects", 200);
    if (projects.length !== 1 || projects[0].key !== project.key)
      throw new Error("Expected exactly one persisted smoke project.");
    const projectId = projects[0].id;
    // A retry after a complete restart must return the original receipt.
    const receipt = await api(
      `/api/v1/projects/${projectId}/commands/create_item`,
      200,
      {
        parentId: null,
        title: "Keep this item across restarts",
        idempotencyKey: "57d51ad6-b2ea-4187-8f9e-4808602583e8",
      },
      session.csrf,
    );
    if (receipt.data.key !== "SMOKE-1" || !receipt.correlationId)
      throw new Error("Expected the original item and creation receipt.");
    if (phase === "create") {
      const { token } = await api(
        `/api/v1/projects/${projectId}/agents`,
        201,
        {
          displayName: "Production agent",
          scopes: ["work:read", "work:write"],
        },
        session.csrf,
      );
      const response = await fetch("/mcp", {
        credentials: "omit",
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "smoke", version: "1" },
          },
        }),
      });
      if (!response.ok || !(await response.text()).includes("serverInfo"))
        throw new Error("MCP initialization failed.");
    }
    return {
      projectId,
      itemId: receipt.data.id,
      correlationId: receipt.correlationId,
      workspaceId: session.workspaces[0].id,
      ownerId: session.principal.id,
    };
  }, phase);
  await page.reload();
  await expect(
    page.getByText("Production smoke", { exact: true }).first(),
  ).toBeVisible();
  if (phase === "verify") {
    const first = JSON.parse(
      await readFile("artifacts/production/create.json", "utf8"),
    );
    expect(evidence).toEqual(first);
  }
  await writeFile(
    `artifacts/production/${phase}.json`,
    JSON.stringify(evidence, null, 2),
  );
  console.log(`Production ${phase} passed through HTTPS and Keycloak.`);
} finally {
  await browser.close();
}
