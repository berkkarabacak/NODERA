import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from "@nestjs/common";
import {
  CollaborationService,
  FieldService,
  ProjectService,
  WorkItemService,
  WorkflowService,
} from "@nodera/core";
import { AuthService, type AuthenticatedRequest } from "./auth.js";
import { validExchange } from "./oidc.js";

@Controller()
export class ApiController {
  constructor(
    private readonly auth: AuthService,
    private readonly projects: ProjectService,
    private readonly workItems: WorkItemService,
    private readonly workflows: WorkflowService,
    private readonly fields: FieldService,
    private readonly collaboration: CollaborationService,
  ) {}

  @Post("api/v1/auth/oidc")
  exchangeOidc(
    @Body() body: { idToken?: string; nonce?: string },
    @Req() request: AuthenticatedRequest,
  ) {
    if (
      !body?.idToken ||
      !body.nonce ||
      (process.env.NODE_ENV === "production" &&
        !validExchange(
          body.idToken,
          body.nonce,
          request.header("x-session-exchange"),
        ))
    )
      throw new UnauthorizedException();
    return this.auth.exchangeOidc(body.idToken, body.nonce);
  }

  @Get([
    ".well-known/oauth-protected-resource",
    ".well-known/oauth-protected-resource/mcp",
  ])
  protectedResource() {
    return this.auth.metadata();
  }

  @Get("api/v1/session")
  async session(@Req() request: AuthenticatedRequest) {
    return {
      principal: request.actor,
      csrf: request.csrf,
      workspaces: await this.projects.listWorkspaces(request.actor),
    };
  }

  @Get("api/v1/projects")
  listProjects(@Req() request: AuthenticatedRequest) {
    return this.projects.listProjects(request.actor);
  }

  @Post("api/v1/workspaces/:workspaceId/projects")
  createProject(
    @Req() request: AuthenticatedRequest,
    @Param("workspaceId") workspaceId: string,
    @Body() body: unknown,
  ) {
    return this.projects.createProject(request.actor, workspaceId, body);
  }

  @Get("api/v1/projects/:projectId")
  overview(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
  ) {
    return this.projects.overview(request.actor, projectId);
  }

  @Patch("api/v1/projects/:projectId")
  renameProject(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: { name?: string },
  ) {
    return this.projects.renameProject(request.actor, projectId, body.name);
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/members")
  addMember(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.projects.addMember(request.actor, projectId, body);
  }

  @Get("api/v1/projects/:projectId/workflows")
  listWorkflows(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
  ) {
    return this.workflows.listWorkflows(request.actor, projectId);
  }

  @Get("api/v1/projects/:projectId/fields")
  listFields(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
  ) {
    return this.fields.listFields(request.actor, projectId);
  }

  @Get("api/v1/projects/:projectId/tree")
  tree(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Query("parentId") parentId?: string,
    @Query("depth") depth?: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
  ) {
    return this.workItems.getSubtree(request.actor, {
      projectId,
      parentId: parentId ?? null,
      depth: depth === undefined ? 1 : Number(depth),
      limit: limit === undefined ? 50 : Number(limit),
      cursor,
    });
  }

  @Get("api/v1/projects/:projectId/search")
  search(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Query("key") key: string,
  ) {
    return this.workItems.searchByKey(request.actor, projectId, key);
  }

  @Get("api/v1/projects/:projectId/items/:itemId")
  item(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("itemId") itemId: string,
  ) {
    return this.workItems.getItem(request.actor, projectId, itemId);
  }

  @Get("api/v1/projects/:projectId/items/:itemId/transitions")
  transitions(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("itemId") itemId: string,
  ) {
    return this.workItems.getTransitions(request.actor, projectId, itemId);
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/create_item")
  createItem(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workItems.createItem(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/update_item")
  updateItem(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workItems.updateItem(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/transition_item")
  transitionItem(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workItems.transitionItem(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/create_workflow")
  createWorkflow(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workflows.createWorkflow(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/create_workflow_status")
  createWorkflowStatus(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workflows.createStatus(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/create_workflow_transition")
  createWorkflowTransition(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workflows.createTransition(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/update_workflow")
  updateWorkflow(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.workflows.updateWorkflow(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/create_field")
  createField(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.fields.createField(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/update_field")
  updateField(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.fields.updateField(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @Get("api/v1/projects/:projectId/items/:itemId/collaboration")
  itemCollaboration(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("itemId") itemId: string,
  ) {
    return this.collaboration.getCollaboration(
      request.actor,
      projectId,
      itemId,
    );
  }

  @Get("api/v1/projects/:projectId/items/:itemId/activity")
  itemActivity(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("itemId") itemId: string,
  ) {
    return this.collaboration.getActivity(request.actor, projectId, itemId);
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/add_comment")
  addComment(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.collaboration.addComment(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/update_comment")
  updateComment(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.collaboration.updateComment(request.actor, {
      ...(body as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("api/v1/projects/:projectId/commands/moderate_comment")
  moderateComment(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.collaboration.moderateComment(request.actor, {
      ...(body as object),
      projectId,
    });
  }
}
