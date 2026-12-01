import { All, Controller, Req, Res } from "@nestjs/common";
import type { Response } from "express";
import { McpService } from "./mcp.service.js";
import type { AuthenticatedRequest } from "./auth.js";

@Controller("mcp")
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @All()
  handle(@Req() request: AuthenticatedRequest, @Res() response: Response) {
    return this.mcp.handle(request, response);
  }
}
