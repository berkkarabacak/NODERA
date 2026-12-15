import { Module, RequestMethod, type MiddlewareConsumer } from "@nestjs/common";
import { PrismaClient, createDatabase } from "@nodera/db";
import {
  CollaborationService,
  FieldService,
  ProjectService,
  WorkItemService,
  WorkflowService,
} from "@nodera/core";
import { ApiController } from "./api.controller.js";
import { AuthService } from "./auth.js";
import { AuthMiddleware } from "./auth.middleware.js";
import { HealthController } from "./health.controller.js";
import { McpController } from "./mcp.controller.js";
import { McpService } from "./mcp.service.js";
import { MembersController } from "./members.controller.js";
import { TrackingController } from "./tracking.controller.js";

@Module({
  controllers: [
    ApiController,
    HealthController,
    McpController,
    MembersController,
    TrackingController,
  ],
  providers: [
    { provide: PrismaClient, useFactory: createDatabase },
    {
      provide: ProjectService,
      useFactory: (db: PrismaClient) => new ProjectService(db),
      inject: [PrismaClient],
    },
    {
      provide: WorkItemService,
      useFactory: (db: PrismaClient) => new WorkItemService(db),
      inject: [PrismaClient],
    },
    {
      provide: WorkflowService,
      useFactory: (db: PrismaClient) => new WorkflowService(db),
      inject: [PrismaClient],
    },
    {
      provide: FieldService,
      useFactory: (db: PrismaClient) => new FieldService(db),
      inject: [PrismaClient],
    },
    {
      provide: CollaborationService,
      useFactory: (db: PrismaClient) => new CollaborationService(db),
      inject: [PrismaClient],
    },
    AuthService,
    McpService,
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(AuthMiddleware)
      .exclude(
        { path: "health/live", method: RequestMethod.ALL },
        { path: "health/ready", method: RequestMethod.ALL },
        { path: "api/v1/auth/oidc", method: RequestMethod.ALL },
        {
          path: ".well-known/oauth-protected-resource",
          method: RequestMethod.ALL,
        },
        {
          path: ".well-known/oauth-protected-resource/mcp",
          method: RequestMethod.ALL,
        },
      )
      .forRoutes({ path: "{*path}", method: RequestMethod.ALL });
  }
}
