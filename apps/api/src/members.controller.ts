import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import { ProjectService } from "@nodera/core";
import type { AuthenticatedRequest } from "./auth.js";

@Controller("api/v1/projects/:projectId")
export class MembersController {
  constructor(private readonly projects: ProjectService) {}

  @Get("members")
  listMembers(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
  ) {
    return this.projects.listMembers(request.actor, projectId);
  }

  @Post("people")
  addPerson(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.projects.addPerson(request.actor, projectId, body);
  }

  @Post("agents")
  createAgent(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() body: unknown,
  ) {
    return this.projects.createAgent(request.actor, projectId, body);
  }

  @Post("agents/:principalId/rotate")
  @HttpCode(200)
  rotateAgentToken(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("principalId") principalId: string,
  ) {
    return this.projects.rotateAgentToken(
      request.actor,
      projectId,
      principalId,
    );
  }

  @Delete("members/:principalId")
  removeMember(
    @Req() request: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Param("principalId") principalId: string,
  ) {
    return this.projects.removeMember(request.actor, projectId, principalId);
  }
}
