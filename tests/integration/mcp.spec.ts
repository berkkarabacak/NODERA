import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  api,
  createProjectAsMira,
  humanHeaders,
  machineToken,
  principals,
} from "../support/http.js";
import { realMcpClient } from "../support/mcp.js";

let project: any;
let root: any;
let child: any;
let client: any;
let closeClient: () => Promise<void>;

beforeAll(async () => {
  project = await createProjectAsMira("MCP protocol acceptance", "MCP");
  await api(`/api/v1/projects/${project.id}/members`, {
    method: "POST",
    headers: humanHeaders(principals.mira),
    body: JSON.stringify({
      principalId: principals.planner,
      role: "agent",
      scopes: ["work:read", "work:write"],
    }),
  });
  const created = await api(
    `/api/v1/projects/${project.id}/commands/create_item`,
    {
      method: "POST",
      headers: humanHeaders(principals.mira),
      body: JSON.stringify({
        parentId: null,
        title: "Protocol root",
        idempotencyKey: randomUUID(),
      }),
    },
  );
  root = created.body.data;
  const connected = await realMcpClient(
    await machineToken(),
    "mcp-transcript.json",
  );
  client = connected.client;
  closeClient = () => client.close();
});

afterAll(async () => {
  if (closeClient) await closeClient();
});

describe("M1.05 official MCP SDK transport and tools", () => {
  it("initializes at 2025-11-25 and discovers exactly the M1 tools", async () => {
    const result = await client.listTools();
    expect(result.tools.map((tool: any) => tool.name).sort()).toEqual([
      "create_item",
      "get_item",
      "get_project_overview",
      "get_subtree",
    ]);
    for (const tool of result.tools)
      expect(tool.inputSchema.type).toBe("object");
  });

  it("reads overview and creates, fetches, and lists a scoped child", async () => {
    const overview = await client.callTool({
      name: "get_project_overview",
      arguments: { projectId: project.id },
    });
    expect(overview.isError).not.toBe(true);
    expect(overview.structuredContent.data.project.id).toBe(project.id);
    const command = {
      projectId: project.id,
      parentId: root.id,
      title: "Protocol child",
      description: "",
      idempotencyKey: randomUUID(),
    };
    const created = await client.callTool({
      name: "create_item",
      arguments: command,
    });
    expect(created.isError).not.toBe(true);
    child = created.structuredContent.data;
    expect(child.parentKey).toBe(root.key);
    expect(child.createdBy.displayName).toBe("External planner");
    const replay = await client.callTool({
      name: "create_item",
      arguments: command,
    });
    expect(replay.structuredContent.data.id).toBe(child.id);
    const fetched = await client.callTool({
      name: "get_item",
      arguments: { projectId: project.id, itemId: child.id },
    });
    expect(fetched.structuredContent.data.key).toBe(child.key);
    const subtree = await client.callTool({
      name: "get_subtree",
      arguments: {
        projectId: project.id,
        parentId: root.id,
        depth: 2,
        limit: 50,
      },
    });
    expect(subtree.structuredContent.data.items).toHaveLength(2);
  });

  it("conceals the item and subtree from an unrelated tenant agent", async () => {
    const outsider = await realMcpClient(
      await machineToken("outsider-agent", "dev-outsider-secret"),
    );
    const read = await outsider.client.callTool({
      name: "get_item",
      arguments: { projectId: project.id, itemId: child.id },
    });
    const subtree = await outsider.client.callTool({
      name: "get_subtree",
      arguments: { projectId: project.id, parentId: root.id },
    });
    expect(read.isError).toBe(true);
    expect(read.structuredContent.error.code).toBe("NOT_FOUND");
    expect(subtree.isError).toBe(true);
    expect(subtree.structuredContent.error.code).toBe("NOT_FOUND");
    await outsider.client.close();
  });
});
