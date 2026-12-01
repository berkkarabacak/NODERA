import { describe, expect, it } from "vitest";
import { ServiceUnavailableException } from "@nestjs/common";
import { HealthController } from "../../apps/api/src/health.controller.js";
import { api, humanHeaders } from "../support/http.js";

describe("M0.02 service boot and health", () => {
  it("serves API liveness and database-backed readiness", async () => {
    const live = await api("/health/live");
    const ready = await api("/health/ready");
    expect(live.response.status).toBe(200);
    expect(live.body.status).toBe("ok");
    expect(ready.response.status).toBe(200);
    expect(ready.body.database).toBe("connected");
  });

  it("returns unavailable when the readiness database check fails", async () => {
    const controller = new HealthController({
      $queryRaw: () => Promise.reject(new Error("database down")),
    } as any);
    await expect(controller.ready()).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it("reports a booted worker through the isolated stack supervisor", async () => {
    const response = await fetch("http://127.0.0.1:4920/status", {
      headers: { "x-test-control-token": process.env.TEST_STACK_TOKEN! },
    });
    const status = await response.json();
    expect(status.ready).toContain("worker");
    expect(status.pids.worker).toBeGreaterThan(0);
  });

  it("publishes OIDC protected-resource discovery", async () => {
    const metadata = await api("/.well-known/oauth-protected-resource/mcp");
    expect(metadata.response.status).toBe(200);
    expect(metadata.body.resource).toBe("nodera://api");
    expect(metadata.body.authorization_servers).toEqual([
      process.env.OIDC_ISSUER,
    ]);
  });

  it("rejects unauthenticated reads and session writes without CSRF", async () => {
    expect((await api("/api/v1/projects")).response.status).toBe(401);
    const response = await api(
      "/api/v1/workspaces/10000000-0000-4000-8000-000000000001/projects",
      {
        method: "POST",
        headers: humanHeaders("20000000-0000-4000-8000-000000000001", false),
        body: JSON.stringify({ name: "CSRF probe", key: "CSRF" }),
      },
    );
    expect(response.response.status).toBe(403);
    expect(response.body.error.code).toBe("FORBIDDEN");
  });
});
