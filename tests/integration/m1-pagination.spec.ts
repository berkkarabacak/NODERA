import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import {
  api,
  createProjectAsMira,
  humanHeaders,
  machineToken,
  principals,
} from "../support/http.js";
import { realMcpClient } from "../support/mcp.js";

let project: any;
const roots: any[] = [];
const children: any[] = [];

async function tree(query: Record<string, string>) {
  const result = await api(
    `/api/v1/projects/${project.id}/tree?${new URLSearchParams(query)}`,
    { headers: humanHeaders(principals.mira) },
  );
  expect(result.response.status).toBe(200);
  return result.body;
}

beforeAll(async () => {
  project = await createProjectAsMira("Paged hierarchy", "PAGE");
  const enrolled = await api(`/api/v1/projects/${project.id}/members`, {
    method: "POST",
    headers: humanHeaders(principals.mira),
    body: JSON.stringify({
      principalId: principals.planner,
      role: "agent",
      scopes: ["work:read", "work:write"],
    }),
  });
  expect(enrolled.response.status).toBe(200);
  for (const title of [
    "First root",
    "Second root",
    "Third root",
    "Late parent",
  ]) {
    const result = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers: humanHeaders(principals.mira),
        body: JSON.stringify({
          parentId: null,
          title,
          idempotencyKey: randomUUID(),
        }),
      },
    );
    expect(result.response.status).toBe(200);
    roots.push(result.body.data);
  }
  for (let index = 0; index < 5; index += 1) {
    const result = await api(
      `/api/v1/projects/${project.id}/commands/create_item`,
      {
        method: "POST",
        headers: humanHeaders(principals.mira),
        body: JSON.stringify({
          parentId: roots[3].id,
          title: `Child ${index + 1}`,
          idempotencyKey: randomUUID(),
        }),
      },
    );
    expect(result.response.status).toBe(200);
    children.push(result.body.data);
  }
});

describe("M1 subtree pagination regressions", () => {
  it("returns children for a parent beyond the first root page through REST and MCP", async () => {
    const rootPage = await tree({ depth: "1", limit: "2" });
    expect(rootPage.items.map((item: any) => item.id)).toEqual([
      roots[0].id,
      roots[1].id,
    ]);
    expect(rootPage.nextCursor).toEqual(expect.any(String));
    expect(rootPage.items).not.toContainEqual(
      expect.objectContaining({ id: roots[3].id }),
    );

    const first = await tree({
      parentId: roots[3].id,
      depth: "1",
      limit: "2",
    });
    expect(first.items.map((item: any) => item.id)).toEqual([
      roots[3].id,
      children[0].id,
    ]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const received = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await tree({
        parentId: roots[3].id,
        depth: "1",
        limit: "2",
        cursor,
      });
      received.push(...page.items);
      cursor = page.nextCursor;
    }
    expect(received.map((item) => item.id)).toEqual([
      roots[3].id,
      ...children.map((item) => item.id),
    ]);
    expect(new Set(received.map((item) => item.id)).size).toBe(received.length);

    const connected = await realMcpClient(
      await machineToken(),
      "mcp-pagination-transcript.json",
    );
    try {
      const mcpFirst = await connected.client.callTool({
        name: "get_subtree",
        arguments: {
          projectId: project.id,
          parentId: roots[3].id,
          depth: 1,
          limit: 2,
        },
      });
      expect(mcpFirst.isError).not.toBe(true);
      const mcpData = (mcpFirst.structuredContent as any).data;
      expect(mcpData.items.map((item: any) => item.id)).toEqual(
        first.items.map((item: any) => item.id),
      );
      const mcpSecond = await connected.client.callTool({
        name: "get_subtree",
        arguments: {
          projectId: project.id,
          parentId: roots[3].id,
          depth: 1,
          limit: 2,
          cursor: mcpData.nextCursor,
        },
      });
      expect(mcpSecond.isError).not.toBe(true);
      expect(
        (mcpSecond.structuredContent as any).data.items.map(
          (item: any) => item.id,
        ),
      ).toEqual([children[1].id, children[2].id]);
    } finally {
      await connected.client.close();
    }
  });

  it("follows cursors through the whole ordered forest exactly once", async () => {
    const expected = [...roots, ...children].map((item) => item.id);
    const received: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;
    do {
      const page = await tree({
        depth: "2",
        limit: "3",
        ...(cursor ? { cursor } : {}),
      });
      received.push(...page.items.map((item: any) => item.id));
      cursor = page.nextCursor;
      pageCount += 1;
      expect(pageCount).toBeLessThanOrEqual(4);
    } while (cursor);

    expect(pageCount).toBe(3);
    expect(received).toEqual(expected);
    expect(new Set(received).size).toBe(expected.length);
  });

  it("expires cursors when MCP mutations change the tree between page requests", async () => {
    const first = await tree({ depth: "2", limit: "3" });
    expect(first.items.map((item: any) => item.id)).toEqual(
      roots.slice(0, 3).map((item) => item.id),
    );
    const connected = await realMcpClient(
      await machineToken(),
      "mcp-pagination-revision-transcript.json",
    );
    const additions: any[] = [];
    try {
      const createChild = async (title: string) => {
        const created = await connected.client.callTool({
          name: "create_item",
          arguments: {
            projectId: project.id,
            parentId: roots[0].id,
            title,
            description: "Inserted between two subtree page requests.",
            idempotencyKey: randomUUID(),
          },
        });
        expect(created.isError).not.toBe(true);
        const item = (created.structuredContent as any).data;
        additions.push(item);
        return item;
      };

      await createChild("MCP concurrent child one");
      const stale = await api(
        `/api/v1/projects/${project.id}/tree?${new URLSearchParams({
          depth: "2",
          limit: "3",
          cursor: first.nextCursor,
        })}`,
        { headers: humanHeaders(principals.mira) },
      );
      expect(stale.response.status).toBe(409);
      expect(stale.body.error).toMatchObject({
        code: "CURSOR_EXPIRED",
        retryable: false,
        details: { restartRequired: true },
      });
      expect(stale.body.error.message).toContain("Restart the subtree read");

      const mcpFirst = await connected.client.callTool({
        name: "get_subtree",
        arguments: { projectId: project.id, depth: 2, limit: 3 },
      });
      expect(mcpFirst.isError).not.toBe(true);
      const mcpCursor = (mcpFirst.structuredContent as any).data.nextCursor;
      expect(mcpCursor).toEqual(expect.any(String));
      await createChild("MCP concurrent child two");
      const mcpStale = await connected.client.callTool({
        name: "get_subtree",
        arguments: {
          projectId: project.id,
          depth: 2,
          limit: 3,
          cursor: mcpCursor,
        },
      });
      expect(mcpStale.isError).toBe(true);
      expect((mcpStale.structuredContent as any).error).toMatchObject({
        code: "CURSOR_EXPIRED",
        retryable: false,
        details: { restartRequired: true },
      });
    } finally {
      await connected.client.close();
    }

    const restarted = await tree({ depth: "2", limit: "200" });
    const ids = restarted.items.map((item: any) => item.id);
    expect(ids).toHaveLength(roots.length + children.length + additions.length);
    expect(ids).toEqual(
      expect.arrayContaining(additions.map((item) => item.id)),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });
});
