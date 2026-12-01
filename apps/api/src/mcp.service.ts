import { Injectable } from "@nestjs/common";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { z } from "zod";
import {
  createItemSchema,
  getItemSchema,
  getSubtreeSchema,
} from "@nodera/contracts";
import {
  DomainError,
  ProjectService,
  WorkItemService,
  type Actor,
} from "@nodera/core";
import type { AuthenticatedRequest } from "./auth.js";

@Injectable()
export class McpService {
  constructor(
    private readonly projects: ProjectService,
    private readonly workItems: WorkItemService,
  ) {}

  async handle(request: AuthenticatedRequest, response: Response) {
    if (request.headers.origin) {
      const allowed = (
        process.env.ALLOWED_ORIGINS ??
        "http://127.0.0.1:3000,http://localhost:3000,http://127.0.0.1:7100,http://localhost:7100"
      ).split(",");
      if (!allowed.includes(request.headers.origin)) {
        response.status(403).json({
          error: {
            code: "FORBIDDEN",
            message: "Origin is not allowed.",
            retryable: false,
          },
        });
        return;
      }
    }
    const server = new McpServer(
      { name: "nodera", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    this.registerTools(server, request.actor);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    response.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request as Request, response, request.body);
  }

  private registerTools(server: McpServer, actor: Actor) {
    server.registerTool(
      "get_project_overview",
      {
        title: "Get project overview",
        description:
          "Read an authorized project, item counts, and recent changes.",
        inputSchema: z.object({ projectId: z.string().uuid() }),
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async (args: { projectId: string }) => {
        try {
          const data = {
            data: await this.projects.overview(actor, args.projectId),
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(data) }],
            structuredContent: data,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );

    server.registerTool(
      "create_item",
      {
        title: "Create work item",
        description:
          "Create a root or child work item through the shared Nodera command service.",
        inputSchema: createItemSchema,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (args: any) => {
        try {
          const result = await this.workItems.createItem(actor, args);
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );

    server.registerTool(
      "get_item",
      {
        title: "Get work item",
        description: "Read one authorized work item by UUID.",
        inputSchema: getItemSchema,
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async (args: { projectId: string; itemId: string }) => {
        try {
          const data = {
            data: await this.workItems.getItem(
              actor,
              args.projectId,
              args.itemId,
            ),
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(data) }],
            structuredContent: data,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );

    server.registerTool(
      "get_subtree",
      {
        title: "Get work subtree",
        description:
          "Read a bounded, ordered project subtree with parent and creator metadata.",
        inputSchema: getSubtreeSchema,
        annotations: { readOnlyHint: true, destructiveHint: false },
      },
      async (args: any) => {
        try {
          const data = { data: await this.workItems.getSubtree(actor, args) };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(data) }],
            structuredContent: data,
          };
        } catch (error) {
          return toolError(error);
        }
      },
    );
  }
}

function toolError(error: unknown) {
  if (!(error instanceof DomainError)) throw error;
  const result = {
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.details ? { details: error.details } : {}),
    },
  };
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: result,
  };
}
