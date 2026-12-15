import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT_TOKEN_ISSUER, agentTokenDigest } from "@nodera/core";
import { createDatabase } from "@nodera/db";
import {
  api,
  createProjectAsMira,
  humanHeaders,
  OIDC_ISSUER,
  principals,
} from "../support/http.js";
import { realMcpClient } from "../support/mcp.js";

const db = createDatabase();
const owner = humanHeaders(principals.mira);
const projectKey = () => "A" + randomUUID().slice(0, 8).toUpperCase();
const bearer = (token: string) => ({ authorization: "Bearer " + token });
const post = (
  path: string,
  body: unknown,
  headers: Record<string, string> = owner,
) => api(path, { method: "POST", headers, body: JSON.stringify(body) });

afterAll(() => db.$disconnect());

describe("Project settings and identity boundaries", () => {
  it("provisions a person through the configured issuer, protects the owner and rejects stale access changes", async () => {
    const project = await createProjectAsMira("Project roles", projectKey());
    const path = "/api/v1/projects/" + project.id;
    const subject = randomUUID();
    const person = {
      displayName: "Project colleague",
      role: "viewer",
      subject,
    };
    expect(
      (
        await post(path + "/people", {
          ...person,
          issuer: "https://invalid.example",
        })
      ).response.status,
    ).toBe(422);
    expect(
      (
        await post(
          path + "/people",
          person,
          humanHeaders(principals.mira, false),
        )
      ).response.status,
    ).toBe(403);
    const added = await post(path + "/people", person);
    expect(added.response.status).toBe(201);
    expect(added.body).toMatchObject({
      displayName: person.displayName,
      kind: "human",
      role: "viewer",
    });
    const { principalId, id } = added.body;
    const viewer = humanHeaders(principalId);
    expect(
      await db.principal.findUnique({ where: { id: principalId } }),
    ).toMatchObject({ issuer: OIDC_ISSUER, subject });
    const directory = await api(path + "/members", { headers: viewer });
    expect(directory.body).toHaveLength(2);
    expect(JSON.stringify(directory.body)).not.toContain(subject);
    expect(
      (await post(path + "/people", { ...person, role: "admin" })).response
        .status,
    ).toBe(409);
    expect(
      (await post(path + "/agents", { displayName: "Denied" }, viewer)).response
        .status,
    ).toBe(403);
    const change = {
      principalId,
      role: "admin",
      expected: { id, role: "viewer", scopes: [] },
    };
    expect(
      (await post(path + "/members", change, viewer)).response.status,
    ).toBe(403);
    expect((await post(path + "/members", change)).response.status).toBe(200);
    expect(
      (await post(path + "/members", { ...change, role: "member" })).response
        .status,
    ).toBe(409);
    expect(
      (
        await post(
          path + "/members",
          { principalId: principals.mira, role: "viewer" },
          viewer,
        )
      ).response.status,
    ).toBe(403);
    expect(
      (
        await api(path + "/members/" + principals.mira, {
          method: "DELETE",
          headers: viewer,
        })
      ).response.status,
    ).toBe(403);
    expect(
      (
        await api(path + "/members/" + principalId, {
          method: "DELETE",
          headers: owner,
        })
      ).response.status,
    ).toBe(200);
    expect(
      (await api(path + "/members", { headers: viewer })).response.status,
    ).toBe(404);
    expect((await post(path + "/members", change)).response.status).toBe(409);
    const again = await post(path + "/people", {
      ...person,
      displayName: "A misleading replacement name",
    });
    expect(again.body).toMatchObject({
      principalId,
      displayName: person.displayName,
    });
  });

  it("binds issued credentials to one project, supports MCP, changes scopes and rotates and revokes without exposing the secret", async () => {
    const project = await createProjectAsMira("Scoped worker", projectKey());
    const path = "/api/v1/projects/" + project.id;
    const other = await createProjectAsMira("Private work", projectKey());
    const otherPath = "/api/v1/projects/" + other.id;
    const agent = {
      displayName: "Release planner",
      scopes: ["work:read", "work:write"],
    };
    expect(
      (await post(path + "/agents", { ...agent, scopes: ["work:write"] }))
        .response.status,
    ).toBe(422);
    const issued = await post(path + "/agents", agent);
    expect(issued.response.status).toBe(201);
    expect(issued.response.headers.get("cache-control")).toContain("no-store");
    const { member, token } = issued.body;
    const principalId = member.principalId;
    expect(member).toMatchObject({
      kind: "agent",
      role: "agent",
      canRotateToken: true,
    });
    expect((await post(path + "/agents", agent)).response.status).toBe(409);
    const principal = await db.principal.findUniqueOrThrow({
      where: { id: principalId },
    });
    expect(principal.issuer).toBe(AGENT_TOKEN_ISSUER);
    expect(principal.subject === agentTokenDigest(token)).toBe(true);
    const headers = bearer(token);
    expect(
      (await api(path + "/members", { headers: bearer(token + "x") })).response
        .status,
    ).toBe(401);
    expect(
      (await api(otherPath + "/members", { headers })).response.status,
    ).toBe(404);
    expect(
      (
        await post(otherPath + "/members", {
          principalId,
          role: "agent",
          scopes: agent.scopes,
        })
      ).response.status,
    ).toBe(422);
    expect(
      (await post(otherPath + "/agents/" + principalId + "/rotate", {}))
        .response.status,
    ).toBe(404);
    expect((await post(path + "/agents", agent, headers)).response.status).toBe(
      403,
    );
    expect(
      (
        await api(path + "/members/" + principalId, {
          method: "DELETE",
          headers,
        })
      ).response.status,
    ).toBe(403);
    const listed = await api(path + "/members", { headers });
    expect(listed.body).toContainEqual(member);
    expect(JSON.stringify(listed.body).includes(token)).toBe(false);
    expect(JSON.stringify(listed.body).includes(principal.subject)).toBe(false);
    const { client } = await realMcpClient(token);
    let item: any;
    try {
      const directory = await client.callTool({
        name: "list_members",
        arguments: { projectId: project.id },
      });
      expect(directory.isError).not.toBe(true);
      const created = await client.callTool({
        name: "create_item",
        arguments: {
          projectId: project.id,
          title: "Review release",
          assigneeId: principalId,
          parentId: null,
          idempotencyKey: randomUUID(),
        },
      });
      expect(created.isError).not.toBe(true);
      item = (created.structuredContent as any).data;
      const claimed = await client.callTool({
        name: "claim_work",
        arguments: {
          projectId: project.id,
          itemId: item.id,
          expectedVersion: item.version,
          idempotencyKey: randomUUID(),
        },
      });
      expect(claimed.isError).not.toBe(true);
    } finally {
      await client.close();
    }
    const restricted = await post(path + "/members", {
      principalId,
      role: "agent",
      scopes: ["work:read"],
    });
    expect(restricted.response.status).toBe(200);
    expect(
      await db.workItem.findUnique({ where: { id: item.id } }),
    ).toMatchObject({
      claimedById: null,
      assigneeId: null,
      claimExpiresAt: null,
    });
    expect(
      (
        await post(
          path + "/commands/create_item",
          { title: "Read only", idempotencyKey: randomUUID() },
          headers,
        )
      ).response.status,
    ).toBe(403);
    const rotated = await post(path + "/agents/" + principalId + "/rotate", {});
    expect(rotated.response.status).toBe(200);
    expect((await api(path + "/members", { headers })).response.status).toBe(
      401,
    );
    const renewed = bearer(rotated.body.token);
    expect(
      (await api(path + "/members", { headers: renewed })).response.status,
    ).toBe(200);
    expect(
      (
        await api(path + "/members/" + principalId, {
          method: "DELETE",
          headers: owner,
        })
      ).response.status,
    ).toBe(200);
    expect(
      (await api(path + "/members", { headers: renewed })).response.status,
    ).toBe(401);
    expect(
      (await post(path + "/members", { principalId, role: "agent" })).response
        .status,
    ).toBe(422);
    const events = await db.auditEvent.findMany({
      where: { projectId: project.id },
      select: { operation: true, data: true },
    });
    expect(events.map((event) => event.operation)).toEqual(
      expect.arrayContaining([
        "create_agent",
        "release_responsibility",
        "rotate_agent_token",
        "remove_member",
      ]),
    );
    expect(JSON.stringify(events).includes(token)).toBe(false);
    expect(JSON.stringify(events).includes(rotated.body.token)).toBe(false);
    expect(JSON.stringify(events).includes(principal.subject)).toBe(false);
  });
});
