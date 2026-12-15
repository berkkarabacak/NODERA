import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
} from "@nestjs/common";
import { WorkItemService } from "@nodera/core";
import type { AuthenticatedRequest } from "./auth.js";

@Controller("api/v1/projects/:projectId")
export class TrackingController {
  constructor(private readonly items: WorkItemService) {}

  @Get("summary")
  summary(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
  ) {
    return this.items.getOverview(req.actor, { projectId });
  }

  @HttpCode(200)
  @Post("search")
  searchItems(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.searchItems(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("changes")
  getChanges(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.getChanges(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("commands/move_item")
  moveItem(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.moveItem(req.actor, { ...(input as object), projectId });
  }

  @HttpCode(200)
  @Post("commands/bulk_create_items")
  bulkCreateItems(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.bulkCreateItems(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("commands/assign_item")
  assignItem(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.assignItem(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("commands/claim_work")
  claimWork(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.claimWork(req.actor, { ...(input as object), projectId });
  }

  @HttpCode(200)
  @Post("commands/release_claim")
  releaseClaim(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.releaseClaim(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("commands/report_result")
  reportResult(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.reportResult(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("commands/add_dependency")
  addDependency(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.addDependency(req.actor, {
      ...(input as object),
      projectId,
    });
  }

  @HttpCode(200)
  @Post("commands/remove_dependency")
  removeDependency(
    @Req() req: AuthenticatedRequest,
    @Param("projectId") projectId: string,
    @Body() input: unknown,
  ) {
    return this.items.removeDependency(req.actor, {
      ...(input as object),
      projectId,
    });
  }
}
