import { Injectable } from "@nestjs/common";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Request, Response } from "express";
import { z } from "zod";
import * as contracts from "@nodera/contracts";
import {
  DomainError,
  CollaborationService,
  WorkflowService,
  FieldService,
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
    private readonly collaboration: CollaborationService,
    private readonly workflows: WorkflowService,
    private readonly fields: FieldService,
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

  private async overview(actor: Actor, projectId: string) {
    const [project, summary] = await Promise.all([
      this.projects.overview(actor, projectId),
      this.workItems.getOverview(actor, { projectId }),
    ]);
    return { ...project, summary };
  }

  private registerTools(server: McpServer, actor: Actor) {
    function tool<S extends z.AnyZodObject>(
      name: string,
      inputSchema: S,
      description: string,
      readOnly: boolean,
      run: (args: z.output<S>) => Promise<object>,
    ) {
      server.registerTool(
        name,
        {
          description:
            description +
            (readOnly
              ? ""
              : " Use a fresh UUID idempotencyKey per change and reuse it only for identical retries."),
          inputSchema: inputSchema as z.AnyZodObject,
          annotations: {
            readOnlyHint: readOnly,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        async (args) => {
          try {
            const data = await run(args as z.output<S>);
            return {
              content: [{ type: "text" as const, text: JSON.stringify(data) }],
              structuredContent: data as Record<string, unknown>,
            };
          } catch (error) {
            return toolError(error);
          }
        },
      );
    }
    tool(
      "list_projects",
      z.object({}),
      "List accessible projects and IDs. Start here.",
      true,
      async () => ({ data: await this.projects.listProjects(actor) }),
    );
    tool(
      "get_project_overview",
      contracts.getOverviewSchema,
      "Read project, progress, overdue and blocked counts.",
      true,
      async (args) => ({ data: await this.overview(actor, args.projectId) }),
    );
    tool(
      "get_item",
      contracts.getItemSchema,
      "Read a work item, current version, claim, dates, result and dependencies.",
      true,
      async (args) => ({
        data: await this.workItems.getItem(actor, args.projectId, args.itemId),
      }),
    );
    tool(
      "get_subtree",
      contracts.getSubtreeSchema,
      "List ordered roots or a subtree. With parentId the first page includes the parent at depth 0. Pass nextCursor as cursor with unchanged filters to continue.",
      true,
      async (args) => ({ data: await this.workItems.getSubtree(actor, args) }),
    );
    tool(
      "search_items",
      contracts.searchItemsSchema,
      "Find by key or text and filter by status, priority, assignee, blocked or ready. Use nextOffset for more.",
      true,
      async (args) => ({ data: await this.workItems.searchItems(actor, args) }),
    );
    tool(
      "get_changes",
      contracts.getChangesSchema,
      "Read incremental project activity in sequence order. Pass nextSequence as after.",
      true,
      async (args) => ({ data: await this.workItems.getChanges(actor, args) }),
    );
    tool(
      "get_transitions",
      contracts.getItemSchema,
      "Inspect available destinations and denial reasons before changing status.",
      true,
      async (args) => ({
        data: await this.workItems.getTransitions(
          actor,
          args.projectId,
          args.itemId,
        ),
      }),
    );
    tool(
      "get_collaboration",
      contracts.getItemSchema,
      "Read comments, ancestors and actor-attributed history.",
      true,
      async (args) => ({
        data: await this.collaboration.getCollaboration(
          actor,
          args.projectId,
          args.itemId,
        ),
      }),
    );
    tool(
      "list_members",
      contracts.getOverviewSchema,
      "Find principal IDs for assignment and mentions.",
      true,
      async (args) => ({
        data: await this.projects.listMembers(actor, args.projectId),
      }),
    );
    tool(
      "list_workflows",
      contracts.getOverviewSchema,
      "List workflow, status and transition IDs.",
      true,
      async (args) => ({
        data: await this.workflows.listWorkflows(actor, args.projectId),
      }),
    );
    tool(
      "list_fields",
      contracts.getOverviewSchema,
      "Read custom field definitions and options.",
      true,
      async (args) => ({
        data: await this.fields.listFields(actor, args.projectId),
      }),
    );
    tool(
      "create_item",
      contracts.createItemSchema,
      "Create a root or child with optional dates, priority and assignee.",
      false,
      async (args) => this.workItems.createItem(actor, args),
    );
    tool(
      "bulk_create_items",
      contracts.bulkCreateItemsSchema,
      "Create up to 100 items atomically. Use parentId or a zero-based parentIndex pointing to a prior entry.",
      false,
      async (args) => this.workItems.bulkCreateItems(actor, args),
    );
    tool(
      "update_item",
      contracts.updateItemSchema,
      "Patch title, description, fields, priority, assignment or dates (YYYY-MM-DD).",
      false,
      async (args) => this.workItems.updateItem(actor, args),
    );
    tool(
      "move_item",
      contracts.moveItemSchema,
      "Move an entire branch to parentId (null for root), optionally before a sibling.",
      false,
      async (args) => this.workItems.moveItem(actor, args),
    );
    tool(
      "assign_item",
      contracts.assignItemSchema,
      "Set assigneeId to a project principal ID or null to unassign.",
      false,
      async (args) => this.workItems.assignItem(actor, args),
    );
    tool(
      "claim_work",
      contracts.claimWorkSchema,
      "Exclusively claim an unblocked leaf before working on it. Report a result or release the claim before expiry.",
      false,
      async (args) => this.workItems.claimWork(actor, args),
    );
    tool(
      "release_claim",
      contracts.releaseClaimSchema,
      "Release your current claim.",
      false,
      async (args) => this.workItems.releaseClaim(actor, args),
    );
    tool(
      "transition_item",
      contracts.transitionItemSchema,
      "Change status via an allowed destination from get_transitions. Report a result before submitting for review.",
      false,
      async (args) => this.workItems.transitionItem(actor, args),
    );
    tool(
      "add_comment",
      contracts.addCommentSchema,
      "Post a progress update or reply.",
      false,
      async (args) => this.collaboration.addComment(actor, args),
    );
    tool(
      "report_result",
      contracts.reportResultSchema,
      "Record the completed work and release your claim. Then check get_transitions.",
      false,
      async (args) => this.workItems.reportResult(actor, args),
    );
    tool(
      "add_dependency",
      contracts.addDependencySchema,
      "Make itemId depend on predecessorId. Cycles are rejected.",
      false,
      async (args) => this.workItems.addDependency(actor, args),
    );
    tool(
      "remove_dependency",
      contracts.removeDependencySchema,
      "Remove an existing predecessor from itemId.",
      false,
      async (args) => this.workItems.removeDependency(actor, args),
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
