import { Controller, Get, ServiceUnavailableException } from "@nestjs/common";
import { PrismaClient } from "@nodera/db";

@Controller("health")
export class HealthController {
  constructor(private readonly db: PrismaClient) {}

  @Get("live")
  live() {
    return { status: "ok", service: "nodera-api" };
  }

  @Get("ready")
  async ready() {
    try {
      await this.db.$queryRaw`SELECT 1`;
      return { status: "ready", database: "connected" };
    } catch {
      throw new ServiceUnavailableException({
        status: "not_ready",
        database: "unavailable",
      });
    }
  }
}
